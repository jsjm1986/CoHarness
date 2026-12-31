# 浏览器操作

[English](browser-use.md) | 中文

浏览器操作让模型通过配置的后端检查与操作网页。DSH 拥有任务循环；提供方提供浏览器操作，并在一个实时 Session 的多个轮次之间保留浏览器状态。

Gateway 默认在个人与协作 Runtime 启用[浏览器操作](../../packages/browser-use/tool-browser-profile/README.zh.md)。访问公开网页时，`agent-browser` 按根会话使用独立的临时 Chromium 浏览器。使用同一已保存身份的授权对话按顺序排队。人工接管后，只有用户能交还控制权。下列独立提供方各自管理浏览器的生命周期。在[侧栏浏览器](../../packages/client/ui-sidebar-browser/README.zh.md)点击“让智能体操作”，沿用当前对话，从所选标签页开始。默认的“整个浏览器”包括这个已授权浏览器的其他标签页、窗口和弹窗。选择“仅当前页面”可将本次指令限制在一个标签页。排到后，原请求自动继续。交还后，智能体先核对页面，跳过已完成的操作。本轮如果还需点击、按回车或空格，系统会询问你。每次只允许一个操作。已提交或不确定时，选择拒绝即可结束本轮。

## 选择提供方

在同一组合中挂载 [`dsh-browser-use`](../../packages/browser-use/browser-use/README.zh.md) 和一个提供方。这些提供方是实验性公共 npm 包，需要显式激活。它们最初支持的浏览器引擎是 Chromium。

| 提供方 | 集成方式 |
|---|---|
| [Playwright MCP](../../packages/experimental/browser-use-playwright-mcp/README.zh.md) | Playwright 的浏览器控制 MCP 工具 |
| [Chrome DevTools MCP](../../packages/experimental/browser-use-chrome-devtools-mcp/README.zh.md) | 通过 MCP 进行 Chrome DevTools 检查与控制 |
| [Stagehand](../../packages/experimental/browser-use-stagehand-native/README.zh.md) | 原生浏览器操作，支持 AI（人工智能）辅助的动作、观测与提取 |

共享服务只注册名称，并拒绝任何第二次提供方注册，包括同名实例。它不包含通用浏览器操作方法、浏览器资源或模型控制的选择器。Profile 或 preset 中的提供方配置为此次激活选择启动或附加模式。

## Session 所有权

启动的浏览器属于使用它的确切实时 Agent 与 Session。跨轮次的调用复用该浏览器。Session 运行时释放时关闭其启动的资源；重新加载或 fork Session 时创建全新浏览器状态。浏览器 profile 和登录状态不会从 Session 日志恢复。

附加的浏览器仍归外部所有。提供方在该提供方实例内将浏览器保留给一个 Session，保留现有浏览器状态，并拒绝另一个 Session 同时附加。清理会断开连接并保持外部浏览器运行。独立 DSH 进程与其他客户端不受此保留约束。

提供方关闭时先停止接收工具调用，并等待自有工作与资源清理完成，再释放共享提供方注册。取消无法撤销已交付的浏览器操作。提供方若初始化回滚失败，会通过共享运行时库的 `ResourceAcquisitionCleanupError` 转交剩余清理。资源管理器保留失败的所有者及其占用，直到该清理确认关闭。

## MCP 初始化

MCP 提供方为其加载后创建的每个活动 Agent 初始化一个客户端。现有的串行 `agent/created` 事件等待连接和发现结束后，创建或恢复才完成，排队输入才开始运行。客户端跨轮次归 Session 所有。启动失败或取消会拒绝创建或恢复，并触发客户端清理。

如果附加连接已被占用，本次激活不使用浏览器，但继续运行，后续轮次不会重试。连接释放后，新创建或恢复的激活可以获取它。加载或重新加载提供方不会接管已经活动的 Session；[共享运行时](../../packages/experimental/browser-use-runtime/README.zh.md)拥有这些初始化规则。

## 工具与记录结果

提供方工具使用常规 DSH 执行管线与 Session 日志。提供方拥有自己的工具 schema、结果渲染、图像支持、配置和上游限制；共享服务不添加模型可见内容。Stagehand 的 AI 辅助操作使用单独配置的已注册模型路由，DSH 保留任务循环。公开 SDK 的每次客户端模型回调都经过常规宿主模型准入、当前权限、提供方凭据和用量中间件。确切的辅助输入在派发前记录，图像保存为持久引用；返回的 SDK 数据和元数据仍作为普通工具结果记录。[原生提供方参考](../../packages/experimental/browser-use-stagehand-native/README.zh.md)说明输出校验与用量限制。

