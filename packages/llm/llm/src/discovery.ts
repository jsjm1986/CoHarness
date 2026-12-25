/**
 * Provider-neutral HTTP model discovery for OpenAI-compatible, Anthropic
 * Messages, and Gemini endpoints. Configuration surfaces delegate the wire request,
 * response limit, and listing parser here so they do not drift by entrypoint.
 *
 * @module @deepseek-ai/dsh-llm/discovery
 */

import { attributionHeaders } from './attribution.ts'
import { normalizeApiKey } from './api-key.ts'
import { INVALID_CREDENTIAL_CODE, isQuotaExceededError, LlmError } from './error.ts'
import type { LlmDiscoveredModel, LlmModelKind, ModelModality } from './types.ts'

/** Protocols whose documented `GET /models` response this helper can read. */
export const MODEL_LISTING_PROTOCOLS = [
  'anthropic-messages',
  'google-generative-ai',
  'openai-completions',
  'openai-responses',
] as const

/** One protocol with a model-listing endpoint owned by this helper. */
export type ModelListingProtocol = (typeof MODEL_LISTING_PROTOCOLS)[number]

/** Maximum response bytes accepted from a caller-supplied model-listing URL. */
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
/** Keep provider error text useful without allowing a diagnostic to grow with the reply. */
const MAX_ERROR_DETAIL_CHARS = 240
/** Largest model-list page accepted by Anthropic's public endpoint; discovery reads one page and does not follow `has_more`. */
const ANTHROPIC_MODEL_LIMIT = 1000
/** Largest page Gemini's `models.list` accepts; discovery reads one page and does not follow `nextPageToken`. */
const GEMINI_PAGE_SIZE = 1000
/** Match Fetch's redirect bound while retaining credentials only on the configured origin. */
const MODEL_LISTING_REDIRECT_LIMIT = 20
const MAX_CACHED_ENDPOINTS = 256
const MODEL_LISTING_REDIRECT_STATUSES: readonly number[] = [301, 302, 303, 307, 308]

/** Response facts used to decide whether an endpoint path is mismatched. */
export interface LlmEndpointResponseMetadata {
  /** HTTP status returned before the body was consumed. */
  status: number
  /** Response headers with provider-preserved names. */
  headers: Readonly<Record<string, string>>
}

/** A process-local resolution cache; it never stores credentials or bodies. */
export class LlmEndpointResolutionCache {
  private readonly entries = new Map<string, string>()
  private generationValue = 0

  /**
   * Read a previously successful base URL.
   * @param api - selected wire protocol.
   * @param baseURL - raw profile base URL.
   * @returns the successful candidate, or `undefined` when none is cached.
   */
  get(api: string, baseURL: string): string | undefined {
    return this.entries.get(endpointCacheKey(api, baseURL))
  }

  /** Monotonic invalidation generation for owners coordinating snapshots. */
  get generation(): number {
    return this.generationValue
  }

  /**
   * Store a successful candidate for one raw profile endpoint.
   * @param api - selected wire protocol.
   * @param baseURL - raw profile base URL.
   * @param resolvedBaseURL - candidate base URL that answered successfully.
   */
  set(api: string, baseURL: string, resolvedBaseURL: string): void {
    const key = endpointCacheKey(api, baseURL)
    if (this.entries.size >= MAX_CACHED_ENDPOINTS && !this.entries.has(key)) {
      for (const oldest of this.entries.keys()) {
        this.entries.delete(oldest)
        break
      }
    }
    this.entries.set(key, resolvedBaseURL)
  }

  /**
   * Forget a candidate after the provider reports a path mismatch.
   * @param api - selected wire protocol.
   * @param baseURL - raw profile base URL.
   */
  delete(api: string, baseURL: string): void {
    this.entries.delete(endpointCacheKey(api, baseURL))
  }

  /** Drop every entry when the owning profile snapshot changes. */
  clear(): void {
    this.entries.clear()
    this.generationValue += 1
  }
}

/** Stable cache key that contains no credential or response data. */
function endpointCacheKey(api: string, baseURL: string): string {
  return `${api}\0${baseURL.trim()}`
}

/**
 * Normalize a parsed Anthropic endpoint before the SDK appends `/v1/messages`.
 * A copy is returned so callers retain ownership of their URL object.
 *
 * @param baseURL - validated endpoint URL, possibly ending in `/v1`.
 * @returns an endpoint URL without one trailing Anthropic version segment.
 */
export function normalizeAnthropicBaseURL(baseURL: URL): URL {
  const normalized = new URL(baseURL)
  const path = normalized.pathname.replace(/\/+$/, '')
  if (path.endsWith('/v1')) normalized.pathname = path.slice(0, -'/v1'.length) || '/'
  return normalized
}

