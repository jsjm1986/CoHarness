import type { HostDescription, IApiClient, HostFrame, MuxFrame, RpcError, RpcRequest } from './api.ts'
import { ApiTransportError } from './api.ts'
import { runtimeTargetKey } from '@deepseek-ai/dsh-host-apiproxy/api'
import { StreamTermination } from './stream-termination.ts'
import { DEFAULT_ENTRY_REQUEST_LIMIT } from '../browser-timing.ts'

/** Reconnect/backoff tunables (deployment-varying — no hardcoded tunables; these become the
 *  future `ctx.connection` plugin's Config). All fields optional; defaults below. */
export interface ConnectionConfig {
  /** First-retry backoff cap in ms (jittered: actual delay is cap/2..cap). */
  backoffBaseMs?: number
  /** Exponential growth factor per consecutive failed attempt. */
  backoffFactor?: number
  /** Upper bound for the backoff cap in ms. */
  backoffMaxMs?: number
  /** Cap on waiting for both streams' onOpen before onConnected, in ms. The strict handshake
   *  waits for mux+host stream establishment plus describe. */
  streamOpenTimeoutMs?: number
  /** Warn before cancelling a generation whose readiness handshake is stalled. */
  generationReadyWarnMs?: number
  /** Hard deadline for the readiness handshake. */
  generationReadyTimeoutMs?: number
  /** Concurrent explicit Runtime preparations admitted per browser document. */
  maxConcurrentEntryRequests?: number
}

const CONNECTION_DEFAULTS: Required<ConnectionConfig> = {
  backoffBaseMs: 500,
  backoffFactor: 2,
  backoffMaxMs: 10_000,
  streamOpenTimeoutMs: 3_000,
  generationReadyWarnMs: 3_000,
  generationReadyTimeoutMs: 15_000,
  maxConcurrentEntryRequests: DEFAULT_ENTRY_REQUEST_LIMIT,
}

const MAX_TIMER_DELAY_MS = 2_147_483_647

/** Resolve effective connection recovery timings.
 * @param config - requested connection settings.
 * @returns effective settings with defaults applied.
 */
export function resolveConnectionConfig(config: ConnectionConfig): Required<ConnectionConfig> {
  const resolved = { ...CONNECTION_DEFAULTS, ...config }
  if (!Number.isSafeInteger(resolved.maxConcurrentEntryRequests) || resolved.maxConcurrentEntryRequests < 1) {
    throw new RangeError('maxConcurrentEntryRequests must be a positive safe integer')
  }
  for (const [name, value] of [
    ['backoffBaseMs', resolved.backoffBaseMs],
    ['backoffMaxMs', resolved.backoffMaxMs],
    ['streamOpenTimeoutMs', resolved.streamOpenTimeoutMs],
    ['generationReadyWarnMs', resolved.generationReadyWarnMs],
    ['generationReadyTimeoutMs', resolved.generationReadyTimeoutMs],
  ] as const) {
    if (!Number.isFinite(value) || value <= 0 || value > MAX_TIMER_DELAY_MS) {
      throw new RangeError(`${name} must be a positive finite delay no greater than ${String(MAX_TIMER_DELAY_MS)}`)
    }
  }
  if (!Number.isFinite(resolved.backoffFactor) || resolved.backoffFactor <= 0) {
    throw new RangeError('backoffFactor must be a positive finite number')
  }
  if (resolved.backoffMaxMs < resolved.backoffBaseMs) {
    throw new RangeError('backoffMaxMs must be at least backoffBaseMs')
  }
  return resolved
}

/** Schedule one retry without aligning independent browser documents.
 * @param config - resolved retry timings.
 * @param attempt - consecutive failure count, starting at one.
 * @returns a jittered delay within the configured cap.
 */
export function connectionBackoffDelay(config: Required<ConnectionConfig>, attempt: number): number {
  const { backoffBaseMs, backoffFactor, backoffMaxMs } = config
  const cap = Math.min(backoffMaxMs, backoffBaseMs * backoffFactor ** Math.max(0, attempt - 1))
  return cap / 2 + Math.random() * (cap / 2)
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
    function done(): void {
      clearTimeout(t)
      signal.removeEventListener('abort', done)
      resolve()
    }
  })
}

