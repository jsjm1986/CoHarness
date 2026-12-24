/**
 * Model-facing `generate_image` tool over `ctx.imageGeneration`. It resolves
 * the images a call refers to, stores the result as a conversation attachment,
 * and optionally writes the provider's original bytes to a file.
 * @module @deepseek-ai/dsh-tool-image-generation
 */

import { extname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment/types'
import type { FsTarget } from '@deepseek-ai/dsh-fs'
import type { GenerateImageResult } from '@deepseek-ai/dsh-image-generation'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type { Session } from '@deepseek-ai/dsh-session'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import z from '@deepseek-ai/schemastery'
import { resolveReferences } from './references.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'tool-image-generation'

/** Services required by the tool. */
export const inject = ['tools', 'imageGeneration', 'attachments', 'fs', 'workingDirectory']

/** Tool limits. */
export interface Config {
  /** Cooperative time limit of one call in milliseconds. Defaults to five minutes. */
  timeoutMs?: number
  /** Largest number of reference images in one call. Defaults to 5. */
  maxReferences?: number
}

export const Config: z<Config> = z.object({
  timeoutMs: z.number().step(1).min(1).default(300_000),
  maxReferences: z.number().step(1).min(1).default(5),
})

const EXTENSIONS: Readonly<Record<ImageMediaType, string>> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
}

/** Structured outcome declared by the output schema. */
interface GeneratedImageValue {
  model: string
  image: { attachmentId: string; mediaType: ImageMediaType; bytes: number; width: number; height: number; name?: string }
  path?: string
  save_error?: string
}

const DESCRIPTION = 'Create an image from a description, or edit and combine existing images, with the image model selected by the user. '
  + 'Use it for photos, illustrations, concept art, textures, and other pictures. '
  + 'Write charts, diagrams, simple icons, and interface text as code instead, and add exact text, numbers, and logos to a picture in code. '
  + 'To change an image, pass it in reference_images and state what changes and what must stay the same. '
  + 'Each call produces one image and may be charged, so do not repeat a call unless the result misses the request; for several variants, make one call per variant. '
  + 'The user sees the finished image directly, so do not link or embed it again in the reply.'

/** Describe the finished image to the model beside the image itself. */
function resultContent(value: GeneratedImageValue): ContentBlock[] {
  const { attachmentId, mediaType, width, height } = value.image
  const lines = [
    `Generated with ${value.model}: ${mediaType}, ${String(width)}x${String(height)} px, image id ${attachmentId}.`,
    ...value.path === undefined ? [] : [`Original file: ${value.path} (the extension names the real format, ${mediaType}; do not rename it).`],
    ...value.save_error === undefined ? [] : [`The image was generated, but the file was not saved: ${value.save_error}`],
  ]
  return [
    { type: 'text', text: lines.join('\n') },
    { type: 'image', attachment: { ...value.image, attachmentId: AttachmentId(attachmentId) } },
  ]
}

/** Resolve the requested file before the paid request, so a bad path costs nothing. */
async function saveTarget(ctx: Context, path: string, options: { cwd?: string; signal: AbortSignal }): Promise<FsTarget> {
  const target = await ctx.fs.resolve(path, options)
  await ctx.serial('fs/authorize-target', ctx.fs.processPath(target), 'write')
  return target
}

/** Write the original bytes to a new file whose extension names their real format. */
async function saveOriginal(
  ctx: Context, exec: ToolExecution, session: Session, path: string, result: GenerateImageResult,
  options: { cwd?: string; signal: AbortSignal },
): Promise<string> {
  const target = await saveTarget(ctx, `${path.slice(0, path.length - extname(path).length)}${EXTENSIONS[result.mediaType]}`, options)
  const policy = ctx.get('sandboxPolicy')?.resolve({ session })
  const outcome = await ctx.fs.writeBytes(target, result.data, { kind: 'createIfAbsent' }, options.signal, policy)
  ctx.emit('fs/observed', target, { kind: 'present', version: outcome.version }, exec)
  return ctx.fs.processPath(target)
}

/**
 * Register `generate_image`. The model is offered the tool only in steps where
 * an image model is available to the runtime.
 * @param ctx - registration scope and services used by each call.
 * @param config - time and reference limits.
 */
