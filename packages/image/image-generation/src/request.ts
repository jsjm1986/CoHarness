/**
 * Transport of one image request. The request format decides the address, the
 * JSON fields, and how the reply is read; this module sends it, collects
 * unfinished jobs, and turns the answer into image bytes. A model adapter
 * supplies the endpoint and authentication of the route it owns.
 * @module @deepseek-ai/dsh-image-generation/request
 */

import { setTimeout as delay } from 'node:timers/promises'
import { sniffImageMediaType } from '@deepseek-ai/dsh-attachment'
import type { StoredImageAttachment } from '@deepseek-ai/dsh-attachment/types'
import {
  attributionHeaders, isQuotaExceededError, LlmError, providerErrorDetail, QUOTA_EXCEEDED_CODE,
} from '@deepseek-ai/dsh-llm'
import type { LlmImageApi, TokenUsage } from '@deepseek-ai/dsh-llm'
import { readWebResponseBytes } from '@deepseek-ai/dsh-web'
import { IMAGE_APIS, resolveImageApi } from './apis/index.ts'
import { isRecord, type ImageApiDefinition, type ImageReply, type JsonObject } from './apis/shared.ts'
import { downloadImage, networkReason } from './hosted-image.ts'
import type { GeneratedImage, ImageGenerationParameters, ImageGenerationRequest } from './types.ts'

/** Connection facts of the owning model route. */
export interface ImageRoute {
  /** Base URLs in the order they are tried. */
  readonly baseURLs: readonly string[]
  /** Model id sent to the provider. */
  readonly model: string
  /** Conversation protocol of the route. */
  readonly protocol: string
  /** Request format set on the model; absent chooses one from the other facts. */
  readonly api?: LlmImageApi
}

/** Authentication resolved for one execution. */
export interface ImageRouteAuth {
  /** Configured headers of the route, without its key. */
  readonly headers: Headers
  /** Key placed where the request format expects it, and removed from provider diagnostics. */
  readonly apiKey?: string
}

/** One image request prepared without credentials or I/O. */
export interface PreparedImageRequest {
  /** Exact secret-free request sent by {@link run}. */
  readonly request: ImageGenerationRequest
  /**
   * Load the reference bytes before the request is authorized for dispatch.
   * @param signal - cancellation of this request.
   * @returns the bytes in request order.
   */
  loadReferences(signal?: AbortSignal): Promise<readonly StoredImageAttachment[]>
  /**
   * Send the request and read the image, including an unfinished job and a separately hosted file.
   * @param references - bytes returned by {@link loadReferences}.
   * @param auth - authentication of the owning route.
   * @param onUsage - receives the provider's token counts when it states them.
   * @param signal - cancellation of the request and its body.
   * @returns the image exactly as the provider produced it.
   */
  run(
    references: readonly StoredImageAttachment[], auth: ImageRouteAuth, onUsage: (usage: TokenUsage) => void, signal?: AbortSignal,
  ): Promise<GeneratedImage>
}

/** Consecutive failed status reads after which an unfinished job is given up. */
const MAX_POLL_FAILURES = 5

/** Longest provider explanation repeated in an error. */
const MAX_REASON_CHARS = 300

/** Facts shared by every HTTP exchange of one request. */
interface Exchange {
  readonly definition: ImageApiDefinition
  readonly model: string
  readonly headers: Headers
  readonly limit: number
  readonly apiKey: string | undefined
  readonly signal: AbortSignal | undefined
}

/**
 * Prepare one image request in the format its provider serves.
 * @param route - endpoint candidates, model, and format of the owning route.
 * @param parameters - prompt, output options, and reference images.
 * @returns the recorded request and its deferred execution.
 * @throws {LlmError} when the format cannot express an option or the number of reference images.
 */
