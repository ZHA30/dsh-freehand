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

const SAMPLE_PNG_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).toString('base64')
const SAMPLE_JPEG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString('base64')
const SAMPLE_WEBP_BASE64 = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WEBP')]).toString('base64')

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
      if (['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'].includes(event.type)) {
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
      const full = { seq, type, data, meta, surfaceOp: meta?.surfaceOp ?? 'append' }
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
  assert.match(patchText, /dsh-compaction-tool-result-pruner/)
  assert.match(patchText, /dsh-command-compact/)

  for (const subpath of matches) {
    const target = pkg.exports[`./${subpath}`]
    assert.ok(target, `missing export for ./${subpath}`)
    const mod = await import(resolve(rootDir, target))
    assert.equal(typeof mod.name, 'string')
    assert.equal(typeof mod.apply, 'function')
  }
})

test('tools plugin restricts to bash on creation or preset switch and releases on switch-away or unload', async () => {
  let composedPreset = 'freehand'
  let lifted = 0
  const restrictions = []
  const agent = {
    ctx: {
      tools: {
        restrict(spec) {
          restrictions.push(spec)
          return () => {
            lifted++
          }
        },
      },
    },
  }
  const cleanups = []
  const ctx = createMockContext({
    get(service) {
      if (service === 'agents') return { get: id => (id === 's1' ? agent : undefined) }
      if (service === 'agentPresets') return { composedPreset: () => composedPreset }
      return undefined
    },
    effect(fn) {
      cleanups.push(fn())
    },
  })
  toolsPlugin.apply(ctx)

  // Switch into freehand from another preset (without agent/created)
  await ctx.emit('agent-preset/selected', 's1', 'freehand')
  assert.deepEqual(restrictions, [{ allow: ['bash'] }])
  assert.equal(lifted, 0)

  // Switch away to standard releases the restriction cleanly
  composedPreset = 'standard'
  await ctx.emit('agent-preset/selected', 's1', 'standard')
  assert.equal(lifted, 1)

  // Switch back to freehand re-applies restriction, then plugin unload releases it
  composedPreset = 'freehand'
  await ctx.emit('agent-preset/selected', 's1', 'freehand')
  assert.equal(restrictions.length, 2)
  for (const dispose of cleanups) dispose()
  assert.equal(lifted, 2)
})

test('workspace plugin discovers model-invocable skills on creation and lazily on assemble after preset switch', async () => {
  let snapshotCalls = 0
  const ctx = createMockContext({
    workingDirectory: {
      async ensure() {
        return '/tmp/workspace'
      },
    },
    skills: {
      async snapshot() {
        snapshotCalls++
        return {
          skills: [
            { name: 'alpha', description: 'Alpha   helper', path: '/skills/alpha/SKILL.md', invocation: { modelInvocable: true } },
            { name: 'hidden', description: 'User only', path: '/skills/hidden/SKILL.md', invocation: { modelInvocable: false } },
            { name: 'nopath', description: 'No path', path: '', invocation: { modelInvocable: true } },
          ],
        }
      },
    },
  })

  workspacePlugin.apply(ctx)
  const signal = new AbortController().signal

  // Direct creation via agent/created
  const session1 = createFakeSession()
  await ctx.emit('agent/created', { agent: { session: session1 }, signal })
  assert.equal(ctx.contexts.length, 1)
  assert.equal(ctx.contexts[0].name, 'freehand:skills')
  const skillsText1 = ctx.contexts[0].text({ session: session1 })
  assert.match(skillsText1, /alpha: Alpha helper \("\/skills\/alpha\/SKILL\.md"\)/)
  assert.doesNotMatch(skillsText1, /hidden|nopath/)
  assert.equal(snapshotCalls, 1)

  // Session switched into FreeHand without agent/created discovers lazily on assemble and caches result
  const session2 = createFakeSession()
  const assembly = { contexts: [{ name: 'freehand:skills', text: '', interpolate: false }] }
  await ctx.dispatch('system-prompt/assemble', assembly, { agent: { session: session2 }, session: session2, signal }, async () => assembly)
  assert.match(assembly.contexts[0].text, /alpha: Alpha helper \("\/skills\/alpha\/SKILL\.md"\)/)
  assert.match(ctx.contexts[0].text({ session: session2 }), /alpha: Alpha helper/)
  assert.equal(snapshotCalls, 2)

  // Subsequent assemble reuses cached skill catalog without re-scanning
  await ctx.dispatch('system-prompt/assemble', assembly, { agent: { session: session2 }, session: session2, signal }, async () => assembly)
  assert.equal(snapshotCalls, 2)
})

