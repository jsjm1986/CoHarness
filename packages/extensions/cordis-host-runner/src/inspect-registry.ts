/** Host registry for model-visible, read-only Cordis capability queries. */

import { randomUUID } from 'node:crypto'
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { isCollaborationRequired } from '@deepseek-ai/dsh-collaboration'
import { executionAuthorityOf, sameExecutionAuthority } from '@deepseek-ai/dsh-execution-authority'
import { snapshotJsonValue } from '@deepseek-ai/dsh-session'
import type { JsonValue } from '@deepseek-ai/dsh-session/types'
import { assertSupportedJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { JsonSchemaNode } from '@deepseek-ai/dsh-tools'
import type {
  CordisInspectConnectionId, CordisInspectDelivery, CordisInspectMethodManifest, CordisInspectPlatform, CordisInspectProviderManifest,
  CordisInspectProviderView, CordisInspectQueryRequest, CordisInspectQueryResolution,
  CordisInspectRequestId, CordisInspectResolveAck,
} from './types.ts'

/** Context supplied to a Host inspect query. */
export interface HostCordisInspectQueryContext {
  /** Tool-call cancellation. */
  signal: AbortSignal
  /** Agent whose scoped runtime is being inspected. */
  agent: Agent
}

/** Local registration paired with its serializable manifest. */
export interface HostCordisInspectProviderRegistration {
  /** Provider and explicit method directory. */
  manifest: CordisInspectProviderManifest
  /** Execute one declared method. */
  query(method: string, input: JsonValue | undefined, context: HostCordisInspectQueryContext): Promise<JsonValue>
}

interface PendingClientQuery {
  request: CordisInspectQueryRequest
  method: CordisInspectMethodManifest
  failure?: string
  targets?: Set<CordisInspectConnectionId>
  settle(resolution: CordisInspectQueryResolution): void
}

interface ClientStream {
  userId: number
  manifest: readonly CordisInspectProviderManifest[]
  send(delivery: CordisInspectDelivery): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host registry for Cordis inspect providers and Client manifest/query routing. */
    cordisInspect: CordisInspectRegistryService
  }
}

/** Registry and cross-page router behind the two model-facing inspect tools. */
export class CordisInspectRegistryService extends Service {
  private readonly providers = new Map<string, HostCordisInspectProviderRegistration>()
  private readonly pending = new Map<CordisInspectRequestId, PendingClientQuery>()
  private readonly streams = new Map<CordisInspectConnectionId, ClientStream>()
  private clientManifest: readonly CordisInspectProviderManifest[] | undefined
  private nextRequest = 1

  /**
   * Register the process-global Host registry.
   * @param ctx - owning Host context.
   * @param clientQueryTimeoutMs - maximum wait for a valid Client response, in milliseconds.
   */
  constructor(ctx: Context, private readonly clientQueryTimeoutMs: number) {
    super(ctx, 'cordisInspect')
    ctx.provide('cordisInspectStreams', { openClient: this.openClient.bind(this) })
    ctx.effect(() => () => {
      for (const pending of this.pending.values()) {
        pending.settle({ ok: false, reason: 'cancelled', message: 'Client inspect registry was disposed' })
      }
      this.streams.clear()
    }, 'cordis-inspect: pending queries')
  }

  private openClient(
    userId: number,
    send: (delivery: CordisInspectDelivery) => void,
  ): { id: CordisInspectConnectionId; close: () => void } {
    const id = randomUUID() as CordisInspectConnectionId
    this.streams.set(id, { userId, send, manifest: [] })
    return { id, close: () => {
      if (!this.streams.delete(id)) return
      for (const pending of this.pending.values()) {
        if (pending.targets?.delete(id) && pending.targets.size === 0) {
          pending.settle({ ok: false, reason: 'cancelled', message: 'The Client inspect streams disconnected' })
        }
      }
    } }
  }

  /**
   * Register one Host provider.
   * @param registration - manifest and local query handler.
   * @returns idempotent disposer.
   */
  register(registration: HostCordisInspectProviderRegistration): () => void {
    const manifest = validateManifest(registration.manifest)
    if (this.providers.has(manifest.id)) throw new Error(`Host Cordis inspect provider "${manifest.id}" is already registered`)
    const stored = { ...registration, manifest }
    this.providers.set(manifest.id, stored)
    return () => {
      if (this.providers.get(manifest.id) === stored) this.providers.delete(manifest.id)
    }
  }

