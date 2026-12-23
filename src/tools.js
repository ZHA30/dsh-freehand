export const name = 'freehand-tool-filter'
export const inject = ['tools']

export function apply(ctx) {
  let registrations
  // Install a Bash-only root for the FreeHand preset scope:
  // overrides any unscoped PTC/CUA root (e.g. cua_run_code) while staying
  // below unscoped execution-host registries (e.g. exec-host-policy).
  ctx.tools.setRoot({
    include(registry) {
      registrations = registry
      return () => { registrations = undefined }
    },
    register() {
      throw new Error('FreeHand resolves Bash through the preset tool root')
    },
    get(name, scope) {
      return name === 'bash' ? registrations?.get(name, scope) : undefined
    },
    getAll(scope) {
      return registrations?.getAll(scope).filter(tool => tool.name === 'bash') ?? []
    },
  })
}