/**
 * Return the exact base URL and, for OpenAI protocols, its `/v1` toggle.
 * Anthropic's SDK owns the `/v1/messages` suffix, so it receives one
 * normalized candidate instead of two equivalent requests.
 *
 * @param rawBaseURL - validated HTTP(S) endpoint prefix.
 * @param api - selected wire protocol.
 * @returns ordered unique candidate base URLs, exact input first.
 * @throws LlmError when the base URL is not an absolute HTTP(S) URL without
 *   credentials or a fragment.
 */
export function modelEndpointCandidates(rawBaseURL: string, api: string): readonly [string, ...string[]] {
  const value = rawBaseURL.trim()
  let base: URL
  try {
    base = new URL(value)
  } catch (error: unknown) {
    throw new LlmError('baseURL must be an absolute http or https URL', 'DISCOVERY_FAILED', { cause: error })
  }
  if ((base.protocol !== 'http:' && base.protocol !== 'https:')
    || base.username !== '' || base.password !== '' || base.hash !== '') {
    throw new LlmError('baseURL must be an absolute http or https URL without credentials or a fragment', 'DISCOVERY_FAILED')
  }
  const exact = base.toString()
  if (api === 'anthropic-messages') return [normalizeAnthropicBaseURL(base).toString()]
  if (api !== 'openai-completions' && api !== 'openai-responses') return [exact]
  const alternate = new URL(base)
  const path = alternate.pathname.replace(/\/+$/, '')
  alternate.pathname = path.endsWith('/v1')
    ? path.slice(0, -'/v1'.length) || '/'
    : `${path}/v1`
  const toggled = alternate.toString()
  return [exact, toggled]
}

/** Read one response media type without depending on header-name casing. */
function endpointMediaType(response: LlmEndpointResponseMetadata): string | undefined {
  const contentType = Object.entries(response.headers)
    .find(([name]) => name.toLowerCase() === 'content-type')?.[1]
  return contentType?.split(';', 1)[0]?.trim().toLowerCase()
}

/**
 * Decide whether a response has an explicit content type for another protocol.
 *
 * @param response - status and headers captured before body consumption.
 * @param expected - media type the caller asked the endpoint to produce.
 * @returns `true` for a successful response whose declared type is incompatible.
 */
export function isEndpointContentTypeMismatch(
  response: LlmEndpointResponseMetadata,
  expected: 'application/json' | 'text/event-stream',
): boolean {
  if (response.status < 200 || response.status >= 300) return false
  const mediaType = endpointMediaType(response)
  if (mediaType === undefined) return false
  if (expected === 'application/json') return mediaType !== 'application/json' && !mediaType.endsWith('+json')
  return mediaType !== expected
}

/**
 * Decide whether an HTTP response identifies a wrong endpoint path rather
 * than a provider or network failure for a streaming request.
 *
 * @param response - status and headers captured before body consumption.
 * @returns `true` for 404/405 or an explicit non-SSE successful response.
 */
export function isEndpointPathMismatch(response: LlmEndpointResponseMetadata): boolean {
  return response.status === 404 || response.status === 405
    || isEndpointContentTypeMismatch(response, 'text/event-stream')
}

/** Whether a model-listing response is an explicit website/path mismatch. */
function isListingPathMismatch(response: LlmEndpointResponseMetadata): boolean {
  if (response.status === 404 || response.status === 405) return true
  if (response.status < 200 || response.status >= 300) return false
  return endpointMediaType(response) === 'text/html'
}

/** One endpoint interrogation; unlike the settings-level request, `baseURL` is required. */
export interface LlmEndpointModelDiscoveryRequest {
  /** Absolute HTTP(S) endpoint prefix to interrogate. */
  baseURL: string
  /** Wire protocol spoken by the endpoint; omitted means OpenAI Chat Completions. */
  api?: string
  /** One-shot credential; it is never stored by this helper. */
  apiKey?: string
  /**
   * Deployment-owned request headers configured on the route (validated
   * against Fetch by the profile owner); `accept`, protocol authentication,
   * and Harness attribution win reserved names.
   */
  headers?: Readonly<Record<string, string>>
  /** Caller cancellation signal. */
  signal?: AbortSignal
  /**
   * Fetch implementation for every listing request, including redirects;
   * omitted means the global `fetch`. Callers that must constrain the
   * network destination supply a connection-checking implementation.
   */
  fetch?: (url: URL, init: RequestInit) => Promise<Response>
}

/**
 * Check whether this build owns a model-listing request for one protocol.
 *
 * @param api - protocol identifier from a provider draft.
 * @returns `true` when the identifier is a supported model-listing protocol.
 */
export function supportsModelListing(api: string): api is ModelListingProtocol {
  return (MODEL_LISTING_PROTOCOLS as readonly string[]).includes(api)
}

