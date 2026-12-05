/** Browser registry for read-only Cordis capability providers. */

import type { Context } from '@deepseek-ai/cordis'
import type {
  CordisInspectProviderManifest, CordisInspectQueryRequest, CordisInspectQueryResolution,
  CordisInspectRequestId, JsonValue,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionId } from '@deepseek-ai/dsh-client-connection/client'

/** Context supplied to a Client inspect provider query. */
export interface ClientCordisInspectQueryContext {
  /** Cancellation broadcast by the Host. */
  signal: AbortSignal
  /** Session whose model requested the query. */
  sessionId: SessionId
}

/** Client provider registration retained beside its serializable manifest. */
export interface ClientCordisInspectProviderRegistration {
  /** Provider and explicit query directory. */
  manifest: CordisInspectProviderManifest
  /** Execute one declared read-only method. */
  query(method: string, input: JsonValue | undefined, context: ClientCordisInspectQueryContext): Promise<JsonValue>
}

/** Remote operations needed by the Client registry. */
export interface ClientCordisInspectHost {
  /** Replace the Host's mirrored Client manifest. */
  sync(providers: readonly CordisInspectProviderManifest[]): Promise<void>
  /** Submit one query result; the first accepted page wins. */
  resolve(
    sessionId: SessionId,
    requestId: CordisInspectRequestId,
    resolution: CordisInspectQueryResolution,
  ): Promise<void>
}

/** Client provider registry, manifest publisher, and live query dispatcher. */
export class ClientCordisInspectRegistry {
  private readonly providers = new Map<string, ClientCordisInspectProviderRegistration>()
  private readonly active = new Map<ClientCordisInspectHost, Map<CordisInspectRequestId, AbortController>>()
  private readonly hosts = new Set<ClientCordisInspectHost>()
  private publishQueued = false
  private readonly pendingHosts = new Set<ClientCordisInspectHost>()
  private readonly syncChains = new Map<ClientCordisInspectHost, Promise<void>>()
  private disposed = false

  /** @param host - folded manifest and query result transport. */
  constructor(private readonly host: ClientCordisInspectHost) { this.hosts.add(host) }

  /**
   * Publish providers to an already-owned Runtime without starting it.
   * @param host - captured manifest and query transport.
   * @returns disposer that removes this transport and cancels only its queries.
   */
  addHost(host: ClientCordisInspectHost): () => void {
    if (this.disposed) throw new Error('Client Cordis inspect registry is disposed')
    this.hosts.add(host)
    this.publish(host)
    return () => {
      this.hosts.delete(host)
      this.cancelQueries(host)
      this.syncChains.delete(host)
      this.pendingHosts.delete(host)
    }
  }

  /**
   * Cancel queries from a disconnected or replaced event stream.
   * @param host - transport whose previous queries ended.
   */
  cancelQueries(host: ClientCordisInspectHost): void {
    for (const controller of this.active.get(host)?.values() ?? []) controller.abort()
    this.active.delete(host)
  }

