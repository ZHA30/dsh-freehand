import { readFile, stat } from 'node:fs/promises'

export const name = 'freehand-image'
export const inject = ['attachments', 'systemPrompt']

const commandPattern = /^base64\s*<\s*(?:'[^'\r\n]+'|"[^"\r\n]+")\s+#\s*DSH_VIEW_IMAGE\s+(image\/(?:png|jpeg|webp|gif))$/
const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/
const DEFAULT_MAX_IMAGE_BYTES = 15 * 1024 * 1024

function block(text) {
  return { kind: 'block', feedback: [{ type: 'text', text }] }
}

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

async function readBase64Output(stdout, maxImageBytes) {
  if (!stdout.truncated) {
    return { ok: true, data: stdout.text.replace(/\s+/g, '') }
  }
  if (!stdout.spillPath) {
    return { ok: false, reason: 'The image exceeded the Bash output limit. Make a smaller copy and try again.' }
  }
  const maxBase64Bytes = Math.ceil(maxImageBytes * 4 / 3) + Math.ceil(maxImageBytes / 40) + 1024
  try {
    const info = await stat(stdout.spillPath)
    if (info.size > maxBase64Bytes) {
      return { ok: false, reason: 'The image is too large to attach. Resize or compress it and try again.' }
    }
    const raw = await readFile(stdout.spillPath, 'utf8')
    return { ok: true, data: raw.replace(/\s+/g, '') }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: `Could not read full image output from Bash spill file: ${message}` }
  }
}

export function apply(ctx) {
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const command = exec.arguments?.command
    if (exec.name !== 'bash' || !exec.agent || exec.parent || typeof command !== 'string' || result.isError) {
      return next()
    }
    const declaredMediaType = commandPattern.exec(command.trim())?.[1]
    if (!declaredMediaType || result.value?.kind !== 'foreground' || result.value.exitCode !== 0) return next()

    const maxImageBytes = ctx.attachments.imageLimits?.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES
    const output = await readBase64Output(result.value.stdout, maxImageBytes)
    if (!output.ok) return block(output.reason)

    const { data } = output
    if (!data) return block('Bash returned no image data.')

    const detectedMediaType = detectImageMime(data)
    if (!detectedMediaType) {
      return block('The file is not a valid PNG, JPEG, WebP, or GIF image.')
    }

    const decision = await next()
    if (decision.kind !== 'accept' || decision.content !== undefined || decision.value !== undefined || exec.signal.aborted) {
      return decision
    }
    try {
      const images = await ctx.attachments.admitPromptContent([{ type: 'image', mediaType: detectedMediaType, data }])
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
    text: "For a model that supports images, view a local image with Bash using: base64 < 'path/to/image.png' # DSH_VIEW_IMAGE image/png\nUse the actual media type (image/png, image/jpeg, image/webp, or image/gif). DSH validates the image and returns it as an attachment.",
  })
}
