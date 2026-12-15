import { randomUUID } from 'node:crypto'

export const name = 'freehand-workspace'
export const inject = ['systemPrompt', 'workingDirectory', 'tokenMeter', 'skills']

function skillCatalog(skills) {
  const rows = skills
    .filter(skill => skill.invocation.modelInvocable && skill.path)
    .map(skill => {
      const description = skill.description.replace(/\s+/g, ' ').trim().slice(0, 500)
      return `- ${skill.name}: ${description} (${JSON.stringify(skill.path)})`
    })
  return rows.length === 0 ? '' : ['Available DSH skills. When a task matches, read its instruction file with Bash.', ...rows].join('\n')
}

function updateMeter(meter, event) {
  if (event.type === 'user/message' && event.data.source?.kind === 'freehand/meter') {
    meter.reportedPressure = event.data.source.pressureLevel
  }
  if (event.type === 'step/start') meter.startedAt = event.time
  if (event.type === 'assistant/message' && event.data.usage) {
    meter.calls++
    const { inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0 } = event.data.usage
    meter.input += inputTokens + cacheReadTokens + cacheWriteTokens
    meter.output += outputTokens
    meter.cached += cacheReadTokens
  }
  if (event.type === 'step/end' && meter.startedAt !== undefined) {
    meter.elapsed = Math.max(0, event.time - meter.startedAt)
  }
}

export function apply(ctx) {
  const meters = new WeakMap()
  ctx.on('session/event', (session, event) => {
    const meter = meters.get(session)
    if (!meter) return
    updateMeter(meter, event)
  })
  ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
    const decision = await next()
    const meter = meters.get(agent.session)
    if (decision.kind === 'reject' || signal.aborted || !meter?.calls) return decision

    const { pressureTokens, contextWindow } = ctx.tokenMeter.contextPressure(agent.session)
    const ratio = contextWindow > 0 && pressureTokens !== undefined ? pressureTokens / contextWindow : 0
    const level = ratio >= 0.9 ? 2 : ratio >= 0.75 ? 1 : 0
    if (level < meter.reportedPressure) meter.reportedPressure = level

    const startsUserTurn = step === 1 && decision.messages.some(message => message.source.kind === 'user')
    if (!startsUserTurn && level <= meter.reportedPressure) return decision

    const fields = [
      meter.calls + ' model calls',
      meter.input + ' input tokens (' + meter.cached + ' cached)',
      meter.output + ' output tokens',
    ]
    if (pressureTokens !== undefined) fields.push('last context ' + pressureTokens + ' tokens')
    if (contextWindow > 0 && pressureTokens !== undefined) fields.push(Math.round(ratio * 100) + '% of window')
    if (meter.elapsed !== undefined) fields.push('last step ' + (meter.elapsed / 1000).toFixed(1) + ' s')
    return {
      ...decision,
      messages: [...decision.messages, {
        id: randomUUID(),
        role: 'user',
        source: { kind: 'freehand/meter', pressureLevel: level },
        content: [{ type: 'text', text: '[FreeHand meter: ' + fields.join(' · ') + ']' }],
      }],
    }
  })
  ctx.on('agent/created', async ({ agent, signal }) => {
    const meter = { calls: 0, input: 0, output: 0, cached: 0, reportedPressure: 0 }
    for (const event of agent.session.snapshotEvents()) updateMeter(meter, event)
    meters.set(agent.session, meter)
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
    agent.ctx.systemPrompt.context({
      name: 'freehand:skills',
      order: 3000,
      required: true,
      interpolate: false,
      text,
    })
  })
}
