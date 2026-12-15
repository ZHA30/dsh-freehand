import { randomUUID } from 'node:crypto'

export const name = 'freehand-workspace'
export const inject = ['systemPrompt', 'workingDirectory', 'tokenMeter', 'skills']

const MAX_SUMMARY_CHARS = 120

function boundSummary(text) {
  return text.length <= MAX_SUMMARY_CHARS ? text : text.slice(0, MAX_SUMMARY_CHARS - 1) + '…'
}

function skillCatalog(skills) {
  const rows = skills
    .filter(skill => skill.invocation.modelInvocable && skill.path)
    .map(skill => {
      const skillName = String(skill.name ?? '').replace(/\s+/g, ' ').trim()
      const description = String(skill.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 500)
      return `- ${skillName}: ${description} (${JSON.stringify(skill.path)})`
    })
  return rows.length === 0
    ? ''
    : ['Available DSH skills. When a task matches, read its instruction file with Bash.', ...rows].join('\n')
}

function updateMeter(meter, event, replaceGeneration) {
  if (event.type === 'user/message' && event.data.source?.kind === 'freehand/meter') {
    meter.reportedPressure = event.data.source.pressureLevel ?? 0
    if (typeof event.data.source.replaceGeneration === 'number') {
      meter.reportedReplaceGen = Math.max(meter.reportedReplaceGen, event.data.source.replaceGeneration)
    }
  }
  if (event.type === 'turn/start') {
    meter.turns = typeof event.data?.turn === 'number' ? event.data.turn : meter.turns + 1
    if (meter.sessionStartedAt === undefined && typeof event.time === 'number') {
      meter.sessionStartedAt = event.time
    }
  }
  if (event.type === 'step/start') {
    meter.startedAt = event.time
    if (meter.sessionStartedAt === undefined && typeof event.time === 'number') {
      meter.sessionStartedAt = event.time
    }
  }
  if (event.type === 'assistant/message' && event.data.usage) {
    meter.calls++
    const { inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0 } = event.data.usage
    meter.input += inputTokens + cacheReadTokens + cacheWriteTokens
    meter.output += outputTokens
    meter.cached += cacheReadTokens
    meter.lastUsageReplaceGen = replaceGeneration
  }
  if (event.type === 'step/end' && meter.startedAt !== undefined && typeof event.time === 'number') {
    meter.elapsed = Math.max(0, event.time - meter.startedAt)
    meter.lastEventAt = event.time
  }
}

function readContextOccupancy(tokenMeter, session, meter) {
  const { pressureTokens, contextWindow } = tokenMeter.contextPressure(session)
  const replaceGen = session.surface?.replaceGeneration ?? 0
  let tokens = pressureTokens
  let estimated = false

  if (replaceGen > meter.lastUsageReplaceGen && typeof tokenMeter.measure === 'function') {
    try {
      const measurement = tokenMeter.measure(session)
      if (typeof measurement?.totalTokens === 'number' && Number.isFinite(measurement.totalTokens)) {
        tokens = measurement.totalTokens
        estimated = true
      }
    } catch {
      // Fall back to provider-reported pressure when replay measurement is unavailable.
    }
  }

  return { tokens, contextWindow, estimated, replaceGen }
}

