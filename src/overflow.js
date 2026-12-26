export const name = 'freehand-overflow'
export const inject = ['compaction']

const DEFAULT_MAX_RETRIES = 1

export function apply(ctx, config = {}) {
  const maxRetries = Number.isSafeInteger(config.maxRetries) && config.maxRetries >= 0
    ? config.maxRetries
    : DEFAULT_MAX_RETRIES
  const attempts = new WeakMap()

  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start' || event.type === 'assistant/message') attempts.delete(session)
  })
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') attempts.delete(agent.session)
  })
  ctx.on('agent/request-finish', async ({ agent, reason, signal }, next) => {
    if (reason?.kind !== 'error' && reason?.kind !== 'aborted') return next()
    if (reason.failure?.code !== 'CONTEXT_WINDOW_EXCEEDED' || signal?.aborted) return next()

    const { session } = agent
    const count = attempts.get(session) ?? 0
    if (count >= maxRetries) return next()
    attempts.set(session, count + 1)
    const generation = session.surface.replaceGeneration

    try {
      await ctx.compaction.compactIfNeeded(agent, 'context-overflow', signal)
    } catch (error) {
      if (signal.aborted) return next()
      const message = error instanceof Error ? error.message : String(error)
      ctx.logger.warn('FreeHand overflow compaction failed: %s', message)
    }

    if (!signal.aborted && session.surface.replaceGeneration > generation) return { kind: 'retry' }
    return next()
  })
}
