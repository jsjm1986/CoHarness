# Project Collaboration

English | [中文](collaboration.zh.md)

The project collaboration subsystem binds each browser operation to one authenticated participant, authorizes every shared-conversation action against the root conversation, and keeps project sessions in one Gateway-backed runtime and persistence domain. The [project collaborative conversations Agent Note](../../.agents/notes/implemented/feature/2026-08-15-project-collaborative-conversations.md) owns the security and storage decisions; this page records the public types and Cordis services from [`dsh-client-connection`](../../packages/client/connection), [`dsh-gateway-runtime`](../../packages/context/gateway-runtime), and [`dsh-collaboration`](../../packages/context/collaboration).

## Runtime identity

The Gateway records account/project ownership separately from an allocated RuntimeId and its process generation. Managed credentials and principals require the same RuntimeId; legacy single-assignment compositions omit it in both. Matching an owner and generation cannot authorize another allocated environment.

```ts type-equiv
/** Runtime identity bound into both the launch credential and every principal. */
interface GatewayRuntimeIdentity {
  readonly kind: 'user' | 'project'
  readonly id: number
  readonly generation: number
  /** Stable allocated environment; absent only in legacy single-assignment compositions. */
  readonly runtimeId?: Branded<'GatewayRuntimeId'>
}
```

The selected browser scope carries the current effective project mode. Organization administrators receive `rw` for every active project even without a project-membership row. The mode is signed into each principal rather than read from mutable process-global account state.

```ts type-equiv
/** Scope selected by the authenticated browser request. */
type GatewayPrincipalScope =
  | { kind: 'personal' }
  | { kind: 'project'; projectId: number; projectName: string; mode: 'ro' | 'rw'; canManage?: boolean }
```

```ts type-equiv
/** Validated Gateway assertion claims available for one request. */
interface GatewayPrincipalClaims {
  version: 1
  issuer: 'harness-gateway'
  audience: 'dsh-runtime'
  organization: string
  user: {
    id: number
    username: string
    displayName: string
    role: 'admin' | 'user'
  }
  scope: GatewayPrincipalScope
  runtime: GatewayRuntimeIdentity
  issuedAt: number
  expiresAt: number
  nonce: string
  /** Optional capability purpose used by loopback-only runtime integrations. */
  purpose?: 'archive-read' | 'document-admin' | 'terminal-admin' | 'plugin-admin' | 'webhook-dispatch' | 'runtime-asset'
  /** Exact resource coordinates; required only for a read-only asset assertion. */
  asset?: { method: 'GET' | 'HEAD'; path: string }
  /** Request step for an empty draft in the selected personal Runtime. */
  personalDraft?: 'prepare' | 'admit-input'
  /** Single-session containment grant for time-bounded external sharing. */
  share?: GatewayShareGrantClaims
}
```

Each root-conversation authorization and readable-session filter queries the Gateway against the current PostgreSQL organization role and project membership. Removing a member, changing `rw` to `ro`, or removing administrator authority therefore affects the next Session ACL check. An operation without a Session ACL uses the scope mode captured in its principal; that mode cannot outlive `expiresAt`. The Gateway default is 30 seconds and proxied HTTP requests receive a new principal. Registered mux/host event sockets may receive another short signature through private requalification; other retained operations keep their original expiry. The [event-principal decision](../../.agents/notes/implemented/architecture/2026-10-23-event-stream-principal-renewal.md) owns renewal and cancellation.

## Private runtime channel

The Gateway launches a runtime with one private credential delivered through an inherited file descriptor or a systemd credential file. The bearer token authenticates loopback internal API calls, while the public key verifies browser principals; neither value belongs in browser configuration.

The Connection carrier wraps every accepted `/api` HTTP dispatch, generic RPC channel call, and event-stream WebSocket opening in the `connection/request` waterfall after its browser-trust check and before any RPC or stream handler runs. Authentication and request-context listeners inspect the immutable-at-entry headers and must call `next()` to preserve later listeners and dispatch.

Ahead of the waterfall, admission runs `connection/authenticate(request)` — a synchronous bail whose first defined answer decides: `'allow'` admits without a browser credential, `'deny'` refuses even a minted cookie or live launch token, and `undefined` falls back to the launch-token exchange and cookie. The request carries `kind: 'index' | 'http' | 'upgrade'` plus headers and optional method/url facts, so providers distinguish index, `/api`, generic channels, and upgrade openings. The Host/Origin fence always precedes it, and registered `loopback` subtrees never consult it. A provider must prove identity itself — observing a header is never an admission; GatewayRuntime is the shipped provider, verifying the proxy's signed `x-dsh-gateway-principal` before any cookie exists. `connection/request` still owns principal re-verification and request-local propagation.

