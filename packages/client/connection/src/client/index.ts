/**
 * Browser wire client. The plugin selects fixture or HTTP transport, provides
 * the shared API client, and lets the runtime object layer start the stream
 * controller with its sinks.
 */
import { retainConnectionConsumers } from '../consumer-lifetime.ts'
import { createBrowserIdentityFence, type BrowserIdentityFence } from './identity-fence.ts'
import { parseDocumentIdentity, type ConnectionDocumentIdentity } from './document-identity.ts'

export type { ConnectionDocumentIdentity } from './document-identity.ts'
import { sessionAddressApi } from './session-api.ts'
export { clientSessionKey, parseClientSessionKey } from '@deepseek-ai/dsh-host-apiproxy/api'
export type { ClientSessionAddress, ClientSessionKey } from '@deepseek-ai/dsh-host-apiproxy/api'
import { INTERACTIONS_QUERY, LAUNCH_TOKEN_QUERY } from '@deepseek-ai/dsh-host-apiproxy/api/interactions'

import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionInteractions, ConnectionRuntimeTarget, HostDescription, IApiClient, SessionId } from './api.ts'
import { runtimeTargetKey } from '@deepseek-ai/dsh-host-apiproxy/api'
import { connectionBackoffDelay, ConnectionController, resolveConnectionConfig, type ConnectionConfig, type ConnectionSinks, type ConnectionState } from './connection.ts'
import { FixtureApiClient } from './fixture.ts'
import { WebApiClient } from './web-api-client.ts'
import { DEFAULT_BROWSER_RPC_TIMEOUT_MS } from '../browser-timing.ts'
import {
  createBrowserAccountPreferencesTransport,
  type AccountPreferencesTransport,
} from './account-preferences.ts'
import {
  createBrowserProjectModelSettingsTransport,
  type ProjectModelSettingsTransport,
} from './project-models.ts'
import { createWebConnectionRpc, type RpcFetch } from './rpc.ts'
import { isLoopbackHostname } from '../loopback-hostname.ts'
import type { ClientConnectionRpc } from '../rpc.ts'

// ---- Contract re-exports (browser-safe apiproxy channels + core types) ----
export type {
  ApiProxy, ConnectionInteractions, SessionsApi, SessionSearchItem, SessionSummary, PromptContentPart, HostApi, EventsApi,
  MuxFrame, HostFrame,
  ApprovalResponsePayload, QuestionResponsePayload, HistoryDetail, HistoryEntry, HistoryOmittedSpan,
  SessionAssistantStreamBaseline, SessionAssistantStreamFrame,
  SessionHistoryIndex, SessionHistoryIndexItem, ToolEventView,
  DirectoryEntry, DirectoryListing, DesktopConfirmation, DesktopStatus,
  ToolCallView, ToolResultView, WorkspaceApi, WorkspaceId, WorkspaceView,
  WorkspaceFilesApi, WorkspaceFileByteWindow, WorkspaceOfficePreview, WorkspaceFileEntry, WorkspaceFileStat, WorkspaceFileTextPage,
  SkillsApi, SkillEntry, SkillPreview,
  ModelCatalogFailure, ModelCatalogModel, ModelProviderGroup, ModelReasoning,
  MessageId, ModelReasoningEffort, ModelSelection, QueueAction, QueuedInboxItem, SessionModels,
  SubagentsApi, SubagentAddress, SubagentCatalog, SubagentListEntry, SubagentPromptContentPart, SubagentPromptReceipt,
  JobView, JobsApi, JobChannel, JobKillValue, JobOutputChunk, JobOutputCoords, JobOutputValue,
  RpcRequest, RpcResponse, RpcResult, RpcError, RpcErrorCode,
  ClientRequest, ServerResponse, ServerRequest, ClientResponse, RpcMessage, RpcReceipt,
  HostDescription, IApiClient, ConnectionRuntimeTarget, SessionDraftId, SessionId, SessionEvent, ContentBlock, StreamChunk,
  GoalRef,
  SettingsApi, SettingsNamespaceView, SettingsOwner, SettingsPathOpView, SettingsSecretView, SettingsWritableReason,
  CredentialsApi, CredentialView, ConfigurableProviderView, DiscoveredModelView, LlmApi,
} from './api.ts'
export {
  RpcId,
  AbstractApiClient,
  transportError,
  interactionsUnavailableError,
} from './api.ts'

