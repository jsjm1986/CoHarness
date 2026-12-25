# Agent Note：协作空间多用户事件一致性与 Gateway 读路径扩展

状态：已实现

[English](2026-12-23-collaboration-multi-user-consistency.md) | 中文

## 问题

当多名协作者同时共享同一个项目 Runtime 时，不同浏览器可能看到不一致的会话列表，或漏收新任务与新消息。六个相互叠加的缺陷导致了这一分歧：Host 的 `events.host` 流在既有空白草稿首次物化或工作区挂载尚未宣告的活跃会话时未补发 `host/session-added`，且并发 `pushWorkspace` 与 `pushArchived` 可见性查询缺少单调序列保护；客户端 `SessionManager` 在 `host/workspace-changed` 与实时 `session/event` 帧引用未收录会话时未触发列表对账，而 `Session.runRepair` 在单次瞬时历史拉取失败后便永久放弃补洞；Gateway 在 N 名在线协作者的每一帧事件推送中都直接执行无缓存 PostgreSQL 查询（`computer_use_allowed` 与 `readableSessionMetadata`）；`StreamPrincipalLeases.renew` 在单个批次内串行执行不同用户的 `qualify()`；`PATCH /account/api/conversations/:id` 即便在将可见性从 `private` 放宽为 `project` 时也会调用全项目 `invalidateAccess` 踢断所有协作者的 WebSocket；远程节点 WebSocket 隧道默认上限（`HGW_NODE_SERVICE_MAX_CONNECTIONS=64`、`HGW_NODE_SERVICE_MAX_PER_NODE=16`、`HGW_NODE_AGENT_SERVICE_MAX_CONNECTIONS=16`）将单个远程项目节点限制在约 8 个并发浏览器标签页。

## 决策

在 [packages/host/apiproxy/src/api-proxy.ts](../../../../packages/host/apiproxy/src/api-proxy.ts) 中，`events.host` 维护仅以初始可见的非空白草稿会话初始化的 `announcedSessionIds`，订阅 `session/event` 以便在 `materializesSession(event)` 触发并通过 `ensureReadable` 后补发 `host/session-added`，在推送 `host/workspace-changed` 前先为 `visible.sessionIds` 中尚未宣告的活跃会话补发 `host/session-added`，并为 `pushWorkspace`（含 `deleted` 删除墓碑）与 `pushArchived` 增加单调序号守卫。

在 [packages/client/runtime/src/client/sessions/manager.ts](../../../../packages/client/runtime/src/client/sessions/manager.ts) 中，`SessionManager.reconcileMissingSummary` 在 `host/workspace-changed` 或含内容 `session/event` 帧引用列表外会话时，对每个缺失会话 ID 最多触发一次单飞 `refreshList()`（在 `host/session-added`、`host/session-removed` 与 `handleDisconnected` 时重置）。在 [packages/client/runtime/src/client/sessions/session.ts](../../../../packages/client/runtime/src/client/sessions/session.ts) 中，`Session.runRepair` 在补洞失败且 `liveBuffer` 或 `subscribedLastSeq` 仍存在未覆盖空洞时执行有界指数退避重试（500 ms 至 10 s，最多 5 次），并在成功、`resync`、`resetOpenWindow` 与 `dispose` 时清理待触发定时器。

在 [gateway/src/collaboration-read-cache.ts](../../../../gateway/src/collaboration-read-cache.ts) 中，`CollaborationReadCache` 提供有界、单飞合并且受访问版本号围栏约束的内存读缓存（4,096 条计算机使用权限缓存、8,192 条会话可读性缓存、2 秒兜底 TTL 及 ABA 纪元守卫），并接入 [gateway/src/runtime-api.ts](../../../../gateway/src/runtime-api.ts)、[gateway/src/server.ts](../../../../gateway/src/server.ts) 与 [gateway/src/index.ts](../../../../gateway/src/index.ts)。每当 `accessMonitor.available` 为 false 或缺少 `currentRevision()` 时所有读取均 fail-closed 绕过缓存；`/internal/runtime/collaboration/readable` 在请求携带 `creationAuthorizations` 时绕过会话缓存。会话物化（`/internal/runtime/session/append`）、会话删除（`/internal/runtime/session/remove`）、可见性变更（`PATCH /account/api/conversations/:id`）、`localAccessMonitor` 事件以及 `invalidateAccess` 会立即失效对应范围缓存。

在 [gateway/src/stream-principal-leases.ts](../../../../gateway/src/stream-principal-leases.ts) 中，`StreamPrincipalLeases.renew` 对 `(token, identity)` 去重后以有界并发（8 个工作协程）执行 `options.qualify()`，同时保留认证前后的 `synchronize()` 与 `runtimeCurrent()` 屏障。在 [gateway/src/server.ts](../../../../gateway/src/server.ts) 中，`PATCH /account/api/conversations/:id` 始终清理该项目在 `CollaborationReadCache` 中的条目，仅在将可见性收紧为 `'private'` 时才触发全项目 `invalidateAccess`。

在 [gateway/src/node-service.ts](../../../../gateway/src/node-service.ts) 与 [gateway/src/node-agent.ts](../../../../gateway/src/node-agent.ts) 中，远程节点服务隧道默认上限提升为 `HGW_NODE_SERVICE_MAX_CONNECTIONS=512`、`HGW_NODE_SERVICE_MAX_PER_NODE=128` 与 `HGW_NODE_AGENT_SERVICE_MAX_CONNECTIONS=128`，同时保持空闲 HTTP 连接上限（全局 `32`、单节点 `12`）不变；[gateway/src/node-config-fields.ts](../../../../gateway/src/node-config-fields.ts) 将界面展示的 `HGW_DATABASE_MAX_CONNECTIONS` 默认值同步为 `20`。

## 备选方案

**在 `packages/host/apiproxy` 内缓存可读性结果以跳过队列批次的 `authority.readableSessionIds` 复核。** 跳过 Host 侧按批 ACL 复核会削弱 apiproxy 协作测试集验证的队列途中撤销不变量；将受 `accessMonitor.currentRevision()` 约束的缓存放在 Gateway 侧既保留 Host 复核语义，又消除了 N 名并发协作者事件流下的冗余 PostgreSQL 查询压力。

**在 `private` 与 `project` 两种可见性切换方向上都继续调用 `invalidateAccess`。** 当对话从 `private` 放宽为 `project` 时并未剥夺任何用户的读权限，断开全项目 WebSocket 只会引发不必要的重连风暴；仅在 `private -> project` 时失效 `CollaborationReadCache` 并在 `project -> private` 时保留完整 `invalidateAccess`，可在不打断活跃流的前提下维持即时权限回收。

**无上限地无限重试失败的客户端补洞拉取。** 在长时间断网或鉴权失败期间持续后台轮询会浪费终端电量与请求配额；将退避重试限制在 5 次（总窗口 15.5 秒）即可覆盖瞬时抖动，同时让后续重连或显式 `resync()` 干净地重置重试预算。

## 影响

共享同一项目 Runtime 的协作者无需手动刷新即可在新物化草稿、工作区挂载与断流补洞后收敛到一致视图。多用户事件扇出期间，Gateway 协作鉴权延迟与 PostgreSQL 查询量按唯一活跃用户而非事件帧总数扩展，多用户租约续期延迟最高降低约 8 倍，远程工作节点默认支持约 64 个并发浏览器标签页而非约 8 个。存在严格内存或连接数约束的部署仍可通过既有 `HGW_NODE_SERVICE_*` 与 `HGW_NODE_AGENT_SERVICE_*` 环境变量调整配额。
