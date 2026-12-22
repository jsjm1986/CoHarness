---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-settings

[English](README.md) | 中文

设置领域的底座，本身不含任何呈现内容。它提供 `ctx.settingsScope`——将偏好绑定到账号或 Host 存储的服务；`ctx.settingsSchema`——设置插件使用的同步 schema 重建、校验与不可变路径编辑服务；并声明由注册方填充的设置 slot 类型：`settings.trigger`／`settings.header`／`settings.close`（界面框架内容）、`settings.action`（内容标题栏中的有序操作）、`settings.section`（每项功能一页）、`settings.section.icon`（按分区 id 匹配的可选导航图标）和 `settings.onboarding`（由各功能持有的有序页面）。它不依赖任何 `ui-*` 呈现包，因此任何持有偏好设置的功能都能够到它；设置**外壳**——`sidebar.settings` 占位方、它的导航与界面框架——位于 ui-settings-general，因为外壳一旦依赖 ui-sidebar，就会经 ui-layout 与 ui-theme 闭合出一条引用图环路。外壳自身的契约类型出于同一原因与外壳放在一起。

该插件注入 `connection` 与 `remote`，并持有浏览器中唯一的 `settings.describe` 读取方：一面持有完整应答的共享镜像，在每次转发的 `settings/document-updated` 事件与 `connection/reset` 时刷新。已认证的 Gateway 页面在首次流订阅就绪后读取设置。独立和旧版载体提前读取，并在首次连接时刷新一次，以覆盖订阅前提交的变更。schema 操作为同步调用，由 `settingsSchema` 服务承载。`ctx.settingsScope.bind(spec)` 在**调用方**的 context 上返回一个由镜像**派生**的按命名空间 scope——scope 的 disposer 归调用方 fiber 所有，绑定不新增任何线路读取，某一行的激活绝不会阻塞在设置传输层上，且任一时刻每个派生面看到的都是同一份文档 revision。跨命名空间的表面（schema 内省、已服务命名空间目录、`hasDocument`）通过 `ctx.settingsScope.describe()` 读同一面镜像，这是一个读取／折叠面（`getSnapshot`／`subscribe`／`ensure`，另有把写应答折入的 `acceptView`）。binder 还持有 `developerTools`——`ui-settings` 命名空间上那份共享的开发者偏好，所有受其门控的表面（轨迹视图、改动文件差异）都读同一份已接受值。scope 快照携带解析后的分区、组合 `base`、原始 `user`、revision、可写性以及 host／内存模式；字段只要出现在 `user` 中即视为覆盖，即使其值与 `base` 相等，`unset` 会清除该覆盖。写入仍归各 scope：`set` 与 `unset` 操作单个字段，Host scope 还提供 `mutate(ops, expectedRevision)`，以草稿 revision 为围栏原子修改多个字段；提交成功的写入将应答折回镜像、不再重读，被拒绝或失败的最新写入触发一次镜像恢复读取，被取代的写入则把恢复留给后继者。若 spec 未提供 `decode`，则分区不是普通对象、未通过其重建后的 schema 校验、或携带本客户端无法重建的 schema 信封时，一律不发布任何值，于是行渲染自己的缺失状态，而不是一份半解码的值。冷启动读取次数由 `apps/web/tests/startup-rpc-budget.e2e.ts` 钉住；客户端代码中新增直连 `settings.describe` 调用即是对它的回归。

独立救援服务在公网页面注入 `__DSH_RESCUE_MODELS__` 标记。绑定服务对外提供 `rescueModels`，使用内存镜像，启动和重连时跳过仅限回环访问的设置读取。[模型插件](../ui-settings-models/README.zh.md)通过救援接口复用提供方编辑器。回环页面和普通 Gateway 部署保留 Host 镜像。

## 概述

使用本包公开保存在账号或 Host 设置文档中的可编辑 Web 偏好。功能可以按命名空间读写、原子更新多个字段、校验 schema，并通过版本检查避免覆盖并发更改。功能经由插槽提供设置页面、标题栏操作、插件标签页和引导流程，由设置外壳渲染。