```ts type-equiv
/** One accepted HTTP request or WebSocket opening entering the Connection carrier. */
interface ConnectionRequestBoundary {
  kind: 'http' | 'upgrade'
  headers: IncomingHttpHeaders
  /** HTTP method when the carrier has one (upgrade requests use the opening method). */
  method?: string
  /** URL pathname before any RPC dispatch. */
  pathname?: string
  /** Full request URL as sent by the client; carriers that cannot set headers declare credentials and modes in its query. */
  url?: string
  /** Socket-owned close/error lifetime on upgrades; absent on carriers without a retained socket. */
  signal?: AbortSignal
}
```

```ts type-equiv
/** Deployment-owned private renewal pacing; signed expiry always remains authoritative. */
interface StreamPrincipalRenewalConfig {
  enabled: true
  intervalMs: number
  requestTimeoutMs: number
  maxBatchSize: number
}
```

```ts type-equiv
/** Private launch credential delivered through an inherited FD or systemd credential file. */
interface GatewayRuntimeCredential {
  version: 1
  gatewayUrl: string
  organization: string
  runtime: GatewayRuntimeIdentity
  /** Registered computer supplied by the launcher. Legacy launch credentials omit it. */
  nodeId?: Branded<'RuntimeNodeId'>
  token: string
  /** Generation-specific key for authenticated reconnect checks after the Gateway restarts. */
  reconnectProbeKey?: string
  principalPublicKey: string
  /** Present only when this managed release enables private event-connection renewal. */
  streamPrincipalRenewal?: StreamPrincipalRenewalConfig
  /** Canonical operator-approved market URLs for a project Runtime. */
  approvedPluginMarketIndexes?: readonly string[]
  /** Operator package-source policy carried to either kind of managed Runtime. */
  pluginInstallSources?: string
  /** Exact proxy origins authorized to enforce public-target validation for a project Runtime. */
  trustedWebProxyOrigins?: readonly string[]
}
```

After signature, lifetime, organization, scope, runtime identity, and generation validation, `dsh-gateway-runtime` exposes the assertion and claims only inside the current HTTP or WebSocket dispatch.

```ts type-equiv
/** Request-local assertion and its verified claims. */
interface GatewayRequestPrincipal {
  assertion: string
  claims: GatewayPrincipalClaims
  /** Finite socket authority for a renewable event connection; absent for fixed HTTP assertions. */
  readonly signal?: AbortSignal
}
```

Internal callers opt into principal forwarding. Omitting `principal` sends only the runtime bearer token, `true` forwards the current request principal, and an explicit principal forwards an authority captured earlier in the same request or stream lifetime.

```ts type-equiv
/** Options for one authenticated call to the Gateway's internal runtime API. */
interface GatewayRuntimeRequestInit extends RequestInit {
  /** Node's half-duplex upload mode, required when the body is a ReadableStream. */
  duplex?: 'half'
  /** Forward the current browser principal when this operation needs user authority. */
  principal?: boolean | GatewayRequestPrincipal
  /** Internal runtime calls refuse all redirects, regardless of the supplied fetch option. */
  redirect?: RequestRedirect
}
```

The managed launcher can begin registering resources while the Host starts. The Gateway runtime adopts this in-flight registration only for its own credential and Gateway URL.

```ts type-equiv
/** Credential-bound resource registration started during managed profile composition. */
interface PreloadedResourceRegistration {
  readonly gatewayUrl: string
  readonly token: string
  readonly promise: Promise<unknown>
  /** Abort the loopback exchange. Its promise settles after the response body is released. */
  abort(): void
}
```

## Root conversation ACL

Authorization distinguishes reads, writes, creator-or-administrator management, and human-interaction responses. Approval and question ids use separate namespaces and are committed through an atomic Gateway claim.

```ts type-equiv
/** Authorization verbs applied to a root conversation ACL. */
type CollaborationAction = 'read' | 'write' | 'manage' | 'approve'
```

```ts type-equiv
/** Human interaction classes that accept exactly one committed response. */
type CollaborationInteractionKind = 'approval' | 'question'
```