  /**
   * Replace the mirrored Client provider directory.
   * @param providers - complete Client manifest snapshot.
   * @param userId - authenticated project member, absent for a standalone Client.
   * @param connectionId - exact Host-issued project event stream identity.
   * @returns whether the manifest was installed for a current owner.
   */
  syncClientManifest(
    providers: readonly CordisInspectProviderManifest[],
    userId?: number,
    connectionId?: CordisInspectConnectionId,
  ): boolean {
    const stream = connectionId === undefined ? undefined : this.streams.get(connectionId)
    const scoped = userId !== undefined || connectionId !== undefined || isCollaborationRequired(this.ctx)
    if (scoped && (stream === undefined || userId !== stream.userId)) return false
    const ids = new Set<string>()
    const validated = providers.map((provider) => {
      const manifest = validateManifest(provider)
      if (ids.has(manifest.id)) throw new Error(`Client Cordis inspect manifest repeats provider "${manifest.id}"`)
      ids.add(manifest.id)
      return manifest
    })
    if (stream === undefined) this.clientManifest = Object.freeze(validated)
    else stream.manifest = Object.freeze(validated)
    return true
  }

  /**
   * Return the complete known Host and Client provider directory.
   * @returns Host providers followed by the Client providers.
   */
  list(): CordisInspectProviderView[] {
    return [
      ...[...this.providers.values()].map(provider => view('host', provider.manifest)),
      ...(isCollaborationRequired(this.ctx) ? [] : this.clientManifest ?? []).map(provider => view('client', provider)),
    ]
  }

  /**
   * Read live Client providers belonging to the Agent's verified executing member.
   * @param agent - the requesting Agent, if the tool runs in one.
   * @param signal - cancels execution authorization.
   * @returns the Host providers and the current member's Client providers.
   */
  async listForAgent(agent: Agent | undefined, signal: AbortSignal): Promise<CordisInspectProviderView[]> {
    const owner = await this.clientOwner(agent, signal)
    const providers = this.list()
    if (typeof owner === 'number') {
      for (const manifest of this.clientProviders(owner).values()) providers.push(view('client', manifest))
    }
    return providers
  }

  /**
   * Execute one provider query on its owning platform.
   * @param platform - Host or Client runtime.
   * @param providerId - provider selected from {@link list}.
   * @param methodName - declared method name.
   * @param input - omitted input defaults to an empty object. Explicit null is validated unchanged.
   * @param agent - requesting Agent and scope.
   * @param signal - tool-call cancellation.
   * @returns provider JSON data; Client queries fail fast when no live Client
   * event stream exists and retain failure diagnostics on timeout.
   */
  async query(
    platform: CordisInspectPlatform,
    providerId: string,
    methodName: string,
    input: JsonValue | undefined,
    agent: Agent,
    signal: AbortSignal,
  ): Promise<JsonValue> {
    if (platform === 'host') {
      const registration = this.providers.get(providerId)
      if (registration === undefined) throw new Error(`Host Cordis inspect provider "${providerId}" is not registered`)
      const method = findMethod(registration.manifest, methodName)
      const checked = validateInput('Host', providerId, method, input)
      signal.throwIfAborted()
      const data = await registration.query(methodName, checked, { agent, signal })
      signal.throwIfAborted()
      return validateOutput('Host', providerId, method, data)
    }
    return await this.queryClient(providerId, methodName, input, agent, signal)
  }

