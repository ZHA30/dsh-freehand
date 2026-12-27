import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

import * as lifecyclePlugin from '../src/lifecycle.js'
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
    async readEvents(fromSeq = 0, toSeqExclusive = events.length) {
      return events.slice(fromSeq, toSeqExclusive)
    },
    deriveEventMessage(event) {
      return event.type === 'user/message' ? event.data : event.data.message
    },
    append(type, data, meta) {
      if (Array.isArray(type)) return type.map(input => session.append(...input))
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
        } else {
          throw new Error('invalid test replacement range')
        }
      } else if (['user/message', 'assistant/message', 'tool/result'].includes(type)) {
        surface.nodes.push(seq)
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
  assert.ok(matches.length >= 6)
  assert.ok(matches.includes('lifecycle'))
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

test('tools plugin installs a bash-only preset root without overriding setHosts', () => {
  let installedRoot
  let uninclude
  const bashTool = { name: 'bash' }
  const ptcTool = { name: 'cua_run_code' }
  const readTool = { name: 'read' }
  const registrations = {
    get(name) {
      return [bashTool, ptcTool, readTool].find(tool => tool.name === name)
    },
    getAll() {
      return [bashTool, ptcTool, readTool]
    },
  }

  toolsPlugin.apply({
    tools: {
      setRoot(registry) {
        installedRoot = registry
        uninclude = registry.include(registrations)
      },
      setHosts() {
        throw new Error('setHosts must not be called so exec-host-policy stays intact')
      },
    },
  })

  assert.ok(installedRoot)
  assert.equal(installedRoot.get('bash'), bashTool)
  assert.equal(installedRoot.get('cua_run_code'), undefined)
  assert.equal(installedRoot.get('read'), undefined)
  assert.deepEqual(installedRoot.getAll(), [bashTool])
  assert.throws(() => installedRoot.register(), /preset tool root/i)

  uninclude()
  assert.equal(installedRoot.get('bash'), undefined)
  assert.deepEqual(installedRoot.getAll(), [])
})

test('lifecycle plugin resets default preset and migrates blank sessions on disable without touching started sessions or shutdown', async () => {
  const ACTIVE = 2
  const DISPOSED = 4
  let roster = [
    { id: 'standard' },
    { id: 'freehand' },
  ]
  const agentPresets = {
    defaultId: 'freehand',
    config: { default: 'standard' },
    ctx: { fiber: { state: ACTIVE } },
    async list() {
      return roster
    },
    composedPreset(agentCtx) {
      return agentCtx.preset
    },
    selected: [],
    async select(agent, presetId) {
      this.selected.push([agent.id, presetId])
      agent.ctx.preset = presetId
      return presetId
    },
  }
  const blankAgent = { id: 'blank-1', ctx: { preset: 'freehand' }, session: { blank: true } }
  const startedAgent = { id: 'started-1', ctx: { preset: 'freehand' }, session: { blank: false } }
  const agents = {
    list() {
      return [blankAgent, startedAgent]
    },
    turnBoundaryOf(session) {
      return session.blank
        ? { openTurnStartSeq: null, lastTurn: 0 }
        : { openTurnStartSeq: null, lastTurn: 2 }
    },
  }
  const mutations = []
  const settings = {
    async mutate(ns, ops) {
      mutations.push([ns, ops])
      agentPresets.defaultId = 'standard'
    },
  }
  const cleanups = []
  const root = {
    fiber: { state: ACTIVE },
    get(service) {
      if (service === 'agentPresets') return agentPresets
      if (service === 'agents') return agents
      if (service === 'settings') return settings
      return undefined
    },
    logger: { warn() {} },
  }
  // Cordis 4.2 (DSH 0.3.x) exposes root via Symbol.for('cordis.root') and throws on string `ctx.root`
  const cordis42Ctx = createMockContext({
    [Symbol.for('cordis.root')]: root,
    agentPresets,
    agents,
    get: root.get,
    effect(fn) {
      cleanups.push(fn())
    },
  })
  Object.defineProperty(cordis42Ctx, 'root', {
    get() {
      throw new Error('cannot get property "root" without inject')
    },
  })
  lifecyclePlugin.apply(cordis42Ctx)

  // Live disable: preset disappears while Host stays ACTIVE
  roster = [{ id: 'standard' }]
  for (const dispose of cleanups) dispose()
  await new Promise(resolveTimer => setTimeout(resolveTimer, 80))

  assert.deepEqual(mutations, [['agent-preset-registry', [{ op: 'unset', path: ['selectedDefault'] }]]])
  assert.deepEqual(agentPresets.selected, [['blank-1', 'standard']])
  assert.equal(startedAgent.ctx.preset, 'freehand')

  // Host shutdown: root fiber is no longer ACTIVE -> must NOT reset saved default
  agentPresets.defaultId = 'freehand'
  mutations.length = 0
  const shutdownCleanups = []
  const ctx2 = createMockContext({
    [Symbol.for('cordis.root')]: root,
    agentPresets,
    agents,
    get: root.get,
    effect(fn) {
      shutdownCleanups.push(fn())
    },
  })
  lifecyclePlugin.apply(ctx2)
  root.fiber.state = DISPOSED
  for (const dispose of shutdownCleanups) dispose()
  await new Promise(resolveTimer => setTimeout(resolveTimer, 80))

  assert.equal(mutations.length, 0)
  assert.equal(agentPresets.defaultId, 'freehand')
})

test('workspace plugin discovers model-invocable skills, refreshes on cwd change, and loads explicit /skill invocations', async () => {
  let cwd = '/tmp/workspace-a'
  let snapshotCalls = 0
  const ctx = createMockContext({
    workingDirectory: {
      async ensure() {
        return cwd
      },
    },
    skills: {
      async snapshot({ cwd: dir }) {
        snapshotCalls++
        return {
          skills: [
            { name: 'alpha', description: `Alpha in ${dir}`, path: `${dir}/alpha/SKILL.md`, invocation: { modelInvocable: true, userInvocable: true } },
            { name: 'hidden', description: 'User only', path: `${dir}/hidden/SKILL.md`, invocation: { modelInvocable: false, userInvocable: true } },
            { name: 'nopath', description: 'No path', path: '', invocation: { modelInvocable: true, userInvocable: true } },
          ],
        }
      },
      async get(skillName) {
        if (skillName === 'hidden') {
          return {
            name: 'hidden',
            path: '/skills/hidden/SKILL.md',
            resourceBase: { kind: 'directory', path: '/skills/hidden' },
            content: 'Follow hidden checklist.',
            invocation: { modelInvocable: false, userInvocable: true },
          }
        }
        return undefined
      },
    },
  })

  workspacePlugin.apply(ctx)
  const signal = new AbortController().signal

  const session = createFakeSession()
  const agent = { session }
  const assembly = { contexts: [{ name: 'freehand:skills', text: '', interpolate: false }] }
  const assemble = () => ctx.dispatch('system-prompt/assemble', assembly, { agent, session, signal }, async () => assembly)
  await assemble()
  assert.match(assembly.contexts[0].text, /Alpha in .*workspace-a/)
  assert.doesNotMatch(assembly.contexts[0].text, /hidden|nopath/)
  await assemble()
  assert.equal(snapshotCalls, 2)
  cwd = '/tmp/workspace-b'
  await assemble()
  assert.equal(snapshotCalls, 3)
  assert.match(assembly.contexts[0].text, /Alpha in .*workspace-b/)
  assert.equal(ctx.contexts[0].text({ session }), assembly.contexts[0].text)
  assert.equal(ctx.contexts[0].text({ session: createFakeSession() }), '')

  // Explicit /hidden in user prompt loads user-invocable skill (even when disable-model-invocation)
  const userMessages = [{
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Please run /hidden on /usr/bin/foo' }],
  }]
  const stepDecision = await ctx.dispatch(
    'agent/pre-step',
    { agent, messages: userMessages, signal },
    async () => ({ kind: 'enter', messages: userMessages }),
  )
  assert.equal(stepDecision.messages.length, 2)
  assert.deepEqual(stepDecision.messages[1].source, { kind: 'skill-invocation', name: 'hidden', form: 'instructions' })
  assert.match(stepDecision.messages[1].content[0].text, /Follow hidden checklist/)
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
  const assembly = { contexts: [] }
  await ctx.dispatch('system-prompt/assemble', assembly, {
    agent: { session }, session, signal: new AbortController().signal,
  }, async () => assembly)
  assert.equal(ctx.warnings.length, 1)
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
    { isError: false, value: { kind: 'foreground', exitCode: 0 } },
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
    { isError: false, value: { kind: 'foreground', exitCode: 0 } },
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
  const overridden = { kind: 'accept', content: [{ type: 'text', text: 'Host result' }] }
  assert.equal(await ctx.dispatch(
    'tools/post-execute', exec, { isError: false, value: { kind: 'foreground', exitCode: 0 } },
    async () => overridden,
  ), overridden)

  const postDecision = await ctx.dispatch(
    'tools/post-execute',
    exec,
    { isError: false, value: { kind: 'foreground', exitCode: 0 } },
    async () => ({ kind: 'accept', additionalContexts: [] }),
  )
  assert.equal(postDecision.kind, 'accept')
  assert.match(postDecision.content[0].text, /replacing 3 messages/)

  // Duplicate checkpoint in same step is blocked
  const dupDecision = await ctx.dispatch(
    'tools/post-execute',
    { ...exec, token: 'tok-2', callId: 'c3' },
    { isError: false, value: { kind: 'foreground', exitCode: 0 } },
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
    { isError: false, value: { kind: 'foreground', exitCode: 0 } },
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

test('checkpoint plugin earlierSteps rolls up prior in-turn checkpoint with seq >= cutoff while excluding earlier-turn checkpoints', async () => {
  const ctx = createMockContext()
  checkpointPlugin.apply(ctx)

  const longOutput = 'z'.repeat(500)
  const session = createFakeSession([
    { type: 'turn/start', data: {} }, // 0
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Turn 1' }] } }, // 1
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Turn 1 done' }] } } }, // 2
    { type: 'turn/start', data: {} }, // 3 (turnStart)
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Turn 2' }] } }, // 4
    { type: 'step/start', data: {} }, // 5 (step 1)
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 's1', name: 'bash', arguments: {} }] } } }, // 6
    { type: 'tool/result', data: { message: { role: 'tool', toolCallId: 's1', content: [{ type: 'text', text: longOutput }] } } }, // 7
    { type: 'step/start', data: {} }, // 8 (step 2)
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 's2', name: 'bash', arguments: {} }] } } }, // 9
    { type: 'tool/result', data: { message: { role: 'tool', toolCallId: 's2', content: [{ type: 'text', text: longOutput }] } } }, // 10
    { type: 'step/start', data: {} }, // 11 (step 3 -> cutoff for keepRecentSteps: 1)
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 's3', name: 'bash', arguments: {} }] } } }, // 12
    { type: 'tool/result', data: { message: { role: 'tool', toolCallId: 's3', content: [{ type: 'text', text: 'recent' }] } } }, // 13
    { type: 'step/start', data: {} }, // 14 (active step)
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 's4', name: 'bash', arguments: {} }] } } }, // 15
  ])

  // Simulate an earlier-turn checkpoint (seq 16, placed at surface position of seqs 1..2)
  session.append('user/message', {
    id: 'ckpt-old-turn',
    role: 'user',
    source: { kind: 'freehand/checkpoint', form: 'notice', summary: 'Assistant shortened earlier context' },
    content: [{ type: 'text', text: 'Turn 1 summary' }],
  }, { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 }, sourceEventSeqs: [1, 2] })

  // Simulate a prior in-turn checkpoint (seq 17 >= cutoff 11, placed at surface position of seqs 6..7)
  session.append('user/message', {
    id: 'ckpt-step1',
    role: 'user',
    source: { kind: 'freehand/checkpoint', form: 'notice', summary: 'Assistant shortened earlier context' },
    content: [{ type: 'text', text: 'Step 1 summary' }],
  }, { surfaceOp: { op: 'replace', startSeq: 6, endSeq: 7 }, sourceEventSeqs: [6, 7] })

  const agent = { session }
  const signal = new AbortController().signal
  const command = [
    "cat <<'DSH_CONTEXT_CHECKPOINT'",
    JSON.stringify({ keepRecentSteps: 1, summary: 'Steps 1-2 summarized.' }),
    'DSH_CONTEXT_CHECKPOINT',
  ].join('\n')

  const exec = { name: 'bash', agent, token: 'tok-rollup', callId: 's4', signal, arguments: { command } }
  const postDecision = await ctx.dispatch(
    'tools/post-execute',
    exec,
    { isError: false, value: { kind: 'foreground', exitCode: 0 } },
    async () => ({ kind: 'accept' }),
  )
  assert.equal(postDecision.kind, 'accept')

  await ctx.emit('tools/result', exec, { isError: false })
  session.push({
    type: 'tool/result',
    data: { message: { role: 'tool', toolCallId: 's4', isError: false, content: postDecision.content } },
  })
  await ctx.dispatch('agent/pre-step', { agent, signal }, async () => ({ kind: 'enter', messages: [] }))

  const latest = session.appended.at(-1)
  // Rolls up seq 17 (prior in-turn checkpoint) + seqs 9..10 (step 2); keeps seq 16 (earlier-turn checkpoint) and seqs 12..13 (step 3)
  assert.deepEqual(latest.meta.surfaceOp, { op: 'replace', startSeq: 17, endSeq: 10 })
  assert.ok(session.surface.nodes.includes(16))
  assert.ok(session.surface.nodes.includes(12))
  assert.ok(session.surface.nodes.includes(13))
})