A project root conversation is readable by every current project member when `project`, or only by its creator and current organization administrators when `private`. Administrators have `rw` read, write, management, and interaction authority over every active project without a project-membership row. Descendants inherit the root project, creator, and visibility; they do not carry independent ACLs.

```ts type-equiv
/** Visibility of one root conversation inside a project runtime. */
type CollaborationVisibility = 'project' | 'private'
```

The participant snapshot is request-authenticated data. `dsh-collaboration-context` stores project participant metadata with each admitted human message and renders the durable model-visible attribution described in its [package README](../../packages/context/collaboration-context/README.md). The Web Chat transcript labels each human bubble from that source and omits the notice from the flow ([sender attribution](../../.agents/notes/implemented/feature/2026-08-17-web-chat-sender-attribution.md)).

```ts type-equiv
/** Authenticated human participant attached to one request. */
interface CollaborationParticipant {
  readonly userId: number
  readonly username: string
  readonly displayName: string
  readonly role: 'admin' | 'user'
  readonly scope:
    | { readonly kind: 'personal' }
    | {
      readonly kind: 'project'
      readonly projectId: number
      readonly projectName: string
      readonly mode: 'ro' | 'rw'
      readonly canManage?: boolean
    }
  /** Present only for external time-bounded shared-session traffic. */
  readonly share?: CollaborationShareGrant
}
```

Successful authorization returns root-resolved facts. Personal sessions omit project fields; project sessions report the stored root visibility and creator together with the caller's current membership mode.

```ts type-equiv
/** Root-inherited access facts returned after authorization succeeds. */
interface CollaborationAccess {
  readonly sessionId: SessionId
  readonly rootSessionId: SessionId
  readonly mode: 'ro' | 'rw'
  readonly canRead: true
  readonly canWrite: boolean
  readonly canManage: boolean
  readonly projectId?: number
  readonly visibility?: CollaborationVisibility
  readonly creatorUserId?: number
}
```

Host Consumers classify every project-scoped operation before dispatch. Session reads and writes use `authorize()`, listings and publications use `readableSessionIds()`, and project-scoped Typert Remotes accept only the session-addressed allowlist: `commands/list`, `fileReferences/list`, and `sessionReferenceResolver/candidates` require `read`; `commands/execute` and `goals/*` require `write`. An unclassified or process-wide Remote is denied.

New project roots carry one explicit visibility through the asynchronous creation operation. The PostgreSQL persistence provider materializes that choice with the authenticated creator; child registration copies the root ACL.

```ts type-equiv
/** Request-scoped metadata for a new root conversation. */
interface CollaborationSessionCreation {
  readonly visibility: CollaborationVisibility
}
```

## Captured authority

Consumers capture authority while an authenticated request is current, then retain that immutable participant and provider lifetime for the operation. Authorization and readable-session filtering consult the Gateway; `signal` aborts when the issuing provider unloads or its retained event socket ends. `expiresAt` exposes the current verified signature deadline without changing participant permissions. `claimInteraction()` returns `true` only for the first transaction that commits one approval or question outcome.

```ts type-equiv
/** Principal-bound collaboration operations safe to retain for one request or stream lifetime. */
interface CollaborationAuthority {
  readonly participant: CollaborationParticipant
  /** Current signed expiry; only a verified socket-bound renewal may advance it. */
  readonly expiresAt: number
  /** Aborts on provider disposal or when retained socket authority expires or closes. */
  readonly signal: AbortSignal

  /**
   * Authorize one operation against the session's root ACL.
   * @param sessionId - requested root or descendant session.
   * @param action - operation class to authorize.
   * @returns root-inherited access facts.
   */
  authorize(sessionId: SessionId, action: CollaborationAction): Promise<CollaborationAccess>

  /**
   * The participant's scope-level capabilities without contacting the
   * authorization backend — the per-principal access snapshot Consumers may
   * render or gate on. Session-level rules (creator status, visibility locks)
   * still apply through {@link authorize}.
   * @returns the action classes this scope permits.
   */
  capabilities(): CollaborationCapabilities

  /**
   * Filter a batch to sessions this participant may read.
   * @param sessionIds - candidate root or descendant session ids.
   * @returns the readable subset.
   */
  readableSessionIds(sessionIds: readonly SessionId[]): Promise<ReadonlySet<SessionId>>

  /**
   * Filter a batch to readable sessions and return their project listing metadata
   * in the same backend round-trip, avoiding N per-session `authorize()` calls.
   * @param sessionIds - candidate root or descendant session ids.
   * @returns map from readable session id to its visibility and project metadata.
   */
  readableSessions?(sessionIds: readonly SessionId[]): Promise<ReadonlyMap<SessionId, CollaborationSessionMetadata>>

  /**
   * Atomically claim one pending human response for a shared conversation.
   * @param sessionId - session that emitted the approval request.
   * @param kind - interaction class whose ids occupy an independent namespace.
   * @param interactionId - stable approval or question request id.
   * @param outcome - exact response payload being committed.
   * @param callId - tool call id when the pending interaction carries one.
   * @returns true for the first response or the same responder's identical approval retry after a lost receipt.
   */
  claimInteraction(
    sessionId: SessionId,
    kind: CollaborationInteractionKind,
    interactionId: string,
    outcome: unknown,
    callId?: string,
  ): Promise<boolean>
}
```

