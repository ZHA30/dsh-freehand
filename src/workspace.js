export const name = 'freehand-workspace'
export const inject = ['systemPrompt', 'workingDirectory', 'skills']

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

export function apply(ctx) {
  const skillTexts = new WeakMap()
  const discovered = new WeakSet()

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

  ctx.on('agent/created', async ({ agent, signal }) => {
    await discoverSkills(agent, signal)
  })
}
