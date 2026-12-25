/** Definition of one provider request format, with the size and payload helpers the formats share. */

import type { StoredImageAttachment } from '@deepseek-ai/dsh-attachment/types'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { ImageOutputOptions } from '../types.ts'

/** JSON object sent to, or received from, a provider. */
export type JsonObject = Record<string, unknown>

/** Prompt and output options of one request. */
export interface ImageApiInput extends ImageOutputOptions {
  readonly prompt: string
  /** Number of reference images the request will carry. */
  readonly referenceCount: number
}

/** What one provider reply means. */
export type ImageReply =
  /** Finished image: base64 text, or the address of a hosted file or data URL. */
  | { readonly base64: string }
  | { readonly url: string }
  /** Unfinished job; `poll` is absent when the same address is asked again. */
  | { readonly poll: string | undefined }
  /** Reply without an image, with the provider's reason when it states one. */
  | { readonly failure: string | undefined }

/** One provider request format. */
export interface ImageApiDefinition {
  /** Whether a request can ask for a transparent background. */
  readonly transparent: boolean
  /** Largest number of reference images the format can express; absent leaves the limit to the provider. */
  readonly maxReferences?: number
  /**
   * Address of the request.
   * @param baseURL - configured base URL of the route.
   * @param model - model id.
   * @param edits - whether the request carries reference images.
   */
  endpoint(baseURL: string, model: string, edits: boolean): string
  /**
   * Request fields without reference images. They are recorded in the session log.
   * @param model - model id.
   * @param input - prompt and output options.
   */
  body(model: string, input: ImageApiInput): JsonObject
  /**
   * Add the reference images to the recorded fields.
   * @param body - fields returned by {@link body}.
   * @param images - one or more images in request order.
   * @param endpoint - address the request is sent to.
   */
  attach(body: JsonObject, images: readonly StoredImageAttachment[], endpoint: string): JsonObject | FormData
  /** Put the key into the request headers; absent sends it as a bearer token. */
  authorize?(headers: Headers, apiKey: string): void
  /** Interpret a successful HTTP reply. */
  read(payload: JsonObject): ImageReply
}

/** Requested dimensions: exact pixels, or a ratio and a resolution tier that may be combined. */
export interface ImageSize {
  readonly pixels?: { readonly width: number; readonly height: number }
  readonly ratio?: number
  readonly tier?: ImageTier
}

/** Edge length of a square image in each resolution tier. */
const TIER_EDGES = { '512': 512, '1K': 1024, '1.5K': 1536, '2K': 2048, '4K': 4096 } as const

/** Named resolution tier. */
export type ImageTier = keyof typeof TIER_EDGES

/**
 * Read a size written as pixels (`1536x1024`), a ratio (`16:9`), a tier (`2K`), or a ratio with a tier.
 * @param size - configured or requested size; absent, empty, and `auto` leave the choice to the provider.
 * @returns the parsed size, or undefined when the provider chooses.
 * @throws {LlmError} when the text is none of these.
 */
export function parseSize(size: string | undefined): ImageSize | undefined {
  const text = size?.trim() ?? ''
  if (text === '' || text.toLowerCase() === 'auto') return undefined
  const exact = /^(\d{2,5})\s*[x×*]\s*(\d{2,5})$/iu.exec(text)
  if (exact !== null) {
    const width = Number(exact[1]), height = Number(exact[2])
    return { pixels: { width, height }, ratio: width / height }
  }
  let ratio: number | undefined
  let tier: ImageTier | undefined
  for (const word of text.split(/[\s,]+/u)) {
    const parts = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/u.exec(word)
    const named = (Object.keys(TIER_EDGES) as ImageTier[]).find(name => name === word.toUpperCase())
    if (parts !== null && Number(parts[1]) > 0 && Number(parts[2]) > 0 && ratio === undefined) ratio = Number(parts[1]) / Number(parts[2])
    else if (named !== undefined && tier === undefined) tier = named
    else throw new LlmError(`Image size "${text}" is not understood; use pixels such as 1536x1024, a ratio such as 16:9, or a tier such as 2K.`, 'IMAGE_OPTION_UNSUPPORTED')
  }
  return { ...ratio === undefined ? {} : { ratio }, ...tier === undefined ? {} : { tier } }
}

