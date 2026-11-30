/** Read-only Admin API client for live Gateway performance and multi-computer forwarding diagnostics. */
import { adminRequest } from './api.ts'
import { adminComputerTarget } from './computer-target.ts'

/** Cumulative duration histogram summary reported by GatewayPerformanceObserver. */
export interface DurationHistogramView {
  readonly count: number
  readonly sumMs: number
  readonly maxMs: number
  readonly p50Ms: number
  readonly p95Ms: number
  readonly p99Ms: number
}

/** Cumulative request counts and latency percentiles for one operation category. */
export interface RequestMetricsView {
  readonly started: number
  readonly completed: number
  readonly inflight: number
  readonly peakInflight: number
  readonly errors: number
  readonly clientErrors: number
  readonly aborted: number
  readonly durationMs: DurationHistogramView
}

/** Pooled HTTP transport counters reported by Center Gateway's NodeServiceHttpPool. */
export interface NodeForwardingPoolView {
  readonly reused: number
  readonly opened: number
  readonly queued: number
  readonly active: number
  readonly idle: number
  readonly waiting: number
  readonly closedIdleEntries: number
}

/** Multi-computer forwarding counters exposed by Center Gateway. */
export interface NodeForwardingDiagnosticsView {
  readonly httpTotal: number
  readonly upgradeTotal: number
  readonly accessSyncCalls: number
  readonly accessSyncSkipped: number
  readonly preparedReadEligible: number
  readonly preparedReadHit: number
  readonly preparedReadFallback: number
  readonly pool: NodeForwardingPoolView
}

/** Center remote `/plugins/*` LRU cache statistics. */
export interface RuntimeAssetCacheDiagnosticsView {
  readonly remoteCacheHits: number
  readonly remoteCacheMisses: number
  readonly remoteCacheEntries: number
  readonly remoteCacheBytes: number
}

/** PostgreSQL pool utilization snapshot, when backed by PostgreSQL. */
export interface DatabasePoolDiagnosticsView {
  readonly total: number
  readonly idle: number
  readonly waiting: number
  readonly maximum: number | null
  readonly admission?: { readonly pending: number; readonly maxPending: number; readonly rejected: number } | null
  /** Dedicated remote foreground Session-admission pool, when isolated on its own tunnel. */
  readonly sessionAdmission?: Omit<DatabasePoolDiagnosticsView, 'sessionAdmission'> | null
}

/** Browser timing stages collected without paths or account information. */
export type BrowserMetric = 'pageMount' | 'switchMount' | 'hostDescribe' | 'workspaceList' | 'sessionList' | 'sessionCreate' | 'sessionSend'

/** Complete JSON payload returned by `GET /admin/api/performance`. */
export interface PerformanceDiagnosticsSnapshot {
  readonly schemaVersion: number
  readonly enabled: boolean
  readonly disposed: boolean
  readonly measurement: {
    readonly kind: string
    readonly startedAtUnixMs: number
    readonly endedAtUnixMs: number
    readonly elapsedMs: number
  }
  readonly requests: RequestMetricsView
  readonly operationClasses: {
    readonly http: RequestMetricsView
    readonly websocket: RequestMetricsView
    readonly internal: RequestMetricsView
  }
  readonly readySession: {
    readonly forwarded: Readonly<Record<string, number>>
    readonly ordinary: Readonly<Record<string, number>>
  }
  readonly eventLoop: {
    readonly samples: number
    readonly meanMs: number
    readonly maxMs: number
    readonly p50Ms: number
    readonly p95Ms: number
    readonly p99Ms: number
    readonly utilization: number
  }
  readonly memory: {
    readonly rss: number
    readonly heapUsed: number
    readonly heapTotal: number
  }
  /** Serving Gateway's release volume, or its state volume outside a managed release. */
  readonly gatewayVolume?: { readonly availableBytes: number; readonly capacityBytes: number } | null
  /** Current serving process wall time. Older Gateways omit this field. */
  readonly gatewayUnixMs?: number
  /** Selected Gateway minus entry Gateway. Null means the clocks could not be compared. */
  readonly clockOffset?: { readonly minimumMs: number; readonly maximumMs: number } | null
  /** Aggregate durations from sampled browser documents. */
  readonly browser?: Readonly<Partial<Record<BrowserMetric, DurationHistogramView>>>
  readonly databasePool: DatabasePoolDiagnosticsView | null
  readonly nodeForwarding: NodeForwardingDiagnosticsView | null
  readonly runtimeAssets: RuntimeAssetCacheDiagnosticsView | null
}

/**
 * Fetch live performance, event-loop, connection-pool, and remote-asset cache metrics
 * from the currently selected computer's Gateway.
 * @param signal - caller cancellation signal.
 * @returns cumulative process diagnostics snapshot.
 */
export async function getPerformanceDiagnostics(signal?: AbortSignal): Promise<PerformanceDiagnosticsSnapshot> {
  const init: RequestInit = {
    cache: 'no-store',
    headers: { accept: 'application/json' },
    ...(signal === undefined ? {} : { signal }),
  }
  const url = '/admin/api/performance'
  if (adminComputerTarget() === undefined) return adminRequest<PerformanceDiagnosticsSnapshot>(url, init)

  const selectedStart = performance.now()
  const selected = adminRequest<PerformanceDiagnosticsSnapshot>(url, init)
    .then(snapshot => ({ snapshot, received: performance.now() }))
  const entryStart = performance.now()
  const entry = adminRequest<{ gatewayUnixMs?: number }>(url + '?clock=1', init, 'organization')
    .then(value => ({ value, received: performance.now() }), () => null)
  const [node, center] = await Promise.all([selected, entry])
  const nodeClock = node.snapshot.gatewayUnixMs
  const centerClock = center?.value.gatewayUnixMs
  const clockOffset = center === null || typeof nodeClock !== 'number' || !Number.isSafeInteger(nodeClock)
    || typeof centerClock !== 'number' || !Number.isSafeInteger(centerClock) ? null : {
      // Each server stamped the reply between its browser request start and end.
      // The browser origin cancels when subtracting the two possible offsets.
      minimumMs: Math.floor(nodeClock - node.received - (centerClock - entryStart)) - 1,
      maximumMs: Math.ceil(nodeClock - selectedStart - (centerClock - center.received)) + 1,
    }
  return { ...node.snapshot, clockOffset }
}
