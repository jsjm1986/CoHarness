/**
 * Image generation over the models a runtime may call: the model choice, its
 * default output options, and one governed request per image. Providers are the
 * ordinary model routes; a route offers image models by declaring them.
 * @module @deepseek-ai/dsh-image-generation
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment/types'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-model-access'
import type { Session } from '@deepseek-ai/dsh-session'
import { installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { MAX_WEB_RESPONSE_MAX_BYTES } from '@deepseek-ai/dsh-web'
import z from '@deepseek-ai/schemastery'
import { parseSize } from './apis/shared.ts'
import type { GeneratedImage, ImageModelCatalog, ImageModelChoice, ImageOutputOptions, ImageQuality } from './types.ts'

export type * from './types.ts'
export { prepareImageRequest } from './request.ts'
export type { ImageRoute, ImageRouteAuth, PreparedImageRequest } from './request.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    imageGeneration: ImageGeneration
  }
}

/** Settings namespace carrying the model choice and default output options. */
export const IMAGE_GENERATION_SETTINGS_NAMESPACE = settingsNamespace('image-generation')

/** Model choice, default output options, and the response bound. */
export interface Config {
  /** Chosen image model, addressed by its provider route; absent uses the first callable one. */
  route?: {
    /** Provider route id of the chosen model. */
    provider?: string
    /** Model id on that route. */
    model?: string
  }
  /** Output size for requests that name none: pixels, a ratio, or a tier. Absent leaves the choice to the provider. */
  size?: string
  /** Rendering effort for requests that name none. Defaults to `auto`. */
  quality?: ImageQuality
  /** Largest provider response, and largest separately downloaded image, in bytes. Defaults to 64 MiB. */
  maxResponseBytes?: number
  /** Pause between status reads of a provider that finishes images in the background, in milliseconds. Defaults to 1000. */
  pollIntervalMs?: number
}

/** One image to create or edit. */
export interface GenerateImageRequest extends ImageOutputOptions {
  /** Complete description of the wanted image. */
  readonly prompt: string
  /** Images to edit or to follow; empty creates a new image. */
  readonly references: readonly ImageAttachmentRef[]
}

/** A finished image and the model that produced it. */
export interface GenerateImageResult extends GeneratedImage {
  readonly model: ImageModelChoice
}

/** Default bound on one provider response. */
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024 * 1024

/** Default pause between status reads. */
const DEFAULT_POLL_INTERVAL_MS = 1000

/** Owns the image-model choice and sends image requests through ordinary model policy. */
export class ImageGeneration extends TypertRemoteService {
  static inject = ['llm', 'attachments']

  static Config: z<Config> = z.object({
    route: z.object({ provider: z.string(), model: z.string() }),
    size: z.string(),
    quality: z.union(['auto', 'low', 'medium', 'high'] as const).default('auto'),
    maxResponseBytes: z.number().step(1).min(1).max(MAX_WEB_RESPONSE_MAX_BYTES).default(DEFAULT_MAX_RESPONSE_BYTES),
    pollIntervalMs: z.number().step(1).min(100).default(DEFAULT_POLL_INTERVAL_MS),
  })

  private current: () => Config

  constructor(ctx: Context, config: Config) {
    super(ctx, 'imageGeneration')
    this.current = () => config
    installSettingsSection(ctx, IMAGE_GENERATION_SETTINGS_NAMESPACE, ImageGeneration.Config, config, {
      label: { en: 'Image generation', zh: '图片生成' },
      owner: 'project',
      projectWrite: 'manager',
      projectWritePaths: [['route'], ['size'], ['quality']],
      validate: ({ route, size }) => {
        parseSize(size)
        if ((route?.provider === undefined) !== (route?.model === undefined)) {
          throw new Error('image-generation: route needs both a provider and a model')
        }
      },
      setSource: (source) => { this.current = source },
      // Read once per request, so a changed value needs no notification.
      onChange: () => {},
    })
  }