test('checkpoint plugin enforces summary length, size reduction, stale generation drop, and error/turn-end cleanup', async () => {
  const ctx = createMockContext()
  checkpointPlugin.apply(ctx)

  const session = createFakeSession([
    { type: 'turn/start', data: {} },
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Hi' }] } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Short' }] } } },
    { type: 'turn/start', data: {} },
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Next' }] } },
    { type: 'step/start', data: {} },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'e1', name: 'bash', arguments: {} }] } } },
  ])
  const agent = { session }
  const signal = new AbortController().signal

  const makeCmd = payload => ["cat <<'DSH_CONTEXT_CHECKPOINT'", JSON.stringify(payload), 'DSH_CONTEXT_CHECKPOINT'].join('\n')

  // Summary > 8000 chars is blocked
  const tooLong = await ctx.dispatch(
    'tools/post-execute',
    { name: 'bash', agent, token: 't-long', callId: 'e1', signal, arguments: { command: makeCmd({ keepRecentTurns: 0, summary: 'a'.repeat(8001) }) } },
    { isError: false, value: { kind: 'foreground', exitCode: 0 } },
    async () => ({ kind: 'accept' }),
  )
  assert.equal(tooLong.kind, 'block')
  assert.match(tooLong.feedback[0].text, /8000/)

  // beforeSize <= afterSize is blocked
  const notShorter = await ctx.dispatch(
    'tools/post-execute',
    { name: 'bash', agent, token: 't-short', callId: 'e1', signal, arguments: { command: makeCmd({ keepRecentTurns: 0, summary: 'Much longer than Hi + Short' }) } },
    { isError: false, value: { kind: 'foreground', exitCode: 0 } },
    async () => ({ kind: 'accept' }),
  )
  assert.equal(notShorter.kind, 'block')
  assert.match(notShorter.feedback[0].text, /shortened/i)

  // Add a big turn so checkpoint can queue, then verify error cleanup and stale replaceGeneration drop
  const bigSession = createFakeSession([
    { type: 'turn/start', data: {} },
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'x'.repeat(500) }] } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(500) }] } } },
    { type: 'turn/start', data: {} },
    { type: 'step/start', data: {} },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'e2', name: 'bash', arguments: {} }] } } },
  ])
  const bigAgent = { session: bigSession }
  const exec1 = { name: 'bash', agent: bigAgent, token: 't-err', callId: 'e2', signal, arguments: { command: makeCmd({ keepRecentTurns: 0, summary: 'Done.' }) } }
  const q1 = await ctx.dispatch('tools/post-execute', exec1, { isError: false, value: { kind: 'foreground', exitCode: 0 } }, async () => ({ kind: 'accept' }))
  assert.equal(q1.kind, 'accept')
  // tools/result with isError clears queued checkpoint
  await ctx.emit('tools/result', exec1, { isError: true })

  // Queue again, then turn/end clears it
  const exec2 = { ...exec1, token: 't-end' }
  const q2 = await ctx.dispatch('tools/post-execute', exec2, { isError: false, value: { kind: 'foreground', exitCode: 0 } }, async () => ({ kind: 'accept' }))
  assert.equal(q2.kind, 'accept')
  await ctx.emit('session/event', bigSession, { type: 'turn/end' })

  // Queue again, bump replaceGeneration before pre-step -> dropped without appending
  const exec3 = { ...exec1, token: 't-stale' }
  const q3 = await ctx.dispatch('tools/post-execute', exec3, { isError: false, value: { kind: 'foreground', exitCode: 0 } }, async () => ({ kind: 'accept' }))
  assert.equal(q3.kind, 'accept')
  await ctx.emit('tools/result', exec3, { isError: false })
  bigSession.push({ type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'e2', isError: false, content: q3.content } } })
  bigSession.surface.replaceGeneration++
  await ctx.dispatch('agent/pre-step', { agent: bigAgent, signal }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(bigSession.appended.length, 0)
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

  // Truncated output without spillPath is blocked
  const truncated = await ctx.dispatch(
    'tools/post-execute',
    baseExec,
    { isError: false, value: { kind: 'foreground', exitCode: 0, stdout: { truncated: true, text: SAMPLE_PNG_BASE64 } } },
    async () => ({ kind: 'accept' }),
  )
  assert.equal(truncated.kind, 'block')
  assert.match(truncated.feedback[0].text, /truncated.*no full output file/i)

  // Truncated output WITH spillPath reads full base64 from disk and admits the image
  const spillDir = mkdtempSync(join(tmpdir(), 'dsh-freehand-img-'))
  try {
    const spillPath = join(spillDir, 'stdout.txt')
    writeFileSync(spillPath, SAMPLE_PNG_BASE64 + '\n')
    const fromSpill = await ctx.dispatch(
      'tools/post-execute',
      baseExec,
      { isError: false, value: { kind: 'foreground', exitCode: 0, stdout: { truncated: true, text: 'aGVs', spillPath } } },
      async () => ({ kind: 'accept', additionalContexts: [] }),
    )
    assert.equal(fromSpill.kind, 'accept')
    assert.equal(admitted[3][0].mediaType, 'image/png')
    assert.equal(admitted[3][0].data, SAMPLE_PNG_BASE64)

    ctx.attachments.imageLimits = { maxImageBytes: 8 }
    writeFileSync(spillPath, SAMPLE_PNG_BASE64.repeat(100))
    for (const stdout of [
      { truncated: false, text: SAMPLE_PNG_BASE64 },
      { truncated: true, text: '', spillPath },
    ]) {
      const oversized = await ctx.dispatch(
        'tools/post-execute', baseExec,
        { isError: false, value: { kind: 'foreground', exitCode: 0, stdout } },
        async () => ({ kind: 'accept' }),
      )
      assert.equal(oversized.kind, 'block')
      assert.match(oversized.feedback[0].text, /too large/)
    }
    assert.equal(admitted.length, 4)
  } finally {
    rmSync(spillDir, { recursive: true, force: true })
  }

  // Normal bash command passes through
  const passthrough = await ctx.dispatch(
    'tools/post-execute',
    { ...baseExec, arguments: { command: 'echo hello' } },
    { isError: false, value: { kind: 'foreground', exitCode: 0, stdout: { truncated: false, text: 'hello' } } },
    async () => ({ kind: 'accept', sentinel: true }),
  )
  assert.equal(passthrough.sentinel, true)
})