// Connection loop types are public through ConnectionHandle.start; the
// controller remains package-internal.
export type { ConnectionFailure } from './connection.ts'
export { ApiTransportError } from './api.ts'
export type { ConnectionConfig, ConnectionSinks, ConnectionState }
export type { ClientConnectionRpc, ConnectionRpcResult } from '../rpc.ts'
export type { RpcFetch } from './rpc.ts'
export type {
  AccountPreferenceMutation, AccountPreferenceNamespace, AccountPreferencesTransport, AccountPreferencesView, AccountThemePreferences,
} from './account-preferences.ts'
export { AccountPreferencesRequestError, createBrowserAccountPreferencesTransport, parseAccountPreferences } from './account-preferences.ts'
export type {
  ProjectModelGroup, ProjectModelProviderView, ProjectModelSettingsTransport, ProjectModelSettingsView,
} from './project-models.ts'
export {
  createBrowserProjectModelSettingsTransport, parseProjectModelSettings, ProjectModelSettingsRequestError,
} from './project-models.ts'

/** Observable Host description published by each completed connection handshake. */
export interface HostDescriptionSource {
  /** Latest connected-generation description; absent before connect and while reconnecting. */
  getSnapshot(): HostDescription | undefined
  /** Subscribe to description replacement and connection loss. */
  subscribe(listener: () => void): () => void
}

/** Observable recovery state for the connection loop. */
export interface ConnectionStateSource {
  /** Current state, or undefined before the first connection outcome. */
  getSnapshot(): ConnectionState | undefined
  /** Subscribe to state changes. */
  subscribe(listener: () => void): () => void
}

/** Required services (none — this is the wire root). */
export const inject: string[] = []

/**
 * Optional carrier override installed before client plugin boot. The ordinary
 * web page leaves it unset and uses HTTP/WebSocket; embedded or worker hosts
 * can provide their own API, RPC, and bundle transports.
 */
export interface ClientTransportHooks {
  /**
   * Build the API carrier, including its downstream event streams; unused in
   * fixture mode. Absent members fall back to the browser HTTP carrier.
   * The resolved interaction mode arrives so the carrier can declare it on
   * the wire and gate answer helpers identically to the built-in clients.
   */
  createApiClient?(interactions: ConnectionInteractions): IApiClient
  /**
   * Already decoded logical RPC carrier. When present it replaces the HTTP
   * caller outright: no envelopes and no `fetch` (an in-process Host such as
   * a test mock plugs in here).
   */
  rpc?: ClientConnectionRpc
  /** Transport for generic unary RPC channels; unused when `rpc` is present. */
  fetch?: RpcFetch
  /** Optional account-preference carrier for embedded hosts. */
  createAccountPreferencesTransport?(): AccountPreferencesTransport
  /** Optional project-Provider carrier for embedded hosts. */
  createProjectModelSettingsTransport?(): ProjectModelSettingsTransport
  /** Bundle transport for hosts whose carrier owns plugin bundle bytes. */
  loadBundle?(url: string, signal?: AbortSignal): Promise<void>
  /** Package-asset URL resolver for embedded carriers that hold package asset bytes. */
  resolveAsset?(reference: string): string
}

interface ClientTransportGlobal {
  __DSH_TRANSPORT__?: ClientTransportHooks
  __DSH_CONNECTION_RECOVERY__?: unknown
  __DSH_DOCUMENT_IDENTITY__?: unknown
  __DSH_CONNECTION_RPC_TIMEOUT_MS__?: unknown
}

/** Browser location fields used to classify loopback authority and detect fixture mode. */
export interface ConnectionLocation {
  readonly hostname: string
  /** Page query; `?fixture` selects the in-page fixture carrier. */
  readonly search?: string
  /** Page origin; required for the browser identity fence to intercept fetches. */
  readonly origin?: string
  /** Reload the page after an identity change invalidates account-owned state. */
  reload?(): void
}