浏览器 MCP 连接还提供[资源和服务器指令](mcp.zh.md)。发往浏览器服务器的资源调用使用其 Session 队列，并拒绝其他 Session 的请求；服务器指令只会组装到所属 Session 的提示词中。

[决策记录](../../.agents/notes/implemented/architecture/2026-09-12-browser-use-provider-registration.zh.md)解释只注册名称的服务与按 Session 管理的所有权。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxbrowserprofiles--browserprofiles-abstract-seam"></a>

### `ctx.browserProfiles` — `BrowserProfiles` (abstract seam)

Capability seam for managed persistent browser profiles and exclusive human-agent collaboration leases.

```ts cordis-catalog
/**
 * List managed browser profiles authorized for the caller's Runtime and session.
 * @param sessionId - root conversation session identifier.
 * @param signal - optional cancellation signal.
 * @returns authorized profile metadata without cookies or secrets.
 */
abstract list(sessionId: SessionId, signal?: AbortSignal): Promise<readonly AuthorizedBrowserProfile[]>

/**
 * Acquire or reuse the exclusive lease for one profile.
 * Agent tickets wait for FIFO promotion without exposing the holder's screen. A manual wait retains its place.
 * Interrupting a call can withdraw only a ticket that the Gateway reports as new to that call.
 * @param profileId - target managed browser profile identifier.
 * @param sessionId - root conversation session identifier.
 * @param reason - optional human-readable purpose for audit attribution.
 * @param signal - optional cancellation signal.
 * @returns the acquired lease or the selected identity and its FIFO queue position.
 */
abstract acquire( profileId: BrowserProfileId, sessionId: SessionId, reason?: string, signal?: AbortSignal, ): Promise<BrowserProfileAcquireResult>

/**
 * Operate an authorized browser. A human takeover pauses the call until explicit return. A lost lease fails the call.
 * @param profileId - authorized browser identity.
 * @param sessionId - root conversation holding the lease.
 * @param operation - single navigation, observation or interaction.
 * @param signal - optional cancellation signal.
 * @param readerId - session receiving the page when an agent shares its parent’s lease. Defaults to the lease holder.
 * @returns untrusted page text, or a skipped action after takeover (returned control or missing approval).
 */
abstract act(profileId: BrowserProfileId, sessionId: SessionId, operation: BrowserOperation, signal?: AbortSignal, readerId?: SessionId): Promise<string | { readonly kind: 'returned' | 'stopped' }>

/**
 * Hand control to a human. Only the authenticated sidebar can return it.
 * @param profileId - target managed browser profile identifier.
 * @param sessionId - root conversation session identifier.
 * @param reason - optional handoff explanation (e.g. login/2FA/CAPTCHA needed).
 * @param signal - optional cancellation signal.
 * @returns the original lease after explicit return. Cancellation leaves the human in control.
 */
abstract handoff( profileId: BrowserProfileId, sessionId: SessionId, reason?: string, signal?: AbortSignal, ): Promise<BrowserProfileLease>

/**
 * Release the caller's active lease on a profile so queued sessions can proceed.
 * @param profileId - target managed browser profile identifier.
 * @param sessionId - root conversation session identifier.
 * @param reason - optional release reason.
 * @param signal - optional cancellation signal.
 * @returns release receipt.
 */
abstract release( profileId: BrowserProfileId, sessionId: SessionId, reason?: string, signal?: AbortSignal, ): Promise<BrowserProfileReleaseResult>

/**
 * Remove the caller's session from the wait queue for a profile.
 * @param profileId - target managed browser profile identifier.
 * @param sessionId - root conversation session identifier.
 * @param signal - optional cancellation signal.
 * @returns true if a queued entry was cancelled.
 */
abstract cancelQueue( profileId: BrowserProfileId, sessionId: SessionId, signal?: AbortSignal, ): Promise<boolean>
```

Types: [SessionId](core.zh.md)

Source: [`packages/browser-use/browser-profile/src/index.ts`](../../packages/browser-use/browser-profile/src/index.ts)

<a id="ctxbrowseruse--browseruseregistry"></a>

### `ctx.browserUse` — `BrowserUseRegistry`

Owns one optional provider registration in the shared browser-use service.

```ts cordis-catalog
/**
 * Reserve the sole provider slot until the contribution is disposed.
 * A second registration fails even when it repeats the current name. Providers
 * must stop their tools and await owned work before releasing this registration.
 * @param name - provider-owned name used in registration diagnostics.
 * @returns the effect disposer for this exact registration.
 */
register(name: BrowserUseProviderName): () => Promise<void>
```

Source: [`packages/browser-use/browser-use/src/index.ts`](../../packages/browser-use/browser-use/src/index.ts)
<!-- END GENERATED cordis-surface -->