test('overflow plugin retries once by default after durable progress and resets on idle', async () => {
  let compactCalls = 0
  const session = createFakeSession()
  const ctx = createMockContext({
    compaction: {
      async compactIfNeeded(agent, reason) {
        compactCalls++
        assert.equal(reason, 'context-overflow')
        agent.session.surface.replaceGeneration++
        if (compactCalls === 1) throw new Error('summary API rejected after pruning')
      },
    },
  })
  overflowPlugin.apply(ctx)

  const agent = { session }
  const signal = new AbortController().signal

  // Successful finishes must pass through without retrying.
  const okFinish = await ctx.dispatch(
    'agent/request-finish',
    { agent, reason: { kind: 'stop' }, signal },
    async () => undefined,
  )
  assert.equal(okFinish, undefined)
  assert.equal(compactCalls, 0)

  const first = await ctx.dispatch(
    'agent/request-finish',
    { agent, reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } }, signal },
    async () => ({ kind: 'fail' }),
  )
  assert.deepEqual(first, { kind: 'retry' })

  // A terminal provider rejection after compaction leaves recovery to the host.
  const second = await ctx.dispatch(
    'agent/request-finish',
    { agent, reason: { kind: 'error', failure: { code: 'INVALID_REQUEST' } }, signal },
    async () => ({ kind: 'fail' }),
  )
  assert.deepEqual(second, { kind: 'fail' })
  assert.equal(ctx.warnings.length, 1)

  // Another overflow before a successful reply also falls through.
  const third = await ctx.dispatch(
    'agent/request-finish',
    { agent, reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } }, signal },
    async () => ({ kind: 'fail' }),
  )
  assert.deepEqual(third, { kind: 'fail' })
  assert.equal(compactCalls, 1)

  // Reset on agent/status idle allows recovery again
  await ctx.emit('agent/status', { agent, status: 'idle' })
  const fourth = await ctx.dispatch(
    'agent/request-finish',
    { agent, reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } }, signal },
    async () => ({ kind: 'fail' }),
  )
  assert.deepEqual(fourth, { kind: 'retry' })
  assert.equal(compactCalls, 2)
})