/** Instance-local inputs for installing a Connection service. */
export interface ConnectionInstallOptions {
  /**
   * Forwarded-event and answer participation; omission selects 'answer' for a
   * page install (location present) and 'none' otherwise.
   */
  readonly interactions?: ConnectionInteractions
  /** Explicit physical carrier; omit for the browser HTTP carrier. */
  readonly transport?: ClientTransportHooks
  /** Reconnect timing overrides; omitted fields use controller defaults. */
  readonly recovery?: ConnectionConfig
  /** Deadline for bounded browser unary RPC calls; custom API carriers retain their own policy. */
  readonly rpcTimeoutMs?: number
  /** Page location; omit for a non-browser composition. */
  readonly location?: ConnectionLocation
  /** Authenticated HTML account/Runtime input; absent or non-browser carriers retain describe-first admission. */
  readonly documentIdentity?: unknown
}

function targetKey(target: ConnectionRuntimeTarget): string {
  return runtimeTargetKey(target)
}

/**
 * Handles derived from one root connection share this state: the session
 * resolver is registered once on the base connection, and target handles are
 * memoized so a consumer resolving an already-opened runtime receives the same
 * started handle the runtime pool drives instead of a second unstarted loop.
 */
interface ConnectionShared {
  /** Immutable page identity; target handles retain the originating document's identity. */
  readonly documentIdentity?: ConnectionDocumentIdentity
  /** Fetch-identity fence for the page; absent in fixture or explicit-transport mode. */
  readonly identity?: BrowserIdentityFence
  root: ConnectionHandle | undefined
  readonly handles: Map<string, ConnectionHandle>
  sessionTarget?: ((sessionId: SessionId) => ConnectionRuntimeTarget | undefined) | undefined
  /** Map a composite session key back to the wire id of its owning runtime. */
  originalSession?: ((key: SessionId) => SessionId) | undefined
  /** Translate declared Remote Session arguments to the wire form of their owning runtime. */
  mapRemote?: ((endpoint: string, args: Readonly<Record<string, unknown>>, scopeWire?: string) =>
  Readonly<Record<string, unknown>>) | undefined
  /** Runtime target established by authenticated HTML or the bootstrap handshake; bounds the root handle's key. */
  baseTarget?: ConnectionRuntimeTarget
  /** Subscribers notified when the bootstrap runtime target is declared. */
  targetListeners?: Set<(target: ConnectionRuntimeTarget) => void>
  /** Read a Remote Session address through the declared mapping. */
  remoteSession?: ((endpoint: string, args: Readonly<Record<string, unknown>>) => SessionId | undefined) | undefined
}

/**
 * The ctx.connection service API: the API client plus a one-shot
 * controller starter (the runtime plugin supplies sinks when its object layer
 * is ready — connection stays consumer-agnostic).
 */
