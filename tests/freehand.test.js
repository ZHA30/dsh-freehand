import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

import * as toolsPlugin from '../src/tools.js'
import * as workspacePlugin from '../src/workspace.js'
import * as checkpointPlugin from '../src/checkpoint.js'
import * as imagePlugin from '../src/image.js'
import * as overflowPlugin from '../src/overflow.js'

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function createMockContext(services = {}) {
  const listeners = new Map()
  const warnings = []
  const contexts = []
  const ctx = {
    logger: {
      warn(format, ...args) {
        warnings.push([format, ...args])
      },
    },
    systemPrompt: {
      context(entry) {
        contexts.push(entry)
      },
    },
    ...services,
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(handler)
      return () => {
        const list = listeners.get(event)
        const idx = list.indexOf(handler)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    async emit(event, ...args) {
      for (const handler of listeners.get(event) ?? []) {
        await handler(...args)
      }
    },
    async dispatch(event, ...args) {
      const list = listeners.get(event) ?? []
      let index = 0
      const next = async () => {
        const handler = list[index++]
        if (!handler) return args.at(-1)()
        return handler(...args.slice(0, -1), next)
      }
      return next()
    },
    warnings,
    contexts,
  }
  return ctx
}

function createFakeSession(initialEvents = []) {
  const events = []
  const surface = { nodes: [], replaceGeneration: 0 }
  const appended = []

  const session = {
    get seq() {
      return events.length
    },
    surface,
    appended,
    push(event) {
      const seq = events.length
      const full = { seq, ...event }
      events.push(full)
      if (['system/message', 'user/message', 'assistant/message', 'tool/result'].includes(event.type)) {
        surface.nodes.push(seq)
      }
      return full
    },
    eventAt(seq) {
      return events[seq]
    },
    snapshotEvents() {
      return [...events]
    },
    append(type, data, meta) {
      const seq = events.length
      const full = { seq, type, data, meta }
      events.push(full)
      appended.push(full)
      if (meta?.surfaceOp?.op === 'replace') {
        const { startSeq, endSeq } = meta.surfaceOp
        const startIdx = surface.nodes.indexOf(startSeq)
        const endIdx = surface.nodes.indexOf(endSeq)
        if (startIdx >= 0 && endIdx >= startIdx) {
          surface.nodes.splice(startIdx, endIdx - startIdx + 1, seq)
          surface.replaceGeneration++
        }
      }
      return full
    },
  }

  for (const event of initialEvents) session.push(event)
  return session
}

test('manifest exports match cordis.patch.yml plugin entries', async () => {
  const pkg = JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf8'))
  const patchText = readFileSync(resolve(rootDir, pkg.dsh.bundle.patch), 'utf8')
  const matches = [...patchText.matchAll(/name:\s*dsh-freehand\/([a-z0-9-]+)/g)].map(m => m[1])
  assert.ok(matches.length >= 5)

  for (const subpath of matches) {
    const target = pkg.exports[`./${subpath}`]
    assert.ok(target, `missing export for ./${subpath}`)
    const mod = await import(resolve(rootDir, target))
    assert.equal(typeof mod.name, 'string')
    assert.equal(typeof mod.apply, 'function')
  }
})

test('tools plugin restricts agent tools to bash only', async () => {
  const ctx = createMockContext()
  toolsPlugin.apply(ctx)

  const restrictions = []
  await ctx.emit('agent/created', {
    agent: {
      ctx: {
        tools: {
          restrict(spec) {
            restrictions.push(spec)
          },
        },
      },
    },
  })

  assert.deepEqual(restrictions, [{ allow: ['bash'] }])
})

test('workspace plugin registers invocable skills and emits meter only on user turn or pressure threshold', async () => {
  let pressure = { pressureTokens: 1000, contextWindow: 10000 }
  const ctx = createMockContext({
    workingDirectory: {
      async ensure() {
        return '/tmp/workspace'
      },
    },
    skills: {
      async snapshot() {
        return {
          skills: [
            { name: 'alpha', description: 'Alpha   helper', path: '/skills/alpha/SKILL.md', invocation: { modelInvocable: true } },
            { name: 'hidden', description: 'User only', path: '/skills/hidden/SKILL.md', invocation: { modelInvocable: false } },
            { name: 'nopath', description: 'No path', path: '', invocation: { modelInvocable: true } },
          ],
        }
      },
    },
    tokenMeter: {
      contextPressure() {
        return pressure
      },
    },
  })

  workspacePlugin.apply(ctx)

  const session = createFakeSession([
    { type: 'step/start', time: 1000, data: {} },
    { type: 'assistant/message', time: 1500, data: { usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 10 } } },
    { type: 'step/end', time: 2500, data: {} },
  ])
  const agentContexts = []
  const agent = {
    session,
    ctx: {
      systemPrompt: {
        context(entry) {
          agentContexts.push(entry)
        },
      },
    },
  }
  const signal = new AbortController().signal

  await ctx.emit('agent/created', { agent, signal })
  assert.equal(agentContexts.length, 1)
  assert.equal(agentContexts[0].name, 'freehand:skills')
  assert.match(agentContexts[0].text, /alpha: Alpha helper \("\/skills\/alpha\/SKILL\.md"\)/)
  assert.doesNotMatch(agentContexts[0].text, /hidden|nopath/)

  // New user turn at step 1 -> emits meter
  const userTurnDecision = await ctx.dispatch(
    'agent/pre-step',
    { agent, step: 1, signal },
    async () => ({ kind: 'allow', messages: [{ source: { kind: 'user' } }] }),
  )
  assert.equal(userTurnDecision.messages.length, 2)
  assert.equal(userTurnDecision.messages[1].source.kind, 'freehand/meter')
  assert.match(userTurnDecision.messages[1].content[0].text, /1 model calls · 160 input tokens \(50 cached\) · 20 output tokens · last context 1000 tokens · 10% of window · last step 1\.5 s/)

  // Follow-up tool step below 75% -> no meter injection
  const midStepDecision = await ctx.dispatch(
    'agent/pre-step',
    { agent, step: 2, signal },
    async () => ({ kind: 'allow', messages: [] }),
  )
  assert.equal(midStepDecision.messages.length, 0)

  // Pressure crosses 75% -> emits meter
  pressure = { pressureTokens: 8000, contextWindow: 10000 }
  const highPressureDecision = await ctx.dispatch(
    'agent/pre-step',
    { agent, step: 3, signal },
    async () => ({ kind: 'allow', messages: [] }),
  )
  assert.equal(highPressureDecision.messages.length, 1)
  assert.equal(highPressureDecision.messages[0].source.pressureLevel, 1)

  // Record emitted meter event so reportedPressure advances to 1
  await ctx.emit('session/event', session, { type: 'user/message', data: highPressureDecision.messages[0] })

  // Still at level 1 -> no duplicate injection
  const stillHighDecision = await ctx.dispatch(
    'agent/pre-step',
    { agent, step: 4, signal },
    async () => ({ kind: 'allow', messages: [] }),
  )
  assert.equal(stillHighDecision.messages.length, 0)

  // Crosses 90% -> emits level 2 meter
  pressure = { pressureTokens: 9200, contextWindow: 10000 }
  const criticalDecision = await ctx.dispatch(
    'agent/pre-step',
    { agent, step: 5, signal },
    async () => ({ kind: 'allow', messages: [] }),
  )
  assert.equal(criticalDecision.messages.length, 1)
  assert.equal(criticalDecision.messages[0].source.pressureLevel, 2)
})