  /**
   * Accept the first valid Client response for a pending query.
   * @param agent - Agent whose Session owns the query.
   * @param requestId - Pending Client query identity.
   * @param resolution - Client provider result or failure.
   * @param userId - authenticated project member, absent for a standalone Client.
   * @param connectionId - exact project event stream that received the request.
   * @returns acknowledgement with accepted true only for a success that settles the query; failures remain diagnostics.
   */
  resolveClientQuery(
    agent: Agent,
    requestId: CordisInspectRequestId,
    resolution: CordisInspectQueryResolution,
    userId?: number,
    connectionId?: CordisInspectConnectionId,
  ): CordisInspectResolveAck {
    const pending = this.pending.get(requestId)
    if (pending === undefined || pending.request.agentId !== agent.id) return { accepted: false }
    if (pending.targets !== undefined) {
      if (connectionId === undefined || !pending.targets.has(connectionId)
        || userId === undefined || this.streams.get(connectionId)?.userId !== userId) return { accepted: false }
    } else if (userId !== undefined || connectionId !== undefined || isCollaborationRequired(this.ctx)) return { accepted: false }
    // A failed page must not prevent another page from supplying a valid result.
    if (!resolution.ok) {
      pending.failure ??= `${resolution.reason}: ${resolution.message}`
      return { accepted: false }
    }
    try {
      resolution = {
        ok: true,
        data: validateOutput('Client', pending.request.provider, pending.method, resolution.data),
      }
    } catch (error) {
      pending.failure ??= error instanceof Error ? error.message : String(error)
      return { accepted: false }
    }
    pending.settle(resolution)
    return { accepted: true }
  }

  private async queryClient(
    providerId: string,
    methodName: string,
    input: JsonValue | undefined,
    agent: Agent,
    signal: AbortSignal,
  ): Promise<JsonValue> {
    const owner = isCollaborationRequired(this.ctx) ? await this.clientOwner(agent, signal) : undefined
    const provider = owner === undefined
      ? this.clientManifest?.find(candidate => candidate.id === providerId)
      : typeof owner === 'number' ? this.clientProviders(owner).get(providerId) : undefined
    if (provider === undefined) throw new Error(`Client Cordis inspect provider "${providerId}" is not registered`)
    const method = findMethod(provider, methodName)
    const checked = validateInput('Client', providerId, method, input)
    signal.throwIfAborted()
    // `apiProxy` sits on the Host-only context face; naming it through the
    // untyped lookup keeps this package off the apiproxy project reference
    // (which would close a reference cycle through api/remotes).
    const apiProxy = this.ctx.get('apiProxy' as string) as { hasLiveClient(): boolean } | undefined
    if (owner === undefined && apiProxy !== undefined && !apiProxy.hasLiveClient()) {
      throw new Error(`Client inspect query ${providerId}.${methodName} has no connected Harness page. Open or reconnect the Harness page, then retry.`)
    }
    const requestId = `inspect-${this.nextRequest++}` as CordisInspectRequestId
    const request: CordisInspectQueryRequest = {
      requestId,
      agentId: agent.id,
      provider: providerId,
      method: methodName,
      input: checked,
    }
    const manifest = JSON.stringify(provider)
    const targets = typeof owner !== 'number' ? undefined : new Set([...this.streams].flatMap(([id, stream]) => {
      const matches = stream.userId === owner && stream.manifest.some(candidate =>
        candidate.id === providerId && JSON.stringify(candidate) === manifest)
      return matches ? [id] : []
    }))
    const ended = new AbortController()
    const result = new Promise<CordisInspectQueryResolution>((resolve) => {
      this.pending.set(requestId, {
        request,
        method,
        ...targets === undefined ? {} : { targets },
        settle: (resolution) => {
          this.pending.delete(requestId)
          ended.abort()
          resolve(resolution)
          try {
            if (targets === undefined) this.ctx.emit('@deepseek-ai/cordis/inspect-query-resolved', { requestId })
            else for (const id of targets) this.streams.get(id)?.send({ type: 'resolved', result: { requestId } })
          } catch (error) {
            console.error('[cordis-host-runner] notifying Client inspect completion failed:', error)
          }
        },
      })
    })
    const onAbort = (): void => {
      this.pending.get(requestId)?.settle({
        ok: false,
        reason: 'cancelled',
        message: `Client inspect query ${providerId}.${methodName} was cancelled`,
      })
    }
    const timer = setTimeout(() => {
      const pending = this.pending.get(requestId)
      if (pending === undefined) return
      const detail = pending.failure === undefined
        ? 'Open or reconnect the Harness page, then retry.'
        : `Client failure: ${pending.failure}`
      pending.settle({
        ok: false,
        reason: 'provider-error',
        message: `Client inspect query ${providerId}.${methodName} timed out after ${this.clientQueryTimeoutMs}ms. ${detail}`,
      })
    }, this.clientQueryTimeoutMs)
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      if (signal.aborted) onAbort()
      else if (targets === undefined) this.ctx.emit('@deepseek-ai/cordis/inspect-query', request)
      else for (const id of targets) this.streams.get(id)?.send({ type: 'query', request, signal: ended.signal })
      const resolution = await result
      if (!resolution.ok) throw new Error(`${providerId}.${methodName}: ${resolution.message}`)
      return resolution.data
    } finally {
      clearTimeout(timer)
      ended.abort()
      signal.removeEventListener('abort', onAbort)
      this.pending.delete(requestId)
    }
  }

  private async clientOwner(agent: Agent | undefined, signal: AbortSignal): Promise<number | null | undefined> {
    if (!isCollaborationRequired(this.ctx)) return undefined
    if (agent === undefined) return null
    const authority = executionAuthorityOf(this.ctx)
    const state = await authority?.authorize('execute', agent, signal)
    signal.throwIfAborted()
    if (!sameExecutionAuthority(executionAuthorityOf(this.ctx), authority)) return null
    return state?.primaryActorUserId ?? null
  }

  private clientProviders(userId: number): Map<string, CordisInspectProviderManifest> {
    const providers = new Map<string, CordisInspectProviderManifest>()
    for (const stream of this.streams.values()) {
      if (stream.userId === userId) for (const manifest of stream.manifest) providers.set(manifest.id, manifest)
    }
    return providers
  }
}