/**
 * One JSON object of a listing entry as `[name, value]` pairs. Names are
 * lowercased without `_` and `-`, so `context_window` and `contextWindow` are
 * one alias.
 */
type ListingFields = readonly (readonly [name: string, value: unknown])[]

/** Whether a listing value is a JSON object rather than an array, scalar, or `null`. */
function isListingObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Normalize the names of one listing object; any other value has no fields. */
function listingFields(value: unknown): ListingFields {
  if (!isListingObject(value)) return []
  return Object.entries(value).map(([name, field]) => [name.toLowerCase().replace(/[_-]/gu, ''), field])
}

/** Values of the named fields, in alias order. */
function valuesOf(fields: ListingFields, names: readonly string[]): unknown[] {
  return names.flatMap(name => fields.filter(([field]) => field === name).map(([, value]) => value))
}

/** The nested objects found under the given field paths, in path order. */
function nestedFields(entry: ListingFields, paths: readonly string[]): ListingFields[] {
  return paths.map(path => path.split('.').reduce<ListingFields>(
    (fields, name) => listingFields(valuesOf(fields, [name]).find(isListingObject)),
    entry,
  ))
}

/** Objects that gateways nest token capacities under. */
const CAPACITY_OBJECTS = ['limit', 'limits', 'topprovider', 'metadata', 'contextwindow', 'modelspec'] as const

/** Field names of one token capacity. */
interface CapacityNames {
  /** Names that identify the capacity wherever they appear. */
  readonly names: readonly string[]
  /** Names that identify it only inside a `limit` object; elsewhere they may be a price. */
  readonly limitNames: readonly string[]
}

/** Total context capacity; names for the input share alone are in {@link INPUT_LIMIT}. */
const CONTEXT: CapacityNames = {
  names: [
    'contextwindow', 'contextlength', 'contextsize', 'contexttokens',
    'maxcontextlength', 'maxcontexttokens', 'maxcontextwindow', 'maxmodellen', 'availablecontexttokens',
  ],
  limitNames: ['context'],
}

/** Input-only limit, used as the context capacity when a listing states no total. */
const INPUT_LIMIT: CapacityNames = { names: ['maxinputtokens', 'inputtokenlimit'], limitNames: ['input'] }

/** Output capacity. `maxtokens` is last because it is the least specific name. */
const OUTPUT: CapacityNames = {
  names: ['maxoutputtokens', 'maxcompletiontokens', 'maxoutputlength', 'maxoutput', 'outputtokenlimit', 'maxtokens'],
  limitNames: ['output'],
}

/** Objects that gateways nest model capabilities under. */
const CAPABILITY_OBJECTS = ['capabilities', 'modelspec.capabilities', 'architecture'] as const

/** Yes/no declarations of image input. */
const IMAGE_FLAG_NAMES = ['supportsimages', 'supportsimageinput', 'imageinput', 'supportsvision', 'vision'] as const

/** Declarations of reasoning support. */
const REASONING_FLAG_NAMES = ['supportsreasoning', 'supportsthinking', 'reasoning', 'thinking'] as const

/** Lists of feature or parameter names whose membership states a capability. */
const FEATURE_LIST_NAMES = ['supportedfeatures', 'features', 'capabilities', 'tags', 'supportedparameters'] as const

/** Objects that gateways nest reasoning levels under. */
const EFFORT_OBJECTS = [
  'reasoning', 'capabilities', 'capabilities.reasoning', 'modelspec.capabilities', 'reasoningparameters', 'opencode',
] as const

/** Lists of reasoning levels. */
const EFFORT_NAMES = ['supportedefforts', 'reasoningefforts', 'reasoningeffortoptions', 'efforts', 'effort'] as const

/**
 * Harness reasoning levels by the names listings use for them. `none` is
 * absent on purpose: declaring an off level changes what a request naming no
 * effort sends, so only the user may add it.
 */
const REASONING_LEVELS: Readonly<Record<string, string>> = {
  min: 'minimal', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max',
}

/** The first positive safe integer, or `undefined`. */
function capacity(candidates: readonly unknown[]): number | undefined {
  return candidates.find((candidate): candidate is number =>
    typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate > 0)
}

/** The first non-empty string, or `undefined`. */
function label(...candidates: readonly unknown[]): string | undefined {
  return candidates.find((candidate): candidate is string => typeof candidate === 'string' && candidate.length > 0)
}

/** The strings of an array value; any other value has none. */
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

/** Read `true`, `false`, or `{ supported }`; `undefined` when the value states neither. */
function support(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  const supported = isListingObject(value) ? value['supported'] : undefined
  return typeof supported === 'boolean' ? supported : undefined
}

/** One entry's own fields and the upstream routes a relay lists beneath it. */
interface ListingEntry {
  readonly fields: ListingFields
  readonly routes: readonly ListingFields[]
}

