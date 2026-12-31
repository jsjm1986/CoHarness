# 项目协作

[English](collaboration.md) | 中文

项目协作子系统把每次浏览器操作绑定到一位已认证参与者，依据根对话授权每项共享对话操作，并让项目会话使用同一套 Gateway 后端运行时与持久化域。[项目协作对话 Agent Note](../../.agents/notes/implemented/feature/2026-08-15-project-collaborative-conversations.zh.md)负责安全与存储决策；本页记录 [`dsh-client-connection`](../../packages/client/connection)、[`dsh-gateway-runtime`](../../packages/context/gateway-runtime) 和 [`dsh-collaboration`](../../packages/context/collaboration) 的公共类型与 Cordis 服务。

## 运行时身份

Gateway 分别记录账号／项目归属、已分配的 RuntimeId 与进程 generation。受管凭据和 principal 必须具有相同的 RuntimeId；旧式单实例组合在两者中都省略它。仅匹配属主与 generation 不能授权另一个已分配环境。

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

所选浏览器 scope 携带当前有效项目模式。组织管理员即使没有项目成员记录，也会对每个活动项目获得 `rw`。该模式会签入每份 principal，而不是从可变的进程全局账户状态中读取。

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

每次根对话授权和可读会话筛选都会通过 Gateway 查询 PostgreSQL 中的当前组织角色与项目成员身份。因此，移除成员、把 `rw` 改为 `ro` 或取消管理员权限会影响下一次 Session ACL 检查。不带 Session ACL 的操作使用 principal 中捕获的 scope 模式；该模式不会超过 `expiresAt` 继续有效。Gateway 默认有效期为 30 秒，被代理的 HTTP 请求会获得新 principal。已登记的 mux/host 事件 socket 可通过私有资格复核取得另一份短期签名；其他保留操作使用原到期时间。[事件 principal 决策](../../.agents/notes/implemented/architecture/2026-10-23-event-stream-principal-renewal.zh.md) 拥有续租与取消规则。

## 私有运行时通道

Gateway 通过继承的文件描述符或 systemd credential 文件向运行时交付一份私有凭据。bearer token 用于认证 loopback 内部 API 调用，公钥用于验证浏览器 principal；两者都不属于浏览器配置。

Connection 载体在浏览器信任检查后、任何 RPC 或 stream handler 运行前，用 `connection/request` waterfall 包裹每次已接受的 `/api` HTTP 分发、通用 RPC 通道调用与事件流 WebSocket opening。认证和请求上下文监听器读取进入时不可变的 header，并且必须调用 `next()`，以保留后续监听器与分发。

在该 waterfall 之前，准入先运行 `connection/authenticate(request)`——一个同步 bail，第一个已定义应答生效：`'allow'` 无浏览器凭据即放行，`'deny'` 即使存在已签发 Cookie 或存活启动令牌也拒绝，`undefined` 回退到启动令牌交换与 Cookie。请求携带 `kind: 'index' | 'http' | 'upgrade'` 及 header 与可选 method/url 事实，provider 据此区分 index、`/api`、通用通道与 upgrade 开启。Host/Origin 围栏永远先行，声明 `loopback` 的子树从不询问 provider。provider 必须自行证明身份——看到请求头绝不是放行依据；GatewayRuntime 是已发布的 provider，在任何 Cookie 存在之前验证代理签发的 `x-dsh-gateway-principal`。principal 的再次校验与请求局部传播仍归 `connection/request` 所有。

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

完成签名、有效期、组织、scope、运行时 identity 与 generation 验证后，`dsh-gateway-runtime` 只在当前 HTTP 或 WebSocket 分发期间暴露断言与 claims。

```ts type-equiv
/** Request-local assertion and its verified claims. */
interface GatewayRequestPrincipal {
  assertion: string
  claims: GatewayPrincipalClaims
  /** Finite socket authority for a renewable event connection; absent for fixed HTTP assertions. */
  readonly signal?: AbortSignal
}
```

内部调用方显式选择是否转发 principal。省略 `principal` 时只发送运行时 bearer token，`true` 转发当前请求 principal，显式 principal 则转发在同一请求或 stream 生命周期早先捕获的 authority。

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

托管启动器可以在 Host 启动期间发起资源注册。Gateway 运行时只会接手与自身凭据和 Gateway URL 相符的在途注册。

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

## 根对话 ACL

授权区分读取、写入、创建者或管理员管理以及人类交互响应。审批与问题 id 使用独立 namespace，并通过 Gateway 原子抢占提交。

```ts type-equiv
/** Authorization verbs applied to a root conversation ACL. */
type CollaborationAction = 'read' | 'write' | 'manage' | 'approve'
```

```ts type-equiv
/** Human interaction classes that accept exactly one committed response. */
type CollaborationInteractionKind = 'approval' | 'question'
```

