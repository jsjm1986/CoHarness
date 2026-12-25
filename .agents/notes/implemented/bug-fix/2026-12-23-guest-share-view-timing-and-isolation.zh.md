# Agent Note: 访客分享视图的时序、隔离与噪音治理

Status: implemented

[English](2026-12-23-guest-share-view-timing-and-isolation.md) | 中文

## Problem

外部访客打开 `/?dshShare=…` 时遭遇三处连锁缺陷。其一，时序崩溃导致整个 overlay 被卸载：分享上下文解析完成时立即调用 `ctx.sessions.open()`，此时 `session.list` 尚未落地，`manager.select()` 同步抛出 `sessions.select: unknown session`，slot 的 `ErrorBoundary` 吞掉该异常并永久卸载 `SessionShareOverlay`，其 effect 清理随即移除 `html[data-dsh-share-view]`——横幅与会话自动打开一并消失。其二，`SessionShareBanner.module.css` 的侧栏隔离选择器匹配 `[data-sidebar-collapsed]` 与 `[role='navigation']`，但真实侧栏根元素是 `[data-sidebar-root]`，且桌面宽度下框架不带 collapsed 属性，匿名访客因此仍能看到工作区列。其三，匿名分享视图发起了它注定无法满足的鉴权请求——`/account/api/preferences`、`agentPresets.list`、每四秒一次的 `dynamicCordisRunner.inventory`、以及启动期 `settings.describe`——产生常驻的 "Retry loading Agent presets" 报错与 401/403 噪音。gateway 的分享白名单（`gateway/src/proxy.ts` 的 `SHARE_ALLOWED_*`）是安全边界，不得放宽；必须由客户端停止发问。

## Decision

打开会话的时序编排位于 [share-open.ts](../../../../packages/client/ui-collaboration/src/client/share-open.ts) 的 `pinSharedSessionOpen(sessions, sessionId)`，由 ui-collaboration 插件入口以 `ctx.effect` 清理接线。它不再于分享上下文解析的时刻直接打开，而是订阅 `ctx.sessions.list`，待裸 id 匹配目标会话的行出现后——经由同一比较解析 runtime 限定键——才执行打开；每当列表重新发布且选中态漂移时重新锚定，因此迟到的列表落地或重新拉取都不会让访客失去目标。`open()` 的失败被约束在 watcher 内部，永远不会传达到 overlay。

隔离是纯 CSS，以 `html[data-dsh-share-view='true']` 为键：应用框架获得 `padding-top: 40px` 为固定倒计时条让位，grid 收编为单一 `minmax(0, 1fr)` 列，侧栏根、侧栏列、详情列、抽屉开关、工作区行以及 `[data-side='sidebar'|'details']` 手柄全部隐藏。[AppFrame.tsx](../../../../packages/client/ui-layout/src/client/AppFrame.tsx) 携带这些选择器所针对的标记属性（`data-app-frame`、`data-sidebar-column`、`data-details-column`、`data-sidebar-drawer-toggle`），匹配不再依赖属性重叠的巧合。

噪音消除在各调用点以 `dshShare` 查询参数为键，而非削弱任何服务端规则：`account-preferences` 以镜像 `ACCOUNT_PREFERENCE_DEFAULTS` 的本地默认值在内存中完成 describe/mutate；agent-preset 的 seat store 短路为空载完成态；cordis runtime inventory 不做轮询直接返回 `[]`；当分享视图（或 rescue model）激活时，settings describe 镜像以内存持久化构造。gateway 白名单与 10/10 渗透矩阵保持不变。

`session-shares.client.spec.tsx` 的回归测试驱动精确的失败时序——分享上下文先于列表落地解析——并断言锚定、runtime 限定键解析、以及选中态漂移后的重新锚定。

## Alternatives considered

**用定时器重试 `open()`。** 盲目的重试循环重新引入了它声称要解决的时序问题——间隔多久、何时放弃——且每次过早的尝试仍会同步抛穿 overlay 边界。订阅列表才是权威信号：会话要么在 `byId` 中，要么不在。

**用命令式 DOM 手术隐藏侧栏。** 遍历框架摘除节点是在与布局系统自身的 reconciliation 对抗，框架一旦重渲染即告失效。以属性为键的 CSS 声明式地隐藏同样的表面，并免费幸存于重渲染。

**向分享访客提供 preferences/presets/inventory 响应。** 放宽 `SHARE_ALLOWED_*` 无需改动客户端即可消除报错，但每增加一条路径都是匿名令牌可达的攻击面；访客体验并不需要其中任何资源，因此正确的修复是不再发问。

## Consequences

访客视图在页面存续期承担一个列表订阅——相较于它已承载的流可忽略不计。CSS 依赖标记属性保持原位；这些标记现在是布局契约的一部分，移除其一即重新向访客暴露属主表面。分享视图的偏好状态是会话级的，访客的设置写入在刷新后蒸发——对匿名访客而言这是正确的，但与鉴权应用之间存在一处有意为之的行为差异。
