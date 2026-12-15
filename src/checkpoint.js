import { randomUUID } from 'node:crypto'

export const name = 'freehand-checkpoint'
export const inject = ['systemPrompt']

const delimiter = 'DSH_CONTEXT_CHECKPOINT'
const opening = `cat <<'${delimiter}'\n`
const closing = `\n${delimiter}`
const maxSummaryLength = 6000

function checkpointRequest(exec) {
  const command = exec.arguments?.command
  if (exec.name !== 'bash' || !exec.agent || exec.parent || typeof command !== 'string') return
  if (!command.startsWith(opening)) return
  const body = command.trimEnd().slice(opening.length)
  if (!body.endsWith(closing)) return
  const payload = body.slice(0, -closing.length)
  if (payload.split('\n').includes(delimiter)) return
  try {
    const { keepRecentTurns, keepRecentSteps, summary } = JSON.parse(payload)
    if ((keepRecentTurns === undefined) === (keepRecentSteps === undefined)) return
    const keep = keepRecentTurns ?? keepRecentSteps
    if (!Number.isSafeInteger(keep) || keep < 0) return
    if (typeof summary !== 'string' || !summary.trim() || summary.length > maxSummaryLength) return
    return { keepRecentTurns, keepRecentSteps, summary: summary.trim() }
  } catch {
    return
  }
}

function olderTurns(session, keepRecentTurns) {
  let startOfRetainedTurns
  let turns = 0
  for (let seq = session.seq - 1; seq >= 0; seq--) {
    if (session.eventAt(seq)?.type !== 'turn/start') continue
    // Retain the active turn plus the requested number of completed turns.
    if (turns++ === keepRecentTurns) {
      startOfRetainedTurns = seq
      break
    }
  }
  if (startOfRetainedTurns === undefined) return []

  const range = []
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (!event) return []
    if (event.type === 'system/message' && range.length === 0) continue
    // Earlier checkpoint events can have a newer sequence than their visible position.
    if (seq >= startOfRetainedTurns && event.data?.source?.kind !== 'freehand/checkpoint') break
    range.push(event)
  }
  return range
}

function earlierSteps(session, keepRecentSteps) {
  let turnStart
  let cutoff
  let steps = 0
  for (let seq = session.seq - 1; seq >= 0; seq--) {
    const event = session.eventAt(seq)
    if (event?.type === 'turn/start') {
      turnStart = seq
      break
    }
    if (event?.type === 'step/start' && steps++ === keepRecentSteps) cutoff = seq
  }
  if (turnStart === undefined || cutoff === undefined) return []

  let largest = []
  let size = 0
  let run = []
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (seq > turnStart && seq < cutoff
      && (event?.type === 'assistant/message' || event?.type === 'tool/result')) {
      run.push(event)
      continue
    }
    // A user message, including steering or workspace instructions, is a hard boundary.
    const runSize = measureBalancedRange(run)
    if (runSize > size) {
      largest = run
      size = runSize
    }
    run = []
  }
  return largest
}

function measureBalancedRange(events) {
  const calls = new Set()
  let size = 0
  for (const event of events) {
    const message = event.type === 'user/message' ? event.data : event.data.message
    if (!message) return 0
    size += JSON.stringify(message.content).length
    if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type === 'tool-call') {
          if (calls.has(block.id)) return 0
          calls.add(block.id)
        }
      }
    } else if (message.role === 'tool' && !calls.delete(message.toolCallId)) {
      return 0
    }
  }
  return calls.size === 0 ? size : 0
}

function feedback(text) {
  return [{ type: 'text', text }]
}

export function apply(ctx) {
  const queued = new WeakMap()

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const request = checkpointRequest(exec)
    if (!request || result.isError || result.value?.exitCode !== 0) return next()
    const { session } = exec.agent
    if (queued.has(session)) {
      return { kind: 'block', feedback: feedback('A context checkpoint is already queued. Submit at most one per step.') }
    }

    const range = request.keepRecentSteps === undefined
      ? olderTurns(session, request.keepRecentTurns)
      : earlierSteps(session, request.keepRecentSteps)
    const content = feedback('Earlier conversation summarized by the assistant:\n\n' + request.summary)
    // Ignore an existing checkpoint on its own, so repeated attempts cannot rewrite only the summary.
    if (!range.some(event => event.type === 'assistant/message')
      || measureBalancedRange(range) <= JSON.stringify(content).length) {
      return { kind: 'block', feedback: feedback('No eligible older history can be shortened by this checkpoint. Keep fewer completed turns or steps, or use a shorter summary.') }
    }
    const decision = await next()
    if (decision.kind !== 'accept' || exec.signal.aborted) return decision
    if (queued.has(session)) {
      return { kind: 'block', feedback: feedback('A context checkpoint is already queued. Submit at most one per step.') }
    }
    queued.set(session, {
      token: exec.token,
      generation: session.surface.replaceGeneration,
      range: range.map(event => event.seq),
      content,
      ready: false,
      callId: exec.callId,
    })
    return { kind: 'accept', content: feedback('Context checkpoint queued for the next request.'), additionalContexts: decision.additionalContexts }
  })

  ctx.on('tools/result', (exec, result) => {
    const session = exec.agent?.session
    const checkpoint = queued.get(session)
    if (!checkpoint || checkpoint.token !== exec.token) return
    if (result.isError || exec.signal.aborted) queued.delete(session)
    else checkpoint.ready = true
  })

  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    const { session } = agent
    const checkpoint = queued.get(session)
    if (!checkpoint?.ready || decision.kind === 'reject' || signal.aborted) return decision
    queued.delete(session)
    if (session.surface.replaceGeneration !== checkpoint.generation) return decision

    let trigger
    for (let seq = session.seq - 1; seq >= 0; seq--) {
      const event = session.eventAt(seq)
      if (event?.type === 'step/start' || event?.type === 'turn/start') break
      if (event?.type === 'tool/result' && event.data.message.toolCallId === checkpoint.callId) {
        if (!event.data.message.isError) trigger = event.seq
        break
      }
    }
    if (trigger === undefined) return decision

    session.append('user/message', {
      id: randomUUID(),
      role: 'user',
      source: { kind: 'freehand/checkpoint', form: 'notice', summary: 'Assistant shortened earlier context' },
      content: checkpoint.content,
    }, {
      surfaceOp: { op: 'replace', startSeq: checkpoint.range[0], endSeq: checkpoint.range.at(-1) },
      sourceEventSeqs: [...checkpoint.range, trigger],
    })
    return decision
  })

  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') queued.delete(session)
  })

  ctx.systemPrompt.context({
    name: 'freehand:checkpoint',
    order: 3050,
    required: true,
    interpolate: false,
    text: `When earlier conversation is no longer useful in full, you can shorten it yourself. Use one Bash call with exactly this form, replacing the JSON with your own compact summary of the facts and decisions still needed:

cat <<'${delimiter}'
{"keepRecentTurns":1,"summary":"Facts and decisions to carry forward"}
${delimiter}

Use keepRecentTurns to shorten completed turns, or replace it with keepRecentSteps to shorten an earlier contiguous block of assistant and tool messages in the active turn. The number is how many recent completed turns or steps to keep. The active Bash step, user messages in the active turn, and the visible session history are retained.`,
  })
}
