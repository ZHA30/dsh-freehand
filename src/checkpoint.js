import { randomUUID } from 'node:crypto'

export const name = 'freehand-checkpoint'
export const inject = ['systemPrompt']

const delimiter = 'DSH_CONTEXT_CHECKPOINT'
const opening = `cat <<'${delimiter}'\n`
const closing = `\n${delimiter}`
const maxSummaryLength = 8000

function parseCheckpointCommand(exec) {
  const command = exec.arguments?.command
  if (exec.name !== 'bash' || !exec.agent || exec.parent || typeof command !== 'string') return null
  const trimmed = command.trim()
  if (!trimmed.startsWith(opening)) return null
  const body = trimmed.slice(opening.length)
  if (!body.endsWith(closing)) {
    return { error: `Malformed context checkpoint heredoc. End the command with ${delimiter} on its own line.` }
  }
  const payload = body.slice(0, -closing.length)
  if (payload.split('\n').includes(delimiter)) {
    return { error: `Malformed context checkpoint: payload cannot contain a ${delimiter} line.` }
  }

  let parsed
  try {
    parsed = JSON.parse(payload)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { error: `Invalid JSON in context checkpoint: ${message}` }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: 'Context checkpoint payload must be a JSON object.' }
  }

  const { keepRecentTurns, keepRecentSteps, summary } = parsed
  if ((keepRecentTurns === undefined) === (keepRecentSteps === undefined)) {
    return { error: 'Specify exactly one of keepRecentTurns or keepRecentSteps.' }
  }
  const keep = keepRecentTurns ?? keepRecentSteps
  if (!Number.isSafeInteger(keep) || keep < 0) {
    return { error: 'keepRecentTurns/keepRecentSteps must be a non-negative integer.' }
  }
  if (typeof summary !== 'string' || !summary.trim()) {
    return { error: 'Context checkpoint summary must be a non-empty string.' }
  }
  const normalizedSummary = summary.trim()
  if (normalizedSummary.length > maxSummaryLength) {
    return { error: `Context checkpoint summary exceeds the ${maxSummaryLength}-character limit.` }
  }
  return { request: { keepRecentTurns, keepRecentSteps, summary: normalizedSummary } }
}

function selectLargestBalancedRun(candidates) {
  let largest = []
  let largestSize = 0
  let run = []

  const consider = () => {
    if (run.some(event => event.type === 'assistant/message')) {
      const runSize = measureBalancedRange(run)
      if (runSize > largestSize) {
        largest = run
        largestSize = runSize
      }
    }
    run = []
  }

  for (const event of candidates) {
    if (event === null) {
      consider()
      continue
    }
    run.push(event)
  }
  consider()
  return { range: largest, size: largestSize }
}

async function olderTurns(session, keepRecentTurns) {
  const events = await session.readEvents()
  let startOfRetainedTurns
  let turns = 0
  for (let seq = events.length - 1; seq >= 0; seq--) {
    if (events[seq]?.type !== 'turn/start') continue
    // Retain the active turn plus the requested number of completed turns.
    if (turns++ === keepRecentTurns) {
      startOfRetainedTurns = seq
      break
    }
  }
  if (startOfRetainedTurns === undefined) return { range: [], size: 0 }

  // Never shadow system/message or developer/message nodes; split around them if present.
  const candidates = []
  for (const seq of session.surface.nodes) {
    const event = events[seq]
    if (!event) return { range: [], size: 0 }
    // Earlier checkpoint events can have a newer sequence than their visible position.
    if (seq >= startOfRetainedTurns && event.data?.source?.kind !== 'freehand/checkpoint') break
    if (event.type === 'system/message' || event.type === 'developer/message') {
      candidates.push(null)
      continue
    }
    candidates.push(event)
  }
  return selectLargestBalancedRun(candidates)
}

function isStepFoldableNotice(event) {
  if (event?.type !== 'user/message') return false
  const kind = event.data?.source?.kind
  return kind === 'freehand/checkpoint' || kind === 'freehand/meter'
}