test('calibrated preset omits progress-updates, keeps minimalist prompts, and aligns pruner thresholds', () => {
  const patchText = readFileSync(resolve(rootDir, 'cordis.patch.yml'), 'utf8')
  assert.doesNotMatch(patchText, /dsh-progress-updates/)
  assert.doesNotMatch(patchText, /apply_patch|dedicated file-edit/)
  assert.match(patchText, /minSummaryTokens:\s*2048/)
  assert.match(patchText, /thresholdChars:\s*40000/)
  assert.match(patchText, /headChars:\s*20000/)
  assert.match(patchText, /tailChars:\s*10000/)

  const ctx = createMockContext()
  checkpointPlugin.apply(ctx)
  const prompt = ctx.contexts.find(c => c.name === 'freehand:checkpoint')
  assert.ok(prompt)
  assert.doesNotMatch(prompt.text, /goal, progress, key decisions\/findings/)
})

test('workspace meter records only admitted requests and never duplicates a retry', async () => {
  let pressure = { pressureTokens: 32000, contextWindow: 128000 }
  const ctx = createMockContext({ tokenMeter: { contextPressure: () => pressure } })
  workspacePlugin.apply(ctx)
  const session = createFakeSession()
  const agent = { session }
  const signal = new AbortController().signal
  const config = { provider: 'mock', model: 'mock' }
  const run = (turn, step) => ctx.dispatch('agent/request', { agent, turn, step, signal }, async () => config)

  for (const step of [1, 2]) {
    const decision = { kind: 'enter', messages: [] }
    assert.equal(await ctx.dispatch('agent/pre-step', { agent, messages: [], step, signal }, async () => decision), decision)
  }
  assert.equal(session.appended.length, 0)
  assert.equal(await run(1, 1), config)
  assert.equal(session.appended[0].data.content[0].text, '[Last request context: 32,000 / 128,000 tokens (25%)]')
  pressure = { pressureTokens: 90000, contextWindow: 128000 }
  await run(1, 1)
  assert.equal(session.appended.length, 1)
  pressure = { pressureTokens: 4500 }
  await run(1, 2)
  assert.equal(session.appended[1].data.content[0].text, '[Last request context: 4,500 tokens]')
  pressure = {}
  await run(2, 1)
  assert.equal(session.appended.length, 2)
  pressure = { pressureTokens: 100000 }
  await assert.rejects(ctx.dispatch('agent/request', { agent, turn: 3, step: 1, signal }, async () => { throw Error('rejected') }), /rejected/)
  assert.equal(session.appended.length, 2)
})