Consumers preserve stable denial codes across HTTP and RPC transports. `gateway-unavailable` is fail-closed: a malformed response or unreachable authorization backend never becomes implicit permission.

```ts type-equiv
/** Stable failure codes shared by Gateway-backed Consumers. */
type CollaborationErrorCode =
  | 'not-member'
  | 'conversation-not-found'
  | 'forbidden'
  | 'visibility-locked'
  | 'gateway-unavailable'
```

Project runtimes persist shared session headers and events through [`dsh-session-persistence-gateway`](../../packages/session/session-persistence-gateway); personal runtimes retain their configured local provider. The common persistence lifecycle and crash-repair behavior remain owned by [persistence.md](persistence.md).

Deleting a project stops its shared runtime while the Gateway retains that runtime's serialized operation slot, then removes the project row. PostgreSQL cascades the runtime, memberships, mounts, conversation trees and events, participant and interaction rows, project model usage and quota data, intake token, alerts, and content-file metadata. The filesystem project directory is retained.

## Execution participants

Managed execution retains verified input references for each current request and its inherited work. The Gateway checks all participants in that chain; unrelated historical participants remain audit facts. Display identity and ordinary approval grant no privilege. The [execution identity service](../../packages/context/execution-authority/README.md) owns consumer obligations, and the [Gateway provider](../../packages/context/gateway-execution/README.md) owns invalidation and restoration.

```ts type-equiv
/** Host RPC identity of the pending human question claimed by the Gateway. */
type ExecutionQuestionId = Branded<'rpc-id'>
```

```ts type-equiv
/**
 * Privilege checked against every current execution participant. `memory`
 * writes shared project memory; it is granted only when every participant
 * holds the memory qualification, the project enables it, and the
 * conversation is project-visible.
 */
type ExecutionCapability = 'execute' | 'plugin-management' | 'auto-review' | 'desktop' | 'memory'
```

```ts type-equiv
/** Gateway-confirmed participant set, with bounded identity witnesses. */
interface ExecutionState {
  readonly revision: string
  readonly scopeId?: ExecutionScopeId
  readonly inputs: readonly ExecutionInputId[]
  readonly actors: readonly { readonly userId: number }[]
  readonly primaryActorUserId?: number
  readonly unverifiedHistory: boolean
}
```

```ts type-equiv
/** A delegation captures its parent before awaiting child creation. */
interface ExecutionInheritance {
  readonly parentSessionId: SessionId
  readonly scopeId?: ExecutionScopeId
  readonly inputs: readonly ExecutionInputId[]
  readonly unverifiedHistory: boolean
  readonly primaryActorUserId?: number
}
```

Terminal input attachments bind to this creator identity within the same organization and Runtime.

```ts type-equiv
/** Organization and runtime-scoped identity of a terminal's human creator. */
type TerminalCreatorId = Branded<'TerminalCreatorId'>
```

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxcollaboration--collaboration-abstract-seam"></a>

### `ctx.collaboration` — `Collaboration` (abstract seam)

Project collaboration Service Definition consumed by host APIs and persistence providers.

