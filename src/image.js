import { createReadStream } from 'node:fs'
import { isBashCall } from './bash-call.js'

export const name = 'freehand-image'
export const inject = { attachments: { required: true }, systemPrompt: { required: true }, llm: { required: false } }

const imageArg = `(?:'[^'\\r\\n]+'|"[^"\\r\\n]+"|[^\\s'"#;&|<>\`$\\\\]+)`
const commandPattern = new RegExp(
  `^base64(?:\\s+-[wb]\\s*0)?(?:\\s*<\\s*|\\s+-i\\s+|\\s+)${imageArg}\\s+#\\s*DSH_VIEW_IMAGE\\s+(image/(?:png|jpeg|webp|gif))$`,
)
const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/
const DEFAULT_MAX_IMAGE_BYTES = 15 * 1024 * 1024

function detectImageMime(base64Data) {
  if (!base64Data || base64Data.length % 4 === 1 || !base64Pattern.test(base64Data)) return null
  const head = Buffer.from(base64Data.slice(0, 32), 'base64')
  if (head.length >= 8
    && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47
    && head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a) {
    return 'image/png'
  }
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return 'image/jpeg'
  }
  if (head.length >= 6) {
    const ascii6 = head.subarray(0, 6).toString('ascii')
    if (ascii6 === 'GIF87a' || ascii6 === 'GIF89a') return 'image/gif'
  }
  if (head.length >= 12
    && head.subarray(0, 4).toString('ascii') === 'RIFF'
    && head.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp'
  }
  return null
}

const tooLarge = 'The image is too large to attach. Resize or compress it and try again.'

async function readBase64Output(stdout, maxImageBytes, signal) {
  if (!stdout) return { ok: true, data: '' }
  const maxBase64Bytes = Math.ceil(maxImageBytes * 4 / 3) + Math.ceil(maxImageBytes / 40) + 1024
  if (!stdout.truncated) {
    if (stdout.text.length > maxBase64Bytes) return { ok: false, reason: tooLarge }
    return { ok: true, data: stdout.text.replace(/\s+/g, '') }
  }
  if (!stdout.spillPath) {
    return { ok: false, reason: 'Bash truncated the image and has no full output file. Resize the image on the execution host and try again.' }
  }
  try {
    let raw = ''
    // The inclusive end offset lets us detect oversize output without reading the rest.
    for await (const chunk of createReadStream(stdout.spillPath, { end: maxBase64Bytes, signal })) {
      raw += chunk.toString('latin1')
    }
    if (raw.length > maxBase64Bytes) return { ok: false, reason: tooLarge }
    return { ok: true, data: raw.replace(/\s+/g, '') }
  } catch (error) {
    signal.throwIfAborted()
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: `Could not read full image output from Bash spill file: ${message}` }
  }
}

export function apply(ctx) {
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const command = exec.arguments?.command
    if (!isBashCall(exec) || !exec.agent || exec.parent || typeof command !== 'string' || result.isError) {
      return next()
    }
    const declaredMediaType = commandPattern.exec(command.trim())?.[1]
    if (!declaredMediaType || result.value?.kind !== 'foreground' || result.value.exitCode !== 0) return next()

    const decision = await next()
    if (decision.kind !== 'accept' || decision.content !== undefined || decision.value !== undefined || exec.signal.aborted) {
      return decision
    }

    const block = text => ({ kind: 'block', feedback: [{ type: 'text', text }], additionalContexts: decision.additionalContexts })
    const routed = exec.agent.session?.requestHeader?.()?.config ?? exec.agent.options
    if (ctx.llm && routed?.provider && routed.model) {
      let model
      try {
        model = await ctx.llm.resolveModelInfo(routed.provider, routed.model, exec.signal)
      } catch (error) {
        exec.signal.throwIfAborted()
        const message = error instanceof Error ? error.message : String(error)
        return block('Could not verify current model image support: ' + message)
      }
      if (!model.inputModalities?.includes('image')) {
        return block('The current model does not declare image input. Switch to a model that supports images.')
      }
    }

    const limits = ctx.attachments.imageLimits
    const maxImageBytes = Math.min(limits?.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES, limits?.maxMessageImageBytes ?? Infinity)
    const output = await readBase64Output(result.value.stdout, maxImageBytes, exec.signal)
    if (!output.ok) return block(output.reason)

    const { data } = output
    if (!data) return block('Bash returned no image data.')

    const detectedMediaType = detectImageMime(data)
    if (!detectedMediaType) {
      return block('The file is not a valid PNG, JPEG, WebP, or GIF image.')
    }

    if (Buffer.byteLength(data, 'base64') > maxImageBytes) return block(tooLarge)
    exec.signal.throwIfAborted()
    try {
      const images = await ctx.attachments.admitPromptContent([{ type: 'image', mediaType: detectedMediaType, data }])
      return { kind: 'accept', content: images, additionalContexts: decision.additionalContexts }
    } catch (error) {
      exec.signal.throwIfAborted()
      const message = error instanceof Error ? error.message : String(error)
      return block('DSH could not attach the image. Check the image format and size. ' + message)
    }
  })

  ctx.systemPrompt.context({
    name: 'freehand:image',
    order: 3060,
    required: true,
    interpolate: false,
    text: "For a model that supports images, view a local image with Bash using: base64 < 'path/to/image.png' # DSH_VIEW_IMAGE image/png\nUse the actual media type (image/png, image/jpeg, image/webp, or image/gif). DSH validates the image and returns it as an attachment.",
  })
}