export function apply(ctx) {
  const meters = new WeakMap()
  const skillTexts = new WeakMap()
  const discovered = new WeakSet()

  const ensureMeter = (session) => {
    let meter = meters.get(session)
    if (meter) return meter
    meter = {
      turns: 0,
      calls: 0,
      input: 0,
      output: 0,
      cached: 0,
      reportedPressure: 0,
      reportedReplaceGen: session.surface?.replaceGeneration ?? 0,
      lastUsageReplaceGen: 0,
      sessionStartedAt: undefined,
      startedAt: undefined,
      lastEventAt: undefined,
      elapsed: undefined,
    }
    let replayReplaceGen = 0
    for (const event of session.snapshotEvents()) {
      if (event.surfaceOp && event.surfaceOp !== 'append') replayReplaceGen++
      updateMeter(meter, event, replayReplaceGen)
    }
    meter.reportedReplaceGen = Math.max(meter.reportedReplaceGen, meter.lastUsageReplaceGen)
    meters.set(session, meter)
    return meter
  }

  const discoverSkills = async (agent, signal) => {
    const session = agent?.session
    if (!session) return ''
    if (discovered.has(session)) return skillTexts.get(session) ?? ''
    const text = await (async () => {
      const cwd = await ctx.workingDirectory.ensure(agent, signal)
      const snapshot = await ctx.skills.snapshot({ cwd, scope: agent, signal })
      return skillCatalog(snapshot.skills)
    })().catch(error => {
      if (signal?.aborted) throw error
      const message = error instanceof Error ? error.message : String(error)
      ctx.logger.warn('Could not discover DSH skills for FreeHand: %s', message)
      return ''
    })
    discovered.add(session)
    skillTexts.set(session, text)
    return text
  }

  ctx.systemPrompt.context({
    name: 'freehand:skills',
    order: 3000,
    required: true,
    interpolate: false,
    text: ({ session }) => (session ? skillTexts.get(session) ?? '' : ''),
  })

  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    if (context.agent && context.session && !discovered.has(context.session)) {
      const text = await discoverSkills(context.agent, context.signal)
      const existing = assembly.contexts.find(entry => entry.name === 'freehand:skills')
      if (existing) {
        existing.text = text
      } else {
        assembly.contexts.push({ name: 'freehand:skills', text, interpolate: false })
      }
    }
    return next()
  })

  ctx.on('session/event', (session, event) => {
    const meter = meters.get(session)
    if (!meter) return
    updateMeter(meter, event, session.surface?.replaceGeneration ?? 0)
  })

  ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
    const decision = await next()
    const meter = ensureMeter(agent.session)
    // Preserve empty first-step entries so a cancelled/empty wake never triggers a model call.
    if (decision.kind === 'reject' || signal.aborted || !meter.calls) return decision
    if (step === 1 && decision.messages.length === 0) return decision

    const { tokens, contextWindow, estimated, replaceGen } = readContextOccupancy(
      ctx.tokenMeter,
      agent.session,
      meter,
    )
    const ratio = contextWindow > 0 && tokens !== undefined ? tokens / contextWindow : 0
    const level = ratio >= 0.9 ? 2 : ratio >= 0.75 ? 1 : 0
    if (level < meter.reportedPressure) meter.reportedPressure = level

    const startsUserTurn = step === 1 && decision.messages.some(message => message.source.kind === 'user')
    const surfaceChanged = replaceGen > meter.reportedReplaceGen
    if (!startsUserTurn && !surfaceChanged && level <= meter.reportedPressure) return decision

    const fields = []
    if (meter.turns > 0) fields.push(`turn ${meter.turns}`)
    fields.push(
      `${meter.calls} model calls`,
      `${meter.input} input tokens (${meter.cached} cached)`,
      `${meter.output} output tokens`,
    )
    if (tokens !== undefined) {
      const prefix = estimated ? 'context ~' : 'context '
      const windowPart = contextWindow > 0 ? ` / ${contextWindow} (${Math.round(ratio * 100)}%)` : ''
      fields.push(`${prefix}${tokens}${windowPart} tokens`)
    }
    if (meter.elapsed !== undefined) {
      fields.push(`last step ${(meter.elapsed / 1000).toFixed(1)} s`)
    }
    if (meter.sessionStartedAt !== undefined && meter.lastEventAt !== undefined && meter.lastEventAt >= meter.sessionStartedAt) {
      const elapsedMin = (meter.lastEventAt - meter.sessionStartedAt) / 60000
      if (elapsedMin >= 0.1) fields.push(`${elapsedMin.toFixed(1)} min elapsed`)
    }

    const pctText = contextWindow > 0 && tokens !== undefined ? `${Math.round(ratio * 100)}% of window` : `${meter.calls} calls`
    const summary = boundSummary(
      surfaceChanged
        ? `FreeHand meter (after context edit): ${pctText}`
        : `FreeHand meter: ${meter.calls} calls · ${pctText}`,
    )

    return {
      ...decision,
      messages: [...decision.messages, {
        id: randomUUID(),
        role: 'user',
        source: {
          kind: 'freehand/meter',
          form: 'notice',
          summary,
          pressureLevel: level,
          replaceGeneration: replaceGen,
        },
        content: [{ type: 'text', text: `[FreeHand meter: ${fields.join(' · ')}]` }],
      }],
    }
  })

  ctx.on('agent/created', async ({ agent, signal }) => {
    ensureMeter(agent.session)
    await discoverSkills(agent, signal)
  })
}
