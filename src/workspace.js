import { randomUUID } from 'node:crypto'

export const name = 'freehand-workspace'
export const inject = {
  systemPrompt: { required: true },
  workingDirectory: { required: true },
  skills: { required: true },
  tokenMeter: { required: false },
}

const SKILL_GESTURE = /(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g

async function skillLookup(ctx, agent, signal) {
  const host = ctx.workingDirectory.host?.(agent.session)
  const policy = ctx.get?.('execHostPolicy')
  const canSwitch = policy?.canSwitchHosts(agent.session)
  return {
    cwd: host?.cwd ?? await ctx.workingDirectory.ensure(agent, signal),
    host: host?.id,
    hostIsOnlyMachine: host !== undefined && canSwitch === false,
    localAlias: canSwitch ? policy.localAlias : undefined,
    scope: agent,
    signal,
  }
}

function usableSkill(skill, lookup) {
  return !lookup.hostIsOnlyMachine || skill.resourceBase?.kind !== 'directory'
    || skill.resourceBase.host === lookup.host
}

function skillLocation(skill, lookup, path) {
  const host = lookup.localAlias && (skill.resourceBase?.host ?? lookup.localAlias)
  return host ? `${path} on execution host ${host}` : path
}

function skillCatalog(skills, lookup) {
  const rows = skills
    .filter(skill => skill.invocation.modelInvocable && skill.path && usableSkill(skill, lookup))
    .map(skill => {
      const skillName = String(skill.name ?? '').replace(/\s+/g, ' ').trim()
      const description = String(skill.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 500)
      return `- ${skillName}: ${description} (${skillLocation(skill, lookup, JSON.stringify(skill.path))})`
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

function renderInvokedSkill(skill, lookup) {
  const lines = [`<skill name="${skill.name}">`]
  if (skill.resourceBase?.kind === 'directory' && skill.resourceBase.path) {
    lines.push(`Base directory: ${skillLocation(skill, lookup, skill.resourceBase.path)}`)
  } else if (skill.path) {
    lines.push(`Skill file: ${skillLocation(skill, lookup, skill.path)}`)
  }
  lines.push('', String(skill.content ?? '').trim(), '</skill>')
  return lines.join('\n')
}

const HIGH_PRESSURE_RATIO = 0.5
const IN_TURN_DELTA_RATIO = 0.1
const HIGH_PRESSURE_DELTA_RATIO = 0.05
const DROP_DELTA_RATIO = 0.15
const FALLBACK_DELTA_TOKENS = 20_000

function readPressure(pressure) {
  const tokens = pressure?.pressureTokens
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return null
  const windowSize = pressure?.contextWindow
  const hasWindow = typeof windowSize === 'number' && Number.isFinite(windowSize) && windowSize > 0
  return {
    tokens,
    windowSize: hasWindow ? windowSize : null,
    ratio: hasWindow ? tokens / windowSize : null,
  }
}

function shouldEmitMeter(step, current, previous) {
  if (step === 1) return true
  if (current.ratio !== null) {
    if (!previous || previous.ratio === null) return current.ratio >= HIGH_PRESSURE_RATIO
    const delta = current.ratio - previous.ratio
    if (delta >= IN_TURN_DELTA_RATIO) return true
    if (current.ratio >= HIGH_PRESSURE_RATIO && delta >= HIGH_PRESSURE_DELTA_RATIO) return true
    if (previous.ratio - current.ratio >= DROP_DELTA_RATIO) return true
    return false
  }
  if (!previous) return current.tokens >= FALLBACK_DELTA_TOKENS
  return Math.abs(current.tokens - previous.tokens) >= FALLBACK_DELTA_TOKENS
}

function formatContextMeter(current) {
  const formattedTokens = Math.round(current.tokens).toLocaleString('en-US')
  if (current.windowSize !== null) {
    const pct = Math.round(current.ratio * 100)
    return `[Last request context: ${formattedTokens} / ${Math.round(current.windowSize).toLocaleString('en-US')} tokens (${pct}%)]`
  }
  return `[Last request context: ${formattedTokens} tokens]`
}

export function apply(ctx) {
  const lastMeter = new WeakMap()
  const catalogs = new WeakMap()
  const discoverSkills = async (agent, signal) => {
    try {
      const lookup = await skillLookup(ctx, agent, signal)
      const snapshot = await ctx.skills.snapshot(lookup)
      return skillCatalog(snapshot.skills, lookup)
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
    text: ({ session }) => session ? catalogs.get(session) ?? '' : '',
  })

  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    if (context.agent && context.session) {
      const text = await discoverSkills(context.agent, context.signal)
      catalogs.set(context.session, text)
      const existing = assembly.contexts.find(entry => entry.name === 'freehand:skills')
      if (existing) existing.text = text
    }
    return next()
  })

  // Support explicit `/<skill-name>` user gestures.
  ctx.on('agent/pre-step', async ({ agent, messages, turn, step, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal?.aborted || decision.messages.length === 0) return decision

    const injections = []
    const acceptedUserIds = new Set(decision.messages.filter(message => message.source.kind === 'user').map(message => message.id))
    const names = invokedSkillNames((messages ?? []).filter(message => acceptedUserIds.has(message.id)))
    if (names.length > 0 && typeof ctx.skills.get === 'function') {
      let lookup
      try {
        lookup = await skillLookup(ctx, agent, signal)
      } catch (error) {
        if (signal?.aborted) throw error
      }
      if (lookup !== undefined) {
        for (const skillName of names) {
          if (signal?.aborted) return decision
          let skill
          try {
            skill = await ctx.skills.get(skillName, lookup)
          } catch (error) {
            if (signal?.aborted) throw error
            const message = error instanceof Error ? error.message : String(error)
            ctx.logger.warn('Could not load invoked DSH skill "%s" for FreeHand: %s', skillName, message)
            continue
          }
          if (!skill || !skill.invocation.userInvocable || !usableSkill(skill, lookup)) continue
          injections.push({
            id: randomUUID(),
            role: 'user',
            source: { kind: 'skill-invocation', name: skill.name, form: 'instructions' },
            content: [{ type: 'text', text: renderInvokedSkill(skill, lookup) }],
          })
        }
      }
    }

    // A model-facing notice must not turn an empty proposed step into a request.
    const { session } = agent
    const previous = lastMeter.get(session)
    if (ctx.tokenMeter && !signal?.aborted && !(previous && previous.turn === turn && previous.step === step)
      && !decision.messages.some(message => message.source.kind === 'freehand/meter')) {
      let current
      try {
        current = readPressure(ctx.tokenMeter.contextPressure(session))
      } catch {
        // Pressure is optional; failure to read it must not affect the step.
      }
      if (current && shouldEmitMeter(step, current, previous)) {
        const text = formatContextMeter(current)
        injections.push({
          id: randomUUID(),
          role: 'user',
          source: { kind: 'freehand/meter', form: 'notice', summary: text },
          content: [{ type: 'text', text }],
        })
        lastMeter.set(session, { ...current, turn, step })
      }
    }
    if (injections.length === 0) return decision
    return { ...decision, messages: [...decision.messages, ...injections] }
  })
}