已注册的 schema 服务和独立的 Gateway 管理端编辑器共用同一套[同步设置操作](src/client/schema-operations.ts)。这些操作只依赖 schema 表示，管理端因此可在 Cordis 插件图之外加载它们。

## 目录

- [写入权限](#write-authority)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="write-authority"></a>
## 写入权限

「显示代码工作视图」控制轨迹页签和代码差异，与 Agent 模式选择相互独立。Gateway 按账号保存 `ui-settings.enabled`。你可以在个人空间或只读项目里更改自己的显示偏好，不会影响其他成员。开关在账号偏好加载完成后可用。独立运行的 Host 及有效响应中缺少该命名空间的旧版 Gateway 沿用 Host 设置和写入权限。首次读取 Host 设置失败时，回到标签页会重试。

保存期间如果存储来源发生切换，开关会显示新来源的值并提示保存中断。系统不会把待保存的修改转写到另一个来源。

远端描述提供字段元数据、引用和草稿输入约束。转换回调在 Host 运行，Host 返回的命名空间值已经过转换。

项目空间的镜像会暴露当前有效值以及每个 namespace 的所有权元数据。标记为 `projectWrite: manager` 的 namespace 可由项目 owner 或组织管理员写入；其他项目 namespace 会以 `writable: false` 和对应所有者的 `writableReason` 标记只读，设置提供方只读时使用 `provider`。语言、主题、忙碌 Enter、对话宽度和字号等账户级 scope 即使处于项目空间，也会使用账户偏好 transport；只有账户路由明确不支持时才回退到 Host。scope 在首次视图仍处于 loading 或当前权限只读时拒绝 mutation，因此这些状态不会产生任何 mutation RPC。控件通过[运行时设置类型](../runtime/README.zh.md)解析字段可用性，因此可写账户偏好不会使只读项目中的 Host 字段变为可写。每次接受的写入会发布 `saving`，成功应答折入共享镜像；最新写入被拒绝或失败后先恢复再记录 `error`。功能行渲染这些状态，不会持久化被阻止的选择。

账户读取共用当前请求。首次连接 reset 共享待完成的账户读取，或复用其 ready 结果；后续 reset、没有初始标记的 reset、窗口获得焦点和文档变为可见都会强制发起新读取。强制刷新或接受相同或更高 revision 的 mutation 应答都会使当前请求失效；接受应答后，`ensure()` 从 ready 视图完成，而不等待已失效的 GET。mutation 应答与当前 GET 都不能降低已持有的 revision。释放镜像会阻止传输准入与发布；每次释放调用都会等待所有仍保留的 GET 实际结束，包括已中止或被取代但忽略取消的请求。账户偏好设置对象关闭时等待在途写入结束，跳过尚未开始的写入。

account-or-host 字段路由包含 `ui-theme` 的全部六项字体字段。每个字段从相同账号层读写，共享项目 Host 保持只读；独立 Host 保留404/501回退。参见[字体归属决策](../../../.agents/notes/implemented/bug-fix/2026-11-01-account-font-preferences.zh.md)。临时 HTML 响应不会改变账号字段的保存位置，用户可重试读取。

<a id="model-experience"></a>
## 模型体验

无。该包是浏览器端 UI 插件层，不注册任何面向模型的内容。

#### KV Cache 影响

无；该包既不组装也不发送提供方请求。

## 已知限制与暂缓事项 <a id="known-limitations-and-deferred-work"></a>

- **设置读取可重试。** Host 镜像首次调用 `settings.describe` 失败后回到 `idle` 并保留错误，`ensure()` 可重试。后续失败会保留上次成功读取的视图。内存镜像保持 `unavailable`。卸载时丢弃未完成的读取结果和排队的刷新。Host 特权方法栅栏仍要求回环 `Host` 头；网关把 `Host`/`Origin` 改写成实例回环后，公网页才能成功。`settings.openDocument` 仍只在 loopback 页面出现，因为它打开的是宿主桌面上的文件。
- **原子写入仅限 Host**：账户偏好 scope 保留标量 transport。Host `mutate` 共用命名空间队列，校验或 revision 失败会拒绝整个 mutation；不同命名空间使用独立事务。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