test('workspace plugin handles skill discovery failure gracefully', async () => {
  const ctx = createMockContext({
    workingDirectory: {
      async ensure() {
        throw new Error('cwd unavailable')
      },
    },
    skills: {
      async snapshot() {
        return { skills: [] }
      },
    },
  })
  workspacePlugin.apply(ctx)

  const session = createFakeSession()
  await ctx.emit('agent/created', {
    agent: { session },
    signal: new AbortController().signal,
  })
  assert.equal(ctx.warnings.length, 1)
  assert.equal(ctx.contexts.length, 1)
  assert.equal(ctx.contexts[0].text({ session }), '')
})

test('checkpoint plugin replaces older turns without shadowing mid-session system/developer messages and reports malformed payloads', async () => {
  const ctx = createMockContext()
  checkpointPlugin.apply(ctx)

  const longOutput = 'x'.repeat(500)
  const session = createFakeSession([
    { type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } },
    { type: 'turn/start', data: {} },
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Turn 1' }] } },
    { type: 'developer/message', data: { message: { role: 'developer', content: [{ type: 'text', text: 'dev update' }] } } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: {} }] } } },
    { type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: longOutput }] } } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Turn 1 done' }] } } },
    { type: 'turn/start', data: {} },
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Turn 2' }] } },
    { type: 'step/start', data: {} },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'bash', arguments: {} }] } } },
  ])
  const agent = { session }
  const signal = new AbortController().signal

  // Malformed JSON inside checkpoint heredoc gives explicit block feedback
  const badJsonDecision = await ctx.dispatch(
    'tools/post-execute',
    {
      name: 'bash',
      agent,
      token: 'tok-bad',
      callId: 'c2',
      signal,
      arguments: { command: "cat <<'DSH_CONTEXT_CHECKPOINT'\n{bad json\nDSH_CONTEXT_CHECKPOINT" },
    },
    { isError: false, value: { exitCode: 0 } },
    async () => ({ kind: 'accept' }),
  )
  assert.equal(badJsonDecision.kind, 'block')
  assert.match(badJsonDecision.feedback[0].text, /Invalid JSON/i)

  // Both keepRecentTurns and keepRecentSteps gives explicit block feedback
  const bothKeysDecision = await ctx.dispatch(
    'tools/post-execute',
    {
      name: 'bash',
      agent,
      token: 'tok-both',
      callId: 'c2',
      signal,
      arguments: {
        command: [
          "cat <<'DSH_CONTEXT_CHECKPOINT'",
          JSON.stringify({ keepRecentTurns: 0, keepRecentSteps: 1, summary: 'Invalid' }),
          'DSH_CONTEXT_CHECKPOINT',
        ].join('\n'),
      },
    },
    { isError: false, value: { exitCode: 0 } },
    async () => ({ kind: 'accept' }),
  )
  assert.equal(bothKeysDecision.kind, 'block')
  assert.match(bothKeysDecision.feedback[0].text, /exactly one/i)

  const command = [
    "cat <<'DSH_CONTEXT_CHECKPOINT'",
    JSON.stringify({ keepRecentTurns: 0, summary: 'Turn 1 completed.' }),
    'DSH_CONTEXT_CHECKPOINT',
  ].join('\n')

  const exec = { name: 'bash', agent, token: 'tok-1', callId: 'c2', signal, arguments: { command } }
  const postDecision = await ctx.dispatch(
    'tools/post-execute',
    exec,
    { isError: false, value: { exitCode: 0 } },
    async () => ({ kind: 'accept', additionalContexts: [] }),
  )
  assert.equal(postDecision.kind, 'accept')
  assert.match(postDecision.content[0].text, /replacing 3 messages/)

  // Duplicate checkpoint in same step is blocked
  const dupDecision = await ctx.dispatch(
    'tools/post-execute',
    { ...exec, token: 'tok-2', callId: 'c3' },
    { isError: false, value: { exitCode: 0 } },
    async () => ({ kind: 'accept' }),
  )
  assert.equal(dupDecision.kind, 'block')

  await ctx.emit('tools/result', exec, { isError: false })
  session.push({
    type: 'tool/result',
    data: { message: { role: 'tool', toolCallId: 'c2', isError: false, content: postDecision.content } },
  })
  await ctx.dispatch('agent/pre-step', { agent, signal }, async () => ({ kind: 'enter', messages: [] }))

  assert.equal(session.appended.length, 1)
  // Developer message at seq 3 stays intact; only seqs 4..6 are replaced
  assert.deepEqual(session.appended[0].meta.surfaceOp, { op: 'replace', startSeq: 4, endSeq: 6 })
  assert.ok(session.surface.nodes.includes(3))
})

