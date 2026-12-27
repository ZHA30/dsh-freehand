// Execution-host registries may publish copies of Bash under a host-prefixed name.
export function isBashCall(exec) {
  for (let tool = exec.definition; tool; tool = tool.origin) {
    if (tool.name === 'bash') return true
  }
  return exec.definition === undefined && exec.name === 'bash'
}
