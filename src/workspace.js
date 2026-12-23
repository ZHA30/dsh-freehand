import { randomUUID } from 'node:crypto'

export const name = 'freehand-workspace'
export const inject = {
  systemPrompt: { required: true },
  workingDirectory: { required: true },
  skills: { required: true },
  tokenMeter: { required: false },
}

const SKILL_GESTURE = /(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g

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

function invokedSkillNames(messages) {
  const names = []
  for (const message of messages ?? []) {
    if (message?.source?.kind !== 'user') continue
    for (const block of message.content ?? []) {
      if (block?.type !== 'text' || typeof block.text !== 'string') continue
      for (const match of block.text.matchAll(SKILL_GESTURE)) {
        const skillName = match[2]
        if (skillName && !names.includes(skillName)) names.push(skillName)
      }
    }
  }
  return names
}

function renderInvokedSkill(skill) {
  const lines = [`<skill name="${skill.name}">`]
  if (skill.resourceBase?.kind === 'directory' && skill.resourceBase.path) {
    lines.push(`Base directory: ${skill.resourceBase.path}`)
  } else if (skill.path) {
    lines.push(`Skill file: ${skill.path}`)
  }
  lines.push('', String(skill.content ?? '').trim(), '</skill>')
  return lines.join('\n')
}

function formatContextMeter(pressure) {
  const tokens = pressure?.pressureTokens
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return null
  const formattedTokens = Math.round(tokens).toLocaleString('en-US')
  const windowSize = pressure?.contextWindow
  if (typeof windowSize === 'number' && Number.isFinite(windowSize) && windowSize > 0) {
    const pct = Math.round((tokens / windowSize) * 100)
    return `[Context: ${formattedTokens} / ${Math.round(windowSize).toLocaleString('en-US')} tokens (${pct}%)]`
  }
  return `[Context: ${formattedTokens} tokens]`
}

export function apply(ctx) {
  const discoverSkills = async (agent, signal) => {
    try {
      const cwd = await ctx.workingDirectory.ensure(agent, signal)
      const snapshot = await ctx.skills.snapshot({ cwd, scope: agent, signal })
      return skillCatalog(snapshot.skills)
    } catch (error) {
      if (signal?.aborted) throw error
      const message = error instanceof Error ? error.message : String(error)
      ctx.logger.warn('Could not discover DSH skills for FreeHand: %s', message)
      return ''
    }
  }

  ctx.systemPrompt.context({
    name: 'freehand:skills',
    order: 3000,
    required: true,
    interpolate: false,
    text: '',
  })

  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    if (context.agent && context.session) {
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

  // Support explicit `/<skill-name>` user gestures and read-only native context metering.
  ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal?.aborted) return decision

    const injections = []
    const names = invokedSkillNames(messages)
    if (names.length > 0 && typeof ctx.skills.get === 'function') {
      let cwd
      try {
        cwd = await ctx.workingDirectory.ensure(agent, signal)
      } catch (error) {
        if (signal?.aborted) throw error
      }
      if (cwd !== undefined) {
        for (const skillName of names) {
          if (signal?.aborted) return decision
          let skill
          try {
            skill = await ctx.skills.get(skillName, { cwd, scope: agent, signal })
          } catch (error) {
            if (signal?.aborted) throw error
            const message = error instanceof Error ? error.message : String(error)
            ctx.logger.warn('Could not load invoked DSH skill "%s" for FreeHand: %s', skillName, message)
            continue
          }
          if (!skill || skill.invocation?.userInvocable === false) continue
          injections.push({
            id: randomUUID(),
            role: 'user',
            source: { kind: 'skill-invocation', name: skill.name, form: 'instructions' },
            content: [{ type: 'text', text: renderInvokedSkill(skill) }],
          })
        }
      }
    }

    const emptyFirstStep = step === 1 && decision.messages.length === 0 && injections.length === 0
    const hasMeter = decision.messages.some(m => m?.source?.kind === 'freehand/meter')
    if (!emptyFirstStep && !hasMeter && agent?.session && typeof ctx.tokenMeter?.contextPressure === 'function') {
      try {
        const meterText = formatContextMeter(ctx.tokenMeter.contextPressure(agent.session))
        if (meterText) {
          injections.push({
            id: randomUUID(),
            role: 'user',
            source: { kind: 'freehand/meter', form: 'notice', summary: meterText },
            content: [{ type: 'text', text: meterText }],
          })
        }
      } catch {
        // Gracefully omit the meter when pressure data is unavailable.
      }
    }

    if (injections.length === 0) return decision
    return { ...decision, messages: [...decision.messages, ...injections] }
  })
}