```ts cordis-catalog
/**
 * Capture the authenticated principal for one request or event stream.
 * @returns an authority with participant identity and collaboration operations.
 */
abstract capture(): CollaborationAuthority

/**
 * Resolve current read access for the author of a queued input.
 * @param _sessionId - target Session owning the input.
 * @param _message - original queued input before context rendering.
 * @param _sessionIds - referenced Sessions to check.
 * @param _signal - caller cancellation.
 * @returns the readable subset. Providers without durable input authority deny it.
 */
readableSessionIdsForInput( _sessionId: SessionId, _message: UserMessage, _sessionIds: readonly SessionId[], _signal?: AbortSignal, ): Promise<ReadonlySet<SessionId>>

/**
 * Return new-session metadata visible during the wrapped creation operation.
 * @returns the active creation metadata, or undefined outside a wrapped operation.
 */
abstract currentCreation(): CollaborationSessionCreation | undefined

/**
 * Run session creation under an authenticated visibility choice.
 * @param creation - requested root-conversation visibility.
 * @param operation - creation work that synchronously reaches persistence registration.
 * @returns the operation result.
 */
abstract withSessionCreation<T>( creation: CollaborationSessionCreation, operation: () => Promise<T>, ): Promise<T>
```

Types: [SessionId](core.md) · [UserMessage](session.md)

Source: [`packages/context/collaboration/src/index.ts`](../../packages/context/collaboration/src/index.ts)

<a id="ctxconnection--hostconnectionhandle"></a>

### `ctx.connection` — `HostConnectionHandle`

Host `ctx.connection` shape consumed by transport-independent adapters.

```ts cordis-catalog
/**
 * Evaluate Connection's Host/Origin browser-trust fence for one HTTP or
 * upgrade request without running browser authentication. Plugins serving
 * routes outside `/api` use this check instead of reading private trust
 * configuration.
 * @param request - request headers from the incoming HTTP or upgrade request.
 * @returns true when the request's Host and Origin satisfy the active fence.
 */
isTrustedRequest(request: ConnectionIndexRequest): boolean

/**
 * Apply Connection's Host/Origin fence and browser authentication to one
 * `/api` request. Registered `loopback` subtrees and endpoints keep their
 * machine-caller fence as the complete admission.
 * @param request - request headers and URL from the HTTP or upgrade request.
 * @param kind - carrier the request arrived on; defaults to the `Upgrade`
 *   header when the calling carrier cannot name itself.
 * @returns rejection status, or undefined when the route may accept the request.
 */
requestRejection(request: ConnectionIndexRequest, kind?: 'http' | 'upgrade'): ConnectionRequestRejection

/**
 * Authenticate one frontend index request, owning a token redirect, 403, or
 * 401. A mounted `connection/authenticate` provider answers first; its
 * `'allow'` still passes the Host/Origin fence and its `'deny'` refuses
 * before any token exchange. The cookie this mints is `Secure` when the
 * mounted Web carrier serves TLS, which only that listener's protocol
 * decides.
 * @param request - root or configured-index HTTP request.
 * @param response - response owned when the result is false.
 * @returns true only when the frontend may serve index.html.
 */
authorizeIndex(request: ConnectionIndexRequest, response: ConnectionIndexResponse): boolean

/**
 * Add the fresh process token to an ordinary Web application URL.
 * @param baseUrl - clean application URL whose authority and mount are preserved.
 * @returns tokenized URL for initial login.
 */
authenticatedUrl(baseUrl: string): string
```

Source: [`packages/client/connection/src/rpc-host.ts`](../../packages/client/connection/src/rpc-host.ts)

<a id="ctxexecutionauthority--executionauthority-abstract-seam"></a>

### `ctx.executionAuthority` — `ExecutionAuthority` (abstract seam)

Authority operations shared by input transports, delegated work, and privilege consumers.