  /**
   * Register one Client provider and publish a new complete manifest.
   * @param registration - provider manifest and local handler.
   * @returns idempotent disposer.
   */
  register(registration: ClientCordisInspectProviderRegistration): () => void {
    if (this.disposed) throw new Error('Client Cordis inspect registry is disposed')
    const { manifest } = registration
    if (manifest.id.trim() === '') throw new Error('Client Cordis inspect provider id must not be empty')
    if (this.providers.has(manifest.id)) throw new Error(`Client Cordis inspect provider "${manifest.id}" is already registered`)
    const names = new Set<string>()
    for (const method of manifest.methods) {
      if (names.has(method.name)) throw new Error(`Client Cordis inspect provider "${manifest.id}" repeats method "${method.name}"`)
      names.add(method.name)
    }
    this.providers.set(manifest.id, registration)
    this.publish()
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (this.providers.get(manifest.id) === registration) {
        this.providers.delete(manifest.id)
        this.publish()
      }
    }
  }

  /**
   * Publish the current complete manifest.
   * @param host - reconnecting Runtime; omission updates all registered Hosts.
   */
  publish(host?: ClientCordisInspectHost): void {
    if (this.disposed) return
    for (const target of host === undefined ? this.hosts : [host]) {
      if (this.hosts.has(target)) this.pendingHosts.add(target)
    }
    if (this.publishQueued) return
    this.publishQueued = true
    queueMicrotask(() => {
      this.publishQueued = false
      if (this.disposed) return
      const targets = [...this.pendingHosts]
      this.pendingHosts.clear()
      const manifests = [...this.providers.values()].map(provider => provider.manifest)
      for (const host of targets) {
        const pending = (this.syncChains.get(host) ?? Promise.resolve()).then(async () => {
          if (!this.disposed && this.hosts.has(host)) await host.sync(manifests)
        }).catch((error: unknown) => {
          if (!this.disposed) console.error('[cordis-client-runner] syncing inspect providers failed:', error)
        })
        this.syncChains.set(host, pending)
      }
    })
  }

  /**
   * Execute and answer one Host-broadcast query.
   * @param request - exact provider query and Session correlation received from Host.
   * @param host - Runtime transport that delivered the query.
   * @returns after the first local result has been sent back to Host.
   */
  async query(request: CordisInspectQueryRequest, host: ClientCordisInspectHost = this.host): Promise<void> {
    if (this.disposed || !this.hosts.has(host)) return
    let active = this.active.get(host)
    if (active === undefined) { active = new Map(); this.active.set(host, active) }
    if (active.has(request.requestId)) return
    const controller = new AbortController()
    active.set(request.requestId, controller)
    let resolution: CordisInspectQueryResolution
    try {
      const provider = this.providers.get(request.provider)
      if (provider === undefined) {
        resolution = { ok: false, reason: 'provider-missing', message: `Client inspect provider "${request.provider}" is unavailable` }
      } else if (!provider.manifest.methods.some(method => method.name === request.method)) {
        resolution = { ok: false, reason: 'method-missing', message: `Client inspect provider "${request.provider}" has no method "${request.method}"` }
      } else {
        const data = await provider.query(request.method, request.input, {
          signal: controller.signal,
          sessionId: request.agentId,
        })
        resolution = controller.signal.aborted
          ? { ok: false, reason: 'cancelled', message: 'Client inspect query was cancelled' }
          : { ok: true, data }
      }
    } catch (error) {
      resolution = controller.signal.aborted
        ? { ok: false, reason: 'cancelled', message: 'Client inspect query was cancelled' }
        : { ok: false, reason: 'provider-error', message: error instanceof Error ? error.message : String(error) }
    } finally {
      active.delete(request.requestId)
    }
    if (controller.signal.aborted) return
    await host.resolve(request.agentId, request.requestId, resolution)
  }

  /**
   * Cancel local work after another page answered or the Tool call ended.
   * @param requestId - query correlation that is no longer answerable.
   * @param host - Runtime transport that delivered the resolution.
   */
  close(requestId: CordisInspectRequestId, host: ClientCordisInspectHost = this.host): void {
    const active = this.active.get(host)
    active?.get(requestId)?.abort()
    active?.delete(requestId)
  }

  /** Cancel this document's provider queries and retire queued manifest publications. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const queries of this.active.values()) {
      for (const controller of queries.values()) controller.abort()
    }
    this.active.clear()
    this.providers.clear()
    this.hosts.clear()
    this.syncChains.clear()
    this.pendingHosts.clear()
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Browser registry for pre-definition Cordis capability discovery. */
    cordisInspect: ClientCordisInspectRegistry
  }
}

/**
 * Provide the registry as a normal Client service.
 * @param ctx - Client Cordis context receiving the service.
 * @param registry - page-local inspect registry to publish.
 */
export function provideClientCordisInspect(ctx: Context, registry: ClientCordisInspectRegistry): void {
  ctx.provide('cordisInspect', registry)
}