test('checkpoint plugin rolls up prior checkpoints across earlier steps while keeping human steering as a hard boundary', async () => {
  const ctx = createMockContext()
  checkpointPlugin.apply(ctx)

  const longOutput = 'y'.repeat(500)
  const session = createFakeSession([
    { type: 'turn/start', data: {} },
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Start task' }] } },
    { type: 'step/start', data: {} },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 's1', name: 'bash', arguments: {} }] } } },
    { type: 'tool/result', data: { message: { role: 'tool', toolCallId: 's1', content: [{ type: 'text', text: longOutput }] } } },
    { type: 'user/message', data: { role: 'user', source: { kind: 'freehand/checkpoint', form: 'notice', summary: 'Assistant shortened earlier context' }, content: [{ type: 'text', text: 'Earlier summary' }] } },
    { type: 'step/start', data: {} },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 's2', name: 'bash', arguments: {} }] } } },
    { type: 'tool/result', data: { message: { role: 'tool', toolCallId: 's2', content: [{ type: 'text', text: longOutput }] } } },
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Steering note' }] } },
    { type: 'step/start', data: {} },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 's3', name: 'bash', arguments: {} }] } } },
  ])
  const agent = { session }
  const signal = new AbortController().signal

  const command = [
    "cat <<'DSH_CONTEXT_CHECKPOINT'",
    JSON.stringify({ keepRecentSteps: 0, summary: 'Steps 1-2 inspected workspace.' }),
    'DSH_CONTEXT_CHECKPOINT',
  ].join('\n')

  const exec = { name: 'bash', agent, token: 'tok-s', callId: 's3', signal, arguments: { command } }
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
    data: { message: { role: 'tool', toolCallId: 's3', isError: false, content: postDecision.content } },
  })
  await ctx.dispatch('agent/pre-step', { agent, signal }, async () => ({ kind: 'enter', messages: [] }))

  assert.equal(session.appended.length, 1)
  // Seqs 3..8 (step 1 + prior checkpoint + step 2) roll up together; steering message at seq 9 remains intact
  assert.deepEqual(session.appended[0].meta.surfaceOp, { op: 'replace', startSeq: 3, endSeq: 8 })
  assert.ok(session.surface.nodes.includes(9))
})