export interface ConnectionHandle {
  /** Authenticated HTML account and initial Runtime; absent for legacy, fixture, and explicit transports. */
  readonly documentIdentity?: ConnectionDocumentIdentity
  /** Resolved connection budgets reused by entry metadata reads; configurable through connection.recovery. */
  readonly metadataTiming: {
    requestTimeoutMs: number
    retryAfterMs: number
    /** Delay for a consecutive failed recovery attempt, counted from one. */
    recoveryDelayMs?(attempt: number): number
  }
  /** Document's configured ceiling on concurrent explicit Runtime preparations. */
  readonly entryRequestLimit?: number
  /** Forwarded-event and answer participation selected at installation. */
  readonly interactions: ConnectionInteractions
  /** Shared api client (fixture or real, decided at boot from the page URL). */
  readonly api: IApiClient
  /** Raw per-runtime carrier, for owners that already hold original Host IDs. */
  readonly wireApi?: IApiClient
  /** Optional Gateway account-preference transport; absent in fixture-only hosts. */
  readonly accountPreferences?: AccountPreferencesTransport
  /** Gateway project Provider transport shared by project settings surfaces. */
  readonly projectModelSettings?: ProjectModelSettingsTransport
  /** Whether the current page authority is loopback; non-browser contexts default to true. */
  readonly isLoopback: boolean
  /** Generation-scoped Host facts, including the account home and native path-open capability. */
  readonly hostDescription: HostDescriptionSource
  /** Current connection state; undefined before the first outcome or after stop. */
  readonly state: ConnectionStateSource
  /** Generic logical RPC channels over the same Connection transport. */
  readonly rpc: ClientConnectionRpc
  /**
   * Resolve another runtime target's authenticated transport. Target handles
   * are memoized per runtime: callers share the pool-started connection, so
   * `state`, `hostDescription`, and `rpc` observe the live loop.
   * Closing the stream preserves the handle; its next owner can reopen it,
   * and an earlier owner's cleanup cannot stop the replacement stream.
   */
  readonly forTarget?: (target: ConnectionRuntimeTarget) => ConnectionHandle
  /**
   * Resolve a session-addressed operation through the pooled connection of the
   * runtime that owns the session; falls back to this connection while the
   * session's owner is the base runtime or unresolved.
   */
  readonly forSession?: (sessionId: SessionId) => ConnectionHandle
  /** Register the runtime object's session-to-target and Remote-address resolvers. */
  readonly registerSessionTargetResolver?: (
    resolve: (sessionId: SessionId) => ConnectionRuntimeTarget | undefined,
    remoteSession?: (endpoint: string, args: Readonly<Record<string, unknown>>) => SessionId | undefined,
    originalSession?: (key: SessionId) => SessionId,
    mapRemote?: (endpoint: string, args: Readonly<Record<string, unknown>>, scopeWire?: string) => Readonly<Record<string, unknown>>,
  ) => () => void
  /** Read this application's explicitly declared Remote Session address, including JSON request parameters. */
  readonly sessionForRemote?: (endpoint: string, args: Readonly<Record<string, unknown>>) => SessionId | undefined
  /** Translate declared Remote Session addresses to original wire IDs. */
  readonly mapRemoteArguments?: (endpoint: string, args: Readonly<Record<string, unknown>>, scopeWire?: string) =>
  Readonly<Record<string, unknown>>
  /** Bind the bootstrap carrier to its verified account runtime. */
  readonly setBaseTarget?: (target: ConnectionRuntimeTarget) => void
  /** Subscribe to the bootstrap runtime declared by its first HTTP handshake. */
  readonly onRuntimeTarget?: (listener: (target: ConnectionRuntimeTarget) => void) => () => void
  /** Pin an application-generated private resource URL to this account and connection's Runtime. */
  readonly privateResourceUrl?: (value: string) => string
  /** Confirm the authenticated account observed by the page's account service. */
  readonly confirmPrincipal?: (id: number) => void
  /** Withdraw account-owned content and reload after explicit bootstrap authorization loss. */
  readonly invalidatePrincipal?: () => void
  /** Dispose account-owned state before an identity-change reload; present only with a document identity fence. */
  readonly onPrincipalChange?: (cleanup: () => void | Promise<void>) => () => void
  /** Request an immediate retry of the current connection generation. */
  reconnect(): void
  /**
   * Start the connect/pump/reconnect loop with the consumer's frame sinks.
   * A running loop has one consumer. Invalid options leave the handle free
   * to start again with a corrected configuration.
   * @param sinks - frame/state callbacks.
   * @param config - reconnect/backoff tunables.
   * @returns stop handle for the loop.
   */
  start(sinks: ConnectionSinks, config?: ConnectionConfig): { stop(): void }
}

/**
 * The carriers one page composition uses for the root handle and every pooled
 * target handle derived from it: an explicit transport (or the fixture)
 * supplies the api and RPC faces; an unset composition uses the browser HTTP
 * carrier per target.
 */
interface ConnectionCarrier {
  readonly api: IApiClient
  readonly rpc: ClientConnectionRpc
  readonly transport: ClientTransportHooks | undefined
  readonly fixture: FixtureApiClient | undefined
  /** Page identity fence; pooled target sockets reuse its authenticated URL preparation. */
  readonly identity: BrowserIdentityFence | undefined
  /** Install-resolved interaction mode shared by every handle this carrier builds. */
  readonly interactions: ConnectionInteractions
  readonly rpcTimeoutMs: number
}

/**
 * Resolve the carrier of one runtime target under the page's composition.
 * @param carrier - the page composition shared across target handles.
 * @param target - runtime target the handle will serve.
 * @returns api and RPC faces for that target.
 */
function carrierOf(carrier: ConnectionCarrier, target: ConnectionRuntimeTarget | undefined): Pick<ConnectionCarrier, 'api' | 'rpc'> {
  if (carrier.fixture !== undefined) return { api: carrier.fixture, rpc: carrier.fixture.rpc }
  const transport = carrier.transport
  if (transport !== undefined) {
    return {
      // A transport without its own api builder (fetch/rpc only) still gets the
      // per-target browser carrier; one with an in-process api shares it.
      api: transport.createApiClient?.(carrier.interactions)
        ?? new WebApiClient(target, carrier.rpcTimeoutMs, undefined, carrier.identity?.socketUrl, undefined, carrier.interactions),
      rpc: transport.rpc ?? createWebConnectionRpc(transport.fetch, target),
    }
  }
  return {
    api: new WebApiClient(target, carrier.rpcTimeoutMs, undefined, carrier.identity?.socketUrl, undefined, carrier.interactions),
    rpc: createWebConnectionRpc(undefined, target),
  }
}