```ts cordis-catalog
/**
 * Attest the live caller and exact human input, retaining all earlier editors.
 * @param session - Session which owns the input.
 * @param message - content and display metadata accepted by the input transport.
 * @returns immutable input with verified origin reference.
 */
abstract stamp(session: Session, message: UserMessage): Promise<UserMessage>

/**
 * Re-enter an adopted project reply from the original work's execution scope.
 * @param agent - original live root in the running project.
 * @param reply - exact committed Session event carrying the verified answer.
 * @param scopeId - immutable execution scope captured at the original question.
 * @param turn - dedicated continuation turn receiving the bound scope.
 * @param signal - cancellation of this turn.
 * @returns after the Gateway has verified both the stored input and original scope.
 */
enterProjectReply?(agent: Agent, reply: SessionEvent<'user/message'>, scopeId: ExecutionScopeId, turn: number, signal: AbortSignal): Promise<void>

/**
 * Claim a verified human answer and include its responder before delivery.
 * @param session - Session owning the live question.
 * @param questionId - exact pending question identity verified by the transport.
 * @param answer - parser-validated answer.
 * @param scope - exact execution captured when the question opened.
 * @param callId - tool call id of the pending question, when the transport carries one.
 * @returns whether the caller owns this answer, including an identical retry.
 */
abstract answer(session: Session, questionId: ExecutionQuestionId, answer: unknown, scope?: ExecutionInheritance, callId?: string): Promise<boolean>

/**
 * Preserve captured execution identity across an asynchronous callback.
 * @param agent - exact lifecycle owner of the operation.
 * @param scope - participants captured when the work was admitted.
 * @param work - callback that must not borrow a later request's identity.
 * @returns the callback result.
 */
abstract runCaptured<T>(agent: Agent, scope: ExecutionInheritance, work: () => T): T

/**
 * Attest a live human command before it creates background execution.
 * @param agent - target authorized by the calling transport.
 * @param input - exact command or Remote invocation to attribute.
 * @param work - operation executed under the verified initiator.
 * @returns the operation result.
 */
abstract runRequest<T>(agent: Agent, input: unknown, work: () => T): Promise<Awaited<T>>

/**
 * Capture the current participants before awaiting delegated work.
 * @param agent - exact live parent Agent.
 * @returns immutable inheritance for the new or continued child.
 */
abstract capture(agent: Agent): ExecutionInheritance

/**
 * Read the execution captured by the current asynchronous callback.
 * @returns immutable references for its live owner, or absence outside captured execution.
 */
abstract current(): ExecutionInheritance | undefined

/**
 * Capture the current execution of a cold or live source for an explicit fork.
 * @param sessionId - source already authorized by the fork transport.
 * @returns current execution references, independently of the selected history cut.
 */
abstract captureSession(sessionId: SessionId): Promise<ExecutionInheritance>

/**
 * Persist captured restrictions in the child's own log.
 * @param session - child Session, including the unpublished setup window.
 * @param scope - participants captured from its actual parent.
 */
abstract inherit(session: Session, scope: ExecutionInheritance): void

/**
 * Include an adjacent sender's restrictions before admitting its durable delivery.
 * @param session - actual recipient, including a Team's routing host.
 * @param scope - sender facts captured before asynchronous delivery.
 * @param messageId - stable delivery identity for retry deduplication.
 * @param signal - delivery cancellation.
 * @returns recipient restrictions for an onward delegation of this delivery.
 */
abstract relay(session: Session, scope: ExecutionInheritance, messageId: MessageId, signal?: AbortSignal): Promise<ExecutionInheritance>

/**
 * Recheck every participant against current permissions.
 * @param capability - required privilege; identity alone grants none.
 * @param agent - actual executing Agent.
 * @param signal - operation-owned cancellation.
 * @param execution - exact tool call when authorization precedes other execution wrappers.
 * @returns verified participants for attribution. Permission checks do not reserve or bill model requests.
 */
abstract authorize(capability: ExecutionCapability, agent: Agent, signal?: AbortSignal, execution?: ToolExecution): Promise<ExecutionState>

/**
 * Authorize an explicit preset selection before its synchronous commit.
 * @param agent - target Agent.
 * @param preset - requested preset name.
 */
abstract authorizeSelection(agent: Agent, preset: string): Promise<void>
```

Types: [Agent](core.md) · [MessageId](llm-streaming.md) · [Session](session.md) · [SessionEvent](session.md) · [SessionId](core.md) · [ToolExecution](tools.md) · [UserMessage](session.md)

Source: [`packages/context/execution-authority/src/index.ts`](../../packages/context/execution-authority/src/index.ts)

<a id="ctxgatewayruntime--gatewayruntime"></a>

### `ctx.gatewayRuntime` — `GatewayRuntime`

Authenticated Gateway context whose application retains launch identity across provider replacement.

