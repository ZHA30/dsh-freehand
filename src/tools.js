export const name = 'freehand-tool-filter'
export const inject = ['tools']

export function apply(ctx) {
  // Mask all inherited tools while keeping the preset's own bash tool visible
  // and preserving any exec-host-policy host registry.
  ctx.tools.restrict({ allow: [] })
  // Block any agent-local tools added in a child scope outside restrict().
  ctx.tools.guard(exec => (exec.name === 'bash' ? undefined : 'FreeHand only allows the bash tool.'))
}
