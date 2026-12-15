export const name = 'freehand-lifecycle'
export const inject = ['agentPresets', 'agents']

const PRESET_ID = 'freehand'
const BUNDLE_NAME = 'dsh-freehand'
const PRESET_ENTRY_ID = 'preset-freehand'
const SETTINGS_NS = 'agent-preset-registry'
const CORDIS_ROOT = Symbol.for('cordis.root')

function resolveRootContext(ctx) {
  const bySymbol = ctx[CORDIS_ROOT]
  if (bySymbol) return bySymbol
  try {
    if (ctx.root) return ctx.root
  } catch {
    // Cordis 4.2+ (DSH 0.3.x) replaced string `ctx.root` with `ctx[Symbol.for('cordis.root')]`.
  }
  return ctx
}

function pickFallbackPreset(roster, configuredDefault) {
  const healthy = roster.filter(preset => preset.id !== PRESET_ID && preset.broken === undefined)
  if (healthy.length === 0) return undefined
  if (configuredDefault && configuredDefault !== PRESET_ID) {
    const match = healthy.find(preset => preset.id === configuredDefault)
    if (match) return match.id
  }
  const standard = healthy.find(preset => preset.id === 'standard')
  return standard ? standard.id : healthy[0].id
}

function isBlankSession(agents, agent) {
  const boundary = agents.turnBoundaryOf?.(agent.session)
  if (!boundary) return false
  return boundary.openTurnStartSeq === null && boundary.lastTurn === 0
}

export function apply(ctx) {
  const root = resolveRootContext(ctx)
  const rootActiveState = root.fiber?.state
  let inFlight = null

  const getHostService = (key) => (typeof root.get === 'function' ? root.get(key) : undefined)

  const isHostAlive = () => {
    if (rootActiveState !== undefined && root.fiber?.state !== rootActiveState) return false
    return getHostService('agentPresets') !== undefined
  }

  const isDisabledInProfile = async () => {
    const pluginManager = getHostService('pluginManager')
    if (!pluginManager) return false
    try {
      if (typeof pluginManager.listBundles === 'function') {
        const bundles = await pluginManager.listBundles()
        const bundle = bundles.find(item => item.name === BUNDLE_NAME)
        if (!bundle || bundle.enabled === false) return true
      }
      if (typeof pluginManager.listPlugins === 'function') {
        const plugins = await pluginManager.listPlugins()
        const presetRow = plugins.find(item => item.patchId === PRESET_ENTRY_ID || item.entryId === PRESET_ENTRY_ID)
        if (presetRow && presetRow.enabled === false) return true
      }
    } catch {
      return false
    }
    return false
  }

  const runRecovery = async (checkProfileConfig) => {
    if (!isHostAlive()) return
    const hmr = getHostService('hmr')
    if (typeof hmr?.runExclusive === 'function') {
      try {
        await hmr.runExclusive(async () => {})
      } catch {
        return
      }
    }
    const loader = getHostService('loader')
    if (typeof loader?.await === 'function') {
      try {
        await loader.await()
      } catch {
        return
      }
    }
    if (!isHostAlive()) return

    const agentPresets = getHostService('agentPresets')
    const agents = getHostService('agents')
    if (!agentPresets || !agents) return

    let roster
    try {
      roster = await agentPresets.list()
    } catch {
      return
    }
    if (!isHostAlive()) return

    const stillRegistered = roster.some(preset => preset.id === PRESET_ID)
    if (stillRegistered) {
      if (!checkProfileConfig || getHostService('hmr') !== undefined) return
      if (!(await isDisabledInProfile())) return
      if (!isHostAlive()) return
    }

    const configuredDefault = agentPresets.config?.default
    const fallback = pickFallbackPreset(roster, configuredDefault)
    if (!fallback) return

    if (agentPresets.defaultId === PRESET_ID) {
      const settings = getHostService('settings')
      if (settings) {
        try {
          if (configuredDefault === fallback && typeof settings.mutate === 'function') {
            await settings.mutate(SETTINGS_NS, [{ op: 'unset', path: ['selectedDefault'] }])
          } else if (typeof settings.update === 'function') {
            await settings.update(SETTINGS_NS, { selectedDefault: fallback })
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          root.logger?.warn?.('FreeHand default-preset fallback failed: %s', message)
        }
      }
    }

    if (stillRegistered || !isHostAlive()) return

    for (const agent of agents.list?.() ?? []) {
      if (agentPresets.composedPreset?.(agent.ctx) !== PRESET_ID) continue
      if (!isBlankSession(agents, agent)) continue
      try {
        await agentPresets.select(agent, fallback)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        root.logger?.warn?.('FreeHand blank-session fallback failed: %s', message)
      }
    }
  }

  const launchRecovery = (checkProfileConfig) => {
    if (inFlight) return
    inFlight = runRecovery(checkProfileConfig).finally(() => {
      inFlight = null
    })
  }

  const scheduleAfterReload = (checkProfileConfig) => {
    let triggered = false
    let stopListening = null
    let timer = null

    const fire = () => {
      if (triggered) return
      triggered = true
      if (timer) clearTimeout(timer)
      if (typeof stopListening === 'function') stopListening()
      setImmediate(() => launchRecovery(checkProfileConfig))
    }

    if (typeof root.once === 'function') {
      stopListening = root.once('plugin-manager/changed', fire)
    }
    timer = setTimeout(fire, 50)
    timer.unref?.()
  }

  ctx.on('plugin-manager/changed', () => {
    setImmediate(() => launchRecovery(true))
  })

  ctx.on('app-boot/config-reload', () => {
    setImmediate(() => launchRecovery(false))
  })

  ctx.effect?.(() => () => {
    scheduleAfterReload(false)
  })
}