```ts cordis-catalog
/**
 * Return the principal bound to the current HTTP or WebSocket operation.
 * @returns the verified principal, or undefined outside an authenticated operation.
 */
current(): GatewayRequestPrincipal | undefined

/**
 * Read the live HTTP caller; detached work cannot keep interactive authority.
 * @returns the caller while the HTTP operation remains active, otherwise undefined.
 */
interactive(): GatewayRequestPrincipal | undefined

/**
 * Return the current principal or reject an operation outside an authenticated request.
 * @returns the verified principal bound to the current operation.
 */
requireCurrent(): GatewayRequestPrincipal

/**
 * Check the Gateway's permission for one forwarded change. Directory grants still apply.
 * @param sessionId - Chat executing the tool.
 * @param requestId - Inbox receipt from the current user message.
 * @param content - Original blocks from that message.
 * @returns Whether this exact delivery may request a workspace file change.
 */
verifyWorkspaceWrite(sessionId: SessionId, requestId: string, content: UserMessage['content']): boolean

/**
 * Publish one pending lazy-creation capability for other Gateway Consumers.
 * @param sessionId - project root whose first append will materialize it.
 * @param authorization - in-flight or resolved capability, or a provider-owned acquisition function.
 * @returns an exact-registration disposer.
 */
registerSessionCreation( sessionId: SessionId, authorization: Promise<GatewaySessionCreationAuthorization> | (() => Promise<GatewaySessionCreationAuthorization>), ): () => void

/**
 * Read the pending lazy-creation capability for one project root.
 * @param sessionId - candidate project root.
 * @returns the capability promise, or undefined after materialization or rollback.
 */
sessionCreation(sessionId: SessionId): Promise<GatewaySessionCreationAuthorization> | undefined

/**
 * Adopt one launcher exchange only when the validated credential identifies its exact coordinator.
 * @param registration - one-time launch-owned request handed to the budget provider.
 * @param signal - provider lifetime and registration deadline.
 * @returns its response, or undefined when the provider must register normally.
 */
async adoptResourceRegistration(registration: PreloadedResourceRegistration, signal: AbortSignal): Promise<unknown>

/**
 * Call the authenticated loopback API without exposing its bearer token to other plugins.
 * The fetch rejects redirects so the request stays on the selected internal route.
 * @param path - absolute internal runtime API path.
 * @param options - fetch options and optional current-principal forwarding.
 * @returns the Gateway HTTP response.
 */
request(path: string, options: GatewayRuntimeRequestInit = {}): Promise<Response>
```

Types: [SessionId](core.md) · [UserMessage](session.md)

Source: [`packages/context/gateway-runtime/src/index.ts`](../../packages/context/gateway-runtime/src/index.ts)

<a id="ctxuserterminaladministration--userterminaladministration"></a>

### `ctx.userTerminalAdministration` — `UserTerminalAdministration`

Administrator access grants metadata and termination, never screen or input access.

```ts cordis-catalog
/**
 * Verify inventory and termination authority independently of terminal creation.
 * @param signal - current request cancellation.
 * @returns after current administrator role validation.
 */
administrator(signal: AbortSignal): Promise<void>
```

Source: [`packages/api/terminal-controller/src/authorization.ts`](../../packages/api/terminal-controller/src/authorization.ts)

<a id="ctxuserterminalauthorization--userterminalauthorization"></a>

### `ctx.userTerminalAuthorization` — `UserTerminalAuthorization`

Managed deployments verify the interactive user and current writable scope.

```ts cordis-catalog
/**
 * Authorize a real user gesture without inheriting model, Auto, or approval authority.
 * @param sessionId - exact target Session, including inactive history.
 * @param signal - request cancellation, distinct from the returned authority lifetime.
 * @returns creator identity and a grant cancelled on revocation.
 */
authorize(sessionId: SessionId, signal: AbortSignal): Promise<TerminalAuthority>

/**
 * Confirm that an upgraded input socket carries the same verified user identity as an already-admitted creator.
 * @param creator - creator identity bound to the live output attachment.
 * @returns true only when the current upgrade request verifies the exact same creator.
 */
verifyUpgradeCreator?(creator: TerminalCreatorId): boolean
```

Types: [SessionId](core.md)

Source: [`packages/api/terminal-controller/src/authorization.ts`](../../packages/api/terminal-controller/src/authorization.ts)

<a id="connection-events"></a>

### `connection/*` events

<a id="connectionauthenticate--bail"></a>

#### `connection/authenticate` — bail

Authenticate one index, `/api`, or upgrade request through a deployment provider. The first defined answer replaces the direct-browser token exchange and cookie entirely: `'allow'` admits the request without minting a runtime cookie, `'deny'` refuses it even when a cookie or launch token is present, and `undefined` defers to the direct-browser flow. `loopback` subtrees and endpoints keep their declared machine fence and never consult this event. A listener must only allow requests whose credentials it verified itself — a header seen but not verified is not an identity.