test('checkpoint plugin replaces older completed turns on next pre-step', async () => {
  const ctx = createMockContext()
  checkpointPlugin.apply(ctx)

  const longOutput = 'x'.repeat(500)
  const session = createFakeSession([
    { type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } },
    { type: 'turn/start', data: {} },
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Turn 1 request' }] } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: {} }] } } },
    { type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: longOutput }] } } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Turn 1 done' }] } } },
    { type: 'turn/start', data: {} },
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Turn 2 request' }] } },
    { type: 'step/start', data: {} },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'bash', arguments: {} }] } } },
  ])
  const agent = { session }
  const signal = new AbortController().signal

  const command = [
    "cat <<'DSH_CONTEXT_CHECKPOINT'",
    JSON.stringify({ keepRecentTurns: 0, summary: 'Turn 1 completed.' }),
    'DSH_CONTEXT_CHECKPOINT',
  ].join('\n')

  const exec = {
    name: 'bash',
    agent,
    token: 'tok-1',
    callId: 'c2',
    signal,
    arguments: { command },
  }
  const postDecision = await ctx.dispatch(
    'tools/post-execute',
    exec,
    { isError: false, value: { exitCode: 0 } },
    async () => ({ kind: 'accept', additionalContexts: [] }),
  )
  assert.equal(postDecision.kind, 'accept')
  assert.match(postDecision.content[0].text, /queued/i)

  // Duplicate checkpoint in same step is blocked
  const dupDecision = await ctx.dispatch(
    'tools/post-execute',
    { ...exec, token: 'tok-2', callId: 'c3' },
    { isError: false, value: { exitCode: 0 } },
    async () => ({ kind: 'accept' }),
  )
  assert.equal(dupDecision.kind, 'block')

  // Finalize tool result and append it to session
  await ctx.emit('tools/result', exec, { isError: false })
  session.push({
    type: 'tool/result',
    data: { message: { role: 'tool', toolCallId: 'c2', isError: false, content: postDecision.content } },
  })

  await ctx.dispatch('agent/pre-step', { agent, signal }, async () => ({ kind: 'allow', messages: [] }))

  assert.equal(session.appended.length, 1)
  assert.equal(session.appended[0].type, 'user/message')
  assert.equal(session.appended[0].data.source.kind, 'freehand/checkpoint')
  assert.deepEqual(session.appended[0].meta.surfaceOp, { op: 'replace', startSeq: 2, endSeq: 5 })
  assert.equal(session.surface.replaceGeneration, 1)
})