/**
 * Build the handle body shared by the root connection and pooled target handles.
 * @param api - target's API carrier.
 * @param pageLocation - page location used for loopback classification.
 * @param bootstrapRecovery - page-level recovery timings.
 * @param rpc - target's logical RPC carrier.
 * @param interactions - the install-resolved interaction mode every derived handle keeps.
 * @param accountPreferences - account-preference transport when the carrier supplies one.
 * @param projectModelSettings - project-Provider transport when the carrier supplies one.
 * @param shared - pool state shared across derived handles.
 * @param target - the handle's runtime target (absent for the personal root).
 * @param carrier - the page composition used for derived target handles.
 * @returns the provided connection service.
 */
function createConnectionHandle(
  api: IApiClient,
  pageLocation: ConnectionLocation | undefined,
  bootstrapRecovery: Required<ConnectionConfig>,
  rpc: ClientConnectionRpc,
  interactions: ConnectionInteractions,
  accountPreferences?: AccountPreferencesTransport,
  projectModelSettings?: ProjectModelSettingsTransport,
  shared?: ConnectionShared,
  target?: ConnectionRuntimeTarget,
  carrier?: ConnectionCarrier,
): ConnectionHandle {
  const sharedState = shared ?? { root: undefined, handles: new Map<string, ConnectionHandle>() }
  const ownKey = (): string => targetKey(target ?? sharedState.baseTarget ?? { kind: 'personal' })
  let controller: ConnectionController | undefined
  let description: HostDescription | undefined
  let state: ConnectionState | undefined
  const descriptionListeners = new Set<() => void>()
  const stateListeners = new Set<() => void>()
  const publishDescription = (next: HostDescription | undefined): void => {
    if (Object.is(description, next)) return
    description = next
    for (const listener of [...descriptionListeners]) {
      try {
        listener()
      } catch (error) {
        console.error('[web-runtime] host-description listener threw:', error)
      }
    }
  }
  const publishState = (next: ConnectionState | undefined): void => {
    if (Object.is(state, next)) return
    state = next
    for (const listener of [...stateListeners]) {
      try {
        listener()
      } catch (error) {
        console.error('[web-runtime] connection-state listener threw:', error)
      }
    }
  }
  const routedApi = sessionAddressApi(api, (key) => {
    if (sharedState.originalSession === undefined) throw new Error('Session routing is not ready')
    const selected = handle.forSession?.(key) ?? handle
    return { api: selected.wireApi ?? selected.api, sessionId: sharedState.originalSession(key) }
  })
  const handle: ConnectionHandle = {
    metadataTiming: {
      requestTimeoutMs: bootstrapRecovery.generationReadyTimeoutMs,
      retryAfterMs: bootstrapRecovery.backoffMaxMs,
      recoveryDelayMs: attempt => connectionBackoffDelay(bootstrapRecovery, attempt),
    },
    entryRequestLimit: bootstrapRecovery.maxConcurrentEntryRequests,
    interactions,
    ...(sharedState.documentIdentity === undefined ? {} : { documentIdentity: sharedState.documentIdentity }),
    wireApi: api,
    get api() { return sharedState.originalSession === undefined ? api : routedApi },
    ...(accountPreferences === undefined ? {} : { accountPreferences }),
    ...(projectModelSettings === undefined ? {} : { projectModelSettings }),
    isLoopback: pageLocation === undefined || isLoopbackHostname(pageLocation.hostname),
    hostDescription: {
      getSnapshot: () => description,
      subscribe: (listener) => {
        descriptionListeners.add(listener)
        return () => { descriptionListeners.delete(listener) }
      },
    },
    state: {
      getSnapshot: () => state,
      subscribe: (listener) => {
        stateListeners.add(listener)
        return () => { stateListeners.delete(listener) }
      },
    },
    rpc,
    forTarget: (next) => {
      const key = targetKey(next)
      if (key === ownKey()) return handle
      if (sharedState.root !== undefined && key === targetKey(sharedState.baseTarget ?? { kind: 'personal' })) return sharedState.root
      const existing = sharedState.handles.get(key)
      if (existing !== undefined) return existing
      const composition: ConnectionCarrier = carrier === undefined
        ? { api, rpc, transport: undefined, fixture: undefined, identity: sharedState.identity, interactions,
          rpcTimeoutMs: DEFAULT_BROWSER_RPC_TIMEOUT_MS }
        : { ...carrier, fixture: undefined }
      const faces = carrierOf(composition, next)
      const child = createConnectionHandle(
        faces.api,
        pageLocation,
        bootstrapRecovery,
        faces.rpc,
        interactions,
        undefined,
        undefined,
        sharedState,
        next,
        composition,
      )
      sharedState.handles.set(key, child)
      return child
    },
    forSession: (id) => {
      const target = sharedState.sessionTarget?.(id)
      if (target === undefined) return sharedState.root ?? handle
      return handle.forTarget?.(target) ?? sharedState.root ?? handle
    },
    sessionForRemote: (endpoint, args) => sharedState.remoteSession?.(endpoint, args),
    mapRemoteArguments: (endpoint, args, scopeWire) => sharedState.mapRemote?.(endpoint, args, scopeWire) ?? args,
    setBaseTarget: (next) => {
      sharedState.identity?.setRuntimeTarget(next)
      const changed = sharedState.baseTarget === undefined || targetKey(sharedState.baseTarget) !== targetKey(next)
      sharedState.baseTarget = next
      if (changed) for (const listener of sharedState.targetListeners ?? []) listener(next)
    },
    onRuntimeTarget: (listener) => {
      const listeners = sharedState.targetListeners ??= new Set()
      listeners.add(listener)
      if (sharedState.baseTarget !== undefined) listener(sharedState.baseTarget)
      return () => { listeners.delete(listener) }
    },
    registerSessionTargetResolver: (resolve, remoteSession, originalSession, mapRemote) => {
      if (sharedState.sessionTarget !== undefined) throw new Error('connection: session target resolver is already registered')
      sharedState.sessionTarget = resolve
      sharedState.remoteSession = remoteSession
      sharedState.originalSession = originalSession
      sharedState.mapRemote = mapRemote
      return () => {
        if (sharedState.sessionTarget !== resolve) return
        sharedState.sessionTarget = undefined
        sharedState.remoteSession = undefined
        sharedState.originalSession = undefined
        sharedState.mapRemote = undefined
      }
    },
    privateResourceUrl: value => sharedState.identity?.privateUrl(value, target) ?? value,
    confirmPrincipal: (id) => { sharedState.identity?.confirm(id) },
    invalidatePrincipal: () => { sharedState.identity?.invalidate() },
    ...(sharedState.identity === undefined ? {} : { onPrincipalChange: sharedState.identity.subscribe }),
    reconnect() {
      controller?.reconnect()
    },
    start(sinks, config) {
      if (controller !== undefined) throw new Error('connection: the stream loop is already owned by another consumer')
      let released = false
      const resumeTarget = target ?? sharedState.documentIdentity?.runtimeTarget
      const { onResumeMuxEnvelope, ...rest } = sinks
      const owned = new ConnectionController(api, {
        ...rest,
        ...(sharedState.documentIdentity === undefined || resumeTarget === undefined || onResumeMuxEnvelope === undefined ? {} : {
          onResumeMuxEnvelope: (envelope, next, signal) => {
            const actual = next.runtimeTarget
            if (released || controller !== owned || actual === undefined || targetKey(actual) !== targetKey(resumeTarget)
              || resumeTarget.nodeId !== undefined && actual.nodeId !== resumeTarget.nodeId) return false
            return onResumeMuxEnvelope(envelope, next, signal)
          },
        }),
        onConnected: (next) => {
          if (released || controller !== owned) return
          if (target === undefined && next.runtimeTarget !== undefined) handle.setBaseTarget?.(next.runtimeTarget)
          publishDescription(next)
          // A description subscriber may synchronously stop the loop. In that
          // case publishDescription(undefined) has already retracted this
          // generation, so do not leak its stale connected notification to
          // the consumer sink afterward.
          if (controller !== owned || !Object.is(description, next)) return
          sinks.onConnected?.(next)
        },
        onStateChange: (state) => {
          if (released || controller !== owned) return
          if (state === 'reconnecting') publishDescription(undefined)
          publishState(state)
          sinks.onStateChange?.(state)
        },
      }, { ...bootstrapRecovery, ...config })
      controller = owned
      owned.start()
      const stopIdentity = sharedState.identity?.subscribe(() => {
        if (released || controller !== owned) return
        owned.stop(); publishDescription(undefined); publishState(undefined)
      })
      return {
        stop: () => {
          if (released) return
          released = true
          stopIdentity?.()
          owned.stop()
          if (controller !== owned) return
          controller = undefined
          publishDescription(undefined)
          publishState(undefined)
        },
      }
    },
  }
  if (sharedState.root === undefined) sharedState.root = handle
  return handle
}