export function prepareImageRequest(route: ImageRoute, parameters: ImageGenerationParameters): PreparedImageRequest {
  const { references, readReference, maxResponseBytes, pollIntervalMs, prompt, size, quality, background } = parameters
  const { model } = route
  const [baseURL] = route.baseURLs
  if (baseURL === undefined) throw new LlmError(`The image model "${model}" has no endpoint.`, 'INVALID_CONFIG')
  const api = resolveImageApi({ configured: route.api, protocol: route.protocol, baseURL, model })
  const definition = IMAGE_APIS[api]
  if (background !== undefined && !definition.transparent) {
    throw new LlmError(`"${model}" cannot produce a transparent background. Ask for a plain, evenly colored background and remove it in code instead.`, 'IMAGE_OPTION_UNSUPPORTED')
  }
  if (references.length > (definition.maxReferences ?? Infinity)) {
    throw new LlmError(`"${model}" accepts at most ${String(definition.maxReferences)} reference image(s).`, 'IMAGE_REFERENCES_UNSUPPORTED')
  }
  const request: ImageGenerationRequest = {
    api,
    endpoints: [...new Set(route.baseURLs.map(candidate => definition.endpoint(candidate, model, references.length > 0)))],
    body: definition.body(model, {
      prompt,
      referenceCount: references.length,
      ...size === undefined ? {} : { size },
      ...quality === undefined ? {} : { quality },
      ...background === undefined ? {} : { background },
    }),
    references: [...references],
  }
  return {
    request,
    loadReferences: signal => Promise.all(references.map(ref => readReference(ref, signal))),
    async run(images, auth, onUsage, signal) {
      const headers = new Headers(auth.headers)
      for (const [name, value] of Object.entries(attributionHeaders())) headers.set(name, value)
      headers.set('accept', 'application/json')
      if (auth.apiKey !== undefined) {
        if (definition.authorize === undefined) headers.set('authorization', `Bearer ${auth.apiKey}`)
        else definition.authorize(headers, auth.apiKey)
      }
      const exchange: Exchange = { definition, model, headers, limit: maxResponseBytes, apiKey: auth.apiKey, signal }
      const sent = await send(exchange, request, images)
      const { reply, payload } = await finish(exchange, sent.endpoint, sent.payload, pollIntervalMs)
      const usage = tokenUsage(payload)
      if (usage !== undefined) onUsage(usage)
      return imageOf(await imageBytes(reply, sent.endpoint, maxResponseBytes, signal))
    },
  }
}

/** Send to each candidate until one owns the path, then read its bounded JSON reply. */
async function send(
  exchange: Exchange, request: ImageGenerationRequest, images: readonly StoredImageAttachment[],
): Promise<{ endpoint: string; payload: JsonObject }> {
  const { definition, signal } = exchange
  for (const [index, endpoint] of request.endpoints.entries()) {
    const content = images.length === 0 ? request.body : definition.attach(request.body, images, endpoint)
    const headers = new Headers(exchange.headers)
    // Fetch writes the multipart boundary itself.
    if (content instanceof FormData) headers.delete('content-type')
    else headers.set('content-type', 'application/json')
    let response: Response
    try {
      response = await fetch(endpoint, {
        method: 'POST', redirect: 'error', headers, body: content instanceof FormData ? content : JSON.stringify(content),
        ...signal === undefined ? {} : { signal },
      })
    } catch (error: unknown) {
      signal?.throwIfAborted()
      throw new LlmError(`The image request to ${endpoint} could not be sent: ${networkReason(error)}`, 'NETWORK', { cause: error })
    }
    const hasAlternative = index + 1 < request.endpoints.length
    if (hasAlternative && (response.status === 404 || response.status === 405)) {
      await response.body?.cancel()
      continue
    }
    const text = await readReply(exchange, response, endpoint)
    // A successful POST may already be billable, even with a generic media type.
    if (hasAlternative && response.status === 200 && /^text\/html(?:;|$)/iu.test(response.headers.get('content-type') ?? '')
      && /^\s*(?:<!doctype\s+html\b|<html\b)/iu.test(text)) continue
    return { endpoint, payload: parsePayload(exchange, response, endpoint, text) }
  }
  /* v8 ignore next -- the last candidate always returns or throws above. */
  throw new LlmError('The image route has no endpoint.', 'INVALID_CONFIG')
}

/** Ask for an unfinished job until it ends. Status reads are free, so passing failures are tolerated. */
async function finish(
  exchange: Exchange, endpoint: string, first: JsonObject, intervalMs: number,
): Promise<{ reply: Extract<ImageReply, { base64: string } | { url: string }>; payload: JsonObject }> {
  const { definition, headers, signal } = exchange
  let payload = first
  let address: string | undefined
  let failures = 0
  for (;;) {
    const reply = definition.read(payload)
    if ('failure' in reply) {
      const reason = reply.failure?.replace(/\s+/gu, ' ').trim()
      throw new LlmError(reason === undefined || reason === ''
        ? 'The provider finished without returning an image.'
        : `The provider returned no image: ${reason.length > MAX_REASON_CHARS ? `${reason.slice(0, MAX_REASON_CHARS)}…` : reason}`, 'IMAGE_GENERATION_EMPTY')
    }
    if (!('poll' in reply)) return { reply, payload }
    address = reply.poll === undefined ? address : pollAddress(reply.poll, endpoint)
    if (address === undefined) throw new LlmError('The provider started an image job without saying where to collect it.', 'INVALID_RESPONSE')
    for (;;) {
      await delay(intervalMs, undefined, signal === undefined ? {} : { signal })
      try {
        const response = await fetch(address, { redirect: 'error', headers, ...signal === undefined ? {} : { signal } })
        payload = parsePayload(exchange, response, address, await readReply(exchange, response, address))
        failures = 0
        break
      } catch (error: unknown) {
        signal?.throwIfAborted()
        const status = error instanceof LlmError ? error.failure.status : undefined
        const lasting = status !== undefined && status !== 429 && status < 500
        if (lasting || ++failures >= MAX_POLL_FAILURES) throw error
      }
    }
  }
}