test('workspace plugin declares tokenMeter optional and ignores filesystem paths in SKILL_GESTURE', async () => {
  assert.deepEqual(workspacePlugin.inject.tokenMeter, { required: false })

  const lookedUp = []
  const ctx = createMockContext({
    workingDirectory: { async ensure() { return '/tmp/ws' } },
    skills: {
      async snapshot() { return { skills: [] } },
      async get(name) {
        lookedUp.push(name)
        return undefined
      },
    },
  })
  workspacePlugin.apply(ctx)

  const session = createFakeSession()
  const agent = { session }
  const signal = new AbortController().signal
  const userMessages = [{
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Check /tmp/foo, /usr/local/bin, /tmp/, foo/bar, and https://example.com/baz' }],
  }]
  const decision = await ctx.dispatch(
    'agent/pre-step',
    { agent, messages: userMessages, step: 1, signal },
    async () => ({ kind: 'enter', messages: userMessages }),
  )
  assert.deepEqual(lookedUp, [])
  assert.equal(decision.messages.length, 1)
})

test('image plugin supports ergonomic base64 flags/paths, empty stdout, and admitPromptContent errors', async () => {
  let failAdmit = false
  const admitted = []
  const ctx = createMockContext({
    attachments: {
      async admitPromptContent(items) {
        if (failAdmit) throw new Error('decode failed')
        admitted.push(items)
        return [{ type: 'image', mediaType: items[0].mediaType, data: items[0].data, admitted: true }]
      },
    },
  })
  imagePlugin.apply(ctx)

  const signal = new AbortController().signal
  const okStdout = { truncated: false, text: SAMPLE_PNG_BASE64 }
  for (const command of [
    "base64 -w 0 < 'shot.png' # DSH_VIEW_IMAGE image/png",
    'base64 -w0 < shot.png # DSH_VIEW_IMAGE image/png',
    "base64 -i 'shot.png' # DSH_VIEW_IMAGE image/png",
    'base64 shot.png # DSH_VIEW_IMAGE image/png',
  ]) {
    const res = await ctx.dispatch(
      'tools/post-execute',
      { name: 'bash', agent: {}, signal, arguments: { command } },
      { isError: false, value: { kind: 'foreground', exitCode: 0, stdout: okStdout } },
      async () => ({ kind: 'accept', additionalContexts: [] }),
    )
    assert.equal(res.kind, 'accept', `expected accept for: ${command}`)
  }
  assert.equal(admitted.length, 4)

  // Empty / missing stdout
  for (const stdout of [{ truncated: false, text: '   \n' }, undefined]) {
    const emptyRes = await ctx.dispatch(
      'tools/post-execute',
      { name: 'bash', agent: {}, signal, arguments: { command: "base64 < 'shot.png' # DSH_VIEW_IMAGE image/png" } },
      { isError: false, value: { kind: 'foreground', exitCode: 0, stdout } },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(emptyRes.kind, 'block')
    assert.match(emptyRes.feedback[0].text, /no image data/i)
  }

  // admitPromptContent error returns block feedback
  failAdmit = true
  const admitErr = await ctx.dispatch(
    'tools/post-execute',
    { name: 'bash', agent: {}, signal, arguments: { command: "base64 < 'shot.png' # DSH_VIEW_IMAGE image/png" } },
    { isError: false, value: { kind: 'foreground', exitCode: 0, stdout: okStdout } },
    async () => ({ kind: 'accept' }),
  )
  assert.equal(admitErr.kind, 'block')
  assert.match(admitErr.feedback[0].text, /decode failed/)
})

test('checkpoint plugin folds freehand/meter notices in earlierSteps and uses bounded readEvents on pre-step', async () => {
  const ctx = createMockContext()
  checkpointPlugin.apply(ctx)

  const longOutput = 'm'.repeat(500)
  const session = createFakeSession([
    { type: 'turn/start', data: {} },
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Work' }] } },
    { type: 'step/start', data: {} },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'm1', name: 'bash', arguments: {} }] } } },
    { type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'm1', content: [{ type: 'text', text: longOutput }] } } },
    { type: 'user/message', data: { role: 'user', source: { kind: 'freehand/meter', form: 'notice', summary: '[Context: 5,000 tokens]' }, content: [{ type: 'text', text: '[Context: 5,000 tokens]' }] } },
    { type: 'step/start', data: {} },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'm2', name: 'bash', arguments: {} }] } } },
    { type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'm2', content: [{ type: 'text', text: longOutput }] } } },
    { type: 'step/start', data: {} },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'm3', name: 'bash', arguments: {} }] } } },
  ])

  const readOffsets = []
  const origReadEvents = session.readEvents.bind(session)
  session.readEvents = async (fromSeq, toSeq) => {
    readOffsets.push(fromSeq)
    return origReadEvents(fromSeq, toSeq)
  }

  const agent = { session }
  const signal = new AbortController().signal
  const command = [
    "cat <<'DSH_CONTEXT_CHECKPOINT'",
    JSON.stringify({ keepRecentSteps: 0, summary: 'Steps 1-2 done.' }),
    'DSH_CONTEXT_CHECKPOINT',
  ].join('\n')

  const exec = { name: 'bash', agent, token: 'tok-m', callId: 'm3', signal, arguments: { command } }
  const postDecision = await ctx.dispatch(
    'tools/post-execute',
    exec,
    { isError: false, value: { kind: 'foreground', exitCode: 0 } },
    async () => ({ kind: 'accept' }),
  )
  assert.equal(postDecision.kind, 'accept')

  await ctx.emit('tools/result', exec, { isError: false })
  session.push({
    type: 'tool/result',
    data: { message: { role: 'tool', toolCallId: 'm3', isError: false, content: postDecision.content } },
  })
  await ctx.dispatch('agent/pre-step', { agent, signal }, async () => ({ kind: 'enter', messages: [] }))

  assert.equal(session.appended.length, 1)
  // Seqs 3..8 (step 1 + freehand/meter + step 2) fold together into one checkpoint
  assert.deepEqual(session.appended[0].meta.surfaceOp, { op: 'replace', startSeq: 3, endSeq: 8 })
  // pre-step readEvents used bounded offset > 0
  assert.ok(readOffsets.at(-1) > 0)
})

