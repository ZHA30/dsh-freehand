import { randomUUID } from 'node:crypto'
import { isBashCall } from './bash-call.js'

export const name = 'freehand-checkpoint'
export const inject = { systemPrompt: { required: true }, tokenMeter: { required: false } }

const delimiter = 'DSH_CONTEXT_CHECKPOINT'
const opening = `cat <<'${delimiter}'\n`
const closing = `\n${delimiter}`
const maxSummaryLength = 8000

function parseCheckpointCommand(exec) {
  const command = exec.arguments?.command
  if (!isBashCall(exec) || !exec.agent || exec.parent || typeof command !== 'string') return null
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

function selectLargestBalancedRun(candidates, measure) {
  let largest = []
  let largestSize = 0
  let run = []

  const consider = () => {
    if (run.some(event => event.type === 'assistant/message')) {
      const runSize = measureBalancedRange(run, measure)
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

// Replacement nodes occupy their shadowed range's original positions, not their append positions.
function originalPositions(events) {
  const first = []
  const last = []
  for (const event of events) {
    const { seq, surfaceOp } = event
    first[seq] = surfaceOp?.op === 'replace' ? first[surfaceOp.startSeq] : seq
    last[seq] = surfaceOp?.op === 'replace' ? last[surfaceOp.endSeq] : seq
  }
  return { first, last }
}

function olderTurns(events, nodes, keepRecentTurns, measure) {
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
  const { last } = originalPositions(events)
  for (const seq of nodes) {
    const event = events[seq]
    if (!event || last[seq] === undefined) return { range: [], size: 0 }
    if (last[seq] >= startOfRetainedTurns) break
    if (event.type === 'system/message' || event.type === 'developer/message') {
      candidates.push(null)
      continue
    }
    candidates.push(event)
  }
  return selectLargestBalancedRun(candidates, measure)
}

function isStepFoldableNotice(event) {
  if (event?.type !== 'user/message') return false
  const kind = event.data?.source?.kind
  return kind === 'freehand/checkpoint' || kind === 'freehand/meter'
}

function earlierSteps(events, nodes, keepRecentSteps, measure) {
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

  // Human prompts, steering, and workspace instructions stay hard boundaries.
  const { first, last } = originalPositions(events)
  const candidates = []
  for (const seq of nodes) {
    const event = events[seq]
    if (!event || first[seq] === undefined || last[seq] === undefined) return { range: [], size: 0 }
    if (first[seq] <= turnStart) continue
    if (last[seq] >= cutoff) break
    const isNotice = isStepFoldableNotice(event)
    if (event.type === 'assistant/message' || event.type === 'tool/result' || isNotice) {
      candidates.push(event)
    } else {
      candidates.push(null)
    }
  }
  return selectLargestBalancedRun(candidates, measure)
}

function measureBalancedRange(events, measure) {
  const calls = new Set()
  let size = 0
  for (const event of events) {
    const message = event.type === 'user/message' ? event.data : event.data.message
    if (!message) return 0
    size += measure(event, message)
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

function estimateEvent(meter, session, event) {
  const message = session.deriveEventMessage(event)
  return message === null ? 0 : meter.estimateMessage(message)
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
    const generation = session.surface.replaceGeneration
    const nodes = [...session.surface.nodes]
    const events = await session.readEvents()
    if (exec.signal.aborted || session.surface.replaceGeneration !== generation) return decision
    if (queued.has(session)) {
      return { kind: 'block', feedback: feedback('A context checkpoint is already queued. Submit at most one per step.') }
    }
    const meter = ctx.tokenMeter
    const measure = meter
      ? event => estimateEvent(meter, session, event)
      : (_, message) => JSON.stringify(message.content).length
    const { range, size: beforeSize } = request.keepRecentSteps === undefined
      ? olderTurns(events, nodes, request.keepRecentTurns, measure)
      : earlierSteps(events, nodes, request.keepRecentSteps, measure)
    const summary = {
      id: randomUUID(),
      role: 'user',
      source: { kind: 'freehand/checkpoint', form: 'notice', summary: 'Assistant shortened earlier context' },
      content: feedback('Earlier conversation summarized by the assistant:\n\n' + request.summary),
    }
    const afterSize = meter ? meter.estimateMessage(summary) : JSON.stringify(summary.content).length
    if (range.length === 0 || beforeSize <= afterSize) {
      return { kind: 'block', feedback: feedback('No eligible older history can be shortened by this checkpoint. Keep fewer completed turns or steps, or use a shorter summary.') }
    }
    queued.set(session, {
      token: exec.token,
      generation,
      queuedAtSeq: session.seq,
      range,
      summary,
      ready: false,
      callId: exec.callId,
    })
    return {
      kind: 'accept',
      content: feedback(`Context checkpoint queued for the next request (replacing ${range.length} messages, ${beforeSize} -> ${afterSize} ${meter ? 'estimated tokens' : 'chars'}).`),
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
    if (trigger === undefined || signal.aborted || session.surface.replaceGeneration !== checkpoint.generation) return decision

    const shadowedSeqs = checkpoint.range.map(event => event.seq)
    const start = shadowedSeqs[0]
    const end = shadowedSeqs.at(-1)
    const nodes = session.surface.nodes
    const index = nodes.indexOf(start)
    if (index < 0 || !shadowedSeqs.every((seq, offset) => nodes[index + offset] === seq)) return decision

    const replacement = ['user/message', checkpoint.summary, {
      surfaceOp: { op: 'replace', startSeq: start, endSeq: end },
      sourceEventSeqs: [...shadowedSeqs, trigger],
    }]
    const meter = ctx.tokenMeter
    if (meter) {
      const shadowedTokenCount = checkpoint.range.reduce((sum, event) => sum + estimateEvent(meter, session, event), 0)
      if (shadowedTokenCount <= meter.estimateMessage(checkpoint.summary)) return decision
      // The host's model-free shadow-price event must immediately precede its replacement.
      session.append([
        ['compaction/prune', { shadowedRange: { start, end }, shadowedSeqs, shadowedTokenCount }],
        replacement,
      ])
    } else {
      session.append(...replacement)
    }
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
    text: `When earlier conversation is no longer useful in full, you can shorten it yourself. If you choose to checkpoint before answering, make the checkpoint call first and wait for its result before writing the answer. Use one Bash call with exactly this form, replacing the JSON with your own compact summary of the facts and decisions still needed:

cat <<'${delimiter}'
{"keepRecentTurns":1,"summary":"Facts and decisions to carry forward"}
${delimiter}

Use keepRecentTurns to shorten completed turns, or replace it with keepRecentSteps to shorten an earlier contiguous block of assistant and tool messages in the active turn. The number is how many recent completed turns or steps to keep. Keep the summary concise. The active Bash step, user messages in the active turn, and the visible session history are retained.`,
  })
}