```ts cordis-catalog
/**
 * Authenticate one index, `/api`, or upgrade request through a deployment
 * provider. The first defined answer replaces the direct-browser token
 * exchange and cookie entirely: `'allow'` admits the request without
 * minting a runtime cookie, `'deny'` refuses it even when a cookie or
 * launch token is present, and `undefined` defers to the direct-browser
 * flow. `loopback` subtrees and endpoints keep their declared machine
 * fence and never consult this event. A listener must only allow requests
 * whose credentials it verified itself — a header seen but not verified
 * is not an identity.
 * @param request - request headers, method, URL, and arrival carrier.
 * @mode bail
 * @returns the provider's admission decision, or undefined to defer.
 */
'connection/authenticate'( request: ConnectionAuthenticationRequest, ): 'allow' | 'deny' | undefined
```

Source: [`packages/client/connection/src/index.ts`](../../packages/client/connection/src/index.ts)

<a id="connectionbrowser-cookie-scope--bail"></a>

#### `connection/browser-cookie-scope` — bail

Bind browser cookies to a local deployment's current credential generation.

```ts cordis-catalog
/**
 * Bind browser cookies to a local deployment's current credential generation.
 * @mode bail
 * @returns a stable generation identifier or undefined for normal cookie lifetime.
 */
'connection/browser-cookie-scope'(): string | undefined
```

Source: [`packages/client/connection/src/index.ts`](../../packages/client/connection/src/index.ts)

<a id="connectionrequest--waterfall"></a>

#### `connection/request` — waterfall

Wrap an accepted Connection request before any RPC dispatch or event-stream opening. Listeners must call `next()` so later authentication and request-context plugins run.

```ts cordis-catalog
/**
 * Wrap an accepted Connection request before any RPC dispatch or event-stream opening.
 * Listeners must call `next()` so later authentication and request-context plugins run.
 * @param request - request kind and immutable-at-entry HTTP headers.
 * @mode waterfall
 */
'connection/request'(request: ConnectionRequestBoundary, next: () => Promise<void>): Promise<void>
```

Source: [`packages/client/connection/src/index.ts`](../../packages/client/connection/src/index.ts)

<a id="typert-gateway-events"></a>

### `typert-gateway/*` events

<a id="typert-gatewayauthorize--serial"></a>

#### `typert-gateway/authorize` — serial

Authorize a validated Remote request before Context or lookup resolution.

```ts cordis-catalog
/**
 * Authorize a validated Remote request before Context or lookup resolution.
 * @param payload - decoded endpoint, service, method, arguments, and signal.
 * @mode serial
 */
'typert-gateway/authorize'(payload: TypertGatewayAuthorizationRequest): Promise<void> | void
```

Source: [`packages/typert/protocol/src/types.ts`](../../packages/typert/protocol/src/types.ts)

<a id="typert-gatewayinvoke--waterfall"></a>

#### `typert-gateway/invoke` — waterfall

Wrap the resolved method after authorization and all lookups have completed.

```ts cordis-catalog
/**
 * Wrap the resolved method after authorization and all lookups have completed.
 * @param payload - decoded invocation whose receiver and arguments are ready.
 * @mode waterfall
 */
'typert-gateway/invoke'(payload: TypertGatewayAuthorizationRequest, next: () => Promise<unknown>): Promise<unknown>
```

Source: [`packages/typert/protocol/src/types.ts`](../../packages/typert/protocol/src/types.ts)

<a id="workspace-files-events"></a>

### `workspace-files/*` events

<a id="workspace-filesauthorize--serial"></a>

#### `workspace-files/authorize` — serial

Authorize a canonical provider path before Workspace metadata or content is read.

```ts cordis-catalog
/** Authorize a canonical provider path before Workspace metadata or content is read.
 * @mode serial
 * @param sessionId - Session whose Workspace bounds the request.
 * @param path - internal provider path; never emitted on the wire.
 */
'workspace-files/authorize'(sessionId: SessionId, path: string): void | Promise<void>
```

Types: [SessionId](core.md)

Source: [`packages/host/apiproxy/src/workspace-files.ts`](../../packages/host/apiproxy/src/workspace-files.ts)
<!-- END GENERATED cordis-surface -->