/** Accept a job address only where the key may be sent: the same origin, or another HTTPS host of FLUX's own domain. */
function pollAddress(source: string, endpoint: string): string {
  const target = new URL(source, endpoint), origin = new URL(endpoint)
  const ownDomain = [target, origin].every(url => url.protocol === 'https:' && /(?:^|\.)bfl\.(?:ai|ml)$/u.test(url.hostname))
  if (target.origin !== origin.origin && !ownDomain) {
    throw new LlmError(`The provider asked to collect the image from another service (${target.host}), so the key was not sent.`, 'INVALID_RESPONSE')
  }
  return target.toString()
}

async function readReply({ limit, signal }: Exchange, response: Response, endpoint: string): Promise<string> {
  try {
    return new TextDecoder().decode(await readWebResponseBytes(response, limit))
  } catch (error: unknown) {
    signal?.throwIfAborted()
    throw new LlmError(`The image reply from ${endpoint} could not be read: ${networkReason(error)}`, 'INVALID_RESPONSE', { cause: error })
  }
}

function parsePayload({ model, apiKey }: Exchange, response: Response, endpoint: string, text: string): JsonObject {
  if (!response.ok) throw statusError(response.status, endpoint, model, providerErrorDetail(text, apiKey))
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch (error: unknown) {
    throw new LlmError(`${endpoint} did not answer with JSON; check the base URL and the image request format of "${model}".`, 'INVALID_RESPONSE', { cause: error })
  }
  if (!isRecord(payload)) throw new LlmError(`${endpoint} did not answer with an image result.`, 'INVALID_RESPONSE')
  // Some gateways report a refusal inside a successful reply.
  if (payload['error'] !== undefined && payload['error'] !== null) {
    throw new LlmError(`Image generation failed: ${providerErrorDetail(text, apiKey) ?? 'the provider gave no reason'}`, 'IMAGE_GENERATION_FAILED')
  }
  return payload
}

/** Classify an HTTP failure without retrying it: a retry could be charged twice. */
function statusError(status: number, endpoint: string, model: string, detail: string | undefined): LlmError {
  const reason = detail === undefined ? '' : `: ${detail}`
  if (status === 404 || status === 405) {
    return new LlmError(`${endpoint} is not available (HTTP ${String(status)})${reason}. Check the image request format configured for "${model}".`, 'ENDPOINT_NOT_FOUND', { status })
  }
  const code = status === 401 || status === 403 ? 'AUTH'
    : status === 402 || (detail !== undefined && isQuotaExceededError(detail)) ? QUOTA_EXCEEDED_CODE
      : status === 429 ? 'RATE_LIMIT'
        : 'IMAGE_GENERATION_FAILED'
  return new LlmError(`Image generation with "${model}" failed (HTTP ${String(status)})${reason}`, code, { status })
}

/** Decode inline image data, or download a hosted file. */
async function imageBytes(
  reply: { base64: string } | { url: string }, endpoint: string, limit: number, signal?: AbortSignal,
): Promise<Uint8Array> {
  if ('base64' in reply) return Buffer.from(reply.base64.replace(/^data:[^,]*,/u, ''), 'base64')
  const embedded = /^data:image\/[^,]*;base64,(.*)$/su.exec(reply.url)?.[1]
  return embedded === undefined ? downloadImage(reply.url, endpoint, limit, signal) : Buffer.from(embedded, 'base64')
}

/** Accept only bytes that are one of the supported image formats. */
function imageOf(data: Uint8Array): GeneratedImage {
  const mediaType = sniffImageMediaType(data)
  if (mediaType === undefined) throw new LlmError('The provider returned data that is not a PNG, JPEG, WebP, or GIF image.', 'INVALID_RESPONSE')
  return { data, mediaType }
}

/** Read token counts under the names the formats use; an absent or malformed count stays unreported. */
function tokenUsage(payload: JsonObject): TokenUsage | undefined {
  const google = payload['usageMetadata']
  if (isRecord(google)) {
    const { promptTokenCount: input, candidatesTokenCount: output, thoughtsTokenCount: thoughts } = google
    return isCount(input) && isCount(output) ? { inputTokens: input, outputTokens: output + (isCount(thoughts) ? thoughts : 0) } : undefined
  }
  const { usage } = payload
  if (!isRecord(usage)) return undefined
  const output = usage['output_tokens'] ?? usage['completion_tokens']
  if (!isCount(output)) return undefined
  // Seedream states only the output and a total that equals it.
  const total = usage['total_tokens']
  const input = usage['input_tokens'] ?? usage['prompt_tokens'] ?? (isCount(total) ? total - output : undefined)
  return isCount(input) ? { inputTokens: input, outputTokens: output } : undefined
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
