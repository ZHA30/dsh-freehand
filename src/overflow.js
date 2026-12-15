export const name = 'freehand-overflow'
export const inject = ['compaction']

export function apply(ctx) {
  const attempted = new WeakMap()
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start' || event.type === 'assistant/message') attempted.delete(session)
  })
  ctx.on('agent/request-error', async ({ agent, failure, signal }, next) => {
    if (failure.code !== 'CONTEXT_WINDOW_EXCEEDED' || signal.aborted) return next()

    const { session } = agent
    if (attempted.has(session)) return next()
    attempted.set(session, true)
    const generation = session.surface.replaceGeneration

    try {
      await ctx.compaction.compactIfNeeded(agent, 'context-overflow', signal)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      ctx.logger.warn('FreeHand overflow compaction failed: %s', message)
    }

    if (!signal.aborted && session.surface.replaceGeneration > generation) return { kind: 'retry' }
    return next()
  })
}