/**
 * Read one token capacity. An entry that states none itself takes the smallest
 * value among its `providers`, because the relay may choose any of them.
 */
function entryCapacity({ fields, routes }: ListingEntry, { names, limitNames }: CapacityNames): number | undefined {
  const own = capacity([
    ...[fields, ...nestedFields(fields, CAPACITY_OBJECTS)].flatMap(object => valuesOf(object, names)),
    ...nestedFields(fields, ['limit', 'limits']).flatMap(object => valuesOf(object, limitNames)),
  ])
  if (own !== undefined) return own
  const routed = routes.flatMap(route => capacity(valuesOf(route, names)) ?? [])
  return routed.length === 0 ? undefined : Math.min(...routed)
}

/**
 * Read the accepted input types in Harness terms. Text is always present: every
 * chat request carries it, and types the Harness cannot send are left out.
 */
function entryModalities(
  fields: ListingFields,
  objects: readonly ListingFields[],
  features: readonly string[],
): ModelModality[] | undefined {
  const listed = [
    ...objects.flatMap(object => valuesOf(object, ['inputmodalities'])),
    ...nestedFields(fields, ['modalities']).flatMap(object => valuesOf(object, ['input'])),
  ].map(strings).find(modalities => modalities.length > 0)
  const images = listed?.some(modality => modality.toLowerCase() === 'image')
    ?? objects.flatMap(object => valuesOf(object, IMAGE_FLAG_NAMES)).map(support).find(flag => flag !== undefined)
    ?? (features.includes('vision') ? true : undefined)
  if (images === undefined) return undefined
  return images ? ['text', 'image'] : ['text']
}

/**
 * Names of image model families. Most OpenAI-compatible listings state only an
 * id, and an image model taken for a chat model fails on its first request.
 */
const IMAGE_MODEL_NAMES = [
  /(?:^|\/)(?:gpt-image|chatgpt-image|dall-e|cogview|glm-image|qwen-image|grok-imagine-image|imagen-|image-01|flux[.-])/iu,
  /seedream|nano-?banana|(?:gemini|wan)[\w.]*-(?:[\w.]+-)*image(?:$|-)/iu,
]
const namesImageModel = (id: string): boolean => IMAGE_MODEL_NAMES.some(pattern => pattern.test(id))

/** Recognized image models that create images only from text. */
const TEXT_ONLY_IMAGE_MODELS = /dall-e-3|cogview|glm-image|imagen-|qwen-image(?!-(?:edit|2))/iu

/**
 * Read whether the entry only produces images: from the modalities it states,
 * otherwise from its name. A model that states text output answers
 * conversations, so it stays a chat model.
 */
function entryKind(id: string, fields: ListingFields, objects: readonly ListingFields[]): LlmModelKind | undefined {
  const produced = [
    ...objects.flatMap(object => valuesOf(object, ['outputmodalities'])),
    ...nestedFields(fields, ['modalities']).flatMap(object => valuesOf(object, ['output'])),
  ].map(strings).find(modalities => modalities.length > 0)
  const images = produced?.every(modality => modality.toLowerCase() === 'image')
    ?? (valuesOf(fields, ['type']).includes('image') || namesImageModel(id))
  return images ? 'image-generation' : undefined
}

/** Reasoning level names one object states, in whichever listing format it uses. */
function effortNames(entry: ListingFields): string[] {
  const objects = [entry, ...nestedFields(entry, EFFORT_OBJECTS)]
  const lists = objects.flatMap(object => valuesOf(object, EFFORT_NAMES)).map(value =>
    // Anthropic states each level as its own `{ supported }` object.
    isListingObject(value)
      ? Object.keys(value).filter(level => level !== 'supported' && support(value[level]) === true)
      : strings(value))
  const options = objects.flatMap(object => valuesOf(object, ['reasoningoptions'])).filter(Array.isArray).flat()
    .filter(isListingObject).map(option => strings(option['values']))
  const parameters = valuesOf(entry, ['parameters']).filter(Array.isArray).flat()
    .filter(isListingObject).filter(parameter => parameter['name'] === 'reasoning_effort')
    .map(parameter => strings(isListingObject(parameter['schema']) ? parameter['schema']['enum'] : undefined))
  return [...lists, ...options, ...parameters].find(names => names.length > 0) ?? []
}

/**
 * Read the selectable reasoning levels, keyed by Harness level with the
 * listing's spelling as the value to send. When only the entry's `providers`
 * state levels, those that every one of them accepts are kept.
 */
function entryEfforts({ fields, routes }: ListingEntry): Record<string, string> | undefined {
  const own = effortNames(fields)
  const routed = own.length > 0 ? [] : routes.map(effortNames)
  const names = own.length > 0 ? own : (routed[0] ?? []).filter(name => routed.every(route => route.includes(name)))
  const efforts = Object.fromEntries(names.flatMap((name) => {
    const level = REASONING_LEVELS[name.toLowerCase()]
    return level === undefined ? [] : [[level, name]]
  }))
  return Object.keys(efforts).length === 0 ? undefined : efforts
}