async function earlierSteps(session, keepRecentSteps) {
  const events = await session.readEvents()
  let turnStart
  let cutoff
  let steps = 0
  for (let seq = events.length - 1; seq >= 0; seq--) {
    const event = events[seq]
    if (event?.type === 'turn/start') {
      turnStart = seq
      break
    }
    if (event?.type === 'step/start' && steps++ === keepRecentSteps) cutoff = seq
  }
  if (turnStart === undefined || cutoff === undefined) return { range: [], size: 0 }

  // Human prompts, steering, and workspace instructions stay hard boundaries; earlier checkpoints may roll up with steps.
  // Track visible position in surface.nodes so prior checkpoints (whose seq may be >= cutoff) still roll up.
  const candidates = []
  let inTurn = false
  for (const seq of session.surface.nodes) {
    const event = events[seq]
    if (!event) return { range: [], size: 0 }
    const isNotice = isStepFoldableNotice(event)
    if (!isNotice) {
      if (seq <= turnStart) continue
      if (seq >= cutoff) break
      inTurn = true
    } else if (!inTurn) {
      continue
    }
    if (event.type === 'assistant/message' || event.type === 'tool/result' || isNotice) {
      candidates.push(event)
    } else {
      candidates.push(null)
    }
  }
  return selectLargestBalancedRun(candidates)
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
    const parsed = parseCheckpointCommand(exec)
    if (!parsed || result.isError || result.value?.kind !== 'foreground' || result.value.exitCode !== 0) return next()
    const decision = await next()
    if (decision.kind !== 'accept' || decision.content !== undefined || decision.value !== undefined || exec.signal.aborted) {
      return decision
    }
    if (parsed.error) {
      return { kind: 'block', feedback: feedback(parsed.error) }
    }

    const { request } = parsed
    const { session } = exec.agent
    if (queued.has(session)) {
      return { kind: 'block', feedback: feedback('A context checkpoint is already queued. Submit at most one per step.') }
    }

    const { range, size: beforeSize } = request.keepRecentSteps === undefined
      ? await olderTurns(session, request.keepRecentTurns)
      : await earlierSteps(session, request.keepRecentSteps)
    const content = feedback('Earlier conversation summarized by the assistant:\n\n' + request.summary)
    const afterSize = JSON.stringify(content).length
    // Ignore an existing checkpoint on its own, so repeated attempts cannot rewrite only the summary.
    if (range.length === 0 || beforeSize <= afterSize) {
      return { kind: 'block', feedback: feedback('No eligible older history can be shortened by this checkpoint. Keep fewer completed turns or steps, or use a shorter summary.') }
    }
    queued.set(session, {
      token: exec.token,
      generation: session.surface.replaceGeneration,
      queuedAtSeq: typeof session.seq === 'number' ? session.seq : 0,
      range: range.map(event => event.seq),
      content,
      ready: false,
      callId: exec.callId,
    })
    return {
      kind: 'accept',
      content: feedback(`Context checkpoint queued for the next request (replacing ${range.length} messages, ${beforeSize} -> ${afterSize} chars).`),
      additionalContexts: decision.additionalContexts,
    }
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

    const events = await session.readEvents(checkpoint.queuedAtSeq)
    let trigger
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]
      if (event?.type === 'step/start' || event?.type === 'turn/start') break
      if (event?.type === 'tool/result' && event.data.message.toolCallId === checkpoint.callId) {
        if (!event.data.message.isError) trigger = event.seq
        break
      }
    }
    if (trigger === undefined) return decision

    const sourceEventSeqs = checkpoint.range.includes(trigger)
      ? checkpoint.range
      : [...checkpoint.range, trigger]
    session.append('user/message', {
      id: randomUUID(),
      role: 'user',
      source: { kind: 'freehand/checkpoint', form: 'notice', summary: 'Assistant shortened earlier context' },
      content: checkpoint.content,
    }, {
      surfaceOp: { op: 'replace', startSeq: checkpoint.range[0], endSeq: checkpoint.range.at(-1) },
      sourceEventSeqs,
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

Use keepRecentTurns to shorten completed turns, or replace it with keepRecentSteps to shorten an earlier contiguous block of assistant and tool messages in the active turn. The number is how many recent completed turns or steps to keep. Keep the summary concise. The active Bash step, user messages in the active turn, and the visible session history are retained.`,
  })
}