/** Resolve when both streams open, the opening deadline elapses, or the generation aborts. */
function waitForReadiness<T>(
  ready: Promise<T>,
  warnMs: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (error?: Error, value?: T): void => {
      if (settled) return
      settled = true
      clearTimeout(warning)
      clearTimeout(timer)
      signal.removeEventListener('abort', aborted)
      if (error !== undefined) reject(error)
      else resolve(value as T)
    }
    const warning = setTimeout(() => {
      console.warn(`[connection] generation is still not ready after ${String(warnMs)}ms`)
    }, warnMs)
    const timer = setTimeout(() => {
      finish(new Error(`connection generation was not ready within ${String(timeoutMs)}ms`))
    }, timeoutMs)
    const aborted = (): void => { finish(new Error('connection generation aborted', { cause: signal.reason })) }
    signal.addEventListener('abort', aborted, { once: true })
    if (signal.aborted) aborted()
    void ready.then((value) => { finish(undefined, value) }, (error: unknown) => {
      finish(error instanceof Error ? error : new Error(String(error)))
    })
  })
}

/** Coarse connection state for the UI: 'connected' after each generation's handshake,
 *  'reconnecting' the moment the generation fails (covers the whole backoff+retry span). */
export type ConnectionState = 'connected' | 'reconnecting'

/** Source, cause and timing of the first failure in one Client connection generation. */
export interface ConnectionFailureDiagnostic {
  /** Local Controller counter; this does not identify a Host process generation. */
  readonly clientGeneration: number
  readonly source: 'mux' | 'host' | 'describe' | 'readiness'
  readonly cause: 'stream-eof' | 'queue-overflow' | 'rpc-error' | 'transport-rejection'
  readonly phase: 'opening' | 'connected'
  readonly elapsedMs: number
  /** Constructor name of the failure value; the message stays on the error itself. */
  readonly errorName?: string
  /** Constructor name of the failure's `cause` when it is itself an Error. */
  readonly causeName?: string
  /** Constructor name of the deepest Error in the cause chain. */
  readonly rootCauseName?: string
  /** HTTP status of a nested ApiTransportError cause; 0 means no response arrived. */
  readonly causeStatus?: number
  readonly connectedForMs?: number
  readonly closeCode?: number
  readonly wasClean?: boolean
}

/** Original failure retained for authorization consumers; diagnostics exclude its message and details. */
export type ConnectionFailure = ({ readonly kind: 'rpc'; readonly error: RpcError }
  | { readonly kind: 'transport'; readonly error: unknown }) & {
    readonly diagnostic?: ConnectionFailureDiagnostic
  }

class HandshakeRpcError extends Error {
  constructor(readonly error: RpcError) { super(`host.describe failed: ${error.code}: ${error.message}`) }
}

/** Frame sink callbacks: the Controller owns the physical streams; business dispatch belongs to
 *  SessionManager. */
export interface ConnectionSinks {
  onMuxEnvelope?: (envelope: RpcRequest<MuxFrame>) => void
  onHostEnvelope?: (envelope: RpcRequest<HostFrame>) => void
  /** Offer an authenticated reconnect's Mux frame to an existing read-only view before Host readiness.
   * @param envelope - next validated Mux frame.
   * @param description - fresh description of the same managed Runtime and computer.
   * @param signal - lifetime of this connection generation.
   * @returns true when consumed, so the normal replay skips this frame.
   */
  onResumeMuxEnvelope?: (envelope: RpcRequest<MuxFrame>, description: HostDescription, signal: AbortSignal) => boolean
  /** After each readiness handshake, including first connect, synchronously
   * withdraw prior-generation state before connected state or the Host description
   * is published. Buffered frames remain held until onConnected returns.
   * @param description - validated description for the ready generation.
   */
  onBeforeConnected?: (description: HostDescription) => void
  /** After each connection generation is established (both streams open + describe succeeded),
   * first connect included; buffered frames are released after this callback returns. */
  onConnected?: (description: HostDescription) => void
  /** Coarse state transitions (deduplicated: fires only on change). The initial pre-connect
   *  span reports nothing — the UI treats "no state yet" as connecting, not as an outage. */
  onStateChange?: (state: ConnectionState) => void
  /** Current-generation failure, before reconnect; old-generation outcomes are discarded. */
  onFailure?: (failure: ConnectionFailure) => void
}

/**
 * Opens both streams and keeps iterating (pull mode: nothing reads the socket and the tap
 * never fires unless someone for-awaits), reconnecting with exponential backoff on loss.
 * State (generation/attempt) is instance-private, never in the store.
 * The pump body feeds each frame to a sink (sink exceptions must
 * not kill the pump — a broken business layer must not drag down the connection layer).
 */