/**
 * Install one Context-owned Connection service from explicit composition
 * inputs: the page `?fixture` query picks the in-page fixture, an explicit
 * transport supplies the api/RPC carriers (each member falling back to the
 * browser HTTP carrier), and the recovery override becomes the bootstrap
 * timing every later `start` merges over.
 * @param ctx - client Cordis context.
 * @param options - physical carrier, reconnect timing, and page location.
 * @throws when supplied document identity is malformed for a browser HTTP install.
 */
export function installConnection(ctx: Context, options: ConnectionInstallOptions = {}): void {
  const pageLocation = options.location
  const transport = options.transport
  // Non-page installs default to 'none': a programmatic operator declares
  // participation explicitly while the page keeps full interaction behavior.
  const interactions = options.interactions ?? (pageLocation === undefined ? 'none' : 'answer')
  const fixture = pageLocation?.search !== undefined && new URLSearchParams(pageLocation.search).has('fixture')
  const fixtureClient = fixture ? new FixtureApiClient(interactions) : undefined
  const releaseFixture = fixtureClient === undefined ? undefined : ctx.effect(() => fixtureClient.dispose, 'connection: fixture world')
  const nativeFetch = globalThis.fetch
  const identity = fixtureClient === undefined && transport === undefined && pageLocation?.origin !== undefined
    && /^https?:\/\//u.test(pageLocation.origin)
    ? createBrowserIdentityFence(nativeFetch, pageLocation.origin, () => { pageLocation.reload?.() }, pageLocation.search) : undefined
  const documentIdentity = identity === undefined ? undefined : parseDocumentIdentity(options.documentIdentity)
  let releaseIdentity: (() => Promise<void>) | undefined
  if (identity !== undefined) {
    if (documentIdentity !== undefined) {
      identity.confirm(documentIdentity.principalId)
      identity.setRuntimeTarget(documentIdentity.runtimeTarget)
    }
    globalThis.fetch = identity.fetch
    releaseIdentity = ctx.effect(() => () => {
      identity.dispose()
      if (globalThis.fetch === identity.fetch) globalThis.fetch = nativeFetch
    }, 'connection: authenticated document requests')
  }
  const bootstrapRecovery = resolveConnectionConfig(options.recovery ?? {})
  const rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_BROWSER_RPC_TIMEOUT_MS
  if (!Number.isSafeInteger(rpcTimeoutMs) || rpcTimeoutMs < 1 || rpcTimeoutMs > 2_147_483_647) {
    throw new RangeError('rpcTimeoutMs must be a positive safe timer integer')
  }
  const api: IApiClient = fixtureClient ?? transport?.createApiClient?.(interactions)
    ?? new WebApiClient(undefined, rpcTimeoutMs, undefined, identity?.socketUrl, (description) => {
      if (description.executionAuthorityRequired === true && description.runtimeTarget === undefined) {
        throw new Error('Managed Host did not declare its runtime identity')
      }
      if (description.runtimeTarget === undefined) identity?.setRuntimeTarget(undefined)
      else handle.setBaseTarget?.(description.runtimeTarget)
    }, interactions)
  const accountPreferences = fixtureClient === undefined
    ? transport?.createAccountPreferencesTransport?.() ?? createBrowserAccountPreferencesTransport()
    : undefined
  const projectModelSettings = fixtureClient === undefined
    ? transport?.createProjectModelSettingsTransport?.() ?? createBrowserProjectModelSettingsTransport()
    : undefined
  const rpc = fixtureClient?.rpc ?? transport?.rpc ?? createWebConnectionRpc(transport?.fetch)
  const carrier: ConnectionCarrier = { api, rpc, transport, fixture: fixtureClient, identity, interactions, rpcTimeoutMs }
  const handle = createConnectionHandle(
    api,
    pageLocation,
    bootstrapRecovery,
    rpc,
    interactions,
    accountPreferences,
    projectModelSettings,
    {
      root: undefined, handles: new Map(),
      ...(identity === undefined ? {} : { identity }),
      ...(documentIdentity === undefined ? {} : { documentIdentity, baseTarget: documentIdentity.runtimeTarget }),
    },
    undefined,
    carrier,
  )
  ctx.effect(function* () {
    if (releaseIdentity !== undefined) yield releaseIdentity
    if (releaseFixture !== undefined) yield releaseFixture
    if (releaseFixture !== undefined || releaseIdentity !== undefined) yield retainConnectionConsumers(ctx)
    yield ctx.provide('connection', handle)
  }, 'connection: browser service and transport')
}

