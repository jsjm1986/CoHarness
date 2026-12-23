/** One browser document's authenticated Gateway identity and request lifetime. */
import { addressRuntimeUrl, runtimeTargetKey, type ClientRuntimeTarget } from '@deepseek-ai/dsh-host-apiproxy/api'
import { ApiTransportError } from './api.ts'

const RESPONSE_ID = 'x-dsh-principal-id'
const EXPECTED_ID = 'x-dsh-expected-principal-id'
const HYDRATION_STORAGE_PREFIX = 'dsh.hydrate.v1.'
const HYDRATION_IDB_NAME = 'dsh-hydrate-v1'

/** Clear repeat-visit caches before reload, including any IndexedDB deletion still waiting for connections to close. */
async function wipeHydrationCaches(): Promise<void> {
  try {
    if (typeof localStorage !== 'undefined') {
      const keys: string[] = []
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index)
        if (key !== null && key.startsWith(HYDRATION_STORAGE_PREFIX)) keys.push(key)
      }
      for (const key of keys) localStorage.removeItem(key)
    }
  } catch (error: unknown) {
    console.error('Could not clear browser hydration snapshots', error)
  }
  try {
    if (typeof indexedDB === 'undefined') return
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(HYDRATION_IDB_NAME)
      request.onsuccess = () => { resolve() }
      request.onerror = () => { reject(request.error ?? new Error('IndexedDB deletion failed')) }
      request.onblocked = () => {
        console.warn('Browser hydration cleanup is waiting for an IndexedDB connection to close. Close other Client tabs if the page does not reload.')
      }
    })
  } catch (error: unknown) {
    console.error('Could not delete browser hydration database', error)
  }
}

const ADVISORY_READS = new Set([
  '/api/agentPresets/list',
  '/api/dynamicCordisRunner/inventory',
  '/api/llm.models',
  '/api/llm.providers',
  '/api/session.models',
  '/api/skill.list',
  '/api/subagents/list',
  '/api/terminal/list',
])
const HTTP1_ADVISORY_READS = new Set(['/api/permissionPresets/catalog', '/api/settings.describe'])
const HTTP1_NAVIGATION_READS = new Set(['/api/session.list', '/api/session.historyIndex'])
const HTTP1_SYNCHRONIZATION = new Set(['/api/session.activate', '/api/dynamicCordisRunner/syncInspectManifest'])
const HTTP1_CONVERSATION_ACTIONS = new Set([
  '/api/prepare/v1/session.create',
  '/api/admit/v1/session.prompt',
  '/api/admit/v1/session.status',
])

function navigationRead(url: URL, path: string, method: string): boolean {
  if (method === 'POST') return HTTP1_NAVIGATION_READS.has(path)
  const params = url.searchParams
  return method === 'GET' && path === '/account/api/workbench/rows'
    && params.get('kind') === 'workspaces' && params.get('include') === 'conversations'
    && !params.has('q') && !params.has('workspaceId') && !params.has('cursor')
}

type BackgroundRequest = 'synchronization' | 'navigation' | 'catalog'

function http1BackgroundAdmission(): (signal: AbortSignal, kind: BackgroundRequest) => Promise<() => void> {
  // Draft persistence and conversation actions share the remaining HTTP/1 connections.
  let active = 0
  let readers = 0
  const waiting = { synchronization: new Set<() => void>(), navigation: new Set<() => void>(), catalog: new Set<() => void>() }
  const begin = (kind: BackgroundRequest): (() => void) => {
    active++
    if (kind !== 'synchronization') readers++
    return () => {
      active--
      if (kind !== 'synchronization') readers--
      const reader = readers < 2 ? waiting.navigation.values().next().value ?? waiting.catalog.values().next().value : undefined
      const next = waiting.synchronization.values().next().value ?? reader
      next?.()
    }
  }
  return async (signal, kind) => {
    signal.throwIfAborted()
    if (active < 3 && (kind === 'synchronization' || readers < 2)) return begin(kind)
    const admitted = Promise.withResolvers<() => void>()
    const queue = waiting[kind]
    const start = (): void => {
      queue.delete(start)
      signal.removeEventListener('abort', cancel)
      admitted.resolve(begin(kind))
    }
    const cancel = (): void => {
      queue.delete(start)
      admitted.reject(signal.reason)
    }
    queue.add(start)
    signal.addEventListener('abort', cancel, { once: true })
    return admitted.promise
  }
}

/** A changed cookie cannot transfer an existing document's retained resources to another account. */
export class BrowserIdentityChanged extends Error {
  constructor() { super('Gateway account changed; reload the Client'); this.name = 'BrowserIdentityChanged' }
}