test('image plugin validates magic bytes, normalizes MIME type, supports double quotes, and rejects non-images', async () => {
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

  // Valid PNG
  const okPng = await ctx.dispatch(
    'tools/post-execute',
    baseExec,
    { isError: false, value: { kind: 'foreground', exitCode: 0, stdout: { truncated: false, text: SAMPLE_PNG_BASE64 + '\n' } } },
    async () => ({ kind: 'accept', additionalContexts: [] }),
  )
  assert.equal(okPng.kind, 'accept')
  assert.equal(admitted[0][0].mediaType, 'image/png')

  // Valid JPEG bytes declared as image/png with double quotes -> auto-corrects mediaType to image/jpeg
  const correctedJpeg = await ctx.dispatch(
    'tools/post-execute',
    { ...baseExec, arguments: { command: 'base64 < "photo.png" # DSH_VIEW_IMAGE image/png' } },
    { isError: false, value: { kind: 'foreground', exitCode: 0, stdout: { truncated: false, text: SAMPLE_JPEG_BASE64 } } },
    async () => ({ kind: 'accept', additionalContexts: [] }),
  )
  assert.equal(correctedJpeg.kind, 'accept')
  assert.equal(admitted[1][0].mediaType, 'image/jpeg')

  // Valid WebP
  const okWebp = await ctx.dispatch(
    'tools/post-execute',
    { ...baseExec, arguments: { command: "base64 < 'pic.webp' # DSH_VIEW_IMAGE image/webp" } },
    { isError: false, value: { kind: 'foreground', exitCode: 0, stdout: { truncated: false, text: SAMPLE_WEBP_BASE64 } } },
    async () => ({ kind: 'accept', additionalContexts: [] }),
  )
  assert.equal(okWebp.kind, 'accept')
  assert.equal(admitted[2][0].mediaType, 'image/webp')

  // Plain text / HTML disguised as PNG is blocked before admission
  const fakeImage = await ctx.dispatch(
    'tools/post-execute',
    baseExec,
    { isError: false, value: { kind: 'foreground', exitCode: 0, stdout: { truncated: false, text: Buffer.from('<html>404</html>').toString('base64') } } },
    async () => ({ kind: 'accept' }),
  )
  assert.equal(fakeImage.kind, 'block')
  assert.match(fakeImage.feedback[0].text, /not a valid PNG, JPEG, WebP, or GIF/i)
  assert.equal(admitted.length, 3)

  // Truncated output is blocked
  const truncated = await ctx.dispatch(
    'tools/post-execute',
    baseExec,
    { isError: false, value: { kind: 'foreground', exitCode: 0, stdout: { truncated: true, text: SAMPLE_PNG_BASE64 } } },
    async () => ({ kind: 'accept' }),
  )
  assert.equal(truncated.kind, 'block')
  assert.match(truncated.feedback[0].text, /exceeded/i)

  // Normal bash command passes through
  const passthrough = await ctx.dispatch(
    'tools/post-execute',
    { ...baseExec, arguments: { command: 'echo hello' } },
    { isError: false, value: { kind: 'foreground', exitCode: 0, stdout: { truncated: false, text: 'hello' } } },
    async () => ({ kind: 'accept', sentinel: true }),
  )
  assert.equal(passthrough.sentinel, true)
})

test('overflow plugin retries up to maxRetries including partial surface progress and resets on idle or assistant progress', async () => {
  let compactCalls = 0
  const session = createFakeSession()
  const ctx = createMockContext({
    compaction: {
      async compactIfNeeded(agent, reason) {
        compactCalls++
        assert.equal(reason, 'context-overflow')
        agent.session.surface.replaceGeneration++
        if (compactCalls === 2) throw new Error('summary API rejected after pruning')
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

  // Second attempt throws AFTER surface pruning advanced replaceGeneration -> still retries!
  const second = await ctx.dispatch(
    'agent/request-error',
    { agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal },
    async () => ({ kind: 'fail' }),
  )
  assert.deepEqual(second, { kind: 'retry' })
  assert.equal(ctx.warnings.length, 1)

  // Third attempt hits default maxRetries=2 -> falls through
  const third = await ctx.dispatch(
    'agent/request-error',
    { agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal },
    async () => ({ kind: 'fail' }),
  )
  assert.deepEqual(third, { kind: 'fail' })
  assert.equal(compactCalls, 2)

  // Reset on agent/status idle allows recovery again
  await ctx.emit('agent/status', { agent, status: 'idle' })
  const fourth = await ctx.dispatch(
    'agent/request-error',
    { agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal },
    async () => ({ kind: 'fail' }),
  )
  assert.deepEqual(fourth, { kind: 'retry' })
  assert.equal(compactCalls, 3)
})