test('lifecycle plugin falls back to next healthy preset when standard is missing or broken', async () => {
  const ACTIVE = 2
  const roster = [
    { id: 'standard', broken: 'missing plugin' },
    { id: 'minimal' },
  ]
  const agentPresets = {
    defaultId: 'freehand',
    config: { default: 'standard' },
    async list() { return roster },
    composedPreset(agentCtx) { return agentCtx.preset },
    selected: [],
    async select(agent, presetId) {
      this.selected.push([agent.id, presetId])
      agent.ctx.preset = presetId
      return presetId
    },
  }
  const blankAgent = { id: 'blank-2', ctx: { preset: 'freehand' }, session: { blank: true } }
  const agents = {
    list() { return [blankAgent] },
    turnBoundaryOf() { return { openTurnStartSeq: null, lastTurn: 0 } },
  }
  const updates = []
  const settings = {
    async update(ns, patch) {
      updates.push([ns, patch])
      agentPresets.defaultId = patch.selectedDefault
    },
  }
  const cleanups = []
  const root = {
    fiber: { state: ACTIVE },
    get(service) {
      if (service === 'agentPresets') return agentPresets
      if (service === 'agents') return agents
      if (service === 'settings') return settings
      return undefined
    },
    logger: { warn() {} },
  }
  const ctx = createMockContext({
    [Symbol.for('cordis.root')]: root,
    agentPresets,
    agents,
    get: root.get,
    effect(fn) { cleanups.push(fn()) },
  })
  lifecyclePlugin.apply(ctx)

  for (const dispose of cleanups) dispose()
  await new Promise(resolveTimer => setTimeout(resolveTimer, 80))

  assert.deepEqual(updates, [['agent-preset-registry', { selectedDefault: 'minimal' }]])
  assert.deepEqual(agentPresets.selected, [['blank-2', 'minimal']])
})

