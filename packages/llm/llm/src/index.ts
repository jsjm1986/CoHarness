/**
 * LLM service: adapter registry with a waterfall-interceptable streaming call
 * API. Exports the `LlmRuntime` default, the abstract `LlmAdapter` for
 * provider backends, and `BlockAssembler` for chunk assembly.
 *
 * @module @deepseek-ai/dsh-llm
 */

import { Context } from '@deepseek-ai/cordis'
import { MODEL_LISTING_PROTOCOLS, supportsModelListing } from './discovery.ts'
import z from '@deepseek-ai/schemastery'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import type { ResourceLease } from '@deepseek-ai/dsh-resource-budget'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {
  GenerateOptions,
  RequestMessage,
  LlmConfigurableProvider,
  LlmDiscoveredModel,
  LlmModelContext,
  LlmModelDiscoveryRequest,
  LlmModelInfo,
  LlmModelKind,
  LlmResolvedModelInfo,
  LlmProviderInfo,
  ModelModality,
  StreamChunk,
  SystemPromptUpdate,
  ToolSchema,
  ToolUpdate,
} from './types.ts'
import { freezeMessage } from './message.ts'
import { resolveRetryPolicy } from './retry-policy.ts'
import type { ResolvedRetryPolicy } from './retry-policy.ts'
import { callConfigEquals, deepFreeze } from './call-config.ts'
import type { LlmCallConfig, LlmCallConfigAdapterDefaults } from './call-config.ts'
import { INVALID_CREDENTIAL_CODE, LlmError } from './error.ts'
import { normalizeLlmFailure } from './adapter-failure.ts'
import { normalizeApiKey } from './api-key.ts'
import {
  contentHasFile, contentHasImage, fileHandleText, projectFilesToText, projectImagesForTextModel, projectToolUpdates,
} from './content.ts'
import type { FileAttachmentRef, ImageAttachmentRef, ImageRequestTarget } from '@deepseek-ai/dsh-attachment'
import { guardTextThinkingStream } from './text-thinking-guard.ts'
import type { LlmDeferCleanup, LlmOperationDefinition, LlmOperationDispatch, LlmOperationFactories, LlmOperationInput, LlmOperationParameters, LlmOperationRequest, LlmOperationResult } from './operations.ts'
import type { NativeModelStreamParameters, NativeModelStreamRequest } from './native-stream.ts'
import { assertPreparedOperationInput, createPreparedOperation } from './operation-call.ts'
import { assertModelPolicy, authorizeModelPolicy, captureModelPolicy, type CapturedModelPolicy } from './model-policy.ts'
import { assertResourceOwner, captureResourceOwner, type CapturedResourceOwner } from './resource-owner.ts'
import { assertNever } from './never.ts'
import { chunkHasVisibleText } from './assistant-stream.ts'