/**
 * Pixel dimensions for a format that takes only pixels.
 * @param size - parsed size.
 * @param options - rules of the format.
 * @param options.tier - tier used when the size names none.
 * @param options.multiple - both edges are multiples of this number.
 * @param options.maxPixels - largest area derived from a ratio or tier.
 * @returns exact requested pixels, or dimensions derived from the ratio and tier.
 */
export function pixelSize(
  size: ImageSize, options: { tier: ImageTier; multiple: number; maxPixels: number },
): { width: number; height: number } {
  if (size.pixels !== undefined) return size.pixels
  const ratio = size.ratio ?? 1
  const area = Math.min(TIER_EDGES[size.tier ?? options.tier] ** 2, options.maxPixels)
  const edge = (length: number): number => Math.max(1, Math.floor(length / options.multiple + 1e-9)) * options.multiple
  return { width: edge(Math.sqrt(area * ratio)), height: edge(Math.sqrt(area / ratio)) }
}

/**
 * The supported ratio closest to the requested one.
 * @param size - parsed size.
 * @param supported - ratios of the format, written `width:height`.
 * @returns one supported ratio, or undefined when the size states none.
 */
export function nearestRatio(size: ImageSize, supported: readonly string[]): string | undefined {
  const { ratio } = size
  if (ratio === undefined) return undefined
  const distance = (text: string): number => {
    const [width, height] = text.split(':').map(Number) as [number, number]
    return Math.abs(Math.log(width / height / ratio))
  }
  return supported.reduce((best, next) => distance(next) < distance(best) ? next : best)
}

/**
 * The supported tier closest to the requested resolution.
 * @param size - parsed size.
 * @param supported - tiers of the format.
 * @returns one supported tier, or undefined when the size states only a ratio.
 */
export function nearestTier(size: ImageSize, supported: readonly ImageTier[]): ImageTier | undefined {
  const edge = size.pixels === undefined
    ? size.tier === undefined ? undefined : TIER_EDGES[size.tier]
    : Math.sqrt(size.pixels.width * size.pixels.height)
  if (edge === undefined) return undefined
  const distance = (tier: ImageTier): number => Math.abs(Math.log(TIER_EDGES[tier] / edge))
  return supported.reduce((best, next) => distance(next) < distance(best) ? next : best)
}

/**
 * Append a path to a base URL after removing the version suffix that belongs to another API of the same provider.
 * @param baseURL - configured base URL.
 * @param path - path without a leading slash.
 * @param suffix - trailing part of the base path to remove.
 * @returns the complete address; query parameters of the base URL stay.
 */
export function endpointURL(baseURL: string, path: string, suffix?: RegExp): string {
  const url = new URL(baseURL)
  const base = url.pathname.replace(/\/+$/u, '')
  url.pathname = `${suffix === undefined ? base : base.replace(suffix, '')}/${path}`
  return url.toString()
}

/**
 * Encode the image bytes.
 * @param image - stored image.
 * @returns base64 text without a data URL prefix.
 */
export function base64Of(image: StoredImageAttachment): string {
  return Buffer.from(image.data).toString('base64')
}

/**
 * Encode the image bytes with their media type.
 * @param image - stored image.
 * @returns a `data:` URL.
 */
export function dataURL(image: StoredImageAttachment): string {
  return `data:${image.ref.mediaType};base64,${base64Of(image)}`
}

/**
 * Whether a JSON value is an object.
 * @param value - parsed JSON value.
 * @returns false for arrays and null.
 */
export function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Object members of an array.
 * @param value - parsed JSON value.
 * @returns the objects in order; empty when the value is not an array.
 */
export function records(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter(isRecord) : []
}

/**
 * Read text with visible characters.
 * @param value - parsed JSON value.
 * @returns the text, or undefined when it is blank or not a string.
 */
export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/**
 * Read the first image of an OpenAI-style `data` list, or of the `images` list some compatible servers use.
 * @param payload - reply body.
 * @returns the image, or a failure without a reason when neither list has one.
 */
export function readImageList(payload: JsonObject): ImageReply {
  for (const entry of [...records(payload['data']), ...records(payload['images'])]) {
    const inline = text(entry['b64_json'])
    if (inline !== undefined) return { base64: inline }
    const url = text(entry['url'])
    if (url !== undefined) return { url }
  }
  return { failure: undefined }
}