test('workspace meter throttles in-turn updates and emits on turn start, pressure jumps and drops', async () => {
  let pressure
  const ctx = createMockContext({ tokenMeter: { contextPressure: () => pressure } })
  workspacePlugin.apply(ctx)
  const session = createFakeSession()
  const agent = { session }
  const run = async (turn, step, tokens, expected) => {
    pressure = { pressureTokens: tokens, contextWindow: 100_000 }
    const before = session.appended.length
    await ctx.dispatch('agent/request', { agent, turn, step }, async () => ({}))
    assert.equal(session.appended.length - before, expected)
  }
  await run(1, 2, 2_500, 0)
  await run(2, 1, 3_000, 1)
  await run(2, 2, 8_000, 0)
  await run(2, 3, 14_000, 1)
  await run(2, 4, 52_000, 1)
  await run(2, 5, 55_000, 0)
  await run(2, 6, 58_000, 1)
  await run(2, 7, 20_000, 1)
})

test('checkpoint reuses the position of native-pruned results and records their shadow price', async () => {
  const ctx = createMockContext({ tokenMeter: { estimateMessage: message => message.content.length * 10 } })
  checkpointPlugin.apply(ctx)
  const userMessage = text => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const assistantCall = id => ({ role: 'assistant', content: [{ type: 'tool-call', id }] })
  const toolMessage = (id, text) => ({ role: 'tool', toolCallId: id, content: [{ type: 'text', text }] })
  const session = createFakeSession([
    { type: 'turn/start' },
    { type: 'user/message', data: userMessage('first turn') },
    { type: 'assistant/message', data: { message: assistantCall('old') } },
    { type: 'tool/result', data: { message: toolMessage('old', 'x'.repeat(1000)) } },
    { type: 'turn/start' },
    { type: 'user/message', data: userMessage('new turn') },
    { type: 'step/start' },
    { type: 'assistant/message', data: { message: assistantCall('checkpoint') } },
  ])
  const old = session.append('tool/result', { message: toolMessage('old', 'x'.repeat(500)) }, {
    surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 }, sourceEventSeqs: [3],
  })
  const agent = { session }
  const signal = new AbortController().signal
  const exec = {
    agent, signal, token: Symbol(), callId: 'checkpoint', name: 'remote_bash',
    definition: { name: 'remote_bash', origin: { name: 'bash' } },
    arguments: { command: `cat <<'DSH_CONTEXT_CHECKPOINT'\n{"keepRecentTurns":0,"summary":"Done"}\nDSH_CONTEXT_CHECKPOINT` },
  }
  const decision = await ctx.dispatch('tools/post-execute', exec, { value: { kind: 'foreground', exitCode: 0 } }, async () => ({ kind: 'accept' }))
  assert.match(decision.content[0].text, /checkpoint queued/)
  await ctx.emit('tools/result', exec, { isError: false })
  const result = session.push({ type: 'tool/result', data: { message: toolMessage('checkpoint', 'queued') } })
  await ctx.dispatch('agent/pre-step', { agent, signal }, async () => ({ kind: 'enter', messages: [] }))
  const [price, summary] = session.appended.slice(-2)
  assert.equal(price.type, 'compaction/prune')
  assert.deepEqual(price.data, { shadowedRange: { start: 1, end: old.seq }, shadowedSeqs: [1, 2, old.seq], shadowedTokenCount: 30 })
  assert.deepEqual(summary.meta.sourceEventSeqs, [1, 2, old.seq, result.seq])
  assert.deepEqual(session.surface.nodes, [summary.seq, 5, 7, result.seq])
})