test('checkpoint plugin shortens earlier steps in the active turn while respecting user boundaries', async () => {
  const ctx = createMockContext()
  checkpointPlugin.apply(ctx)

  const longOutput = 'y'.repeat(500)
  const session = createFakeSession([
    { type: 'turn/start', data: {} },
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Start task' }] } },
    { type: 'step/start', data: {} },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 's1', name: 'bash', arguments: {} }] } } },
    { type: 'tool/result', data: { message: { role: 'tool', toolCallId: 's1', content: [{ type: 'text', text: longOutput }] } } },
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Steering note' }] } },
    { type: 'step/start', data: {} },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 's2', name: 'bash', arguments: {} }] } } },
  ])
  const agent = { session }
  const signal = new AbortController().signal

  const command = [
    "cat <<'DSH_CONTEXT_CHECKPOINT'",
    JSON.stringify({ keepRecentSteps: 0, summary: 'Step 1 inspected workspace.' }),
    'DSH_CONTEXT_CHECKPOINT',
  ].join('\n')

  const exec = { name: 'bash', agent, token: 'tok-s', callId: 's2', signal, arguments: { command } }
  const postDecision = await ctx.dispatch(
    'tools/post-execute',
    exec,
    { isError: false, value: { exitCode: 0 } },
    async () => ({ kind: 'accept' }),
  )
  assert.equal(postDecision.kind, 'accept')

  await ctx.emit('tools/result', exec, { isError: false })
  session.push({
    type: 'tool/result',
    data: { message: { role: 'tool', toolCallId: 's2', isError: false, content: postDecision.content } },
  })
  await ctx.dispatch('agent/pre-step', { agent, signal }, async () => ({ kind: 'allow', messages: [] }))

  assert.equal(session.appended.length, 1)
  assert.deepEqual(session.appended[0].meta.surfaceOp, { op: 'replace', startSeq: 3, endSeq: 4 })
})

test('image plugin converts marked base64 bash output into admitted image attachments', async () => {
  const admitted = []
  const ctx = createMockContext({
    attachments: {
      async admitPromptContent(items) {
        admitted.push(items)
        return [{ type: 'image', mediaType: items[0].mediaType, data: items[0].data, admitted: true }]
      },
    },
  })
  imagePlugin.apply(ctx)

  const signal = new AbortController().signal
  const baseExec = {
    name: 'bash',
    agent: {},
    signal,
    arguments: { command: "base64 < 'shot.png' # DSH_VIEW_IMAGE image/png" },
  }

  const ok = await ctx.dispatch(
    'tools/post-execute',
    baseExec,
    { isError: false, value: { kind: 'foreground', exitCode: 0, stdout: { truncated: false, text: 'aGVs\nbG8=\n' } } },
    async () => ({ kind: 'accept', additionalContexts: [] }),
  )
  assert.equal(ok.kind, 'accept')
  assert.deepEqual(admitted, [[{ type: 'image', mediaType: 'image/png', data: 'aGVsbG8=' }]])
  assert.equal(ok.content[0].admitted, true)

  const truncated = await ctx.dispatch(
    'tools/post-execute',
    baseExec,
    { isError: false, value: { kind: 'foreground', exitCode: 0, stdout: { truncated: true, text: 'abc' } } },
    async () => ({ kind: 'accept' }),
  )
  assert.equal(truncated.kind, 'block')
  assert.match(truncated.feedback[0].text, /exceeded/i)

  const passthrough = await ctx.dispatch(
    'tools/post-execute',
    { ...baseExec, arguments: { command: 'echo hello' } },
    { isError: false, value: { kind: 'foreground', exitCode: 0, stdout: { truncated: false, text: 'hello' } } },
    async () => ({ kind: 'accept', sentinel: true }),
  )
  assert.equal(passthrough.sentinel, true)
})

test('overflow plugin compacts once on CONTEXT_WINDOW_EXCEEDED and resets after assistant progress', async () => {
  let compactCalls = 0
  const session = createFakeSession()
  const ctx = createMockContext({
    compaction: {
      async compactIfNeeded(agent, reason) {
        compactCalls++
        assert.equal(reason, 'context-overflow')
        agent.session.surface.replaceGeneration++
      },
    },
  })
  overflowPlugin.apply(ctx)

  const agent = { session }
  const signal = new AbortController().signal

  const first = await ctx.dispatch(
    'agent/request-error',
    { agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal },
    async () => ({ kind: 'fail' }),
  )
  assert.deepEqual(first, { kind: 'retry' })
  assert.equal(compactCalls, 1)

  // Second overflow before any progress falls through without infinite retry
  const second = await ctx.dispatch(
    'agent/request-error',
    { agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal },
    async () => ({ kind: 'fail' }),
  )
  assert.deepEqual(second, { kind: 'fail' })
  assert.equal(compactCalls, 1)

  // After assistant/message, overflow recovery is allowed again
  await ctx.emit('session/event', session, { type: 'assistant/message', data: {} })
  const third = await ctx.dispatch(
    'agent/request-error',
    { agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal },
    async () => ({ kind: 'fail' }),
  )
  assert.deepEqual(third, { kind: 'retry' })
  assert.equal(compactCalls, 2)
})