/** Read whether the entry says the model reasons, independent of selectable levels. */
function entryReasoning(objects: readonly ListingFields[], features: readonly string[]): boolean | undefined {
  const declared = objects.flatMap(object => valuesOf(object, REASONING_FLAG_NAMES))
    // An object without `supported` describes how the model reasons, so it does.
    .map(value => support(value) ?? (isListingObject(value) && Object.keys(value).length > 0 ? true : undefined))
    .find(flag => flag !== undefined)
  return declared ?? (features.some(feature => feature === 'reasoning' || feature === 'reasoning_effort') ? true : undefined)
}

/**
 * Whether an Anthropic entry refuses `thinking: { type: 'enabled' }`, the form
 * a hand-declared route sends for a chosen level. Its levels are not offered,
 * because choosing one would fail the request.
 */
function refusesThinkingBudget(fields: ListingFields): boolean {
  return nestedFields(fields, ['capabilities.thinking.types'])
    .flatMap(types => valuesOf(types, ['enabled'])).some(value => support(value) === false)
}

/** Build a model-listing URL from one already validated candidate base URL. */
function listingUrl(
  candidate: string,
  api: ModelListingProtocol,
  variant: 'versioned' | 'unversioned' = 'versioned',
): string {
  const endpoint = new URL(candidate)
  const path = endpoint.pathname.replace(/\/+$/, '')
  endpoint.pathname = `${path}${api === 'anthropic-messages' && variant === 'versioned' ? '/v1' : ''}/models`
  if (api === 'anthropic-messages' && variant === 'versioned') {
    endpoint.search = `limit=${String(ANTHROPIC_MODEL_LIMIT)}`
  }
  if (api === 'google-generative-ai') endpoint.searchParams.set('pageSize', String(GEMINI_PAGE_SIZE))
  return endpoint.toString()
}

/** Build protocol-specific authentication and version headers. */
function listingHeaders(api: ModelListingProtocol, apiKey: string | undefined): Record<string, string> {
  if (api === 'anthropic-messages') {
    return {
      'anthropic-version': '2023-06-01',
      ...(apiKey === undefined ? {} : { 'x-api-key': apiKey }),
    }
  }
  if (apiKey === undefined) return {}
  return api === 'google-generative-ai' ? { 'x-goog-api-key': apiKey } : { authorization: `Bearer ${apiKey}` }
}

/** Validate one supplied key before it reaches the Fetch ByteString boundary. */
function usableProbeKey(raw: string): string {
  const checked = normalizeApiKey(raw)
  if (checked.ok) return checked.value
  throw new LlmError(
    checked.reason === 'empty'
      ? 'this provider\'s API key is blank; enter it on the Models page, or clear it to probe unauthenticated'
      : 'this provider\'s API key contains characters no HTTP header can carry; paste the raw key only',
    INVALID_CREDENTIAL_CODE,
  )
}

/**
 * Read a reply body without accepting more than the configured ceiling.
 *
 * A declared length is checked before transfer, while the accumulated bytes
 * enforce the same limit for chunked or deliberately under-declared replies.
 */
async function readBounded(response: Response, url: string): Promise<string> {
  const oversized = (): LlmError =>
    new LlmError(`${url} answered with more than ${String(MAX_RESPONSE_BYTES)} bytes`, 'DISCOVERY_FAILED')
  const declared = Number(response.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel()
    throw oversized()
  }
  /* v8 ignore next -- Fetch exposes a body stream on every ordinary response; this is a defensive guard. */
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_RESPONSE_BYTES) throw oversized()
      chunks.push(value)
    }
  } catch (error: unknown) {
    if (error instanceof LlmError) throw error
    throw new LlmError(`${url} response body could not be read`, 'DISCOVERY_FAILED', { cause: error })
  } finally {
    /* v8 ignore next 4 -- best-effort cleanup after a completed or abandoned read. */
    await reader.cancel().catch(() => {
      // The response is already decided; cancellation failures cannot change it.
    })
  }
  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(body)
}

