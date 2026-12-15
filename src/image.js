export const name = 'freehand-image'
export const inject = ['attachments', 'systemPrompt']

const commandPattern = /^base64 < '[^'\r\n]+' # DSH_VIEW_IMAGE (image\/(?:png|jpeg|webp|gif))$/

function block(text) {
  return { kind: 'block', feedback: [{ type: 'text', text }] }
}

export function apply(ctx) {
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const command = exec.arguments?.command
    if (exec.name !== 'bash' || !exec.agent || exec.parent || typeof command !== 'string' || result.isError) {
      return next()
    }
    const mediaType = commandPattern.exec(command.trimEnd())?.[1]
    if (!mediaType || result.value?.kind !== 'foreground' || result.value.exitCode !== 0) return next()

    if (result.value.stdout.truncated) {
      return block('The image exceeded the Bash output limit. Make a smaller copy and try again.')
    }
    const data = result.value.stdout.text.replace(/\s+/g, '')
    if (!data) return block('Bash returned no image data.')

    const decision = await next()
    if (decision.kind !== 'accept' || decision.content !== undefined || decision.value !== undefined || exec.signal.aborted) {
      return decision
    }
    try {
      const images = await ctx.attachments.admitPromptContent([{ type: 'image', mediaType, data }])
      return { kind: 'accept', content: images, additionalContexts: decision.additionalContexts }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return block('DSH could not attach the image. Check the image format and size. ' + message)
    }
  })

  ctx.systemPrompt.context({
    name: 'freehand:image',
    order: 3060,
    required: true,
    interpolate: false,
    text: "For a model that supports images, view a small local image with Bash using exactly: base64 < 'path/to/image.png' # DSH_VIEW_IMAGE image/png\nUse the actual media type (image/png, image/jpeg, image/webp, or image/gif). DSH returns the image as an attachment. If the command output is too large, use a thumbnail.",
  })
}
