export const name = 'freehand-tool-filter'
export const inject = ['tools']

export function apply(ctx) {
  const active = new Map()

  const restrict = (agent) => {
    if (!agent?.ctx?.tools || active.has(agent)) return
    const lift = agent.ctx.tools.restrict({ allow: ['bash'] })
    if (typeof lift === 'function') active.set(agent, lift)
  }

  const release = (agent) => {
    const lift = active.get(agent)
    if (!lift) return
    active.delete(agent)
    lift()
  }

  ctx.on('agent/created', ({ agent }) => {
    restrict(agent)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    active.delete(agent)
  })

  ctx.on('agent/pre-step', ({ agent }, next) => {
    restrict(agent)
    return next()
  })

  ctx.on('agent-preset/selected', (sessionId, presetId) => {
    const agent = ctx.get?.('agents')?.get?.(sessionId)
    if (!agent) return
    const composed = ctx.get?.('agentPresets')?.composedPreset?.(agent.ctx)
    if (composed === 'freehand' || (composed === undefined && presetId === 'freehand')) {
      restrict(agent)
    } else {
      release(agent)
    }
  })

  ctx.effect?.(() => () => {
    for (const lift of active.values()) lift()
    active.clear()
  })
}