/** The model rows of a listing reply, each with the request id its container supplies, if any. */
function listingRows(body: unknown): { readonly key?: string; readonly raw: unknown }[] {
  if (Array.isArray(body)) return body.map((raw: unknown) => ({ raw }))
  const listing = isListingObject(body) ? body : {}
  if (Array.isArray(listing['data'])) return listing['data'].map((raw: unknown) => ({ raw }))
  const models = listing['models']
  if (Array.isArray(models)) {
    return models.filter(isListingObject)
      // Gemini lists embedding and media models beside the ones that chat.
      .filter(raw => !Array.isArray(raw['supportedGenerationMethods'])
        || raw['supportedGenerationMethods'].includes('generateContent'))
      .map((raw) => {
        const name = label(raw['name'])?.replace(/^models\//u, '')
        return { ...raw['id'] === undefined && name !== undefined ? { key: name } : {}, raw }
      })
  }
  if (isListingObject(models)) {
    return Object.entries(models).filter(([, raw]) => isListingObject(raw)).map(([key, raw]) => ({ key, raw }))
  }
  throw new LlmError(
    'the endpoint\'s model listing has neither a "data" array nor a "models" list; '
    + 'enter this provider\'s models by hand',
    'DISCOVERY_FAILED',
  )
}

/**
 * Read one supported model-listing reply: a bare array, a `data` array, or a
 * `models` array or map. The standard `data` array takes precedence. A `models`
 * map uses each property key as the endpoint-facing id; its nested `id` is
 * only a fallback for an empty key because gateways may put a canonical model
 * identity there instead of the alias they accept on requests. Only
 * object-valued map entries are models; primitive properties are ignored
 * because they may be directory metadata rather than model records.
 *
 * Entries without a usable id are skipped rather than failing the whole
 * interrogation: a single malformed row should not deny the user the rest of
 * a working endpoint's catalog. Missing names fall back to the adopted id so
 * the Web form receives a complete human-readable row.
 *
 * Capabilities are read from the field names listings are known to use and
 * stay absent otherwise. A model id is read only to recognize image models,
 * which a listing without modalities does not tell apart. An output
 * capacity that is not below the context capacity restates the shared window
 * instead of limiting output, so it is left out: adopting it would reserve the
 * whole window for the reply.
 */
function readListing(body: unknown): LlmDiscoveredModel[] {
  return listingRows(body).flatMap(({ key, raw }) => {
    const fields = listingFields(raw)
    const id = label(key, ...valuesOf(fields, ['id']))
    if (id === undefined) return []
    // Gemini's `name` is a resource path; every other listing's is for people.
    const name = label(...valuesOf(fields, ['name']).filter(value => value !== `models/${id}`), ...valuesOf(fields, ['displayname'])) ?? id
    const entry: ListingEntry = {
      fields,
      routes: valuesOf(fields, ['providers']).filter(Array.isArray).flat().map(listingFields),
    }
    const contextWindow = entryCapacity(entry, CONTEXT) ?? entryCapacity(entry, INPUT_LIMIT)
    const output = entryCapacity(entry, OUTPUT)
    const maxTokens = output !== undefined && contextWindow !== undefined && output >= contextWindow ? undefined : output
    const objects = [fields, ...nestedFields(fields, CAPABILITY_OBJECTS)]
    const features = valuesOf(fields, FEATURE_LIST_NAMES).flatMap(strings)
    const kind = entryKind(id, fields, objects)
    const inputModalities = entryModalities(fields, objects, features)
      ?? (kind === 'image-generation' && namesImageModel(id) && !TEXT_ONLY_IMAGE_MODELS.test(id) ? ['text', 'image'] as const : undefined)
    const efforts = entryEfforts(entry)
    const reasoning = entryReasoning(objects, features) ?? (efforts === undefined ? undefined : true)
    return [{
      id,
      name,
      ...kind === undefined ? {} : { kind },
      ...contextWindow === undefined ? {} : { contextWindow },
      ...maxTokens === undefined ? {} : { maxTokens },
      ...inputModalities === undefined ? {} : { inputModalities },
      ...reasoning === undefined ? {} : { reasoning },
      ...efforts === undefined || reasoning === false || refusesThinkingBudget(fields) ? {} : { reasoningEfforts: efforts },
    }]
  })
}

/**
 * Extract a short, non-secret diagnostic from a provider error response.
 * @param body - complete error response body.
 * @param secret - credential sent with the request, removed from the diagnostic.
 * @returns the provider's own code and message, or undefined when the body states none.
 */
export function providerErrorDetail(body: string, secret: string | undefined): string | undefined {
  const trim = body.trim()
  if (trim === '' || trim.startsWith('<')) return undefined
  let value: unknown
  try { value = JSON.parse(trim) } catch { value = trim }
  const strings: string[] = []
  const add = (candidate: unknown): void => {
    if (typeof candidate !== 'string' || candidate.trim() === '') return
    const normalized = candidate.replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim()
    const redacted = secret === undefined || secret === '' ? normalized : normalized.split(secret).join('[redacted]')
    if (redacted !== '' && !strings.includes(redacted)) strings.push(redacted)
  }
  if (typeof value === 'string') add(value)
  else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const root = value as Record<string, unknown>
    add(root.code)
    add(root.type)
    add(root.message)
    // Validation errors of FastAPI-style servers.
    for (const entry of Array.isArray(root.detail) ? root.detail : [root.detail]) {
      add(entry !== null && typeof entry === 'object' ? (entry as Record<string, unknown>).msg : entry)
    }
    const nested = root.error
    if (nested !== null && typeof nested === 'object' && !Array.isArray(nested)) {
      const row = nested as Record<string, unknown>
      add(row.code)
      add(row.type)
      add(row.message)
    } else add(nested)
  }
  if (strings.length === 0) return undefined
  const result = strings.join(': ')
  return result.length > MAX_ERROR_DETAIL_CHARS
    ? `${result.slice(0, MAX_ERROR_DETAIL_CHARS - 1)}…`
    : result
}