export class ConnectionController {
  private generation = 0
  private runToken = 0
  private attempt = 0
  private current: AbortController | null = null
  private backoff: AbortController | null = null
  private running = false
  private immediateRetry = false
  private lastState: ConnectionState | null = null
  private readonly config: Required<ConnectionConfig>

  constructor(
    private readonly api: IApiClient,
    private readonly sinks: ConnectionSinks = {},
    config: ConnectionConfig = {},
  ) {
    this.config = resolveConnectionConfig(config)
  }

  /** Idempotent: begin the connect/pump/reconnect loop. */
  start(): void {
    if (this.running) return
    this.running = true
    const token = ++this.runToken
    void this.loop(token)
  }

  /** Stop the loop and abort the current generation's streams. */
  stop(): void {
    this.running = false
    this.immediateRetry = false
    this.lastState = null
    this.runToken += 1
    this.current?.abort()
    this.current = null
    this.backoff?.abort()
    this.backoff = null
  }

  /** Reset retry delay and replace the current generation without waiting for backoff. */
  reconnect(): void {
    if (!this.running) return
    this.attempt = 0
    this.immediateRetry = this.backoff === null
    this.emitState('reconnecting')
    this.current?.abort()
    this.backoff?.abort()
  }


  /** Read through a method: stop() flips the flag across awaits, so narrowing from the loop condition must not stick. */
  private isRunning(token?: number): boolean {
    return this.running && (token === undefined || token === this.runToken)
  }

  /** Re-read both mutable liveness guards after a potentially reentrant sink. */
  private isGenerationActive(controller: AbortController, token: number): boolean {
    return this.isRunning(token) && !controller.signal.aborted
  }

