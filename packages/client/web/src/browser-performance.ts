/** Sample coarse user-path latencies without sending URLs, request IDs or account information. */

const PATH = '/account/api/performance/browser'
const MAX_SAMPLES = 64
const MAX_MS = 120_000
const BATCH_WINDOW_MS = 60_000
type Operation = 'hostDescribe' | 'workspaceList' | 'sessionList' | 'sessionCreate' | 'sessionSend'
const operations = new Map<string, Operation>([
  ['/api/host.describe', 'hostDescribe'],
  ['/api/workspace.list', 'workspaceList'],
  ['/api/session.list', 'sessionList'],
  ['/api/session.create', 'sessionCreate'],
  ['/api/prepare/v1/session.create', 'sessionCreate'],
  ['/api/session.send', 'sessionSend'],
  ['/api/session.prompt', 'sessionSend'],
  ['/api/admit/v1/session.prompt', 'sessionSend'],
])

type Metric = 'pageMount' | 'switchMount' | Operation
type Sample = [Metric, number]
type DeferredFetchOptions = RequestInit & { activateAfter?: number }
type DeferredFetch = (url: string, options: DeferredFetchOptions) => { readonly activated: boolean }

/** Owns one sampled document's bounded buffer and reports relative to that document's base URL. */
export class BrowserPerformance {
  private readonly observer: PerformanceObserver | undefined
  private readonly samples: Sample[] = []
  private readonly events = new AbortController()
  private readonly basePrefix: string
  private defer: DeferredFetch | undefined
  private pending: { readonly cancellation: AbortController; readonly result: ReturnType<DeferredFetch> } | undefined
  private batchDeadline = 0
  private fallbackTimer: ReturnType<typeof setTimeout> | undefined

  constructor() {
    const basePath = new URL('.', document.baseURI).pathname
    this.basePrefix = basePath === '/' ? '' : basePath.slice(0, -1)
    const available = (globalThis as { fetchLater?: DeferredFetch }).fetchLater
    this.defer = available?.bind(globalThis)
    if (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes.includes('resource')) {
      this.observer = new PerformanceObserver((list) => {
        let changed = false
        for (const entry of list.getEntries()) {
          const status = (entry as PerformanceResourceTiming).responseStatus
          if (typeof status === 'number' && (status < 200 || status >= 300)) continue
          const url = new URL(entry.name)
          if (url.origin !== location.origin) continue
          const pathname = this.basePrefix !== '' && url.pathname.startsWith(`${this.basePrefix}/`)
            ? url.pathname.slice(this.basePrefix.length) : url.pathname
          const metric = operations.get(pathname)
          if (metric !== undefined && this.record(metric, entry.duration)) changed = true
        }
        if (changed) this.schedule()
      })
      this.observer.observe({ type: 'resource', buffered: true })
    }
    const options = { signal: this.events.signal }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') this.flushFallback()
    }, options)
    window.addEventListener('pagehide', () => { this.flushFallback() }, options)
  }

  /**
   * Record a completed application mount from its owning navigation's clock.
   * @param metric - whether this is a document entry or a successful in-place Runtime switch.
   * @param durationMs - monotonic elapsed time in milliseconds.
   */
  mount(metric: 'pageMount' | 'switchMount', durationMs: number): void {
    if (this.record(metric, durationMs)) this.schedule()
  }

  private record(metric: Metric, durationMs: number): boolean {
    if (this.events.signal.aborted || !Number.isFinite(durationMs) || durationMs < 0) return false
    this.discardActivated()
    if (this.samples.length === 0) this.batchDeadline = performance.now() + BATCH_WINDOW_MS
    this.samples.push([metric, Math.min(MAX_MS, Math.round(durationMs))])
    if (this.samples.length === MAX_SAMPLES) this.flush()
    return true
  }

  private request(): RequestInit {
    return { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ samples: this.samples }), credentials: 'same-origin', priority: 'low' }
  }

  private schedule(): void {
    if (this.samples.length === 0) return
    const delay = Math.max(0, Math.ceil(this.batchDeadline - performance.now()))
    if (this.defer !== undefined) {
      this.pending?.cancellation.abort()
      const cancellation = new AbortController()
      try {
        const result = this.defer(PATH.slice(1), { ...this.request(), signal: cancellation.signal, activateAfter: delay })
        this.pending = { cancellation, result }
        return
      } catch {
        // The keepalive path owns delivery when the browser rejects deferred requests.
        this.defer = undefined
        this.pending = undefined
      }
    }
    if (document.visibilityState === 'hidden') this.flush()
    else this.fallbackTimer ??= setTimeout(() => { this.flush() }, delay)
  }

  private flushFallback(): void {
    if (this.defer === undefined) this.flush()
  }

  private discardActivated(): void {
    if (this.pending?.result.activated !== true) return
    this.pending = undefined
    this.samples.length = 0
  }

  private flush(): void {
    clearTimeout(this.fallbackTimer)
    this.fallbackTimer = undefined
    this.discardActivated()
    if (this.samples.length === 0) return
    this.pending?.cancellation.abort()
    this.pending = undefined
    const init = this.request()
    this.samples.length = 0
    void fetch(PATH.slice(1), { ...init, keepalive: true }).catch(() => undefined)
  }

  /** End observation when the owning document or boot kernel is disposed, flushing any unsent batch. */
  dispose(): void {
    this.observer?.disconnect()
    this.events.abort()
    this.flush()
  }
}

/**
 * Resolve the Gateway's document-sampling policy after the boot index is accepted.
 * @param samplePercent - served percentage; missing, invalid, or zero disables collection.
 * @returns one sampled document owner when selected, otherwise undefined.
 */
export function sampleBrowserPerformance(samplePercent: unknown): BrowserPerformance | undefined {
  if (typeof samplePercent !== 'number' || !Number.isSafeInteger(samplePercent)
    || samplePercent < 1 || samplePercent > 100 || Math.random() * 100 >= samplePercent) return undefined
  try { return new BrowserPerformance() }
  catch { return undefined }
}