/** The successful endpoint and the candidates it advertised. */
export interface LlmEndpointModelDiscoveryResult {
  /** Models returned by the successful listing response. */
  readonly models: readonly LlmDiscoveredModel[]
  /** Base URL to use for subsequent requests in this process. */
  readonly baseURL: string
}

/** Cancel a discarded candidate response without masking the selected error. */
async function cancelCandidate(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // The candidate is already rejected; a body-cancellation failure cannot change that result.
  }
}

/** Follow bounded same-origin redirects, cancelling each discarded response before another request. */
async function fetchListingResponse(
  url: string,
  headers: Headers,
  signal: AbortSignal | undefined,
  request: (url: URL, init: RequestInit) => Promise<Response>,
): Promise<Response> {
  let current = new URL(url)
  const origin = current.origin
  for (let redirects = 0; ; redirects += 1) {
    const response = await request(current, {
      method: 'GET',
      headers,
      redirect: 'manual',
      ...(signal === undefined ? {} : { signal }),
    })
    const location = response.headers.get('location')
    if (!MODEL_LISTING_REDIRECT_STATUSES.includes(response.status) || location === null) return response
    await cancelCandidate(response)
    signal?.throwIfAborted()
    if (redirects === MODEL_LISTING_REDIRECT_LIMIT) {
      throw new LlmError('model discovery exceeded the redirect limit', 'DISCOVERY_FAILED')
    }
    const next = new URL(location, current)
    if (next.origin !== origin || next.username !== '' || next.password !== '') {
      throw new LlmError('model discovery redirects must stay on the configured origin without URL credentials', 'DISCOVERY_FAILED')
    }
    current = next
  }
}

/** Order candidates with a previously successful URL first. */
function orderedCandidates(
  rawBaseURL: string,
  api: string,
  cache: LlmEndpointResolutionCache | undefined,
): readonly [string, ...string[]] {
  const candidates = [...modelEndpointCandidates(rawBaseURL, api)]
  const cached = cache?.get(api, rawBaseURL)
  if (cached === undefined || !candidates.includes(cached)) {
    if (cached !== undefined) cache?.delete(api, rawBaseURL)
    return candidates as [string, ...string[]]
  }
  return [cached, ...candidates.filter(candidate => candidate !== cached)] as [string, ...string[]]
}

/** Fetch one candidate listing and classify only explicit path mismatches for fallback. */
async function fetchListingCandidate(
  request: LlmEndpointModelDiscoveryRequest,
  api: ModelListingProtocol,
  baseURL: string,
  apiKey: string | undefined,
  variant: 'versioned' | 'unversioned' = 'versioned',
): Promise<{ kind: 'ok'; models: LlmDiscoveredModel[] } | { kind: 'path-mismatch'; url: string }> {
  const url = listingUrl(baseURL, api, variant)
  let response: Response
  try {
    const headers = new Headers(request.headers === undefined ? undefined : Object.entries(request.headers))
    headers.set('accept', 'application/json')
    for (const [name, value] of Object.entries(listingHeaders(api, apiKey))) headers.set(name, value)
    for (const [name, value] of Object.entries(attributionHeaders())) headers.set(name, value)
    response = await fetchListingResponse(url, headers, request.signal, request.fetch ?? fetch)
  } catch (error: unknown) {
    if (request.signal?.aborted) {
      throw new LlmError('model discovery aborted by caller', 'ABORTED', { cause: error })
    }
    if (error instanceof LlmError) throw error
    throw new LlmError(`could not reach ${url}`, 'DISCOVERY_FAILED', { cause: error })
  }
  const metadata: LlmEndpointResponseMetadata = {
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
  }
  if (!response.ok) {
    if (isListingPathMismatch(metadata)) {
      await cancelCandidate(response)
      return { kind: 'path-mismatch', url }
    }
    let detail: string | undefined
    // Error bodies from relays commonly explain a 403 (for example an
    // exhausted balance) more accurately than the status line. Read them only
    // for statuses that a user can act on and retain the generic diagnostic if
    // the body is malformed or exceeds the response bound.
    if (response.status === 400 || response.status === 401 || response.status === 402
      || response.status === 403 || response.status === 429) {
      try { detail = providerErrorDetail(await readBounded(response, url), apiKey) } catch { detail = undefined }
    } else {
      await cancelCandidate(response)
    }
    const hint = (response.status === 401 || response.status === 403)
      && !(detail !== undefined && isQuotaExceededError(detail))
      ? '; check the API key' : ''
    const suffix = detail === undefined ? '' : `: ${detail}`
    throw new LlmError(
      `${url} answered ${String(response.status)}${hint}${suffix}`,
      'DISCOVERY_FAILED',
      { status: response.status },
    )
  }
  if (isListingPathMismatch(metadata)) {
    await cancelCandidate(response)
    return { kind: 'path-mismatch', url }
  }
  let text: string
  try {
    text = await readBounded(response, url)
  } catch (error: unknown) {
    if (request.signal?.aborted) {
      throw new LlmError('model discovery aborted by caller', 'ABORTED', { cause: error })
    }
    throw error
  }
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch (error: unknown) {
    throw new LlmError(`${url} did not answer with JSON`, 'DISCOVERY_FAILED', { cause: error })
  }
  return { kind: 'ok', models: readListing(body) }
}

