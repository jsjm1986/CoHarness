/**
 * Image-generation vocabulary shared by the capability, its adapters, and its Consumers.
 * @module @deepseek-ai/dsh-image-generation/types
 */

import type { ImageAttachmentRef, ImageMediaType, StoredImageAttachment } from '@deepseek-ai/dsh-attachment/types'
import type { LlmImageApi, LlmOperationDefinition } from '@deepseek-ai/dsh-llm'

/** Rendering effort requested from the provider; `auto` leaves the choice to it. */
export type ImageQuality = 'auto' | 'low' | 'medium' | 'high'

/** Output fields of one image request; an absent field is left out of the provider request. */
export interface ImageOutputOptions {
  /** Pixels such as `1536x1024`, a ratio such as `16:9`, a tier such as `2K`, or a ratio with a tier. */
  readonly size?: string
  /** Rendering effort; absent or `auto` leaves the choice to the provider, and so does a format without this option. */
  readonly quality?: ImageQuality
  /** `transparent` asks for an image without a background. */
  readonly background?: 'transparent'
}

/** Inputs of the `image-generation` model operation. */
export interface ImageGenerationParameters extends ImageOutputOptions {
  /** Complete description of the wanted image. */
  readonly prompt: string
  /** Images to edit or to follow, in the order the prompt mentions them; empty creates a new image. */
  readonly references: readonly ImageAttachmentRef[]
  /**
   * Load the bytes of one reference during execution.
   * @param ref - one of {@link references}.
   * @param signal - cancellation of this request.
   * @returns the stored bytes with their verified metadata.
   */
  readonly readReference: (ref: ImageAttachmentRef, signal?: AbortSignal) => Promise<StoredImageAttachment>
  /** Largest provider response, and largest separately downloaded image, in bytes. */
  readonly maxResponseBytes: number
  /** Pause between status reads of a provider that finishes images in the background, in milliseconds. */
  readonly pollIntervalMs: number
}

/** Exact secret-free provider request, recorded in the session log before dispatch. */
export interface ImageGenerationRequest {
  /** Request format, which also decides where the reference images are placed. */
  readonly api: LlmImageApi
  /**
   * Endpoint URLs in the order they are tried. A later one is used only after
   * the previous one answered that the path does not exist.
   */
  readonly endpoints: readonly string[]
  /** Request fields in that format, without the reference images. */
  readonly body: Readonly<Record<string, unknown>>
  /** Reference images sent with the request, in order. */
  readonly references: readonly ImageAttachmentRef[]
}

/** One image exactly as the provider returned it. */
export interface GeneratedImage {
  readonly data: Uint8Array
  /** Media type read from the bytes, not from the provider's claim. */
  readonly mediaType: ImageMediaType
}

/** One image model the current runtime may call. */
export interface ImageModelChoice {
  /** Provider route id. */
  readonly provider: string
  /** Provider name shown to people. */
  readonly providerName: string
  /** Model id sent to the provider. */
  readonly model: string
  /** Model name shown to people. */
  readonly modelName: string
  /** Whether the model accepts reference images. */
  readonly acceptsReferences: boolean
}

/** Callable image models and the one a request without a choice uses. */
export interface ImageModelCatalog {
  /** Callable models in provider order. */
  readonly models: readonly ImageModelChoice[]
  /** Model the next image uses, or null when the stored choice is unavailable or no model exists. */
  readonly current: ImageModelChoice | null
  /** Names of providers whose models could not be listed. */
  readonly failures: readonly string[]
}

declare module '@deepseek-ai/dsh-llm' {
  interface LlmOperationMap {
    /** Create or edit one image through a model configured for image generation. */
    'image-generation': LlmOperationDefinition<ImageGenerationParameters, ImageGenerationRequest, GeneratedImage>
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Secret-free image request recorded before dispatch. */
    'image/generation-request': ImageGenerationRequest
  }
}
