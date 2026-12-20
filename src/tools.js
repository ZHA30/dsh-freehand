export const name = 'freehand-tool-filter'
export const inject = ['tools']

export function apply(ctx) {
  let source
  // Filter the selected root so agent-local tools are covered as well.
  ctx.tools.setHosts({
    include(registry) {
      source = registry
      return () => { source = undefined }
    },
    register() {
      throw new Error('FreeHand resolves Bash through the selected tool root')
    },
    get(name, scope) {
      return name === 'bash' ? source?.get(name, scope) : undefined
    },
    getAll(scope) {
      return source?.getAll(scope).filter(tool => tool.name === 'bash') ?? []
    },
  })
}