export function apply(ctx: Context, config: Config): void {
  // The schema materialized every default; the cast records that runtime fact.
  const { timeoutMs, maxReferences } = config as Required<Config>
  ctx.tools.register(defineTool({
    name: 'generate_image',
    description: DESCRIPTION,
    timeoutMs,
    parameters: {
      prompt: {
        type: 'string', required: true,
        description: 'Complete description of the wanted image: subject, setting, composition, style, lighting, and any text to show. For an edit, say what to change and what to keep.',
      },
      reference_images: {
        type: 'array', items: { type: 'string' },
        description: `Up to ${String(maxReferences)} images to edit or follow, in the order the prompt mentions them. Each is an image id from this conversation (sha256:...) or an image file path.`,
      },
      size: { type: 'string', description: 'Ratio such as 16:9, resolution tier such as 2K, both as "16:9 2K", or exact pixels such as 1536x1024. Prefer a ratio; models accept different pixel sizes. Omit it to use the configured size.' },
      quality: { type: 'string', enum: ['auto', 'low', 'medium', 'high'], description: 'Rendering effort, for models that have the option. Omit it unless the user asks for a draft or for the best quality.' },
      transparent_background: { type: 'boolean', description: 'Ask for a transparent background, for models that support it.' },
      save_path: {
        type: 'string',
        description: 'Also save the original file here when the image belongs in the project, such as an asset used by code or a document. An existing file is never replaced, and the extension follows the image format.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          model: { type: 'string', required: true },
          image: {
            type: 'object', additionalProperties: false, required: true,
            properties: {
              attachmentId: { type: 'string', required: true },
              mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], required: true },
              bytes: { type: 'integer', required: true },
              width: { type: 'integer', required: true },
              height: { type: 'integer', required: true },
              name: { type: 'string' },
            },
          },
          path: { type: 'string', description: 'Absolute path of the saved original.' },
          save_error: { type: 'string', description: 'Why the original could not be saved.' },
        },
      },
      render: (_args, value: GeneratedImageValue) => resultContent(value),
      presentationMeta: (_args, value: GeneratedImageValue) => ({
        model: value.model,
        ...value.path === undefined ? {} : { path: value.path },
        ...value.save_error === undefined ? {} : { saveError: value.save_error },
      }),
    },
    // Every call creates its own image and never replaces a file.
    isConcurrencySafe: () => true,
    async execute(args, exec): Promise<GeneratedImageValue> {
      const prompt = args.prompt.trim()
      const sources = args.reference_images ?? []
      const savePath = args.save_path
      const problems = [
        ...prompt === '' ? ['prompt must be a non-empty string'] : [],
        ...sources.length > maxReferences ? [`reference_images accepts at most ${String(maxReferences)} images`] : [],
        ...sources.some(source => source.trim() === '') ? ['reference_images must not contain empty strings'] : [],
        ...savePath?.trim() === '' ? ['save_path must be a non-empty path'] : [],
      ]
      if (problems.length > 0) throw new ToolArgsError(problems)
      const { agent, signal } = exec
      if (agent === undefined) throw new Error('generate_image needs a conversation to record the request and store the image.')
      const options = { cwd: await ctx.workingDirectory.ensure(agent, signal), signal }
      if (savePath !== undefined) await saveTarget(ctx, savePath, options)
      const references = await resolveReferences(ctx, agent.session, sources, options)
      const size = args.size?.trim()
      const result = await ctx.imageGeneration.generate({
        prompt,
        references,
        ...size === undefined || size === '' ? {} : { size },
        ...args.quality === undefined ? {} : { quality: args.quality },
        ...args.transparent_background === true ? { background: 'transparent' } : {},
      }, agent.session, signal)
      const image: ImageAttachmentRef = await ctx.attachments.saveImage({
        data: result.data, mediaType: result.mediaType, name: `generated${EXTENSIONS[result.mediaType]}`,
      })
      let saved: Pick<GeneratedImageValue, 'path' | 'save_error'> = {}
      if (savePath !== undefined) {
        try {
          saved = { path: await saveOriginal(ctx, exec, agent.session, savePath, result, options) }
        } catch (error: unknown) {
          // The image is already paid for and stored, so a file problem must not discard it.
          saved = { save_error: error instanceof Error ? error.message : String(error) }
        }
      }
      const { attachmentId, mediaType, bytes, width, height, name: imageName } = image
      return {
        model: result.model.modelName,
        image: { attachmentId, mediaType, bytes, width, height, ...imageName === undefined ? {} : { name: imageName } },
        ...saved,
      }
    },
    presentCall: (): GenericCallView => ({ card: 'generic', title: 'Generate image' }),
  }), { when: ({ signal }) => ctx.imageGeneration.available(signal) })
}