  /**
   * List the image models this runtime may call and the one it uses by default.
   * @param signal - cancellation of the catalog reads.
   * @returns callable models, the current choice, and providers that failed to answer.
   */
  @Remote('models')
  async models(signal: AbortSignal): Promise<ImageModelCatalog> {
    const { llm } = this.ctx
    const policy = this.ctx.get('modelAccess')
    if (policy === undefined && this.ctx.get('modelAccessRequired') === true) return { models: [], current: null, failures: [] }
    const failures: string[] = []
    const listed = await Promise.all(llm.listProviders().map(async (provider): Promise<ImageModelChoice[]> => {
      try {
        const models = await llm.listModels(provider.id, signal, 'image-generation')
        return models.filter(model => policy?.decide({ provider: provider.id, model: model.id }).allowed !== false).map(model => ({
          provider: provider.id,
          providerName: provider.name,
          model: model.id,
          modelName: model.name,
          acceptsReferences: model.inputModalities?.includes('image') === true,
        }))
      } catch (error: unknown) {
        signal.throwIfAborted()
        this.ctx.logger.warn('image-generation: provider "%s" could not list its models', provider.id)
        this.ctx.logger.warn(error)
        failures.push(provider.name)
        return []
      }
    }))
    const models = listed.flat()
    const { route } = this.current()
    const chosen = route?.model === undefined
      ? models[0]
      : models.find(entry => entry.provider === route.provider && entry.model === route.model)
    return { models, current: chosen ?? null, failures }
  }

  /**
   * Whether a request could reach an image model. A provider that fails to
   * answer counts, so a passing outage does not withdraw the capability.
   * @param signal - cancellation of the catalog reads.
   * @returns whether at least one image model is callable or unknown.
   */
  async available(signal: AbortSignal): Promise<boolean> {
    const { models, failures } = await this.models(signal)
    return models.length > 0 || failures.length > 0
  }

  /**
   * Create or edit one image with the current model. The request is recorded in
   * the session before it is sent and is never retried, because a provider may
   * charge for each attempt.
   * @param request - prompt, reference images, and output options that replace the configured defaults.
   * @param session - conversation that asks for the image and is charged for it.
   * @param signal - cancellation of the whole request.
   * @returns the image exactly as the provider produced it.
   * @throws {LlmError} when no model is available, the model cannot use reference images, or the provider fails.
   */
  async generate(request: GenerateImageRequest, session: Session, signal: AbortSignal): Promise<GenerateImageResult> {
    const settings = this.current()
    const { current, models } = await this.models(signal)
    if (current === null) {
      throw new LlmError(models.length === 0
        ? 'No image model is available. Add one under Settings > Models, or ask an administrator to grant access.'
        : `The selected image model "${String(settings.route?.provider)}/${String(settings.route?.model)}" is no longer available. Select another one under Settings > Models.`,
      'IMAGE_MODEL_UNAVAILABLE')
    }
    if (request.references.length > 0 && !current.acceptsReferences) {
      throw new LlmError(`The image model "${current.modelName}" does not accept reference images. Describe the whole image instead, or select a model that edits images.`, 'IMAGE_REFERENCES_UNSUPPORTED')
    }
    const { llm, attachments } = this.ctx
    const size = request.size ?? settings.size
    const quality = request.quality ?? settings.quality
    const prepared = await llm.prepareOperation({ provider: current.provider, model: current.model }, 'image-generation', {
      prompt: request.prompt,
      references: request.references,
      readReference: (ref, readSignal) => attachments.readImage(ref, readSignal),
      maxResponseBytes: settings.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
      pollIntervalMs: settings.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      ...size === undefined || size === '' ? {} : { size },
      ...quality === undefined ? {} : { quality },
      ...request.background === undefined ? {} : { background: request.background },
    }, signal)
    signal.throwIfAborted()
    session.append('image/generation-request', prepared.request)
    const image = await prepared.run({
      ...prepared.config, signal, resourceOrigin: 'execution', purpose: 'image-generation', sessionId: session.id,
    })
    return { ...image, model: current }
  }
}

export default ImageGeneration