test('image marker recognizes a host-prefixed Bash tool and refuses text-only models before admission', async () => {
  let modalities = ['text']
  let saves = 0
  const config = { provider: 'mock', model: 'current' }
  const ctx = createMockContext({
    llm: { async resolveModelInfo(provider, model) {
      assert.deepEqual({ provider, model }, config)
      return { inputModalities: modalities }
    } },
    attachments: { async admitPromptContent(content) { saves++; return content } },
  })
  imagePlugin.apply(ctx)
  const exec = {
    name: 'remote_bash', definition: { name: 'remote_bash', origin: { name: 'bash' } },
    agent: { session: { requestHeader: () => ({ config }) } }, signal: new AbortController().signal,
    arguments: { command: "base64 < 'chart.png' # DSH_VIEW_IMAGE image/png" },
  }
  const additionalContexts = [{ id: 'policy' }]
  const run = () => ctx.dispatch('tools/post-execute', exec, {
    value: { kind: 'foreground', exitCode: 0, stdout: { text: SAMPLE_PNG_BASE64 } },
  }, async () => ({ kind: 'accept', additionalContexts }))
  assert.match((await run()).feedback[0].text, /does not declare image input/)
  assert.equal(saves, 0)
  modalities = ['text', 'image']
  const accepted = await run()
  assert.equal(accepted.content[0].type, 'image')
  assert.equal(accepted.additionalContexts, additionalContexts)
  assert.equal(saves, 1)
})

test('workspace resolves catalog and explicit skills against the only selected execution host', async () => {
  const invocation = { modelInvocable: true, userInvocable: true }
  const local = { name: 'local', path: '/local/SKILL.md', resourceBase: { kind: 'directory', path: '/local' }, invocation }
  const remote = { name: 'remote', path: '/repo/SKILL.md', resourceBase: { kind: 'directory', path: '/repo', host: 'server' }, invocation }
  const assertLookup = ({ cwd, host, hostIsOnlyMachine }) => assert.deepEqual({ cwd, host, hostIsOnlyMachine }, { cwd: '/repo', host: 'server', hostIsOnlyMachine: true })
  const ctx = createMockContext({
    get: key => key === 'execHostPolicy' ? { canSwitchHosts: () => false } : undefined,
    workingDirectory: {
      host: () => ({ id: 'server', cwd: '/repo' }),
      ensure: () => assert.fail('the sole host provides the cwd'),
    },
    skills: {
      async snapshot(lookup) { assertLookup(lookup); return { skills: [local, remote] } },
      async get(name, lookup) { assertLookup(lookup); return [local, remote].find(skill => skill.name === name) },
    },
  })
  workspacePlugin.apply(ctx)
  const session = createFakeSession()
  const agent = { session }
  const context = { agent, session }
  const assembly = { contexts: [{ name: 'freehand:skills', text: '' }] }
  await ctx.dispatch('system-prompt/assemble', assembly, context, async () => assembly)
  assert.match(ctx.contexts[0].text(context), /remote:/)
  assert.doesNotMatch(ctx.contexts[0].text(context), /local:/)
  const messages = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '/local /remote' }] }]
  const result = await ctx.dispatch('agent/pre-step', { agent, messages }, async () => ({ kind: 'enter', messages }))
  assert.deepEqual(result.messages.slice(1).map(m => m.source.name), ['remote'])
})