/** Same-origin Gateway requests, socket admission, and coordinated Client teardown. */
export interface BrowserIdentityFence {
  readonly fetch: typeof fetch
  /** Confirm identity from an authenticated account response; absence is not an identity change. */
  confirm(this: void, id: number): void
  /** Fix the bootstrap runtime after decoding its Host description; absent target is an independent legacy Host. */
  setRuntimeTarget(this: void, target: ClientRuntimeTarget | undefined): void
  /** Register owned cleanup completed before document reload. */
  subscribe(this: void, cleanup: () => void | Promise<void>): () => void
  /** Wait for the first HTTP identity outcome before opening a socket and pin any known account. */
  socketUrl(this: void, url: URL, signal: AbortSignal): Promise<URL>
  /** Bind private navigation URLs to the confirmed account and optional owning Runtime. */
  privateUrl(this: void, value: string, target?: ClientRuntimeTarget): string
  /** Withdraw this document after explicit authorization loss and reload after cleanup and the IndexedDB deletion result. */
  invalidate(this: void): void
  /** End this document's requests without initiating navigation. */
  dispose(this: void): void
}

/** Create the document-owned Gateway fence without changing global browser state.
 * @param fetcher - original browser fetch, before installing the returned wrapper.
 * @param origin - this document's same-origin Gateway authority.
 * @param reload - complete Client replacement after cleanup, supplied by the page owner.
 * @param search - this document's explicit Runtime selector, retained before its first handshake.
 * @returns one fence shared by every pooled runtime connection.
 */
