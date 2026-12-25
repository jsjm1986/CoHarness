/** Host controller that owns the Inspector Worker and Host observation source. */

import { randomBytes, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { MessageChannel, Worker, type MessagePort, type WorkerOptions } from 'node:worker_threads'
import type { InspectorClientBootstrap, InspectorWorkerBoot, InspectorWorkerConfig } from '../../shared/bridge/messages/control.ts'
import { INSPECTOR_PROTOCOL_VERSION } from '../../shared/bridge/version.ts'
import type { InspectorConnection } from '../../shared/bridge/publisher.ts'
import { installFetchObserver, NETWORK_TOPICS, type FetchObserver } from '../inspection/network.ts'
import { HostInspectorSource } from './transport.ts'
import { InspectorWorkerLifecycle } from './lifecycle.ts'
import type ResourceBudget from '@deepseek-ai/dsh-resource-budget'
import { disposeInspectorResources } from '../../shared/dispose.ts'
import { MAX_STALL_PROFILES } from '../../shared/stalls.ts'
import { captureChannel, type Captures } from './captures.ts'

/** Node accountant and caller cancellation for one infrastructure Worker startup. */
export interface InspectorAdmission {
  /** Captured node accountant; independent library callers may omit it. */
  readonly budget: Pick<ResourceBudget, 'acquire'> | undefined
  /** Cancels allocation and readiness, without closing an already published handle. */
  readonly signal?: AbortSignal
  /** Synchronously verifies the caller's retained resource owner immediately before native allocation. */
  readonly assertOwnership?: () => void
}

/** Failed startup whose resource cleanup remains owned by the caller. */
export class InspectorStartupCleanupError extends Error {
  /**
   * @param cleanup - retry resource completion and any required Worker shutdown.
   * @param cause - startup and cleanup failures.
   */
  constructor(readonly cleanup: () => Promise<void>, cause: unknown) {
    super('inspector: startup cleanup could not be confirmed', { cause })
  }
}

const DEFAULT_MAX_REQUEST_BODY_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_RESPONSE_BODY_BYTES = 32 * 1024 * 1024
const DEFAULT_MAX_BODY_CHUNK_BYTES = 48 * 1024
const DEFAULT_MAX_JOURNAL_BYTES = 256 * 1024 * 1024
const DEFAULT_MAX_RETAINED_REQUESTS = 2_000
const DEFAULT_MAX_SOURCE_FRAME_BYTES = 128 * 1024
const DEFAULT_MAX_SOURCE_RECORDS_PER_FRAME = 128
const DEFAULT_MAX_QUEUED_RECORDS = 2_048
const DEFAULT_MAX_QUEUED_BYTES = 16 * 1024 * 1024
/** Maximum Worker timeout that fits the host timer's signed 32-bit millisecond delay. */
export const MAX_WORKER_TIMEOUT_MS = 2_147_483_647
const DEFAULT_STARTUP_TIMEOUT_MS = 10_000
const DEFAULT_STOP_TIMEOUT_MS = 5_000
const DEFAULT_CLIENT_RECONNECT_BASE_MS = 250
const DEFAULT_CLIENT_RECONNECT_MAX_MS = 5_000
const DEFAULT_CLIENT_RUNTIME_TIMEOUT_MS = 30_000
const DEFAULT_QUERY_TIMEOUT_MS = 10_000
const DEFAULT_MAX_CLIENT_RUNTIME_OBJECTS = 10_000
const DEFAULT_MAX_CLIENT_RUNTIME_PROPERTIES = 2_000
const DEFAULT_MAX_CLIENT_SOURCE_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_CORDIS_NODES = 2_048
const DEFAULT_MAX_DISCONNECTED_CORDIS_TREES = 8

const DEFAULT_STALL_THRESHOLD_MS = 200
const DEFAULT_STALL_HEARTBEAT_INTERVAL_MS = 50
const DEFAULT_STALL_SAMPLING_INTERVAL_US = 5_000
const DEFAULT_STALL_WINDOW_MS = 10_000
const DEFAULT_STALL_MAX_CAPTURE_MS = 10_000
const DEFAULT_MAX_STALL_PROFILES = MAX_STALL_PROFILES

/** User-facing Host options; every memory and lifecycle bound is configurable. */
export interface InspectorOptions {
  /** Loopback address used by the Worker HTTP and WebSocket endpoint. */
  readonly host?: '127.0.0.1'
  /** First port to bind; occupied ports advance until one is available. */
  readonly port?: number
  /** Additional exact browser origins admitted to the Client ingest socket. */
  readonly clientOrigins?: readonly string[]
  /** Whether to observe calls made through the current global fetch function. */
  readonly captureFetch?: boolean
  /** Maximum request-body prefix retained for one fetch. */
  readonly maxRequestBodyBytes?: number
  /** Maximum response-body prefix retained for one fetch. */
  readonly maxResponseBodyBytes?: number
  /** Maximum raw bytes encoded into one body observation. */
  readonly maxBodyChunkBytes?: number
  /** Maximum total request and response body bytes retained by the Worker. */
  readonly maxJournalBytes?: number
  /** Maximum active and completed fetch requests retained by the Worker. */
  readonly maxRetainedRequests?: number
  /** Maximum encoded bytes accepted in one source transport frame. */
  readonly maxSourceFrameBytes?: number
  /** Maximum observation records accepted in one source batch. */
  readonly maxSourceRecordsPerFrame?: number
  /** Maximum records waiting in one producer queue. */
  readonly maxQueuedRecords?: number
  /** Maximum encoded bytes waiting in one producer queue. */
  readonly maxQueuedBytes?: number
  /** Time for the Worker to become ready, from 1 to 2,147,483,647 milliseconds. */
  readonly startupTimeoutMs?: number
  /** Grace period before terminating a stopping Worker, from 1 to 2,147,483,647 milliseconds. */
  readonly stopTimeoutMs?: number
  /** Initial upper bound for randomized Client reconnect delay. */
  readonly clientReconnectBaseMs?: number
  /** Maximum upper bound for randomized Client reconnect delay. */
  readonly clientReconnectMaxMs?: number
  /** Deadline for one Worker-to-Client Runtime or Sources request. */
  readonly clientRuntimeTimeoutMs?: number
  /** Deadline for one non-CDP semantic query. */
  readonly queryTimeoutMs?: number
  /** Maximum live object handles retained per Client Runtime session. */
  readonly maxClientRuntimeObjects?: number
  /** Maximum descriptors returned by one Client property request. */
  readonly maxClientRuntimeProperties?: number
  /** Maximum encoded bytes read for one Client script or source map. */
  readonly maxClientSourceBytes?: number
  /** Maximum Context and Fiber nodes retained in one realm snapshot. */
  readonly maxCordisNodes?: number
  /** Disconnected Cordis snapshots retained after their live realm closes. */
  readonly maxDisconnectedCordisTrees?: number
  /** Whether to keep a rolling CPU profile of the Host main thread and retain the profile covering each stall. */
  readonly profileStalls?: boolean
  /** Host main-thread heartbeat gap, in milliseconds, that counts as a stall. */
  readonly stallThresholdMs?: number
  /** Host heartbeat and Worker polling interval in milliseconds; smaller than `stallThresholdMs`. */
  readonly stallHeartbeatIntervalMs?: number
  /** V8 sampling interval, in microseconds, of the stall profile. */
  readonly stallSamplingIntervalUs?: number
  /** Stall-free profile length, in milliseconds, after which the profile is discarded and restarted. */
  readonly stallWindowMs?: number
  /** Stall length, in milliseconds, at which the profile is captured while the stall continues. */
  readonly stallMaxCaptureMs?: number
  /** Captured stall profiles retained for DevTools connections. */
  readonly maxStallProfiles?: number
}

/** Fully resolved options used by one running Inspector. */
export interface InspectorSpec {
  readonly host: '127.0.0.1'
  readonly port: number
  readonly clientOrigins: readonly string[]
  readonly captureFetch: boolean
  readonly maxRequestBodyBytes: number
  readonly maxResponseBodyBytes: number
  readonly maxBodyChunkBytes: number
  readonly maxJournalBytes: number
  readonly maxRetainedRequests: number
  readonly maxSourceFrameBytes: number
  readonly maxSourceRecordsPerFrame: number
  readonly maxQueuedRecords: number
  readonly maxQueuedBytes: number
  readonly startupTimeoutMs: number
  readonly stopTimeoutMs: number
  readonly clientReconnectBaseMs: number
  readonly clientReconnectMaxMs: number
  readonly clientRuntimeTimeoutMs: number
  readonly queryTimeoutMs: number
  readonly maxClientRuntimeObjects: number
  readonly maxClientRuntimeProperties: number
  readonly maxClientSourceBytes: number
  readonly maxCordisNodes: number
  readonly maxDisconnectedCordisTrees: number
  readonly profileStalls: boolean
  readonly stallThresholdMs: number
  readonly stallHeartbeatIntervalMs: number
  readonly stallSamplingIntervalUs: number
  readonly stallWindowMs: number
  readonly stallMaxCaptureMs: number
  readonly maxStallProfiles: number
}

/** Addresses and browser bootstrap of one bound Worker. */
export interface InspectorEndpoint {
  readonly httpUrl: string
  readonly webSocketDebuggerUrl: string
  readonly devtoolsFrontendUrl: string
  readonly client: InspectorClientBootstrap
}

/** Running Host-side Inspector owner. */
export interface InspectorHandle {
  readonly endpoint: InspectorEndpoint
  readonly source: InspectorConnection
  /** Process-local access to bounded CPU profiles, when explicitly enabled. */
  readonly captures?: Captures
  /**
   * Stop capture, await physical Worker exit and confirm resource completion.
   * @returns Completion after shutdown and accounting acknowledgement; retry a rejection through this handle.
   */
  close(): Promise<void>
}

/**
 * Resolve and validate all deployment-varying Inspector choices.
 * @param options - Partial caller configuration.
 * @returns A complete immutable configuration.
 */
export function resolveInspectorOptions(options: InspectorOptions = {}): InspectorSpec {
  const spec: InspectorSpec = {
    host: options.host ?? '127.0.0.1',
    port: natural(options.port ?? 0, 'port', true),
    clientOrigins: [...(options.clientOrigins ?? [])],
    captureFetch: options.captureFetch ?? true,
    maxRequestBodyBytes: natural(options.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES, 'maxRequestBodyBytes'),
    maxResponseBodyBytes: natural(options.maxResponseBodyBytes ?? DEFAULT_MAX_RESPONSE_BODY_BYTES, 'maxResponseBodyBytes'),
    maxBodyChunkBytes: natural(options.maxBodyChunkBytes ?? DEFAULT_MAX_BODY_CHUNK_BYTES, 'maxBodyChunkBytes'),
    maxJournalBytes: natural(options.maxJournalBytes ?? DEFAULT_MAX_JOURNAL_BYTES, 'maxJournalBytes'),
    maxRetainedRequests: natural(options.maxRetainedRequests ?? DEFAULT_MAX_RETAINED_REQUESTS, 'maxRetainedRequests'),
    maxSourceFrameBytes: natural(options.maxSourceFrameBytes ?? DEFAULT_MAX_SOURCE_FRAME_BYTES, 'maxSourceFrameBytes'),
    maxSourceRecordsPerFrame: natural(options.maxSourceRecordsPerFrame ?? DEFAULT_MAX_SOURCE_RECORDS_PER_FRAME, 'maxSourceRecordsPerFrame'),
    maxQueuedRecords: natural(options.maxQueuedRecords ?? DEFAULT_MAX_QUEUED_RECORDS, 'maxQueuedRecords'),
    maxQueuedBytes: natural(options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES, 'maxQueuedBytes'),
    startupTimeoutMs: natural(options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS, 'startupTimeoutMs'),
    stopTimeoutMs: natural(options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS, 'stopTimeoutMs'),
    clientReconnectBaseMs: natural(options.clientReconnectBaseMs ?? DEFAULT_CLIENT_RECONNECT_BASE_MS, 'clientReconnectBaseMs'),
    clientReconnectMaxMs: natural(options.clientReconnectMaxMs ?? DEFAULT_CLIENT_RECONNECT_MAX_MS, 'clientReconnectMaxMs'),
    clientRuntimeTimeoutMs: natural(options.clientRuntimeTimeoutMs ?? DEFAULT_CLIENT_RUNTIME_TIMEOUT_MS, 'clientRuntimeTimeoutMs'),
    queryTimeoutMs: natural(options.queryTimeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS, 'queryTimeoutMs'),
    maxClientRuntimeObjects: natural(options.maxClientRuntimeObjects ?? DEFAULT_MAX_CLIENT_RUNTIME_OBJECTS, 'maxClientRuntimeObjects'),
    maxClientRuntimeProperties: natural(options.maxClientRuntimeProperties ?? DEFAULT_MAX_CLIENT_RUNTIME_PROPERTIES, 'maxClientRuntimeProperties'),
    maxClientSourceBytes: natural(options.maxClientSourceBytes ?? DEFAULT_MAX_CLIENT_SOURCE_BYTES, 'maxClientSourceBytes'),
    maxCordisNodes: natural(options.maxCordisNodes ?? DEFAULT_MAX_CORDIS_NODES, 'maxCordisNodes'),
    maxDisconnectedCordisTrees: natural(
      options.maxDisconnectedCordisTrees ?? DEFAULT_MAX_DISCONNECTED_CORDIS_TREES,
      'maxDisconnectedCordisTrees',
      true,
    ),
    profileStalls: options.profileStalls ?? false,
    stallThresholdMs: natural(options.stallThresholdMs ?? DEFAULT_STALL_THRESHOLD_MS, 'stallThresholdMs'),
    stallHeartbeatIntervalMs: natural(
      options.stallHeartbeatIntervalMs ?? DEFAULT_STALL_HEARTBEAT_INTERVAL_MS,
      'stallHeartbeatIntervalMs',
    ),
    stallSamplingIntervalUs: natural(options.stallSamplingIntervalUs ?? DEFAULT_STALL_SAMPLING_INTERVAL_US, 'stallSamplingIntervalUs'),
    stallWindowMs: natural(options.stallWindowMs ?? DEFAULT_STALL_WINDOW_MS, 'stallWindowMs'),
    stallMaxCaptureMs: natural(options.stallMaxCaptureMs ?? DEFAULT_STALL_MAX_CAPTURE_MS, 'stallMaxCaptureMs'),
    maxStallProfiles: natural(options.maxStallProfiles ?? DEFAULT_MAX_STALL_PROFILES, 'maxStallProfiles'),
  }
  if (spec.port > 65_535) throw new Error('inspector: port must not exceed 65535')
  for (const name of ['startupTimeoutMs', 'stopTimeoutMs'] as const) {
    if (spec[name] > MAX_WORKER_TIMEOUT_MS) throw new Error(`inspector: ${name} must not exceed ${String(MAX_WORKER_TIMEOUT_MS)}ms`)
  }
  const largestEncodedChunk = Math.ceil(spec.maxBodyChunkBytes / 3) * 4 + 4_096
  if (largestEncodedChunk > spec.maxSourceFrameBytes) {
    throw new Error('inspector: maxSourceFrameBytes cannot carry one base64 body chunk')
  }
  if (typeof spec.profileStalls !== 'boolean') throw new TypeError('inspector: profileStalls must be boolean')
  if (spec.maxStallProfiles > MAX_STALL_PROFILES) throw new RangeError('inspector: maxStallProfiles exceeds the retention limit')
  if (spec.stallHeartbeatIntervalMs >= spec.stallThresholdMs || spec.stallThresholdMs > spec.stallMaxCaptureMs) {
    throw new RangeError('inspector: require stallHeartbeatIntervalMs < stallThresholdMs <= stallMaxCaptureMs')
  }
  for (const key of ['stallMaxCaptureMs', 'stallWindowMs', 'stallSamplingIntervalUs'] as const) {
    if (spec[key] > MAX_WORKER_TIMEOUT_MS) throw new RangeError(`inspector: ${key} exceeds timer range`)
  }
  if (spec.clientReconnectMaxMs < spec.clientReconnectBaseMs) {
    throw new Error('inspector: clientReconnectMaxMs must be at least clientReconnectBaseMs')
  }
  for (const origin of spec.clientOrigins) {
    if (new URL(origin).origin !== origin) throw new Error(`inspector: client origin must be canonical: ${origin}`)
  }
  return spec
}

/**
 * Start the Worker, create the Host source, and install full fetch capture by default.
 * @param options - Partial caller configuration.
 * @param admission - Optional node process admission and startup cancellation.
 * @returns The ready endpoint and its quiescent shutdown handle.
 */
export async function startInspector(options: InspectorOptions = {}, admission?: InspectorAdmission): Promise<InspectorHandle> {
  const spec = resolveInspectorOptions(options)
  admission?.signal?.throwIfAborted()
  const lease = await admission?.budget?.acquire({
    kind: 'process', origin: 'infrastructure',
    ...admission.signal === undefined ? {} : { signal: admission.signal },
  })
  const signals = [admission?.signal, lease?.signal].filter((signal): signal is AbortSignal => signal !== undefined)
  const opening = AbortSignal.any(signals)
  try {
    opening.throwIfAborted()
    admission?.assertOwnership?.()
    opening.throwIfAborted()
  } catch (error) {
    let completing: Promise<void> | undefined
    const cleanup = (): Promise<void> => completing ??= Promise.resolve().then(async () => { await lease?.release() })
      .catch((failure: unknown) => { completing = undefined; throw failure })
    try { await cleanup() } catch (failure) {
      throw new InspectorStartupCleanupError(cleanup, new AggregateError([error, failure], 'inspector: unused resource completion failed'))
    }
    throw error
  }
  const channel = new MessageChannel()
  const clientProtocol = `dsh-inspector-v${String(INSPECTOR_PROTOCOL_VERSION)}-${randomBytes(32).toString('base64url')}`
  const config: InspectorWorkerConfig = {
    host: spec.host,
    startPort: spec.port,
    targetId: randomUUID(),
    clientToken: clientProtocol,
    clientOrigins: spec.clientOrigins,
    maxSourceFrameBytes: spec.maxSourceFrameBytes,
    maxSourceRecordsPerFrame: spec.maxSourceRecordsPerFrame,
    maxRetainedRequests: spec.maxRetainedRequests,
    maxJournalBytes: spec.maxJournalBytes,
    clientRuntimeTimeoutMs: spec.clientRuntimeTimeoutMs,
    maxClientSourceBytes: spec.maxClientSourceBytes,
    maxCordisNodes: spec.maxCordisNodes,
    maxDisconnectedCordisTrees: spec.maxDisconnectedCordisTrees,
  }
  const capture = spec.profileStalls ? captureChannel(spec) : undefined
  const boot: InspectorWorkerBoot<MessagePort> = {
    config, hostSourcePort: channel.port2, ...(capture && { stall: capture.worker }),
  }
  let worker: Worker
  try { worker = spawnWorker(boot) } catch (error) {
    capture?.stop()
    channel.port1.close()
    channel.port2.close()
    await lease?.uncertain()
    throw error
  }
  if (capture) worker.once('exit', capture.stop)
  const lifecycle = new InspectorWorkerLifecycle(worker, lease)
  const rollback = async (error: unknown, disposeSource: () => void): Promise<never> => {
    capture?.stop()
    const cleanup = () => disposeInspectorResources([disposeSource], () => lifecycle.terminate(), 'inspector: startup rollback failed')
    try { await cleanup() } catch (cleanupError) {
      throw new InspectorStartupCleanupError(cleanup, new AggregateError([error, cleanupError], 'inspector: startup failed'))
    }
    throw error
  }
  let source: HostInspectorSource
  try {
    source = new HostInspectorSource(channel.port1, {
      label: 'Host',
      topics: ['*', ...NETWORK_TOPICS],
      maxQueuedRecords: spec.maxQueuedRecords,
      maxQueuedBytes: spec.maxQueuedBytes,
      maxRecordsPerFrame: spec.maxSourceRecordsPerFrame,
      maxFrameBytes: spec.maxSourceFrameBytes,
      queryTimeoutMs: spec.queryTimeoutMs,
    })
  } catch (error) {
    return rollback(error, () => { channel.port1.close() })
  }

  const ready = await lifecycle.waitForReady(spec.startupTimeoutMs, opening)
    .catch((error: unknown) => rollback(error, () => { source.close() }))
  const authority = `${ready.host}:${String(ready.port)}`
  const endpoint: InspectorEndpoint = {
    httpUrl: `http://${authority}/`,
    webSocketDebuggerUrl: `ws://${authority}/devtools/page/${ready.targetId}`,
    devtoolsFrontendUrl: `devtools://devtools/bundled/devtools_app.html?ws=${authority}/devtools/page/${ready.targetId}&panel=elements&noJavaScriptCompletion=true`,
    client: {
      endpoint: `ws://${authority}/ingest`,
      protocol: clientProtocol,
      clientOrigins: spec.clientOrigins,
      maxQueuedRecords: spec.maxQueuedRecords,
      maxQueuedBytes: spec.maxQueuedBytes,
      maxRecordsPerFrame: spec.maxSourceRecordsPerFrame,
      maxFrameBytes: spec.maxSourceFrameBytes,
      reconnectBaseMs: spec.clientReconnectBaseMs,
      reconnectMaxMs: spec.clientReconnectMaxMs,
      queryTimeoutMs: spec.queryTimeoutMs,
      maxRuntimeObjectsPerSession: spec.maxClientRuntimeObjects,
      maxRuntimePropertiesPerResult: spec.maxClientRuntimeProperties,
      maxClientSourceBytes: spec.maxClientSourceBytes,
      maxCordisNodes: spec.maxCordisNodes,
    },
  }
  let fetchObserver: FetchObserver | undefined
  try {
    fetchObserver = spec.captureFetch
      ? installFetchObserver(source, {
        maxRequestBodyBytes: spec.maxRequestBodyBytes,
        maxResponseBodyBytes: spec.maxResponseBodyBytes,
        maxChunkBytes: spec.maxBodyChunkBytes,
      })
      : undefined
  } catch (error) {
    return rollback(error, () => { source.close() })
  }

  lifecycle.markRunning((error) => {
    try {
      source.close()
    } catch (closeError) {
      console.error('dsh inspector: Host source cleanup after Worker failure failed', closeError)
    }
    void fetchObserver?.stop().catch((stopError: unknown) => {
      console.error('dsh inspector: fetch cleanup after Worker failure failed', stopError)
    })
    console.error('dsh inspector: Worker stopped unexpectedly', error)
  })

  let closing: Promise<void> | undefined
  const close = (): Promise<void> => closing ??= closeInspector(lifecycle, source, fetchObserver, spec.stopTimeoutMs)
    .then(() => { lease?.signal.removeEventListener('abort', cancelLease) })
    .catch((error: unknown) => { closing = undefined; throw error })
  const cancelLease = (): void => {
    void close().catch((error: unknown) => { console.error('dsh inspector: withdrawn Worker cleanup failed', error) })
  }
  lease?.signal.addEventListener('abort', cancelLease, { once: true })
  if (opening.aborted) {
    try { await close() } catch (error) {
      throw new InspectorStartupCleanupError(close, new AggregateError([opening.reason, error], 'inspector: startup cancellation and cleanup failed'))
    }
    opening.throwIfAborted()
  }
  return {
    endpoint,
    source,
    ...(capture && { captures: capture.reader }),
    close: () => { capture?.stop(); return close() },
  }
}

function spawnWorker(boot: InspectorWorkerBoot<MessagePort>): Worker {
  const options: WorkerOptions = {
    workerData: boot,
    transferList: [boot.hostSourcePort, ...(boot.stall ? [boot.stall.port] : [])],
    execArgv: [],
  }
  /* v8 ignore next 3 -- plain-Node startup snapshots execute the bundled entry; source tests select entry.ts. */
  if (!import.meta.url.endsWith('.ts')) {
    return new Worker(new URL('./worker.js', import.meta.url), options)
  }
  const workerEntry = new URL('../../worker/entry.ts', import.meta.url)
  const tsxEsmApiEntry = import.meta.resolve('tsx/esm/api')
  const bootstrap = [
    `import { register } from ${JSON.stringify(tsxEsmApiEntry)}`,
    'register()',
    `await import(${JSON.stringify(workerEntry.href)})`,
  ].join('\n')
  return new Worker(new URL(`data:text/javascript,${encodeURIComponent(bootstrap)}`), {
    ...options,
    env: sourceWorkerEnv(),
  })
}

function sourceWorkerEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  /* v8 ignore next -- a platform-variant guard; each lane can cover only its own side. */
  if (process.platform === 'win32') {
    env.TMP = tmpdir()
    env.TEMP = tmpdir()
  }
  if (process.env.TSX_TSCONFIG_PATH !== undefined) env.TSX_TSCONFIG_PATH = process.env.TSX_TSCONFIG_PATH
  return env
}

async function closeInspector(
  lifecycle: InspectorWorkerLifecycle,
  source: HostInspectorSource,
  fetchObserver: FetchObserver | undefined,
  timeoutMs: number,
): Promise<void> {
  const failures: unknown[] = []
  try {
    await fetchObserver?.stop()
  } catch (error) {
    failures.push(error)
  }
  try {
    source.close()
  } catch (error) {
    failures.push(error)
  }
  try {
    await lifecycle.stop(timeoutMs)
  } catch (error) {
    failures.push(error)
  }
  if (failures.length > 0) throw new AggregateError(failures, 'inspector: shutdown failed')
}

function natural(value: number, name: string, zero = false): number {
  if (!Number.isSafeInteger(value) || value < (zero ? 0 : 1)) {
    throw new Error(`inspector: ${name} must be ${zero ? 'a non-negative' : 'a positive'} safe integer`)
  }
  return value
}