export * from './attribution.ts'
export * from './brand.ts'
export * from './discovery.ts'
export * from './never.ts'
export * from './error.ts'
export * from './api-key.ts'
export * from './types.ts'
export * from './content.ts'
export * from './assistant-stream.ts'
export * from './message.ts'
export * from './retry-policy.ts'
export * from './operations.ts'
export * from './native-stream.ts'
export { assertModelPolicy, authorizeModelPolicy, captureModelPolicy } from './model-policy.ts'
export type { CapturedModelPolicy } from './model-policy.ts'
export { BlockAssembler } from './assembler.ts'
export { callConfigEquals, deepFreeze } from './call-config.ts'
export type { LlmCallConfig, LlmCallConfigAdapterDefaults } from './call-config.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    llm: LlmRuntime
  }

  interface Events {
    /**
     * Waterfall around physical streaming model calls (retry, replay, routing).
     * Bound to the {@link LlmRuntime}; call `next()` to reach the resolved
     * adapter's stream, or yield your own chunks to short-circuit.
     * @param options - the full request. A LOOP-built request carries the
     *   owning service's {@link LlmRuntime.markAgentLoopRequest} identity and arrives deep-frozen
     *   (mutation throws): its content is a pure function of the session log (the
     *   reconstructability Agent Note), so listeners read it, never rewrite it.
     *   Hand-built calls do not carry that marker; callers own their request
     *   inputs and must keep them unchanged until the stream settles.
     * @mode waterfall
     */
    'llm/stream'(this: LlmRuntime, options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk>

    /**
     * Meter a child runtime's model stream under the initiating parent's authority.
     * The child owns its logged input and adapter; listeners must delegate to run that adapter.
     * @param options - child model input with parent-owned execution metadata.
     * @param next - child stream, including its own durable checkpoint and cleanup.
     * @mode waterfall
     */
    'llm/delegated-stream'(this: LlmRuntime, options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk>

    /**
     * Drive a registered orchestration without treating its outer turn as inference.
     * Every nested model request uses its own governed model stream.
     * @param options - logged orchestration input and initiating Session.
     * @param next - orchestration output and owned cleanup.
     * @mode waterfall
     */
    'llm/orchestration'(this: LlmRuntime, options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk>

    /**
     * Guard the resolved request after resource admission and before adapter dispatch.
     * Listeners retain the caller's execution context and must call `next()` to delegate.
     * @param options - complete request, including model-hidden resource ownership and cancellation.
     * @param next - remaining dispatch guards; guards must not rewrite model-visible input.
     * @mode waterfall
     */
    'llm/pre-dispatch'(this: LlmRuntime, options: GenerateOptions, next: () => Promise<void>): Promise<void>

    /**
     * Authorize a resolved model request after delegating dispatch guards.
     * Every listener must finish before adapter I/O; listeners cannot skip other authorization owners.
     * @param options - exact model input and effective resource cancellation.
     * @mode serial
     */
    'llm/authorize'(this: LlmRuntime, options: GenerateOptions): Promise<void>

    /**
     * Observe one physical model attempt through its first visible text or closure.
     * @param sample - wall-clock start, outcome, counts and elapsed times in milliseconds.
     * @mode emit
     */
    'llm/model-attempt-timing'(sample: ModelAttemptTiming): void
  }
}

/** Metadata-only projection of resource admission and the adapter's dispatch checks. */
export interface ModelAttemptTiming {
  startedAt: number
  outcome: 'first-text' | 'closed'
  elapsedMs: number
  adapterPreparationMs: number
  resourceWaitMs: number
  /** Resource-admission operation UUID returned by the resource provider, when available. */
  resourceOperationId?: string
  initialAuthorizationMs: number
  adapterDispatchPreparationMs: number
  dispatchAuthorizationMs: number
  adapterCallbacks: number
  afterLastAuthorizationMs: number
}

/**
 * Accept one supplied credential, or refuse it as unusable.
 *
 * A stored key arrives from the credentials seam, a `.env` line, or a shell
 * export, all of which pick up surrounding whitespace, so trimming is silent.
 * Anything else fails here rather than inside `fetch`, whose ByteString
 * refusal names a UTF-16 code point instead of the setting to change. The key
 * never enters the message: `ref` names where to fix it, and echoing any part
 * of a secret into a log or a UI is the failure this diagnosis avoids.
 *
 * Lives beside {@link LlmError} rather than in `./api-key.ts` so the predicate
 * module stays dependency-free; both adapters share this one diagnosis instead
 * of keeping near-identical local copies.
 * @param raw - the credential exactly as supplied.
 * @param pkg - the refusing package name, prefixed to the diagnostic.
 * @param ref - the credential reference the value resolved through.
 * @returns the trimmed, usable key.
 */
export function assertUsableApiKey(raw: string, pkg: string, ref: string): string {
  const checked = normalizeApiKey(raw)
  if (checked.ok) return checked.value
  // The Models page is named as the writer it usually is, not as the only one:
  // the same value can arrive from a hand-edited .env or a shell export in a
  // composition that mounts no credentials seam at all, where directing the
  // user to a page that deployment does not serve would be a dead end.
  throw new LlmError(
    checked.reason === 'empty'
      ? `${pkg}: the API key resolved from ${ref} is blank; set ${ref} to the raw key`
        + ' (the web Models page writes it) or export it in the launching environment'
      : `${pkg}: the API key resolved from ${ref} contains characters no HTTP header can carry;`
        + ` set ${ref} to the raw key alone (the web Models page writes it)`,
    INVALID_CREDENTIAL_CODE,
  )
}

/** Merge-extensible model operations contributed by Consumers and implemented by adapter generations. */
export interface LlmOperationMap {
  /** Exact native input with parent-owned authentication and per-request admission. */
  'native-stream': LlmOperationDefinition<NativeModelStreamParameters, NativeModelStreamRequest, void>
}

/** Consumer-owned authorization retained by one prepared stream, outside model input. */
export interface PreparedLlmCallGuard {
  /**
   * Recheck asynchronous eligibility after admission and before each provider request.
   * @param signal - effective caller and resource-lease cancellation, when supplied.
   * @returns settlement of the consumer's live eligibility check; rejection refuses dispatch.
   */
  authorize(signal?: AbortSignal): Promise<void>
  /** Refuse a changed owner synchronously after all asynchronous authorization has settled. */
  assertCurrent(): void
}

/** One model call whose config and adapter registration were resolved together. */
export interface PreparedLlmCall {
  /** Detached, deep-frozen config with any adapter-owned default materialized. */
  readonly config: LlmCallConfig
  /** Immutable retry policy captured with the adapter registration. */
  readonly retryPolicy: ResolvedRetryPolicy
  /** Detached context metadata resolved with the registration-bound call. */
  readonly context?: LlmModelContext
  /** Exact model modalities captured with the adapter dispatch generation. */
  readonly inputModalities?: readonly ModelModality[]
  /** Exact model system-prompt update capability captured at preparation. */
  readonly systemPromptUpdate?: SystemPromptUpdate
  /** Exact model tool update mode captured with the adapter dispatch generation. */
  readonly toolUpdate?: ToolUpdate
  /** Config fields materialized by the captured adapter rather than proposed by the caller. */
  readonly adapterDefaults: LlmCallConfigAdapterDefaults
  /**
   * Dispatch this call once through the registration captured during
   * preparation. The request's call-config fields must match {@link config};
   * reuse or mismatch fails with `INVALID_PREPARED_CALL`.
   * @param options - fully assembled request carrying the prepared config.
   * @param guard - optional consumer authorization, checked after admission and immediately before provider I/O.
   * @returns the chunk stream, including the `llm/stream` waterfall.
   */
  stream(options: GenerateOptions, guard?: PreparedLlmCallGuard): AsyncIterable<StreamChunk>
}

/** One adapter-owned model-resolution generation bound to its eventual stream call. */
export interface PreparedAdapterCall {
  /** Exact model metadata from the same adapter generation as {@link stream}. */
  readonly model: LlmResolvedModelInfo
  /** Native operations supported by this exact adapter generation; absent means unsupported. */
  readonly operations?: LlmOperationFactories
  /**
   * Dispatch through that generation without re-reading dynamic connection facts.
   * @param options - assembled request with effective cancellation.
   * @param dispatchRequest - when present, rechecks authorization immediately before
   * each provider request after asynchronous preparation; absent uses direct adapter execution.
   * @param deferCleanup - report outstanding owned transport cleanup before returning a deadline or cancellation.
   * @returns the owned provider stream.
   */
  stream(options: GenerateOptions, dispatchRequest?: LlmOperationDispatch, deferCleanup?: LlmDeferCleanup): AsyncIterable<StreamChunk>
}

/** One native model operation whose exact request is recorded before its once-only execution. */
export interface PreparedLlmOperation<Name extends keyof LlmOperationMap> extends Omit<PreparedLlmCall, 'stream'> {
  /** Detached, frozen model-visible request; the caller records it before {@link run}. */
  readonly request: LlmOperationRequest<Name>
  /**
   * Execute through ordinary model middleware, resource admission and final policy checks.
   * @param options - matching model config plus ownership and cancellation; conversation messages are not sent.
   * @returns the adapter's result; policy refusal, cancellation and missing results reject.
   */
  run(options: Omit<GenerateOptions, 'messages' | 'operation'>): Promise<LlmOperationResult<Name>>
}

/** Model inference or an orchestration that owns separate nested model requests. */
export type LlmCallKind = 'model' | 'orchestration'

/**
 * Provider-wire adapter for the harness message and stream vocabulary. Register implementations
 * with `ctx.llm.registerAdapter(providers, adapter)`. Every provider HTTP request must include
 * `attributionHeaders()`; prove the headers are added in the wire request or library header hook. The direct-fetch
 * DeepSeek and library-backed pi-ai adapters meet this contract through different internals.
 */
export abstract class LlmAdapter {
  /** Registration-owned execution role, model by default; orchestrations govern each nested model request separately. */
  readonly callKind: LlmCallKind = 'model'
  /** Whether every provider dispatch supplies the source of its resolved credential. */
  readonly reportsDispatchCredential: boolean = false
  /**
   * Describe one provider route owned by this adapter.
   * @param provider - a route passed to `registerAdapter()` for this instance.
   * @returns detached display metadata whose id must equal `provider`.
   */
  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: provider }
  }

  /**
   * Return the provider-owned retry policy captured with this route.
   * @param _provider - a route passed to `registerAdapter()` for this instance.
   * @returns a resolved policy, or `undefined` to use the normal defaults.
   */
  providerRetryPolicy(_provider: string): ResolvedRetryPolicy | undefined {
    return undefined
  }

  /**
   * Resolve synchronous provider pricing for request images on one exact
   * route. Adapters that do not declare a provider formula return `undefined`.
   * @param _provider - registered provider route.
   * @param _model - exact model id.
   * @returns route-owned pricing, or `undefined` for neutral heuristic pricing.
   */
  imageRequestPricing(_provider: string, _model: string): import('./types.ts').LlmImageRequestPricing | undefined {
    return undefined
  }

  /**
   * Resolve the maximum image dimensions and byte budgets this adapter uses for the model.
   * The default preserves normalized images; adapters that resize must override it.
   * @param _provider - registered provider route.
   * @param _model - exact model id.
   * @param image - normalized image whose request projection is being resolved.
   * @returns the target used by request serialization; encoded images can be smaller to satisfy the hard byte limit.
   */
  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef): ImageRequestTarget {
    return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes }
  }

  /**
   * List models this adapter can currently advertise for one owned provider.
   * Core routing accepts unlisted model ids; catalog-driven entry points such
   * as the GUI may require membership. Adapters used there must advertise
   * their available models; the base empty catalog offers no GUI selection.
   * @param _provider - one provider route owned by this adapter.
   * @param _signal - optional cancellation; asynchronous adapters observe it
   * and settle only after their cleanup finishes.
   * @param _kind - kind the caller will keep; an adapter may return other
   * kinds, which {@link LlmRuntime.listModels} leaves out.
   * @returns discoverable models in adapter-preferred order.
   */
  listModels(_provider: string, _signal?: AbortSignal, _kind?: LlmModelKind): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([])
  }

  /**
   * Resolve all metadata available for one exact model. This query is
   * independent of the advisory catalog and does not validate request routing.
   * @param provider - one provider route owned by this adapter.
   * @param model - exact model id passed to {@link GenerateOptions.model}.
   * @param _signal - cancellation for this exact-model lookup; asynchronous
   *   implementations must settle promptly after it aborts.
   * @returns provider/model identity plus any context, call-default, and reasoning metadata.
   */
  resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  /**
   * Bind exact model metadata and the eventual request dispatch to one adapter generation.
   * Dynamic adapters override this so settings changes between preparation and
   * dispatch cannot combine one generation's capabilities with another's endpoint.
   * @param provider - registered provider route.
   * @param model - exact model id.
   * @param signal - cancellation for model resolution.
   * @returns model metadata and a one-generation stream entry point.
   */
  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options, dispatchRequest, deferCleanup) => this.stream(options, dispatchRequest, deferCleanup),
    }
  }

  /**
   * Stream one model call as raw chunks. The only required method.
   * Iterator completion or rejection includes owned transport cleanup except
   * for outstanding work reported through `deferCleanup` before settling.
   * Early `return()` confirms iterator cleanup only with `done: true`.
   * @param options - the fully-assembled request; implementations must honor `options.signal`.
   * @param dispatchRequest - when present, must wrap each provider request after
   * asynchronous preparation; absent uses direct adapter execution without runtime policy.
   * @param deferCleanup - report owned transport cleanup that outlives the iterator.
   * @returns the chunk stream, obeying the adapter contract documented on `StreamChunk`.
   */
  abstract stream(
    options: GenerateOptions, dispatchRequest?: LlmOperationDispatch, deferCleanup?: LlmDeferCleanup,
  ): AsyncIterable<StreamChunk>
}

/**
 * What {@link LlmRuntime.registerAdapter} returns: the disposer, plus an
 * atomic route replacement for the same adapter instance.
 */
export interface AdapterRegistrationHandle {
  /** Release every route this registration currently holds. */
  (): void
  /**
   * Replace this registration's routes with `providers`, keeping the same
   * adapter instance. The candidate set is validated in full first — a
   * conflict with another adapter, an invalid name, or bad provider metadata
   * throws and leaves the current routes untouched — and the swap itself is
   * one synchronous section, so no request can observe a gap. An empty array
   * is legal here (a settings section that emptied holds zero routes while
   * staying registered), unlike an empty initial registration.
   *
   * Throws `LlmError` with code `REGISTRATION_DISPOSED` once the registration
   * has been released: its routes are gone and its disposer has already run,
   * so anything registered afterwards would have no owner left to release it.
   * @param providers - the complete next route set for this registration.
   */
  replace(providers: string[]): void
}

/**
 * A live configurable-provider registration, disposable and atomically
 * replaceable — the directory counterpart of {@link AdapterRegistrationHandle}.
 */
export interface DirectoryRegistrationHandle {
  /** Withdraw every entry this registration currently holds. */
  (): void
  /**
   * Replace this registration's entries with `entries`. The candidate set is
   * validated in full first — an entry another registration already declares,
   * a duplicate within the set, or invalid metadata throws and leaves the
   * current entries untouched — and the swap is one synchronous section, so no
   * reader observes a gap. An empty array is legal here, unlike an empty
   * initial registration.
   *
   * Throws `LlmError` with code `REGISTRATION_DISPOSED` once the registration
   * has been disposed.
   */
  replace(entries: readonly LlmConfigurableProvider[]): void
}