export function createBrowserIdentityFence(fetcher: typeof fetch, origin: string, reload: () => void, search = ''): BrowserIdentityFence {
  const base = (globalThis as { document?: { baseURI?: string } }).document?.baseURI
  const documentUrl = base === undefined ? undefined : new URL(base)
  const documentBase = documentUrl?.protocol === 'http:' || documentUrl?.protocol === 'https:' ? documentUrl : origin
  const mount = documentUrl?.origin === origin && origin !== 'null' ? new URL('.', documentUrl).pathname : '/'
  const routePath = (url: URL): string => url.origin === origin && mount !== '/' && url.pathname.startsWith(mount)
    ? `/${url.pathname.slice(mount.length)}` : url.pathname
  const bootstrap = new URLSearchParams(search)
  const shareId = bootstrap.get('dshShare')
  const privatePath = (path: string): boolean => shareId !== null
    ? path === '/api' || path.startsWith('/api/') || path.startsWith('/share/api/')
    : path === '/api' || path.startsWith('/api/') || path.startsWith('/account/api/')
  const navigation = globalThis.performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
  const protocol = navigation?.nextHopProtocol
  const admitBackground = protocol === 'h2' || protocol?.startsWith('h3') ? undefined : http1BackgroundAdmission()
  let principal: number | undefined
  let invalid = false
  let runtime: ClientRuntimeTarget | undefined
  let runtimeKnown = false
  const runtimeReady = Promise.withResolvers<undefined>()
  const lifetime = new AbortController()
  const ready = Promise.withResolvers<void>()
  const cleanups = new Set<() => void | Promise<void>>()
  const invalidate = (): void => {
    if (invalid) return
    invalid = true
    lifetime.abort(new BrowserIdentityChanged())
    void Promise.allSettled([...cleanups].map(async cleanup => cleanup())).then(async (results) => {
      for (const result of results) if (result.status === 'rejected') console.error('Client identity cleanup failed:', result.reason)
      await wipeHydrationCaches()
      reload()
    })
  }
  const confirm = (id: number): void => {
    if (invalid) throw new BrowserIdentityChanged()
    if (principal !== undefined && id !== principal) { invalidate(); throw new BrowserIdentityChanged() }
    principal = id
    ready.resolve()
  }
  const waitFor = async (promise: Promise<unknown>, signal: AbortSignal): Promise<void> => {
    const stopped = Promise.withResolvers<never>()
    const abort = (): void => { stopped.reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    try {
      if (signal.aborted) abort()
      await Promise.race([promise, stopped.promise])
      signal.throwIfAborted()
    } finally { signal.removeEventListener('abort', abort) }
  }
  const scopeSensitive = (path: string): boolean => path === '/api' || path.startsWith('/api/')
    || ['/account/api/context', '/account/api/workbench/context', '/account/api/workbench/catalog', '/account/api/usage', '/account/api/activity',
      '/account/api/session-shares', '/account/api/session-shares/summary'].includes(path)
    || path.startsWith('/account/api/session-shares/') && path.endsWith('/revoke')
  const pinRuntime = (url: URL, target?: ClientRuntimeTarget): void => {
    const path = routePath(url)
    if (shareId !== null && (path === '/api' || path.startsWith('/api/') || path === '/share/api/context')
      && !url.searchParams.has('dshShare')) {
      url.searchParams.set('dshShare', shareId)
    }
    if (!scopeSensitive(path) || url.searchParams.has('dshRuntime') || url.searchParams.has('dshTarget')
      || path.startsWith('/api/documents') && url.searchParams.has('dshNode')) return
    const owner = target ?? runtime
    if (owner !== undefined) addressRuntimeUrl(url, owner)
    else for (const key of ['dshRuntime', 'dshTarget']) {
      const value = bootstrap.get(key)
      if (value !== null) url.searchParams.set(key, value)
    }
  }
  const fencedFetch: typeof fetch = async (input, init) => {
    const request = typeof input !== 'string' && 'url' in input ? input : undefined
    const address = typeof input === 'string' ? input : 'href' in input ? input.href : input.url
    const url = new URL(address, documentBase)
    const path = routePath(url)
    const owned = url.origin === origin && privatePath(path)
    if (!owned) return fetcher(input, init)
    lifetime.signal.throwIfAborted()
    const headers = new Headers(request?.headers)
    new Headers(init?.headers).forEach((value, key) => { headers.set(key, value) })
    const suppliedSignal = init?.signal ?? request?.signal
    const signal = suppliedSignal === undefined ? lifetime.signal
      : AbortSignal.any([lifetime.signal, suppliedSignal])
    if (path !== '/api/host.describe' && scopeSensitive(path) && !url.searchParams.has('dshTarget')
      && !url.searchParams.has('dshRuntime') && !url.searchParams.has('dshNode')) {
      await waitFor(runtimeReady.promise, signal)
    }
    const originalUrl = url.toString()
    pinRuntime(url)
    const target = url.toString() === originalUrl ? input : request === undefined ? url : new Request(url, request)
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase()
    const scoped = url.searchParams.has('dshRuntime')
    const limited = scoped && admitBackground !== undefined
    const navigation = limited && navigationRead(url, path, method)
    const desktopHint = path === '/api/desktop.status' && init?.priority === 'low'
    const catalog = method === 'POST' && (ADVISORY_READS.has(path)
      || limited && (HTTP1_ADVISORY_READS.has(path) || desktopHint))
    const advisory = scoped && (navigation || catalog) && init?.priority !== 'high'
    const synchronization = limited && method === 'POST' && HTTP1_SYNCHRONIZATION.has(path) && init?.priority !== 'high'
    const foreground = limited && method === 'POST' && HTTP1_CONVERSATION_ACTIONS.has(path)
    const priority = advisory ? 'low' : foreground && init?.priority === undefined ? 'high' : undefined
    const release = (advisory || synchronization) && admitBackground !== undefined
      ? await admitBackground(signal, synchronization ? 'synchronization' : navigation ? 'navigation' : 'catalog') : undefined
    try {
      signal.throwIfAborted()
      if (principal !== undefined) headers.set(EXPECTED_ID, String(principal))
      let response: Response
      try {
        response = await fetcher(target, { ...init, ...(priority === undefined ? {} : { priority }), headers, signal })
      } catch (cause: unknown) {
        signal.throwIfAborted()
        throw new ApiTransportError(0, url.pathname, { cause })
      }
      lifetime.signal.throwIfAborted()
      const identity = response.headers.get(RESPONSE_ID)
      if (identity !== null) {
        const id = Number(identity)
        if (!Number.isSafeInteger(id) || id <= 0 || String(id) !== identity) { invalidate(); throw new BrowserIdentityChanged() }
        confirm(id)
      } else if (shareId === null && response.status === 401 && principal !== undefined) {
        invalidate(); throw new BrowserIdentityChanged()
      }
      ready.resolve()
      return response
    } finally { release?.() }
  }
  return {
    fetch: fencedFetch,
    confirm,
    invalidate,
    setRuntimeTarget: (target) => {
      lifetime.signal.throwIfAborted()
      const selected = target === undefined ? undefined : runtimeTargetKey(target)
      if (runtimeKnown && selected !== (runtime === undefined ? undefined : runtimeTargetKey(runtime))
        || bootstrap.has('dshRuntime') && target?.runtimeId !== bootstrap.get('dshRuntime')) {
        invalidate(); throw new BrowserIdentityChanged()
      }
      runtimeKnown = true
      runtime = target
      runtimeReady.resolve(undefined)
    },
    subscribe: (cleanup) => { cleanups.add(cleanup); return () => { cleanups.delete(cleanup) } },
    socketUrl: async (url, signal) => {
      lifetime.signal.throwIfAborted()
      const combined = AbortSignal.any([signal, lifetime.signal])
      await waitFor(ready.promise, combined)
      if (!url.searchParams.has('dshTarget')) await waitFor(runtimeReady.promise, combined)
      const result = new URL(url)
      pinRuntime(result)
      if (principal !== undefined) result.searchParams.set('dshPrincipal', String(principal))
      return result
    },
    privateUrl: (value, target) => {
      lifetime.signal.throwIfAborted()
      const url = new URL(value, documentBase)
      if (url.origin !== origin || !privatePath(routePath(url)) || (principal === undefined && shareId === null)) return value
      pinRuntime(url, target)
      if (principal !== undefined) url.searchParams.set('dshPrincipal', String(principal))
      return value.startsWith('/') && !value.startsWith('//') ? `${url.pathname}${url.search}${url.hash}` : url.toString()
    },
    dispose: () => { invalid = true; lifetime.abort(new Error('Client Connection disposed')); cleanups.clear() },
  }
}