项目根对话为 `project` 时每位当前项目成员都可读取，为 `private` 时只有创建者和当前组织管理员可读取。管理员无需项目成员记录，就对每个活动项目拥有 `rw` 读取、写入、管理和交互权限。后代继承根的项目、创建者与可见性，不携带独立 ACL。

```ts type-equiv
/** Visibility of one root conversation inside a project runtime. */
type CollaborationVisibility = 'project' | 'private'
```

参与者快照是经请求认证的数据。`dsh-collaboration-context` 把项目参与者元数据与每条获准的人类消息一起存储，并渲染其[包 README](../../packages/context/collaboration-context/README.zh.md)描述的持久、模型可见归属信息。Web Chat transcript 用该 source 为每条人类气泡标注发送者，并把提示从消息流中省略（[发送者归属](../../.agents/notes/implemented/feature/2026-08-17-web-chat-sender-attribution.zh.md)）。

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

授权成功后返回经根解析的事实。个人会话省略项目字段；项目会话同时报告存储的根可见性、创建者以及调用方当前成员模式。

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

Host 消费方会在分发前分类每项项目 scope 操作。Session 读写使用 `authorize()`，列表与发布使用 `readableSessionIds()`，项目 scope 下的 Typert Remote 只接受按 Session 寻址的 allowlist：`commands/list`、`fileReferences/list` 与 `sessionReferenceResolver/candidates` 需要 `read`；`commands/execute` 与 `goals/*` 需要 `write`。未分类或进程级 Remote 会被拒绝。

新项目根对话在异步创建操作中携带一项明确可见性。PostgreSQL 持久化提供方将这项选择与已认证创建者一起物化；注册子会话时复制根 ACL。

```ts type-equiv
/** Request-scoped metadata for a new root conversation. */
interface CollaborationSessionCreation {
  readonly visibility: CollaborationVisibility
}
```

## 捕获的 Authority

消费者在认证请求有效时捕获 authority，并在该操作期间保留不可变参与者与提供方生命周期。授权和可读会话筛选会查询 Gateway；签发提供方卸载或其保留事件 socket 结束时，`signal` 会中止。`expiresAt` 暴露当前已验证签名的期限，而不改变参与者权限。只有首个提交某项审批或问题结果的事务会让 `claimInteraction()` 返回 `true`。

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

消费者跨 HTTP 与 RPC 传输保留稳定拒绝码。`gateway-unavailable` 会失败关闭：格式错误的响应或不可访问的授权后端绝不会变成隐式许可。

```ts type-equiv
/** Stable failure codes shared by Gateway-backed Consumers. */
type CollaborationErrorCode =
  | 'not-member'
  | 'conversation-not-found'
  | 'forbidden'
  | 'visibility-locked'
  | 'gateway-unavailable'
```

项目运行时通过 [`dsh-session-persistence-gateway`](../../packages/session/session-persistence-gateway) 持久化共享会话 header 与事件；个人运行时保留其配置的本地提供方。公共持久化生命周期与崩溃修复行为仍由 [persistence.md](persistence.zh.md) 负责。

删除项目时，Gateway 会在保持该运行时串行操作槽的同时停止共享运行时，再移除项目行。PostgreSQL 会级联删除运行时、成员、挂载、对话树与事件、参与者与交互记录、项目模型用量与额度数据、intake token、告警和内容文件元数据。文件系统中的项目目录会被保留。

## 执行参与人

受管执行为每次当前请求及其继承任务保留已验证输入引用。Gateway 核验该执行链中的全部参与人，无关历史参与人仅保留为审计事实。显示身份和普通审批不授予特权。[执行身份服务](../../packages/context/execution-authority/README.zh.md) 规定消费者义务，[Gateway 提供者](../../packages/context/gateway-execution/README.zh.md) 负责失效与恢复。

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

终端输入连接在同一组织和 Runtime 内绑定到这个创建者身份。

```ts type-equiv
/** Organization and runtime-scoped identity of a terminal's human creator. */
type TerminalCreatorId = Branded<'TerminalCreatorId'>
```

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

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

Types: [SessionId](core.zh.md) · [UserMessage](session.zh.md)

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

Types: [Agent](core.zh.md) · [MessageId](llm-streaming.zh.md) · [Session](session.zh.md) · [SessionEvent](session.zh.md) · [SessionId](core.zh.md) · [ToolExecution](tools.zh.md) · [UserMessage](session.zh.md)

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

Types: [SessionId](core.zh.md) · [UserMessage](session.zh.md)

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

Types: [SessionId](core.zh.md)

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

Types: [SessionId](core.zh.md)

Source: [`packages/host/apiproxy/src/workspace-files.ts`](../../packages/host/apiproxy/src/workspace-files.ts)
<!-- END GENERATED cordis-surface -->