/** Runtime controls for bounded adapter-stream teardown. */
export interface LlmRuntimeConfig {
  /** Maximum time to await an adapter iterator's `return()` during teardown. */
  streamCloseTimeoutMs?: number
}

/**
 * The abstract `llm` service: an adapter registry plus a streaming model-call
 * API, interceptable via the `llm/stream` waterfall.
 */
export class LlmRuntime extends TypertRemoteService {
  /** Protocol choices and validation used by Host editors before submitting a discovery request. */
  readonly modelListing: {
    readonly protocols: readonly string[]
    readonly supports: (api: string) => boolean
  } = { protocols: MODEL_LISTING_PROTOCOLS, supports: supportsModelListing }

  static Config: z<LlmRuntimeConfig> = z.object({
    streamCloseTimeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(1_000),
  })

  private adapters = new Map<string, AdapterRegistration>()
  private directory = new Map<string, LlmConfigurableProvider>()
  private discoveries = new Map<
    string,
    (request: LlmModelDiscoveryRequest, signal?: AbortSignal) => Promise<readonly LlmDiscoveredModel[]>
  >()
  private readonly streamCloseTimeoutMs: number
  private loopRequests: WeakSet<GenerateOptions> | undefined = new WeakSet()

  constructor(ctx: Context, config: LlmRuntimeConfig = {}) {
    super(ctx, 'llm')
    const timeout = config.streamCloseTimeoutMs ?? 1_000
    if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > MAX_TIMER_DELAY_MS) {
      throw new Error(`llm: streamCloseTimeoutMs must be a positive safe integer no greater than ${MAX_TIMER_DELAY_MS}`)
    }
    this.streamCloseTimeoutMs = timeout
    ctx.effect(() => () => { this.loopRequests = undefined }, 'llm: main request identities')
  }

  /**
   * Mark one exact, possibly frozen request as assembled by this service's AgentLoop.
   * @param request - loop-owned request envelope before dispatch through this service.
   * @returns the same request object; copies and other service instances do not inherit the marker.
   * @throws LlmError when the owning service has been withdrawn.
   */
  markAgentLoopRequest<T extends GenerateOptions>(request: T): T {
    const requests = this.loopRequests
    if (requests === undefined) throw new LlmError('The LLM service for this request marker was withdrawn.', 'MODEL_REQUEST_ORIGIN_UNAVAILABLE')
    requests.add(request)
    return request
  }

  /**
   * Check whether this live service recorded the exact request as AgentLoop input.
   * @param request - envelope observed at the service-bound LLM waterfall.
   * @returns false for foreign, copied or unmarked objects and after service withdrawal.
   */
  isAgentLoopRequest(request: GenerateOptions): boolean {
    return this.loopRequests !== undefined && this.loopRequests.has(request)
  }

  /** Notify topology observers without letting one broken listener veto the commit. */
  private emitAdaptersUpdated(): void {
    // Cordis emit uses Array.map: one synchronous throw starves later
    // listeners. Registry notifications are non-vetoing, so contain each
    // callback independently.
    for (const listener of this.ctx.events.dispatch('emit', ['llm/adapters-updated']) as Array<() => unknown>) {
      try {
        const returned = listener()
        if (returned != null && typeof (returned as PromiseLike<unknown>).then === 'function') {
          // An emit listener may still be an async function; its rejection
          // is contained here instead of becoming an unhandled rejection.
          void Promise.resolve(returned as PromiseLike<unknown>).then(undefined, (error: unknown) => {
            this.warnAdaptersListenerFailure(error)
          })
        }
      } catch (error) {
        this.warnAdaptersListenerFailure(error)
      }
    }
  }

  /** Contained-listener diagnostic shared by the sync and async failure paths. */
  private warnAdaptersListenerFailure(error: unknown): void {
    this.ctx.logger.warn('llm: an llm/adapters-updated listener failed')
    this.ctx.logger.warn(error)
  }

  /**
   * Register an adapter for the given provider routes. Throws `LlmError` with code
   * `DUPLICATE_ADAPTER` if any provider already has an adapter (all-or-nothing).
   * Disposed with the fiber.
   * @param providers - every provider route this adapter should serve.
   * @param adapter - the adapter that streams calls for those providers.
   * @returns the disposer, carrying {@link AdapterRegistrationHandle.replace}.
   */
  registerAdapter(providers: string[], adapter: LlmAdapter): AdapterRegistrationHandle {
    // The routes this registration currently holds; `replace` rewrites it, and
    // the disposer releases whatever it holds at disposal time.
    const owned = new Set<string>()
    const catalog: AdapterCatalog = { lifetime: new AbortController(), reads: new Set() }
    // The disposer has run: `owned` being empty cannot say so on its own,
    // because `replace([])` legally leaves a live registration holding none.
    let released = false
    const dispose = this.ctx.effect(function* (this: LlmRuntime) {
      if (providers.length === 0) throw new LlmError('an adapter must register at least one provider', 'INVALID_ADAPTER')
      this.commitRoutes(owned, this.prepareRoutes(providers, adapter, owned, catalog))
      yield async () => {
        released = true
        for (const provider of owned) this.adapters.delete(provider)
        owned.clear()
        catalog.lifetime.abort(new LlmError('The model catalog registration was disposed.', 'REGISTRATION_DISPOSED'))
        this.emitAdaptersUpdated()
        await Promise.allSettled(catalog.reads)
      }
    }.bind(this), 'llm.registerAdapter()')
    // The public handle starts withdrawal. Cordis awaits the registration's
    // effect when it unloads the owning plugin.
    const handle = (() => void dispose()) as AdapterRegistrationHandle
    handle.replace = (next: string[]): void => {
      // Registering here would leak: the effect's disposer already ran, so
      // nothing remains to release whatever this call would put in the map.
      if (released) {
        throw new LlmError('a disposed adapter registration cannot replace its routes', 'REGISTRATION_DISPOSED')
      }
      this.commitRoutes(owned, this.prepareRoutes(next, adapter, owned, catalog))
    }
    return handle
  }

  /**
   * Validate one candidate route set for `adapter`, treating routes this
   * registration already holds as available. Nothing is mutated: a rejected
   * candidate leaves the registry exactly as it was.
   */
  private prepareRoutes(
    providers: string[], adapter: LlmAdapter, owned: ReadonlySet<string>, catalog: AdapterCatalog,
  ): AdapterRegistration[] {
    const unique = new Set<string>()
    const registrations: AdapterRegistration[] = []
    for (const provider of providers) {
      if (provider.length === 0) throw new LlmError('adapter provider names must be non-empty', 'INVALID_ADAPTER')
      if (unique.has(provider) || (this.adapters.has(provider) && !owned.has(provider))) {
        throw new LlmError(`an adapter for provider "${provider}" is already registered`, 'DUPLICATE_ADAPTER')
      }
      const info = adapter.providerInfo(provider)
      if (typeof info.id !== 'string' || info.id !== provider || typeof info.name !== 'string' || info.name.length === 0) {
        throw new LlmError(`adapter metadata for provider "${provider}" must preserve its id and have a non-empty name`, 'INVALID_ADAPTER')
      }
      unique.add(provider)
      const retryPolicy = adapter.providerRetryPolicy(provider)
        ?? resolveRetryPolicy(undefined, `llm: provider "${provider}" retryPolicy`)
      registrations.push({
        adapter,
        callKind: adapter.callKind,
        provider: { id: info.id, name: info.name },
        retryPolicy,
        catalog,
      })
    }
    return registrations
  }

  /**
   * Swap this registration's routes for the prepared ones in one synchronous
   * section, so no observer can see the registry between the release and the
   * re-registration. The route set's one mutation point is also where
   * `llm/adapters-updated` is published, so a `replace` announces itself
   * exactly like a first registration.
   */
  private commitRoutes(owned: Set<string>, registrations: readonly AdapterRegistration[]): void {
    for (const provider of owned) this.adapters.delete(provider)
    owned.clear()
    for (const registration of registrations) {
      this.adapters.set(registration.provider.id, registration)
      owned.add(registration.provider.id)
    }
    this.emitAdaptersUpdated()
  }

  /**
   * Describe provider routes with a registered adapter.
   * @returns detached provider metadata in registration order.
   */
  @Remote
  listProviders(): LlmProviderInfo[] {
    return [...this.adapters.values()].map(({ provider }) => ({ ...provider }))
  }

  /**
   * Declare provider routes an adapter plugin can activate through
   * configuration. Registration is all-or-nothing: an empty list, invalid
   * entry, or a provider already declared by any registration throws
   * `LlmError` without registering the rest. Disposed with the fiber.
   * @param entries - every configurable provider this plugin owns.
   * @returns a handle that withdraws all of them, and can atomically replace them.
   */
  registerConfigurableProviders(entries: readonly LlmConfigurableProvider[]): DirectoryRegistrationHandle {
    let held: LlmConfigurableProvider[] = []
    let disposed = false
    /**
     * Validate a candidate set in full against everything this registration
     * does not already hold, then publish it. Nothing is written until the
     * whole set passes, so a refused candidate leaves the current entries in
     * place — the property that makes `replace` a swap rather than a
     * delete-then-add that can strand the directory empty.
     */
    const commit = (candidates: readonly LlmConfigurableProvider[]): void => {
      const detached: LlmConfigurableProvider[] = []
      const own = new Set(held.map(entry => entry.provider))
      for (const entry of candidates) {
        if (entry.provider.length === 0 || entry.displayName.length === 0 || entry.settingsNs.length === 0) {
          throw new LlmError('configurable providers need a non-empty provider, displayName, and settingsNs', 'INVALID_DIRECTORY')
        }
        if (entry.settingsPath.some(segment => segment.length === 0)) {
          throw new LlmError(`configurable provider "${entry.provider}" has an empty settingsPath segment`, 'INVALID_DIRECTORY')
        }
        if ((this.directory.has(entry.provider) && !own.has(entry.provider))
          || detached.some(seen => seen.provider === entry.provider)) {
          throw new LlmError(`configurable provider "${entry.provider}" is already declared`, 'DUPLICATE_DIRECTORY')
        }
        detached.push({ ...entry, settingsPath: [...entry.settingsPath] })
      }
      for (const entry of held) this.directory.delete(entry.provider)
      for (const entry of detached) this.directory.set(entry.provider, entry)
      held = detached
      this.emitAdaptersUpdated()
    }

    const dispose = this.ctx.effect(function* (this: LlmRuntime) {
      if (entries.length === 0) {
        throw new LlmError('a configurable-provider registration must declare at least one provider', 'INVALID_DIRECTORY')
      }
      commit(entries)
      yield () => {
        disposed = true
        for (const entry of held) this.directory.delete(entry.provider)
        held = []
        this.emitAdaptersUpdated()
      }
    }.bind(this), 'llm.registerConfigurableProviders()')

    const handle = ((): void => void dispose()) as DirectoryRegistrationHandle
    handle.replace = (next: readonly LlmConfigurableProvider[]): void => {
      if (disposed) {
        throw new LlmError('this configurable-provider registration was disposed', 'REGISTRATION_DISPOSED')
      }
      commit(next)
    }
    return handle
  }

  /**
   * List every declared configurable provider, registered or dormant.
   * @returns detached directory entries in declaration order.
   */
  @Remote
  listConfigurableProviders(): LlmConfigurableProvider[] {
    return [...this.directory.values()].map(entry => ({ ...entry, settingsPath: [...entry.settingsPath] }))
  }

  /**
   * Offer to interrogate provider endpoints on behalf of the settings
   * namespace this plugin owns. The namespace is the key because that is what
   * a configuration surface already holds from the configurable-provider
   * directory, and because a provider being *added* has no route to name yet.
   * Disposed with the fiber.
   * @param settingsNs - the namespace whose profiles this discovery serves.
   * @param discover - interrogates one endpoint; must honor `signal`.
   * @returns the disposer that withdraws the offer.
   */
  registerModelDiscovery(
    settingsNs: string,
    discover: (request: LlmModelDiscoveryRequest, signal?: AbortSignal) => Promise<readonly LlmDiscoveredModel[]>,
  ): () => void {
    const dispose = this.ctx.effect(function* (this: LlmRuntime) {
      if (settingsNs.length === 0) {
        throw new LlmError('model discovery needs a non-empty settings namespace', 'INVALID_DISCOVERY')
      }
      if (this.discoveries.has(settingsNs)) {
        throw new LlmError(`model discovery for "${settingsNs}" is already registered`, 'DUPLICATE_DISCOVERY')
      }
      this.discoveries.set(settingsNs, discover)
      yield () => {
        this.discoveries.delete(settingsNs)
      }
    }.bind(this), 'llm.registerModelDiscovery()')
    return () => void dispose()
  }

  /**
   * Interrogate one provider endpoint for the models it advertises. The
   * request describes a draft, not a stored route, so nothing here reads or
   * writes settings or credentials — the caller owns both, and the reply is
   * candidate metadata a surface may offer for adoption.
   * @param settingsNs - namespace whose registered discovery serves this draft.
   * @param request - the endpoint, protocol, and one-shot credential to use.
   * @param signal - caller cancellation.
   * @returns the advertised models, deduplicated in endpoint order.
   */
  async discoverModels(
    settingsNs: string,
    request: LlmModelDiscoveryRequest,
    signal?: AbortSignal,
  ): Promise<LlmDiscoveredModel[]> {
    const discover = this.discoveries.get(settingsNs)
    if (discover === undefined) {
      throw new LlmError(`no model discovery is registered for "${settingsNs}"`, 'NO_DISCOVERY')
    }
    // One of the two identifies what to describe: a route the adapter knows, or
    // an endpoint to ask. Neither leaves nothing to answer about.
    if ((request.provider ?? '').length === 0 && (request.baseURL ?? '').length === 0) {
      throw new LlmError('model discovery needs a provider route or a baseURL', 'INVALID_DISCOVERY')
    }
    const discovered = signal === undefined
      ? await discover(request)
      : await discover(request, signal)
    const seen = new Set<string>()
    const models: LlmDiscoveredModel[] = []
    for (const model of discovered) {
      if (typeof model.id !== 'string' || model.id.length === 0 || seen.has(model.id)) continue
      seen.add(model.id)
      models.push({
        id: model.id,
        ...model.kind === undefined ? {} : { kind: model.kind },
        ...model.name === undefined ? {} : { name: model.name },
        ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
        ...model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens },
        ...model.inputModalities === undefined ? {} : {
          inputModalities: [...model.inputModalities],
        },
        ...model.reasoning === undefined ? {} : { reasoning: model.reasoning },
        ...model.reasoningEfforts === undefined ? {} : { reasoningEfforts: { ...model.reasoningEfforts } },
      })
    }
    return models
  }

  /**
   * Remote adapter for one draft provider interrogation.
   * @param settingsNs - namespace whose registered discovery serves this draft.
   * @param request - endpoint, protocol, and one-shot credential to use.
   * @param signal - caller cancellation supplied by the Remote carrier.
   * @returns advertised models in endpoint order.
   * @throws RemoteError with `llm/model-discovery-rejected` when discovery refuses or fails.
   */
  @Remote('discoverModels')
  async remoteDiscoverModels(
    settingsNs: string,
    request: LlmModelDiscoveryRequest,
    signal: AbortSignal,
  ): Promise<LlmDiscoveredModel[]> {
    try {
      return await this.discoverModels(settingsNs, request, signal)
    } catch (error: unknown) {
      throw new RemoteError(
        'llm/model-discovery-rejected',
        error instanceof Error ? error.message : String(error),
        {
          settingsNs,
          ...request.baseURL === undefined ? {} : { baseURL: request.baseURL },
        },
        { cause: error },
      )
    }
  }

  /**
   * Resolve the retry policy captured when one provider route was registered.
   * @param provider - registered provider route to inspect.
   * @returns the provider-owned policy, with normal defaults already resolved.
   */
  providerRetryPolicy(provider: string): ResolvedRetryPolicy {
    return this.registration(provider).retryPolicy
  }

  /**
   * Resolve provider-side request-image pricing for a route. Unknown routes
   * degrade to neutral pricing so historical sessions remain measurable after
   * a provider is unloaded.
   * @param provider - provider route named by a request header.
   * @param model - exact model id named by that header.
   * @returns route-owned pricing, or `undefined` when unavailable.
   */
  imageRequestPricing(provider: string, model: string): import('./types.ts').LlmImageRequestPricing | undefined {
    return this.adapters.get(provider)?.adapter.imageRequestPricing(provider, model)
  }

  /**
   * Resolve the image projection for an exact registered model route.
   * @param provider - registered provider route.
   * @param model - exact model id.
   * @param image - normalized image reference.
   * @returns maximum dimensions and byte budgets used by the request serializer; readImageRequest returns the actual encoded dimensions.
   */
  imageRequestTarget(provider: string, model: string, image: ImageAttachmentRef): ImageRequestTarget {
    return this.registration(provider).adapter.imageRequestTarget(provider, model, image)
  }

  /**
   * Resolve the exact text one durable file occurrence contributes to every
   * provider request in the current execution environment.
   * @param ref - durable verbatim file reference from model history.
   * @returns the same deterministic handle text used at adapter dispatch.
   */
  fileRequestText(ref: FileAttachmentRef): string {
    return fileHandleText(ref, this.fileReadPath(ref))
  }

  /** Detach typed adapter-owned modality metadata. */
  private detachedModalities(modalities: readonly ModelModality[] | undefined): ModelModality[] | undefined {
    return modalities === undefined ? undefined : [...modalities]
  }

  /**
   * Discover models advertised by one registered provider. Catalog membership
   * does not constrain core routing. Catalog-driven entry points may restrict
   * selection and submission to the advertised models.
   * @param provider - registered provider route to inspect.
   * @param signal - optional cancellation for this catalog read.
   * @param kind - what the listed models are called for; conversation models by default.
   * @returns detached model metadata in adapter-preferred order.
   */
  async listModels(provider: string, signal?: AbortSignal, kind: LlmModelKind = 'chat'): Promise<LlmModelInfo[]> {
    signal?.throwIfAborted()
    const { adapter, catalog } = this.registration(provider)
    const readSignal = signal === undefined
      ? catalog.lifetime.signal : AbortSignal.any([signal, catalog.lifetime.signal])
    const read = Promise.resolve().then(() => {
      readSignal.throwIfAborted()
      return adapter.listModels(provider, readSignal, kind)
    })
    catalog.reads.add(read)
    let models: readonly LlmModelInfo[]
    try {
      models = await read
      readSignal.throwIfAborted()
    } finally {
      catalog.reads.delete(read)
    }
    const seen = new Set<string>()
    return models.map((model) => {
      if (
        typeof model.provider !== 'string'
        || model.provider !== provider
        || typeof model.id !== 'string'
        || model.id.length === 0
        || typeof model.name !== 'string'
        || model.name.length === 0
        || (model.description !== undefined && typeof model.description !== 'string')
        || seen.has(model.id)
      ) {
        throw new LlmError(`adapter returned invalid or duplicate model metadata for provider "${provider}"`, 'INVALID_CATALOG')
      }
      seen.add(model.id)
      const inputModalities = this.detachedModalities(model.inputModalities)
      return {
        provider: model.provider,
        id: model.id,
        name: model.name,
        ...model.description === undefined ? {} : { description: model.description },
        ...model.kind === undefined ? {} : { kind: model.kind },
        ...inputModalities === undefined ? {} : { inputModalities },
      }
    }).filter(model => (model.kind ?? 'chat') === kind)
  }

  /**
   * Resolve and validate all metadata from the adapter that owns one exact
   * route. The result is detached from adapter-owned objects; catalog
   * membership remains advisory and does not control request routing.
   * @param provider - registered provider route to inspect.
   * @param model - exact model id passed to the adapter.
   * @param signal - optional cancellation for adapter-owned asynchronous lookup.
   * @returns exact model identity plus available context and reasoning metadata.
   */
  async resolveModelInfo(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    return this.resolveModelInfoFor(this.registration(provider), model, signal)
  }

  private async resolveModelInfoFor(
    registration: AdapterRegistration,
    model: string,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    const resolved = await registration.adapter.resolveModel(registration.provider.id, model, signal)
    return this.normalizeModelInfo(registration, model, resolved)
  }

  /** Validate and detach one adapter-returned exact model result. */
  private normalizeModelInfo(
    registration: AdapterRegistration,
    model: string,
    resolved: LlmResolvedModelInfo,
  ): LlmResolvedModelInfo {
    const provider = registration.provider.id
    if (
      typeof resolved.provider !== 'string'
      || resolved.provider !== provider
      || typeof resolved.id !== 'string'
      || resolved.id !== model
      || typeof resolved.name !== 'string'
      || resolved.name.length === 0
      || (resolved.description !== undefined && typeof resolved.description !== 'string')
    ) {
      throw new LlmError(
        `adapter returned invalid exact model metadata for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_INFO',
      )
    }
    const context = resolved.context
    if (context !== undefined && (!Number.isInteger(context.contextWindow) || context.contextWindow <= 0)) {
      throw new LlmError(
        `adapter returned invalid context metadata for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_CONTEXT',
      )
    }
    // Capability metadata rides through: an explicit modality omission is
    // negative capability downstream preflights act on (image admission).
    const inputModalities = this.detachedModalities(resolved.inputModalities)
    // Widened: adapters derive this mode from catalog config, so the value is checked as a string.
    const systemPromptUpdate: string | undefined = resolved.systemPromptUpdate
    if (systemPromptUpdate !== undefined && systemPromptUpdate !== 'in-history') {
      throw new LlmError(
        `adapter returned invalid system prompt update mode for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_INFO',
      )
    }
    // Widened for the same reason: catalog config supplies the tool update mode as text.
    const toolUpdate: string | undefined = resolved.toolUpdate
    if (toolUpdate !== undefined && toolUpdate !== 'in-history' && toolUpdate !== 'addition-only') {
      throw new LlmError(
        `adapter returned invalid tool update mode for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_INFO',
      )
    }
    const defaultMaxTokens = resolved.defaultMaxTokens
    if (defaultMaxTokens !== undefined
      && (!Number.isSafeInteger(defaultMaxTokens) || defaultMaxTokens <= 0)) {
      throw new LlmError(
        `adapter returned invalid default maxTokens for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_MAX_TOKENS',
      )
    }
    const info: LlmResolvedModelInfo = {
      provider,
      id: model,
      name: resolved.name,
      ...resolved.description === undefined ? {} : { description: resolved.description },
      ...resolved.kind === undefined ? {} : { kind: resolved.kind },
      ...inputModalities === undefined ? {} : { inputModalities },
      ...context === undefined ? {} : { context: { contextWindow: context.contextWindow } },
      ...defaultMaxTokens === undefined ? {} : { defaultMaxTokens },
      ...resolved.outputFitsContext === true ? { outputFitsContext: true } : {},
      ...resolved.systemPromptUpdate === undefined ? {} : { systemPromptUpdate: resolved.systemPromptUpdate },
      ...resolved.toolUpdate === undefined ? {} : { toolUpdate: resolved.toolUpdate },
    }
    const reasoning = resolved.reasoning
    if (reasoning === undefined) return info
    if (reasoning.efforts.length === 0) {
      throw new LlmError(
        `adapter returned invalid reasoning metadata for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_REASONING',
      )
    }
    const seen = new Set<string>()
    const efforts = reasoning.efforts.map((effort) => {
      if (
        typeof effort.id !== 'string'
        || effort.id.length === 0
        || typeof effort.name !== 'string'
        || effort.name.length === 0
        || (effort.description !== undefined && typeof effort.description !== 'string')
        || seen.has(effort.id)
      ) {
        throw new LlmError(
          `adapter returned invalid or duplicate reasoning effort metadata for provider "${provider}" model "${model}"`,
          'INVALID_MODEL_REASONING',
        )
      }
      seen.add(effort.id)
      return {
        id: effort.id,
        name: effort.name,
        ...effort.description === undefined ? {} : { description: effort.description },
      }
    })
    if (reasoning.defaultEffort !== undefined && !seen.has(reasoning.defaultEffort)) {
      throw new LlmError(
        `adapter returned an unknown default reasoning effort for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_REASONING',
      )
    }
    return {
      ...info,
      reasoning: {
        efforts,
        ...reasoning.defaultEffort === undefined ? {} : { defaultEffort: reasoning.defaultEffort },
      },
    }
  }

  /**
   * Validate a conversation call config against its exact model capability and
   * materialize adapter-configured defaults. Unsupported explicit efforts
   * reject before provider I/O; no clamping or aliasing is performed. This
   * standalone query does not bind a later dispatch; use {@link prepareCall}
   * when logging and streaming must share one adapter registration.
   * @param config - provider/model route and optional request controls.
   * @param signal - optional cancellation for adapter-owned capability lookup.
   * @returns a detached config only when a default must be materialized.
   */
  async resolveCallConfig(config: LlmCallConfig, signal?: AbortSignal): Promise<LlmCallConfig> {
    return (await this.resolveCallFor(this.registration(config.provider), config, signal)).config
  }

  private async resolveCallFor(
    registration: AdapterRegistration,
    config: LlmCallConfig,
    signal?: AbortSignal,
  ): Promise<{ config: LlmCallConfig; context?: LlmModelContext; modelInfo: LlmResolvedModelInfo }> {
    const info = await this.resolveModelInfoFor(registration, config.model, signal)
    return this.resolveCallWithInfo(config, info)
  }

  /** Validate request controls against one already-bound exact model result. */
  private resolveCallWithInfo(
    config: LlmCallConfig,
    info: LlmResolvedModelInfo,
  ): { config: LlmCallConfig; context?: LlmModelContext; modelInfo: LlmResolvedModelInfo } {
    const defaulted = config.maxTokens === undefined && info.defaultMaxTokens !== undefined
      ? { ...config, maxTokens: info.defaultMaxTokens }
      : config
    const reasoning = info.reasoning
    const requested = defaulted.reasoningEffort
    let resolvedConfig = defaulted
    if (reasoning === undefined) {
      if (requested !== undefined) {
        throw new LlmError(
          `provider "${config.provider}" model "${config.model}" does not support reasoning effort "${requested}"`,
          'UNSUPPORTED_REASONING_EFFORT',
        )
      }
    } else {
      const effective = requested ?? reasoning.defaultEffort
      if (effective !== undefined) {
        if (!reasoning.efforts.some(effort => effort.id === effective)) {
          throw new LlmError(
            `provider "${config.provider}" model "${config.model}" does not support reasoning effort "${effective}"`,
            'UNSUPPORTED_REASONING_EFFORT',
          )
        }
        if (requested !== effective) resolvedConfig = { ...defaulted, reasoningEffort: effective }
      }
    }
    return {
      config: resolvedConfig,
      ...info.context === undefined ? {} : { context: info.context },
      modelInfo: info,
    }
  }

  /**
   * Resolve one call under its current adapter registration. The returned
   * one-shot handle keeps that registration across header logging and dispatch,
   * so HMR cannot combine one adapter's capability result with another adapter.
   * @param config - provider/model route and optional request controls.
   * @param signal - optional cancellation for adapter-owned capability lookup.
   * @returns a prepared config and its registration-bound stream entry point.
   */
  async prepareCall(config: LlmCallConfig, signal?: AbortSignal): Promise<PreparedLlmCall> {
    const state = await this.prepareCallState(config, signal)
    assertChatModel(state.modelInfo)
    return this.bindPreparedCall(state,
      (options, dispatchRequest, deferCleanup) => state.adapterCall.stream(options, dispatchRequest, deferCleanup))
  }

  /**
   * Prepare an adapter-owned operation through the same model generation as ordinary calls.
   * @param config - provider/model route and explicit request controls.
   * @param name - operation contributed through the model-operation vocabulary.
   * @param parameters - operation inputs, unchanged until preparation completes.
   * @param signal - cancellation for model resolution.
   * @returns a frozen secret-free request and once-only governed execution.
   * @throws LlmError when the captured generation does not implement the operation.
   */
  async prepareOperation<Name extends keyof LlmOperationMap>(
    config: LlmCallConfig,
    name: Name,
    parameters: LlmOperationParameters<Name>,
    signal?: AbortSignal,
  ): Promise<PreparedLlmOperation<Name>> {
    const state = await this.prepareCallState(config, signal)
    if (state.registration.callKind === 'orchestration') {
      throw new LlmError('Orchestration routes do not implement physical model operations.', 'MODEL_OPERATION_UNSUPPORTED')
    }
    return createPreparedOperation(state.config, name, parameters, state.adapterCall.operations,
      (dispatch, operation) => this.bindPreparedCall(state, dispatch, operation))
  }

  /**
   * Prepare a child runtime's native request without advancing conversation replay.
   * The Consumer records and checkpoints the returned request before execution.
   * @param config - registered provider/model and explicit request controls.
   * @param name - operation supported by the captured adapter generation.
   * @param parameters - secret-free input and transport observers.
   * @param signal - cancellation for model resolution.
   * @returns once-only execution through delegated metering, resources and authorization.
   */
  async prepareDelegatedOperation<Name extends keyof LlmOperationMap>(
    config: LlmCallConfig,
    name: Name,
    parameters: LlmOperationParameters<Name>,
    signal?: AbortSignal,
  ): Promise<PreparedLlmOperation<Name>> {
    const state = await this.prepareCallState(config, signal)
    if (state.registration.callKind === 'orchestration') {
      throw new LlmError('Orchestration routes do not implement physical model operations.', 'MODEL_OPERATION_UNSUPPORTED')
    }
    return createPreparedOperation(state.config, name, parameters, state.adapterCall.operations,
      (dispatch, operation) => this.bindPreparedCall(state, dispatch, operation, 'llm/delegated-stream'))
  }

  private async prepareCallState(config: LlmCallConfig, signal?: AbortSignal): Promise<PreparedCallState> {
    const registration = this.registration(config.provider)
    const adapterCall = await registration.adapter.prepareCall(config.provider, config.model, signal)
    const modelInfo = this.normalizeModelInfo(registration, config.model, adapterCall.model)
    const resolved = this.resolveCallWithInfo(config, modelInfo)
    const resolvedConfig = deepFreeze(structuredClone(resolved.config))
    const context = resolved.context === undefined
      ? undefined
      : deepFreeze(structuredClone(resolved.context))
    const adapterDefaults = deepFreeze<LlmCallConfigAdapterDefaults>({
      ...config.reasoningEffort === undefined && resolvedConfig.reasoningEffort !== undefined
        ? { reasoningEffort: true }
        : {},
      ...config.maxTokens === undefined && resolvedConfig.maxTokens !== undefined
        ? { maxTokens: true }
        : {},
    })
    return { registration, adapterCall, modelInfo, config: resolvedConfig, context, adapterDefaults }
  }

  private bindPreparedCall(
    state: PreparedCallState,
    dispatch: PreparedDispatch['dispatch'],
    operation?: LlmOperationInput,
    middleware: 'llm/stream' | 'llm/delegated-stream' = 'llm/stream',
  ): PreparedLlmCall {
    const { registration, modelInfo, config: resolvedConfig, context, adapterDefaults } = state
    let dispatched = false
    return Object.freeze({
      config: resolvedConfig,
      retryPolicy: registration.retryPolicy,
      adapterDefaults,
      ...context === undefined ? {} : { context },
      ...modelInfo.inputModalities === undefined
        ? {}
        : { inputModalities: Object.freeze([...modelInfo.inputModalities]) },
      ...modelInfo.systemPromptUpdate === undefined ? {} : { systemPromptUpdate: modelInfo.systemPromptUpdate },
      ...modelInfo.toolUpdate === undefined ? {} : { toolUpdate: modelInfo.toolUpdate },
      stream: (options: GenerateOptions, guard?: PreparedLlmCallGuard): AsyncIterable<StreamChunk> => {
        if (dispatched) {
          throw new LlmError('a prepared LLM call can only be dispatched once', 'INVALID_PREPARED_CALL')
        }
        if (!callConfigEquals(options, resolvedConfig)) {
          throw new LlmError(
            'prepared LLM call config changed before adapter dispatch',
            'INVALID_PREPARED_CALL',
          )
        }
        assertPreparedOperationInput(options.operation, operation)
        dispatched = true
        return this.streamWithRegistration(options, {
          registration,
          config: resolvedConfig,
          modelInfo,
          dispatch,
          operation,
          ...guard === undefined ? {} : { guard },
        }, middleware)
      },
    })
  }

  private registration(provider: string): AdapterRegistration {
    const registration = this.adapters.get(provider)
    if (!registration) throw new LlmError(`no adapter registered for provider "${provider}"`, 'NO_ADAPTER')
    return registration
  }

  /** Remove replay state whose historical route is owned by another adapter. */
  private forAdapter(options: GenerateOptions, adapter: LlmAdapter): GenerateOptions {
    const messages: RequestMessage[] = options.messages.map((message) => {
      if (message.role !== 'assistant') return message
      const source = message.source
      if (source.replayState === undefined) return message
      if (this.adapters.get(source.provider)?.adapter === adapter) return message
      return freezeMessage({
        ...message,
        source: { kind: 'model', provider: source.provider, model: source.model },
      })
    })
    if (messages.every((message, index) => message === options.messages[index]) && options.resourceOrigin === undefined) return options
    const filtered = { ...options, messages }
    delete filtered.resourceOrigin
    return Object.isFrozen(options) ? deepFreeze(filtered) : filtered
  }

  /**
   * Resolve the current execution-world read path of one durable file
   * reference through the mounted attachment and filesystem providers.
   */
  private fileReadPath(ref: FileAttachmentRef): string | undefined {
    let hostPath: string | undefined
    try {
      hostPath = this.ctx.get('attachments')?.fileHostPath(ref)
    } catch {
      // A malformed durable reference degrades this occurrence to the no-path
      // handle instead of failing every later request over the same log.
      return undefined
    }
    if (hostPath === undefined) return undefined
    // Structural face: dsh-llm cannot depend on the filesystem package, and
    // only this one mapping method is consumed.
    const fs = this.ctx.get('fs') as { processPathFromHostPath(hostPath: string): string | undefined } | undefined
    return fs?.processPathFromHostPath(hostPath)
  }

  /**
   * Final adapter boundary. Adapter selection, dispatch, iterator construction,
   * and iteration failures become one terminal failure chunk. Middleware and
   * downstream consumer failures remain thrown plugin or consumer errors.
   */
  private async * adapterStream(
    options: GenerateOptions,
    policy: CapturedModelPolicy,
    resource: CapturedResourceOwner,
    callKind: LlmCallKind,
    prepared?: PreparedDispatch,
  ): AsyncGenerator<StreamChunk> {
    let iterator: AsyncIterator<StreamChunk>
    let lease: ResourceLease | undefined
    const cleanup: ModelCleanup = { stage: 'adapter-start' }
    let consumer: AbortController | undefined
    let dispatched = false
    let signal = options.signal
    const timing = callKind === 'model' ? {
      startedAt: Date.now(), started: performance.now(), adapterPreparationMs: 0, resourceWaitMs: 0,
      initialAuthorizationMs: 0, adapterDispatchPreparationMs: 0, dispatchAuthorizationMs: 0,
      adapterCallbacks: 0, lastAuthorizedDispatch: 0, initialAuthorizationEnd: 0, published: false,
    } : undefined
    const publishTiming = (outcome: 'first-text' | 'closed'): void => {
      if (timing === undefined || timing.published) return
      const now = performance.now()
      timing.published = true
      const sample: ModelAttemptTiming = {
        startedAt: timing.startedAt, outcome, elapsedMs: now - timing.started,
        adapterPreparationMs: timing.adapterPreparationMs, resourceWaitMs: timing.resourceWaitMs,
        ...(lease?.operationId === undefined ? {} : { resourceOperationId: lease.operationId }),
        initialAuthorizationMs: timing.initialAuthorizationMs, adapterDispatchPreparationMs: timing.adapterDispatchPreparationMs,
        dispatchAuthorizationMs: timing.dispatchAuthorizationMs, adapterCallbacks: timing.adapterCallbacks,
        afterLastAuthorizationMs: timing.lastAuthorizedDispatch === 0 ? 0 : now - timing.lastAuthorizedDispatch,
      }
      try { this.ctx.emit('llm/model-attempt-timing', sample) }
      catch { /* A diagnostics consumer cannot interrupt model execution. */ }
    }
    try {
      assertModelPolicy(this.ctx, policy)
      if (callKind === 'model') assertResourceOwner(this.ctx, resource)
      assertPreparedOperationInput(options.operation, prepared?.operation)
      const registration = prepared?.registration ?? this.registration(options.provider)
      if (registration.callKind !== callKind) {
        throw new LlmError('Adapter execution kind changed before dispatch; retry this call.', 'INVALID_PREPARED_CALL')
      }
      const adapter = registration.adapter
      let modelInfo: LlmResolvedModelInfo
      let resolvedConfig: LlmCallConfig
      let dispatch: PreparedDispatch['dispatch']
      if (prepared === undefined) {
        const adapterCall = await adapter.prepareCall(options.provider, options.model, options.signal)
        modelInfo = this.normalizeModelInfo(registration, options.model, adapterCall.model)
        assertChatModel(modelInfo)
        resolvedConfig = this.resolveCallWithInfo(options, modelInfo).config
        dispatch = (options, dispatchRequest, deferCleanup) => adapterCall.stream(options, dispatchRequest, deferCleanup)
      } else {
        modelInfo = prepared.modelInfo
        resolvedConfig = prepared.config
        dispatch = prepared.dispatch
      }
      if (prepared !== undefined && !callConfigEquals(options, resolvedConfig)) {
        throw new LlmError(
          'prepared LLM call config changed before adapter dispatch',
          'INVALID_PREPARED_CALL',
        )
      }
      const resolvedOptions = callConfigEquals(options, resolvedConfig)
        ? options
        : Object.isFrozen(options)
          ? deepFreeze({ ...options, ...resolvedConfig })
          : { ...options, ...resolvedConfig }
      // Files are never dispatched natively: every route receives handle text.
      let projectedMessages: readonly RequestMessage[] = resolvedOptions.messages
      if (projectedMessages.some(message => contentHasFile(message.content))) {
        projectedMessages = projectFilesToText(projectedMessages, ref => this.fileReadPath(ref))
      }
      if (modelInfo.inputModalities !== undefined
        && !modelInfo.inputModalities.includes('image')
        && projectedMessages.some(message => contentHasImage(message.content))) {
        projectedMessages = projectImagesForTextModel(projectedMessages)
      }
      // Tool changes are logged on every route; the route's declared mode selects what it receives.
      const projectedTools = projectToolUpdates(projectedMessages, resolvedOptions.tools, modelInfo.toolUpdate, resolvedOptions.toolHistory)
      projectedMessages = projectedTools.messages
      let projectedOptions = resolvedOptions
      if (projectedMessages !== resolvedOptions.messages || projectedTools.tools !== resolvedOptions.tools) {
        projectedOptions = {
          ...resolvedOptions,
          messages: projectedMessages as RequestMessage[],
          ...projectedTools.tools === undefined ? {} : { tools: projectedTools.tools as ToolSchema[] },
        }
        if (Object.isFrozen(resolvedOptions)) deepFreeze(projectedOptions)
      }
      if (callKind === 'model') assertResourceOwner(this.ctx, resource)
      const budget = callKind === 'model' ? resource.owner : undefined
      if (timing !== undefined) timing.adapterPreparationMs = performance.now() - timing.started
      if (budget !== undefined) {
        const beforeBudget = timing === undefined ? 0 : performance.now()
        lease = await budget.acquire({ kind: 'model',
          ...signal === undefined ? {} : { signal },
          ...options.sessionId === undefined ? {} : { sessionId: options.sessionId },
          ...options.resourceOrigin === undefined ? {} : { origin: options.resourceOrigin },
        })
        if (timing !== undefined) timing.resourceWaitMs = performance.now() - beforeBudget
        consumer = new AbortController()
        signal = AbortSignal.any([consumer.signal, lease.signal, ...signal === undefined ? [] : [signal]])
        signal.throwIfAborted()
        const bounded = { ...projectedOptions, signal }
        projectedOptions = Object.isFrozen(projectedOptions) ? deepFreeze(bounded) : bounded
      }
      const authorize = async (): Promise<void> => {
        assertModelPolicy(this.ctx, policy)
        if (callKind === 'model') {
          assertResourceOwner(this.ctx, resource)
          await this.ctx.waterfall(this, 'llm/pre-dispatch', projectedOptions, () => Promise.resolve())
          await this.ctx.serial(this, 'llm/authorize', projectedOptions)
        }
        await prepared?.guard?.authorize(projectedOptions.signal)
        if (callKind === 'model') {
          authorizeModelPolicy(this.ctx, policy, projectedOptions)
          assertResourceOwner(this.ctx, resource)
        }
        if (lease !== undefined) signal?.throwIfAborted()
      }
      const beforeAuthorization = timing === undefined ? 0 : performance.now()
      await authorize()
      if (timing !== undefined) {
        timing.initialAuthorizationEnd = performance.now()
        timing.initialAuthorizationMs = timing.initialAuthorizationEnd - beforeAuthorization
      }
      if (callKind === 'model') assertResourceOwner(this.ctx, resource)
      if (callKind === 'model' && !adapter.reportsDispatchCredential
        && authorizeModelPolicy(this.ctx, policy, projectedOptions)) {
        throw new LlmError('This route requires a verified personal credential.', 'MODEL_FORBIDDEN')
      }
      prepared?.guard?.assertCurrent()
      dispatched = true
      const dispatchRequest: LlmOperationDispatch = async (request, credentialSource) => {
        const beforeDispatch = timing === undefined ? 0 : performance.now()
        if (timing !== undefined) {
          if (timing.adapterCallbacks === 0) timing.adapterDispatchPreparationMs = beforeDispatch - timing.initialAuthorizationEnd
          timing.adapterCallbacks++
        }
        await authorize()
        if (callKind === 'model') {
          if (authorizeModelPolicy(this.ctx, policy, projectedOptions)
            && credentialSource !== 'file' && credentialSource !== 'project-env') {
            throw new LlmError('This route requires a verified personal credential.', 'MODEL_FORBIDDEN')
          }
          assertResourceOwner(this.ctx, resource)
        }
        if (signal?.aborted) throw abortError(signal)
        prepared?.guard?.assertCurrent()
        if (timing !== undefined) {
          timing.lastAuthorizedDispatch = performance.now()
          timing.dispatchAuthorizationMs += timing.lastAuthorizedDispatch - beforeDispatch
        }
        return request()
      }
      const deferCleanup: LlmDeferCleanup | undefined = lease === undefined ? undefined : (closed, source) => {
        const stage = source ?? 'transport'
        cleanup.transport = cleanup.transport === undefined || cleanup.transport === stage ? stage : 'transport'
        if (cleanup.stage === 'adapter-start') cleanup.stage = cleanup.transport
        cleanup.pending = cleanup.pending === undefined ? closed : Promise.all([cleanup.pending, closed]).then(() => {})
        // The iterator can still be delivering a terminal chunk when cleanup fails.
        void cleanup.pending.catch(() => {})
      }
      const stream = dispatch(this.forAdapter(projectedOptions, adapter), dispatchRequest, deferCleanup)
      iterator = stream[Symbol.asyncIterator]()
    } catch (error: unknown) {
      const withdrawal = callKind === 'model' ? policy.owner?.lifetimeSignal : undefined
      const withdrawn = withdrawal?.aborted === true && signal?.reason === withdrawal.reason
      const failure = withdrawn ? adapterFailureChunk(withdrawal.reason) : adapterFailureChunk(error, signal)
      if (lease !== undefined) {
        if (dispatched) {
          consumer?.abort()
          await this.retainUncertainPermit(lease, cleanup, cleanup.pending?.then(() => true))
        }
        else await lease.release()
      }
      publishTiming('closed')
      yield failure
      return
    }

    let completed = false
    try {
      while (true) {
        let item: { done: true } | { done: false; value: StreamChunk }
        try {
          const next = await nextWithSignal(iterator, signal)
          item = next.done
            ? { done: true }
            : { done: false, value: next.value }
        } catch (error: unknown) {
          // A caller abort can win the race against next() before the iterator reports its cleanup.
          completed = signal?.aborted !== true
          yield adapterFailureChunk(error, signal)
          return
        }
        if (item.done) {
          completed = true
          return
        }
        // End the adapter-owned try before yielding: consumer/middleware
        // failures resumed into this generator must remain thrown.
        if (timing !== undefined && !timing.published && chunkHasVisibleText(item.value)) publishTiming('first-text')
        yield item.value
      }
    } finally {
      publishTiming('closed')
      let quiescent = completed && cleanup.pending === undefined
      let confirmation = completed ? cleanup.pending?.then(() => true) : undefined
      try {
        if (!completed) {
          consumer?.abort()
          const close = iterator.return?.bind(iterator)
          cleanup.stage = close ? 'iterator' : 'missing-return'
          if (close) {
            confirmation = Promise.resolve().then(close).then(async (result) => {
              if (result.done !== true) return false
              if (cleanup.transport !== undefined) cleanup.stage = cleanup.transport
              await cleanup.pending
              return true
            })
            quiescent = await closeWithDeadline(confirmation, this.streamCloseTimeoutMs)
          }
        }
      } finally {
        if (lease !== undefined) {
          if (quiescent) {
            await lease.release(completed ? { deferAcknowledgement: true } : undefined)
          } else await this.retainUncertainPermit(lease, cleanup, confirmation)
        }
      }
    }
  }

  /** Keep the exact permit occupied until its transport confirms shutdown. */
  private async retainUncertainPermit(lease: ResourceLease, cleanup: ModelCleanup, confirmation?: Promise<boolean>): Promise<void> {
    const started = performance.now()
    const report = (outcome: 'uncertain' | 'confirmed' | 'rejected' | 'nonterminal'): void => {
      if (lease.operationId === undefined) return
      try {
        console.info(`[model-resource-cleanup] ${JSON.stringify({
          operationId: lease.operationId, stage: cleanup.stage, outcome, elapsedMs: Math.round(performance.now() - started),
        })}`)
      } catch { /* Logging failures cannot change permit ownership. */ }
    }
    report('uncertain')
    const uncertain = lease.uncertain()
    if (confirmation !== undefined) {
      const logger = this.ctx.logger
      void confirmation.then(async (closed) => {
        report(closed ? 'confirmed' : 'nonterminal')
        if (!closed) return
        await uncertain.catch(() => { /* confirmed quiescence can supersede an unacknowledged report */ })
        await lease.release()
      }, () => { report('rejected') }).catch(() => {
        logger.warn('Model resource completion after adapter close could not be acknowledged.')
      })
    }
    await uncertain
  }

  /**
   * Stream one model call as raw chunks (token-level deltas). Replay state is
   * retained only when the same adapter instance owns its historical provider
   * and the target provider. Final adapter selection remains fixed through
   * asynchronous exact-model resolution and dispatch. Adapter selection,
   * dispatch, and iteration failures become terminal `error` or `aborted`
   * finish chunks; middleware, nested-call, cleanup, and consumer failures
   * remain thrown.
   * Physical model calls retain their resource provider before middleware;
   * provider withdrawal or replacement refuses dispatch and returns any grant.
   * @param options - the full request; `options.provider` selects the adapter.
   * @returns the chunk stream wrapped by model or orchestration listeners for the captured registration.
   */
  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.streamWithRegistration(options)
  }

  private streamWithRegistration(
    options: GenerateOptions,
    prepared?: PreparedDispatch,
    middleware: 'llm/stream' | 'llm/delegated-stream' = 'llm/stream',
  ): AsyncIterable<StreamChunk> {
    const policy = captureModelPolicy(this.ctx)
    const resource = captureResourceOwner(this.ctx)
    const callKind = prepared?.registration.callKind ?? this.adapters.get(options.provider)?.callKind ?? 'model'
    const lifetime = callKind === 'model' ? policy.owner?.lifetimeSignal : undefined
    const request = lifetime === undefined ? options : {
      ...options, signal: options.signal === undefined ? lifetime : AbortSignal.any([options.signal, lifetime]),
    }
    if (request !== options) {
      if (Object.isFrozen(options)) Object.freeze(request)
      if (this.isAgentLoopRequest(options)) this.markAgentLoopRequest(request)
    }
    return guardTextThinkingStream(
      this.ctx.waterfall(
        this,
        streamEvent(callKind, middleware),
        request,
        () => this.adapterStream(request, policy, resource, callKind, prepared),
      ),
      { provider: options.provider, model: options.model, ...lifetime === undefined ? {} : { ownerSignal: lifetime } },
    )
  }
}

/** Refuse a conversation request addressed to a model that only serves another operation. */
function assertChatModel(model: LlmResolvedModelInfo): void {
  if (model.kind === undefined || model.kind === 'chat') return
  throw new LlmError(
    `Model "${model.provider}/${model.id}" is configured for ${model.kind} and cannot answer a conversation; select a chat model.`,
    'MODEL_KIND_UNSUPPORTED',
  )
}

/** Select middleware from the adapter generation's execution role. */
function streamEvent(
  kind: LlmCallKind,
  physical: 'llm/stream' | 'llm/delegated-stream',
): 'llm/stream' | 'llm/delegated-stream' | 'llm/orchestration' {
  switch (kind) {
    case 'model': return physical
    case 'orchestration': return 'llm/orchestration'
    /* v8 ignore next -- closed-union exhaustiveness guard */
    default: return assertNever(kind)
  }
}

/** Convert one adapter throw into the stream protocol's terminal outcome. */
function adapterFailureChunk(error: unknown, signal?: AbortSignal): StreamChunk {
  const failure = normalizeLlmFailure(error)
  return {
    type: 'finish',
    reason: signal?.aborted || failure.code === 'ABORTED'
      ? { kind: 'aborted', failure }
      : { kind: 'error', failure },
  }
}

/** Convert a signal's arbitrary reason into an Error for the stream boundary. */
function abortError(signal: AbortSignal): LlmError {
  const reason: unknown = signal.reason
  const message = reason instanceof Error && reason.message !== ''
    ? reason.message
    : typeof reason === 'string' && reason !== ''
      ? reason
      : 'LLM stream aborted by caller.'
  return new LlmError(message, 'ABORTED', { cause: reason })
}

/** Await one adapter demand while allowing caller cancellation to win the read. */
async function nextWithSignal<T>(
  iterator: AsyncIterator<T>,
  signal: AbortSignal | undefined,
): Promise<IteratorResult<T>> {
  if (signal?.aborted) throw abortError(signal)
  const next = Promise.resolve().then(() => {
    // Abort may arrive between the synchronous check and this microtask. Do
    // not invoke an adapter demand after that point; it can allocate or start
    // provider work that the caller has already abandoned.
    /* v8 ignore next -- this microtask race is covered by the outer abort
       race; a caller can cancel before the scheduled adapter demand runs. */
    if (signal?.aborted) throw abortError(signal)
    return iterator.next()
  })
  if (signal === undefined) return next
  return new Promise<IteratorResult<T>>((resolve, reject) => {
    let settled = false
    const finish = (): boolean => {
      if (settled) return false
      settled = true
      signal.removeEventListener('abort', onAbort)
      return true
    }
    const onAbort = (): void => {
      /* v8 ignore next -- the abort listener is removed when the first next() settlement wins. */
      if (finish()) reject(abortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    // A signal can fire between the initial check and listener installation;
    // AbortSignal does not replay that event for late listeners.
    /* v8 ignore next -- nothing yields between the initial aborted check and this subscription. */
    if (signal.aborted) onAbort()
    void next.then(
      (value) => {
        /* v8 ignore next -- an adapter resolving after cancellation has no consumer left. */
        if (finish()) resolve(value)
      },
      (error: unknown) => {
        if (finish()) {
          reject(error instanceof Error
            ? error
            : new Error('LLM adapter next() rejected with a non-Error value.', { cause: error }))
        }
      },
    )
  })
}

interface ModelCleanup {
  pending?: Promise<void>
  transport?: 'transport' | NonNullable<Parameters<LlmDeferCleanup>[1]>
  stage: 'adapter-start' | 'iterator' | 'missing-return' | NonNullable<ModelCleanup['transport']>
}

/** Await iterator cleanup without allowing a broken adapter to hang disposal. */
async function closeWithDeadline(closing: Promise<boolean>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new LlmError(`adapter stream cleanup exceeded ${String(timeoutMs)}ms`, 'ADAPTER_CLOSE_TIMEOUT'))
    }, timeoutMs)
  })
  try {
    return await Promise.race([closing, timeout])
  } finally {
    /* v8 ignore next -- setTimeout always returns a timer handle in supported runtimes. */
    if (timer !== undefined) clearTimeout(timer)
  }
}

interface AdapterCatalog {
  readonly lifetime: AbortController
  readonly reads: Set<Promise<readonly LlmModelInfo[]>>
}

interface AdapterRegistration {
  readonly adapter: LlmAdapter
  readonly callKind: LlmCallKind
  readonly provider: LlmProviderInfo
  readonly retryPolicy: ResolvedRetryPolicy
  readonly catalog: AdapterCatalog
}

interface PreparedDispatch {
  readonly registration: AdapterRegistration
  readonly config: LlmCallConfig
  readonly modelInfo: LlmResolvedModelInfo
  readonly dispatch: (
    options: GenerateOptions, dispatchRequest: LlmOperationDispatch, deferCleanup?: LlmDeferCleanup,
  ) => AsyncIterable<StreamChunk>
  readonly operation: LlmOperationInput | undefined
  readonly guard?: PreparedLlmCallGuard
}

interface PreparedCallState extends Omit<PreparedDispatch, 'dispatch' | 'operation'> {
  readonly adapterCall: PreparedAdapterCall
  readonly context: LlmModelContext | undefined
  readonly adapterDefaults: LlmCallConfigAdapterDefaults
}

export default LlmRuntime