  private async loop(token: number): Promise<void> {
    let verifiedMuxTarget: HostDescription['runtimeTarget']
    while (this.isRunning(token)) {
      const gen = ++this.generation
      const startedAt = performance.now()
      const ac = new AbortController()
      this.current = ac
      let connectedAt: number | undefined
      let firstFailure: ConnectionFailureDiagnostic | undefined

      // Stream carriers can deliver a generation's replay before the unary
      // readiness handshake settles. Keep those frames out of the business
      // layer until onConnected has let consumers clear stale generation
      // state; otherwise a replayed pending interaction can be cleared by
      // the reconnect resync that follows the handshake.
      let ready = false
      // Keep the initial replay behind the connected callback, while allowing
      // the callback itself to start the runtime's unary baseline pulls. A
      // callback can synchronously re-enter a fake carrier, so the release
      // flag also keeps those frames ordered behind the already-buffered replay.
      let releasing = false
      const isLive = () => this.isGenerationActive(ac, token)
      let muxResume: HostDescription | undefined
      const buffered: Array<
        | { kind: 'mux'; envelope: RpcRequest<MuxFrame> }
        | { kind: 'host'; envelope: RpcRequest<HostFrame> }
      > = []
      const consumeResumedMux = (envelope: RpcRequest<MuxFrame>): boolean => {
        if (muxResume === undefined) return false
        const description = muxResume
        let consumed = false
        this.callSink(() => { consumed = this.sinks.onResumeMuxEnvelope?.(envelope, description, ac.signal) === true })
        return consumed
      }
      const dispatchMux = (envelope: RpcRequest<MuxFrame>): void => {
        if (!ready || releasing) {
          if (!isLive()) return
          if ((releasing || !consumeResumedMux(envelope)) && this.isGenerationActive(ac, token)) {
            buffered.push({ kind: 'mux', envelope })
          }
          return
        }
        if (!isLive()) return
        this.callSink(() => { this.sinks.onMuxEnvelope?.(envelope) })
      }
      const dispatchHost = (envelope: RpcRequest<HostFrame>): void => {
        if (!ready || releasing) {
          if (isLive()) buffered.push({ kind: 'host', envelope })
          return
        }
        if (!isLive()) return
        this.callSink(() => { this.sinks.onHostEnvelope?.(envelope) })
      }

      /* v8 ignore next -- initializer placeholder: the Promise executor
       * below runs synchronously and replaces it before anyone can call it. */
      let muxOpened = (): void => {}
      /* v8 ignore next -- same placeholder pattern as muxOpened. */
      let hostOpened = (): void => {}
      const muxOpen = new Promise<void>((resolve) => { muxOpened = resolve })
      const hostOpen = new Promise<void>((resolve) => { hostOpened = resolve })

      const reportFailure = (failure: ConnectionFailure, source: ConnectionFailureDiagnostic['source']): void => {
        if (firstFailure !== undefined || !isLive()) return
        const now = performance.now()
        const termination = failure.kind === 'transport' && failure.error instanceof StreamTermination ? failure.error : undefined
        const diagnostic: ConnectionFailureDiagnostic = {
          clientGeneration: gen, source,
          cause: failure.kind === 'rpc' ? 'rpc-error' : termination?.kind ?? 'transport-rejection',
          phase: connectedAt === undefined ? 'opening' : 'connected',
          elapsedMs: now - startedAt,
          ...(connectedAt === undefined ? {} : { connectedForMs: now - connectedAt }),
          ...(termination?.closure === undefined ? {} : {
            closeCode: termination.closure.closeCode, wasClean: termination.closure.wasClean,
          }),
          ...(failure.kind === 'transport' && failure.error instanceof Error ? {
            errorName: failure.error.name,
            ...(failure.error.cause instanceof Error ? { causeName: failure.error.cause.name } : {}),
            ...(failure.error.cause instanceof ApiTransportError ? { causeStatus: failure.error.cause.status } : {}),
            rootCauseName: (() => {
              let root = failure.error
              for (let depth = 0; depth < 8 && root.cause instanceof Error; depth += 1) root = root.cause
              return root.name
            })(),
          } : {}),
        }
        firstFailure = diagnostic
        this.callSink(() => { this.sinks.onFailure?.({ ...failure, diagnostic }) })
      }
      const ended = new Promise<void>((resolve) => {
        ac.signal.addEventListener('abort', () => {
          buffered.length = 0
          resolve()
        }, { once: true })
      })
      const settle = (): void => { ac.abort() }
      void this.pumpStream(() => this.api.events.mux({}, ac.signal, muxOpened), ac.signal, dispatchMux, settle,
        (failure) => { reportFailure(failure, 'mux') })
      void this.pumpStream(() => this.api.events.host({}, ac.signal, hostOpened), ac.signal, dispatchHost, settle,
        (failure) => { reportFailure(failure, 'host') })

      let readinessFailureSource: 'describe' | 'readiness' = 'describe'
      try {
        // Strict readiness handshake: describe proves unary reachability, onOpen
        // proves each physical stream is established before any frame —
        // only then may onConnected fire, so the resync it triggers cannot outrun the
        // subscribed baseline. The timeout guards against a carrier that never fires onOpen
        // (see ConnectionConfig.streamOpenTimeoutMs).
        const describe = this.api.host.describe({}, ac.signal).then(({ result }) => {
          if (!result.ok) throw new HandshakeRpcError(result.error)
          if (result.value.executionAuthorityRequired === true && result.value.runtimeTarget === undefined) {
            throw new Error('Managed Host did not declare its runtime identity')
          }
          return result.value
        }).catch((error: unknown) => { readinessFailureSource = 'describe'; throw error })
        readinessFailureSource = 'readiness'
        const muxReady = Promise.all([describe, muxOpen]).then(([description]) => {
          const next = description.runtimeTarget
          if (this.sinks.onResumeMuxEnvelope === undefined || description.executionAuthorityRequired !== true
            || next?.runtimeId === undefined || next.nodeId === undefined
            || !isLive()) return description
          if (verifiedMuxTarget === undefined) {
            verifiedMuxTarget = next
            return description
          }
          if (next.nodeId !== verifiedMuxTarget.nodeId || runtimeTargetKey(next) !== runtimeTargetKey(verifiedMuxTarget)) return description
          // Keep deferred Host and interaction frames in their original order.
          muxResume = description
          releasing = true
          let retained = 0
          for (const item of buffered) {
            if (!isLive()) break
            if (item.kind === 'host' || !consumeResumedMux(item.envelope)) buffered[retained++] = item
          }
          buffered.length = this.isGenerationActive(ac, token) ? retained : 0
          releasing = false
          return description
        })
        const handshake = Promise.all([muxReady, hostOpen])
        const [description] = await waitForReadiness(handshake, this.config.generationReadyWarnMs,
          Math.max(this.config.streamOpenTimeoutMs, this.config.generationReadyTimeoutMs), ac.signal)
        if (ac.signal.aborted) throw new Error('generation aborted during readiness handshake')
        this.callSink(() => { this.sinks.onBeforeConnected?.(description) })
        if (this.isGenerationActive(ac, token)) {
          this.attempt = 0
          connectedAt = performance.now()
          this.emitState('connected')
          // A state sink may synchronously stop this controller. Do not publish
          // a description for a generation that no longer exists afterward.
          if (this.isGenerationActive(ac, token)) {
            // Open the live generation before invoking onConnected so its
            // synchronous baseline pulls are not held behind the replay gate.
            // `releasing` keeps any re-entrant stream delivery ordered until the
            // callback has returned and the captured replay is flushed.
            ready = true
            releasing = true
            this.callSink(() => { this.sinks.onConnected?.(description) })
            releasing = false
            if (this.isGenerationActive(ac, token)) {
              for (const item of buffered.splice(0)) {
                if (!this.isGenerationActive(ac, token)) {
                  buffered.length = 0
                  break
                }
                if (item.kind === 'mux') dispatchMux(item.envelope)
                else dispatchHost(item.envelope)
              }
            }
          }
        }
      } catch (error: unknown) {
        reportFailure(error instanceof HandshakeRpcError ? { kind: 'rpc', error: error.error } : { kind: 'transport', error },
          error instanceof HandshakeRpcError ? 'describe' : readinessFailureSource)
        // Every failure converges on the same generation cancellation and backoff.
        ac.abort()
      }

      await ended
      if (!this.isRunning(token)) return
      if (this.immediateRetry) {
        this.immediateRetry = false
        this.attempt = 0
        continue
      }
      this.emitState('reconnecting')
      this.attempt += 1
      console.warn(`[web-runtime] connection lost, retry #${this.attempt}${firstFailure === undefined ? '' : ` ${JSON.stringify(firstFailure)}`}`)
      const idle = new AbortController()
      this.backoff = idle
      await sleep(connectionBackoffDelay(this.config, this.attempt), idle.signal)
      if (this.backoff === idle) this.backoff = null
    }
  }