/**
 * Client plugin body: read the page composition and install its Connection service.
 * @param ctx - client Cordis context.
 */
export function apply(ctx: Context): void {
  const globals = globalThis as ClientTransportGlobal
  const pageLocation = typeof location === 'undefined' ? undefined : location
  const transport = globals.__DSH_TRANSPORT__
  const recovery = globals.__DSH_CONNECTION_RECOVERY__ as ConnectionConfig | undefined
  const rpcTimeoutMs = globals.__DSH_CONNECTION_RPC_TIMEOUT_MS__ as number | undefined
  installConnection(ctx, {
    ...(transport === undefined ? {} : { transport }),
    ...(recovery === undefined ? {} : { recovery }),
    ...(rpcTimeoutMs === undefined ? {} : { rpcTimeoutMs }),
    ...(pageLocation === undefined ? {} : { location: pageLocation }),
    ...(globals.__DSH_DOCUMENT_IDENTITY__ === undefined ? {} : { documentIdentity: globals.__DSH_DOCUMENT_IDENTITY__ }),
  })
}

/** Browser API carrier that authenticates every request with an operator launch token. */
class OperatorApiClient extends WebApiClient {
  /**
   * @param base - the Host's HTTP origin.
   * @param token - the launch token admitted by the Host's connection bridge.
   * @param interactions - the connection's interaction mode, declared on every URL.
   */
  constructor(
    private readonly base: URL,
    private readonly token: string,
    interactions: ConnectionInteractions,
  ) {
    super(undefined, undefined, undefined, undefined, undefined, interactions)
  }