/**
 * Interrogate candidate endpoint prefixes and return the one that answered.
 * Only explicit endpoint-path mismatches advance to the next candidate.
 * Redirects retain the configured origin and refuse URL credentials; discarded responses are cancelled.
 *
 * @param request - endpoint, protocol, one-shot credential, and cancellation.
 * @param cache - optional process-local cache shared with the requesting adapter.
 * @returns model metadata and the successful base URL.
 * @throws LlmError when no candidate can provide a usable listing.
 */
export async function discoverModelListingAtEndpoint(
  request: LlmEndpointModelDiscoveryRequest,
  cache?: LlmEndpointResolutionCache,
): Promise<LlmEndpointModelDiscoveryResult> {
  const api = request.api ?? 'openai-completions'
  if (!supportsModelListing(api)) {
    throw new LlmError(
      `protocol ${api} has no model listing this build can read; enter models by hand`,
      'DISCOVERY_UNSUPPORTED',
    )
  }
  if (request.baseURL.trim() === '') {
    throw new LlmError('set a baseURL before discovering models', 'DISCOVERY_FAILED')
  }
  const candidates = orderedCandidates(request.baseURL, api, cache)
  const apiKey = request.apiKey === undefined ? undefined : usableProbeKey(request.apiKey)
  const cacheGeneration = cache?.generation
  const mismatches: string[] = []
  for (const [index, baseURL] of candidates.entries()) {
    // Anthropic message requests always normalize to a base without `/v1`,
    // but relays disagree on whether their model directory is versioned.
    // Keep the standard `/v1/models` first and try `/models` only after an
    // explicit path/HTML mismatch. A healthy standard endpoint still incurs
    // exactly one request, and the message URL remains unchanged.
    const variants: readonly ('versioned' | 'unversioned')[] = api === 'anthropic-messages'
      ? ['versioned', 'unversioned']
      : ['versioned']
    for (const [variantIndex, variant] of variants.entries()) {
      const result = await fetchListingCandidate(request, api, baseURL, apiKey, variant)
      if (result.kind === 'ok') {
        if (cache !== undefined && cache.generation === cacheGeneration) {
          cache.set(api, request.baseURL, baseURL)
        }
        return { models: result.models, baseURL }
      }
      mismatches.push(result.url)
      if (variantIndex === variants.length - 1 && index === candidates.length - 1) {
        throw new LlmError(
          `model listing was not available at any candidate endpoint: ${mismatches.join(', ')}`,
          'DISCOVERY_FAILED',
        )
      }
    }
  }
  /* v8 ignore next -- candidates is a non-empty tuple, so the loop always returns or throws. */
  throw new LlmError('model discovery produced no endpoint candidates', 'DISCOVERY_FAILED')
}

/**
 * Interrogate one provider endpoint for the models it advertises.
 *
 * This function owns only protocol HTTP discovery. Catalog lookup, stored
 * credential resolution, and settings persistence remain responsibilities of
 * the caller that owns those concerns.
 *
 * @param request - endpoint, protocol, one-shot credential, and cancellation.
 * @param cache - optional process-local cache shared by discovery and requests.
 * @returns advertised model metadata in endpoint order.
 * @throws LlmError when the protocol, endpoint, credential, response, or JSON
 *   listing cannot be used.
 */
export async function discoverModelsAtEndpoint(
  request: LlmEndpointModelDiscoveryRequest,
  cache?: LlmEndpointResolutionCache,
): Promise<readonly LlmDiscoveredModel[]> {
  return (await discoverModelListingAtEndpoint(request, cache)).models
}