function view(platform: CordisInspectPlatform, manifest: CordisInspectProviderManifest): CordisInspectProviderView {
  return { platform, ...manifest, methods: [...manifest.methods] }
}

function validateManifest(manifest: CordisInspectProviderManifest): CordisInspectProviderManifest {
  if (manifest.id.trim() === '') throw new Error('Cordis inspect provider id must not be empty')
  if (manifest.description.trim() === '') throw new Error(`Cordis inspect provider "${manifest.id}" needs a description`)
  const names = new Set<string>()
  const methods = manifest.methods.map((method) => {
    if (method.name.trim() === '') throw new Error(`Cordis inspect provider "${manifest.id}" has an empty method name`)
    if (names.has(method.name)) throw new Error(`Cordis inspect provider "${manifest.id}" repeats method "${method.name}"`)
    if (method.description.trim() === '') throw new Error(`Cordis inspect method ${manifest.id}.${method.name} needs a description`)
    assertSupportedJsonSchema(method.inputSchema)
    assertSupportedJsonSchema(method.outputSchema)
    names.add(method.name)
    return Object.freeze({ ...method })
  })
  return Object.freeze({ ...manifest, methods: Object.freeze(methods) })
}

function findMethod(manifest: CordisInspectProviderManifest, name: string): CordisInspectMethodManifest {
  const method = manifest.methods.find(candidate => candidate.name === name)
  if (method === undefined) throw new Error(`Cordis inspect provider "${manifest.id}" has no method "${name}"`)
  return method
}

function validateInput(
  platform: 'Host' | 'Client',
  provider: string,
  method: CordisInspectMethodManifest,
  input: JsonValue | undefined,
): JsonValue {
  const value = input === undefined ? {} : input
  const violations = validateJsonSchemaValue(method.inputSchema as JsonSchemaNode, value, 'input')
  if (violations.length > 0) throw new Error(`${platform} Cordis inspect ${provider}.${method.name} rejected input: ${violations.join('; ')}`)
  return value
}

function validateOutput(
  platform: 'Host' | 'Client',
  provider: string,
  method: CordisInspectMethodManifest,
  data: JsonValue,
): JsonValue {
  const snapshot = snapshotJsonValue(data)
  if (snapshot === undefined) throw new Error(`${platform} Cordis inspect ${provider}.${method.name} returned a non-JSON value`)
  const violations = validateJsonSchemaValue(method.outputSchema as JsonSchemaNode, snapshot, 'output')
  if (violations.length > 0) throw new Error(`${platform} Cordis inspect ${provider}.${method.name} returned invalid output: ${violations.join('; ')}`)
  return snapshot
}
