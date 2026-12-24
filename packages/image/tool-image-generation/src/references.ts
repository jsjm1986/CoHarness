/**
 * Resolve the images a call names: attachments already in the conversation, or files.
 * @module @deepseek-ai/dsh-tool-image-generation/references
 */

import { basename } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { sniffImageMediaType } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment/types'
import type {} from '@deepseek-ai/dsh-fs'
import type { Session } from '@deepseek-ai/dsh-session'

/** Attachment id, or the shortened form a text-only model is shown. */
const ATTACHMENT_ID = /^sha256:[0-9a-f]{8,64}$/u

/**
 * Resolve every reference in call order. An attachment id is accepted only when
 * the image is part of this conversation, so a call cannot reach other sessions.
 * @param ctx - context providing the filesystem and the attachment store.
 * @param session - conversation whose images the call may name.
 * @param sources - attachment ids and file paths as the model wrote them.
 * @param resolveOptions - directory and cancellation used for file paths.
 * @param resolveOptions.cwd - session directory for relative paths.
 * @param resolveOptions.signal - cancellation of the call.
 * @returns stored references in call order.
 */
export async function resolveReferences(
  ctx: Context, session: Session, sources: readonly string[], resolveOptions: { cwd?: string; signal: AbortSignal },
): Promise<ImageAttachmentRef[]> {
  const known = sources.some(source => ATTACHMENT_ID.test(source)) ? conversationImages(session) : []
  const resolved: ImageAttachmentRef[] = []
  for (const source of sources) {
    if (!ATTACHMENT_ID.test(source)) {
      resolved.push(await imageFromFile(ctx, source, resolveOptions))
      continue
    }
    const matches = known.filter(ref => ref.attachmentId.startsWith(source))
    const [match] = matches
    if (match === undefined) throw new Error(`"${source}" is not an image in this conversation; use an id shown with one of its images, or a file path.`)
    if (matches.some(ref => ref.attachmentId !== match.attachmentId)) throw new Error(`"${source}" matches several images in this conversation; use the complete id.`)
    resolved.push(match)
  }
  return resolved
}

/** Images in the messages the conversation currently contains. */
function conversationImages(session: Session): ImageAttachmentRef[] {
  return session.surface.nodes.flatMap((seq) => {
    // Current surface nodes index the durable log.
    // oxlint-disable-next-line typescript/no-deprecated
    const event = session.eventAt(seq)
    const message = event === undefined ? undefined : session.deriveEventMessage(event)
    return message?.content.flatMap(block => block.type === 'image' ? [block.attachment] : []) ?? []
  })
}

/** Store one image file so the request and the session log refer to fixed bytes. */
async function imageFromFile(ctx: Context, path: string, options: { cwd?: string; signal: AbortSignal }): Promise<ImageAttachmentRef> {
  const { fs, attachments } = ctx
  const target = await fs.resolve(path, options)
  await ctx.serial('fs/authorize-target', fs.processPath(target), 'read')
  const info = await fs.stat(target, options.signal)
  if (info === undefined) throw new Error(`Reference image "${target.displayPath}" does not exist.`)
  if (info.type !== 'file') throw new Error(`Reference image "${target.displayPath}" is not a file.`)
  const data = await fs.readBytes(target, options.signal, attachments.imageLimits.maxImageBytes)
  const mediaType = sniffImageMediaType(data)
  if (mediaType === undefined) throw new Error(`Reference image "${target.displayPath}" is not a PNG, JPEG, WebP, or GIF file.`)
  return attachments.saveImage({ data, mediaType, name: basename(target.displayPath) })
}
