# Agent Note：限时外部会话分享

状态：已实现

[English](2026-12-23-time-bounded-session-sharing.md) | 中文

## 问题

用户有时需要让外部访客或非当前空间成员临时查看或协作参与某一个具体对话——既可能来自个人 Runtime，也可能来自标准项目协作空间——并借用分享人的 Runtime 权限完成任务。如果缺少单会话强隔离与硬到期切断，临时授予 Runtime 访问权会泄露其他会话、工作区文件、凭据、设置、终端或文档，且分享人在侧栏中难以一眼识别哪些对话正处于对外分享状态。

## 决策

迁移 [gateway/deploy/postgres/migrations/165_session_shares.sql](../../../../gateway/deploy/postgres/migrations/165_session_shares.sql) 新增组织级治理策略表（`harness.session_share_policies`）、限时单会话授权表（`harness.session_shares`，仅保存令牌 SHA-256 哈希与可选 Argon2id 口令哈希）以及访客会话表（`harness.session_share_guests`），并通过访问失效触发器向 [gateway/src/access-invalidation.ts](../../../../gateway/src/access-invalidation.ts) 广播 `shareId` 与 `sharePolicy` 失效主题。[gateway/src/session-shares.ts](../../../../gateway/src/session-shares.ts) 统一执行策略开关（`enabled`、`allowGuestLinks`、`allowPersonalShares`、`allowRwShares`）、时长边界（300 秒至 7 天）、口令错误限流、禁止分享维护空间以及 fail-closed 实时鉴权。

[gateway/src/principal.ts](../../../../gateway/src/principal.ts)、[gateway/src/stream-principal-leases.ts](../../../../gateway/src/stream-principal-leases.ts)、[gateway/src/proxy.ts](../../../../gateway/src/proxy.ts)、[gateway/src/node-service-proxy.ts](../../../../gateway/src/node-service-proxy.ts)、[gateway/src/runtime-api.ts](../../../../gateway/src/runtime-api.ts)、[gateway/src/server.ts](../../../../gateway/src/server.ts) 与 [gateway/src/admin-api.ts](../../../../gateway/src/admin-api.ts) 在本地与远程节点上实现纵深隔离：`/s/:token` 兑换为 HttpOnly `dsh_share_session` Cookie（并通过 302 重定向至 `/?dshShare=<id>&...` 从浏览器地址栏剥离原始秘密令牌），`isShareAllowedRuntimeRequest` 按 `ro` 与 `rw` 模式执行 fail-closed HTTP/WebSocket 路由白名单，签名 Principal 携带受 `share.expiresAt` 封顶且 `canManage: false` 的 `share` 声明，代理中的流与 WebSocket 在到期时硬切断并支持按 `shareId`/`sharePolicy` 精准撤销而不波及无关用户，`/internal/runtime/collaboration/*` 将可读性与交互认领严格限定在被分享主会话及其子代理谱系内。

在 Host 侧，[packages/context/gateway-runtime/src/index.ts](../../../../packages/context/gateway-runtime/src/index.ts)、[packages/context/collaboration/src/index.ts](../../../../packages/context/collaboration/src/index.ts)、[packages/context/collaboration-gateway/src/index.ts](../../../../packages/context/collaboration-gateway/src/index.ts)、[packages/context/gateway-execution/src/user-terminal.ts](../../../../packages/context/gateway-execution/src/user-terminal.ts) 与 [packages/host/apiproxy/src/api-proxy.ts](../../../../packages/host/apiproxy/src/api-proxy.ts) 在个人与项目 Runtime 上均校验 `claims.share`，将 `sessions.list`、`workspace.list` 及 `events.host`/`events.mux` 过滤至单一被分享会话谱系，拒绝新建/分叉/重命名/搜索/切模型、工作区变更、设置、凭据、用户文档附件注入、终端、桌面以及白名单外的 Typert Remote 端点，并返回 `canOpenPath: false`。

在 Web 前端，[packages/client/connection/src/client/identity-fence.ts](../../../../packages/client/connection/src/client/identity-fence.ts) 将 `dshShare` 透传至所有 `/api/*`、`/share/api/*`、WebSocket 与文件下载/上传 URL，并避免访客与指定账号因主身份不同触发刷新循环。对外分享中的侧栏会话行沿用普通行样式。[packages/client/ui-collaboration/src/client/](../../../../packages/client/ui-collaboration/src/client/) 注册了行尾/悬停/右键菜单标识、会话顶栏入口、输入框旁带一键撤销的单行提示、分享管理弹窗、`ScopeControl` 中的「他人分享给我的会话」入口以及带倒计时顶栏、只读输入框替代和到期遮罩的隔离外部视图。[gateway/admin-ui/src/pages/SessionSharesPage.tsx](../../../../gateway/admin-ui/src/pages/SessionSharesPage.tsx) 提供组织级策略治理与强制撤销能力。

接收者以分享人的账号行事，因此作者身份和权限变更与访问权限分开处理。Host 会在个人和项目 scope 中，为接收者的每条消息记录分享授权；Chat、排队栏和项目归属提示据此显示接收者的名字，Chat 还会标明免登录链接的名字由访客自填。`commands/execute` 对所有分享拒绝 `/permission`，否则分享人的账号会替接收者授权更宽的沙箱；输入框把当前模式显示为锁定。分享人和 `rw` 接收者共用一个队列，可以编辑、删除或插话发送对方的排队消息，也可以停止对方的轮次。

## 备选方案

**临时共享登录令牌或直接邀请加入项目。** 临时项目成员身份会暴露项目内全部公开会话、文档与工作区变更权限，且无法覆盖个人空间或免登录访客场景；独立的单会话限时授权配合 Gateway 与 Host 双层隔离更符合最小权限原则。

**在浏览器 URL 查询参数中长期保留原始兑换令牌。** 将 `dshs_...` 留在 SPA 地址中会经浏览器历史、Referer 头或截图泄露访问凭证；经 `POST /s/:token/redeem` 换取 HttpOnly Cookie（访客）或绑定已登录账号（指定用户）后再重定向至 `/?dshShare=<uuid>`，可将秘密令牌彻底隔离在 URL 之外。

**仅在侧栏行首槽位显示分享图标。** 由于已完成绿点与运行中指示器会占用 `sidebar.session.row.leading`，仅放行首图标会在活跃或刚完成的会话上被覆盖消失；因此标识放在行尾槽位：协作为握手图标加文字，只读为递手图标加文字。

**为整行加底色和左侧色条。** 未采用：色条、底色、图标和填充徽章重复表达同一件事，让列表显得笨重。

## 影响

用户可对个人会话或标准项目协作会话按时限安全授予只读查看或对话协作能力，管理员保留组织级总开关、细分权限开关、最长时限上限、全量审计与即时强制撤销能力。外部接收者严格受限于单一被分享会话及其产物；维护空间会话始终禁止对外分享。