  /** Deduplicated state emission (sink isolation applies). */
  private emitState(state: ConnectionState): void {
    if (this.lastState === state) return
    this.lastState = state
    this.callSink(() => this.sinks.onStateChange?.(state))
  }

  private async pumpStream<F extends MuxFrame | HostFrame>(
    openStream: () => AsyncIterable<RpcRequest<F>>,
    signal: AbortSignal,
    sink: ((envelope: RpcRequest<F>) => void) | undefined,
    onEnd: () => void,
    reportFailure: (failure: ConnectionFailure) => void,
  ): Promise<void> {
    let iterator: AsyncIterator<RpcRequest<F>> | undefined
    let finished = false
    let cancelRead: (() => void) | undefined
    const isAborted = (): boolean => signal.aborted
    const cancel = (): void => { cancelRead?.() }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      if (isAborted()) return
      const source = iterator = openStream()[Symbol.asyncIterator]()
      while (!isAborted()) {
        const frame = await new Promise<IteratorResult<RpcRequest<F>> | undefined>((resolve, reject) => {
          cancelRead = () => { resolve(undefined) }
          void Promise.resolve(source.next()).then(resolve, reject)
        })
        cancelRead = undefined
        if (frame === undefined || isAborted()) break
        if (frame.done === true) {
          finished = true
          break
        }
        const envelope = frame.value
        if (envelope.payload.type === 'stream/error') {
          reportFailure({ kind: 'rpc', error: envelope.payload.error })
          break
        }
        if (sink !== undefined) this.callSink(() => { sink(envelope) })
      }
      if (!isAborted()) reportFailure({ kind: 'transport', error: new StreamTermination('stream-eof') })
    } catch (error: unknown) {
      if (!isAborted()) reportFailure({ kind: 'transport', error })
    } finally {
      signal.removeEventListener('abort', cancel)
      onEnd()
      // A custom transport may leave next() and return() pending after abort.
      // Request cleanup without making the next generation await it.
      if (!finished && iterator !== undefined) {
        const source = iterator
        void Promise.resolve().then(() => source.return?.()).catch(() => { /* this generation already ended */ })
      }
    }
  }

  /** Sink exception isolation: a business-layer throw is logged only, never affecting pump or reconnect semantics. */
  private callSink(fn: () => void): void {
    try {
      fn()
    } catch (error) {
      console.error('[web-runtime] connection sink threw:', error)
    }
  }
}