  protected override resolveBase(): string {
    return this.base.href
  }

  protected override resolveUrl(path: string): URL {
    const url = super.resolveUrl(path)
    url.searchParams.set(LAUNCH_TOKEN_QUERY, this.token)
    return url
  }
}

/**
 * Build the transport for a programmatic operator connection against an
 * already-running Host. Every API, socket, and generic-RPC request carries
 * the launch token and the install-resolved interaction mode, so the Host's
 * connection bridge admits the carrier without a browser cookie. Install it
 * as `installConnection(ctx, { transport, interactions })` with no location.
 * @param baseUrl - the Host's HTTP origin, for example `http://127.0.0.1:4100`.
 * @param token - the launch token the Host exposes for operator admission.
 * @returns transport hooks authenticating api and generic-RPC carriers.
 */
export function createOperatorTransport(baseUrl: string, token: string): ClientTransportHooks {
  const base = new URL(baseUrl)
  // The mode arrives when the install builds the api carrier; the generic-RPC
  // fetch reuses it so every request declares the same participation.
  let resolved: ConnectionInteractions = 'none'
  const decorate = (url: URL): URL => {
    url.searchParams.set(LAUNCH_TOKEN_QUERY, token)
    url.searchParams.set(INTERACTIONS_QUERY, resolved)
    return url
  }
  const fetch: RpcFetch = (input, init) => globalThis.fetch(
    decorate(new URL(`${input.pathname}${input.search}`, base)),
    init,
  )
  return {
    fetch,
    createApiClient: (interactions) => {
      resolved = interactions
      return new OperatorApiClient(base, token, interactions)
    },
  }
}

export { ConnectionRpcStreamInterrupted } from '../rpc-stream.ts'
