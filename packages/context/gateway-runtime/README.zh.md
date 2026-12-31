---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-gateway-runtime

[English](README.md) | 中文

供 Gateway 启动的 Harness 运行时使用的认证请求上下文和私有 loopback 传输。启动凭据将进程绑定到一个组织、一个个人或项目运行时身份，以及用于验证短期浏览器 principal 的 Gateway 密钥。受管 Gateway 启动时还会在凭据中提供所属电脑 ID。Host 通过 `host.describe` 返回这个 ID，使直接打开的对话能够按原电脑、Runtime 和账号恢复排队消息。

目录保护插件调用 `verifyWorkspaceWrite` 核对当前收件回执和原始消息。Gateway 签名绑定组织、目标 Runtime、对话、回执、路由说明和任务正文。回信签名不能授权修改，执行时仍须检查目录权限。

插件向已认证的 Gateway 发布已提交的工作区元数据，不传输 Session 正文。个人 Runtime 还需要 `apiProxy`，通过其现有会话目录发布根对话摘要；项目 Runtime 只发布 Workspace 元数据，不读取其他参与者的对话目录。同一时间只有一次发布，后续变更合并为最新快照；卸载时中止并等待请求结束。`workspaceCatalogTimeoutMs` 限制单次发布时长，默认 30000 毫秒。用户与助手消息、标题变更及轮次结束共享最长 `workspaceCatalogDebounceMs`（默认 300 毫秒）的发布窗口。设为零即立即发布。个人目录在存在 SSH 目标时一并发布其 ID，以区分不同主机上的同名路径。

两种 Runtime 遇到临时发布失败都会自动重试，无需等待下一次目录变化。个人 Runtime 挂载时发送完整目录。所属 Gateway 确认组织、计算机、账户、Runtime、代次和存储修订后，后续发布可只发送变更行、删除项和顺序。Host 收到每次通知时核对当前来源。个人存储能提供稳定版本时，只投影发生变化的会话，包括磁盘上发现的变动。工作区成员或归档状态变更时刷新受影响的行。数据源或权限提供方无法可靠识别改动时，重新读取完整会话列表。目录内容相同时也会核对已确认的修订。回执不匹配、接收方变更或差量响应丢失时，发布端重新发送完整目录。完整发布遇到暂时性传输故障，或观察期间数据来源发生变化时，经过 `workspaceCatalogTimeoutMs` 完整重试。授权被拒后结束本次尝试。旧接收端继续接收完整目录。

个人 Runtime 在会话存储刷新成功后报告已完成回合。发给 Gateway 的内容只有会话 ID 和事件序号。请求共用 `workspaceCatalogTimeoutMs` 时限，在卸载时取消。

发布序号由应用根作用域拥有，在注册表或传输提供方替换后继续递增。因此，替换后的发布能够更新旧目录，迟到的旧请求也无法将其覆盖。计数器到达安全整数上限时停止，不会回绕；新应用仍须遵守 Gateway 的运行时代际规则。参见[发布顺序决策](../../../.agents/notes/implemented/bug-fix/2026-11-01-workspace-publication-revision.zh.md)。

每个 Runtime 在 `runtime-execution` 设置中保存运行策略：`mode` 默认为 `resident`，也可明确选择 `on-demand`。项目中的修改沿用现有项目管理员设置权限。常驻模式保留已经运行的进程，不会启动未使用的环境或重启已停止的电脑。按需模式只有在 Host 确认没有运行中的 Agent、维护操作、待处理输入、终端、作业、记忆处理或待触发定时任务后，才允许自动空闲回收。自开发插件有持续工作时通过 `runtime/idle-release-check` 返回 `busy`；完成适配前保持常驻。受认证的就绪响应单独签名运行策略和空闲判断；依赖不可用或检查失败时保留运行。参见[空闲回收决策](../../../.agents/notes/implemented/architecture/2026-11-03-runtime-idle-background-protection.zh.md)。

节点重新连接后，Gateway 可以替换执行授权已过期的常驻代次。专用重连探测必须确认原进程的身份和空闲状态。常规就绪探测不会回收常驻进程。缺少重连密钥的旧代次需要在维护窗口排空。

## 概述

使用 `dsh-gateway-runtime` 获得 Gateway 启动的 Harness 运行时的已认证请求上下文与私有 loopback 传输。启动凭据把进程绑定到一个组织与一个个人或项目运行时身份，并为其他协作包验证短生命周期浏览器主体。

## 目录

- [运行时约定](#runtime-contract)
- [资源准入](#resource-admission)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="runtime-contract"></a>
## 运行时约定

- 启动凭据必须且只能从 `DSH_GATEWAY_CREDENTIAL_FD` 或 `DSH_GATEWAY_CREDENTIAL_FILE` 之一读取。它包含仅限 loopback 的 Gateway origin、运行时 bearer token、运行时 generation、组织和 Ed25519 公钥。 应用根保留已验证的凭据与已解码的公钥，使提供方及模块替换复用同一启动身份；其他应用读取自己的通道。首次读取失败不会被保留。应用关闭时移除这个私有且不可枚举的保留值。不同的启动身份需要新应用。
- 运行时注册 `connection/authenticate` provider，使 Connection 在浏览器令牌交换与 Cookie 之前就向 index、`/api`、通用通道和事件流放行已验证的 principal；经 Gateway 启动的进程绝不单独接受浏览器凭据。每个受限用途的断言只接受其声明的 HTTP 方法和路径，绝不能提供 index 或开启事件流。
- `connection/request` 监听器要求 `x-dsh-gateway-principal`，验证其签名、有效期、组织、scope、运行时身份和 generation，再通过请求局部的 `current()` / `requireCurrent()` 暴露它。
- 已分配环境在私有凭据与每份 principal 中携带相同 `runtimeId`。旧式单实例组合在两者中都省略它；不匹配或仅一方省略时拒绝认证。
- `interactive()` 只在认证 HTTP 操作仍活动时暴露该主体。`current()` 标识起始认证分发，并可以沿异步上下文传递；它不会向脱离请求的工作授予交互权限。Agent 驱动器从清除请求上下文后开始运行。
- `request()` 只接受凭据 loopback origin 上的绝对 `/internal/runtime/` 路径，并拒绝重定向。它加入私有 bearer token，并且只在调用方明确要求时转发浏览器 principal。
- 执行输入和会话登记可使用当前 HTTP 操作的 UUID 关联耗时。UUID 不参与授权判定。
- 会话创建登记会返回所有者当前的授权请求。使用工厂函数登记时，所有者可在原请求权限下重试准备。取消登记只移除该次登记。
- 流式请求体明确提供 `duplex: 'half'`；传输保留这一 Node fetch 选项，不缓冲请求体。
- 私有 `/api/internal/gateway/readiness` 端点只接受 nonce、由启动 token 和精确运行时身份派生的 HMAC，并返回匹配的响应证明；运行时端口上的任意监听器都不能满足 Gateway 的就绪检查。 `requiredPlugins` 默认空列表；每个配置的 Loader 条目 id 必须恰好对应一个已激活条目。Loader 缺失、条目不存在、未激活或存在歧义均返回503。Gateway 组合要求模型治理、执行授权及已启用的目录守卫。
- 凭据和 principal 断言在各自的解析与请求边界失败关闭。运行时 bearer token 不会通过公开服务字段暴露。
- 读取私有 JSON 响应的 Consumer 使用带领域上限和可选 `AbortSignal` 的 `readGatewayResponseJson()`（或字节级配套函数）；分块 body 超过上限或收到取消信号时会被取消，因此保护不只依赖 `Content-Length`。读取失败会发起取消，无须等待清理确认即可保留原始错误并释放 reader 锁；传输所有者仍须独立确认实际连接已关闭。

`runtime-asset` 用途将一次 GET 或 HEAD 绑定到精确的版本化资源 URL 和进程代次。资源解析器仅接受带修订的插件组合、已发布的 `client.*.js` 分块及源码映射，或带内容哈希的 `/assets/` 文件；任意 `rev` 参数不会授予权限。可撤销的 WebServer 守卫在 `/plugins/`、`/assets/` 和 `/favicon.svg` 处理器之前，应用 Connection 的 Host/Origin 检查和签名主体校验。资源断言不能访问 index、API、事件或升级连接，也不建立执行上下文。

`plugin-admin` 用途仅允许已声明的 Profile 管理 HTTP 方法（包括聚合读取 `pluginManager/catalog`）以及 `settings.describe`、`settings.mutate`。设置方法会重新核验当前管理员权限；写入必须携带已读版本，且不能修改账户偏好。此用途不授予原生文档打开器、凭据 API、终端或会话执行权限。

`archive-read` 用途仅允许 `GET /api/internal/archive/read`。`document-admin` 用途仅允许 `POST /api/documents/trash`、`POST /api/documents/restore` 和 `DELETE /api/documents/purge`。管理员角色不会把这些断言的权限扩展到其他操作；接收服务仍会检查业务权限。Gateway 的私有运行时 API 会独立检查端点是否明确允许该用途，再调用携带 principal 的操作；这些断言不会向无关回调授予权限。

凭据 origin 接受 HTTP 上的规范 `127.0.0.1`、`localhost` 和 `[::1]` 主机，不允许用户信息、路径前缀、查询或片段。损坏 JSON 和 origin 的诊断不包含输入摘录，也不保留携带输入字节的引擎错误属性。通道 I/O 失败仍保留文件和错误码上下文。

### 执行授权

本插件为所属应用标记 `executionAuthorityRequired`。该要求一直保留到应用销毁，授权提供者卸载也不会移除。[Gateway Execution](../gateway-execution/README.zh.md) 拥有执行、权限预设和 profile 管理策略。它使用本包已验证的交互调用者与私有传输；对于委派和恢复工作，则使用真正 Agent 的持久参与者引用。

可选的 `personalDraft` 声明将普通个人主体绑定到确切分配的 Runtime 及一次预备 HTTP 操作。`prepare` 仅用于 `POST /api/prepare/v1/session.create`。`admit-input` 仅用于 `POST /api/admit/v1/session.prompt`。执行提供者只在原 HTTP 请求仍活跃时使用该声明。缺少声明时沿用常规登记。

项目凭据会在应用根上下文中保留[协作要求](../collaboration/README.zh.md#application-authorization)，覆盖运行时或授权提供方的替换过程。

项目启动凭据携带运维批准的索引完整 URL。Runtime 校验后向 Gateway Execution 提供只读副本。缺少字段的项目凭据允许零个来源。

独立入口 `./steward-statement` 为 steward 审批工具和 Gateway 执行器归类 SQL。执行器应用对应的事务与审批规则。

<a id="resource-admission"></a>
## 资源准入

`./resource-budget` 提供方先注册精确的 Runtime 代次，再发布 `resourceBudget`。托管组合将 LLM 与 subprocess 启动安排在其后；Gateway 就绪也要求完成注册，且本地提供方可用。`resourceBudgetRequired` 保留在应用根上下文直到销毁，因此撤下提供方不会恢复不受限执行。

定时任务申请资源时，提供方发送执行目标与各规范名称的组合摘要。它确认私有回执，等待准入，并在不暴露对方身份的前提下通知竞争。插入中断时不会重放申请，重复释放只作用于原回执。

`modelAccessRequired` 同样保留在应用根上下文直到销毁。受管模型请求在准入和最终派发期间必须保有原策略所有者；卸载或替换提供方不会放行不受限调用。

`modelTimings` 默认关闭。受管启动配置随 Gateway 性能诊断启用，将计时元数据写入 Runtime 日志或 systemd 单元日志。采样覆盖[输入与请求准备](../gateway-execution/README.zh.md#execution-authorization)、资源准入、模型尝试到首段文本、流后内存轮次收尾（`[model-turn-tail-timing]`），以及冷启动摘要（首次认证就绪 `200` 时输出 `[runtime-boot-timing]`，若 `boot()` 晚于就绪收敛则追加 `[runtime-boot-settled]`；受管启动失败时输出仅含元数据的 `[runtime-boot-failed]`）。沿用现有日志保留策略。

`model-resource-timing` 记录来源绑定、本地登记、提交、状态请求和轮询间隔，并在来源绑定完成后记录 `originKind`。`statusChangeWaitMs` 是 `statusMs` 中协调器报告的挂起等待时间，`statusChangeWaitSamples` 记录包含该测量的响应次数。核验通过的响应可以报告 `grantQueueMs`，即预留落盘到获得额度的时间。它可能与轮询间隔和状态请求耗时重叠。可用 `operationId` 在所属 Gateway 查询提交和单预留状态请求，批量轮询的最近一次请求可用 `lastStatusOperationId` 查询。失败样本记录阶段以及已核实的拒绝原因、阻塞状态和节点压力。`model-resource-finish-timing` 单独记录完成报告是否得到确认。操作 ID 标识资源协调请求，与模型提供方的请求 ID 无关。

`model-resource-finish-timing` 用 Runtime 自己的时钟测量每次 HTTP 完成请求，包含 `startedAt`、重试时的 `retry: true` 和响应解析，不包含重试间隔。所属 Gateway 在 `finish` 响应返回阶段或入口计时头时，样本还会记录 `gatewayHandlerBearerMs`（处理器复用入口已核验的 `controlSubject` 时为 `0`）、`gatewayTransactionMs`、`gatewayIngressBearerMs` 与 `gatewayWriteAdmissionMs`。用 `operationId` 关联资源准入、模型尝试及轮次收尾样本中的 `resourceOperationId`，以及所属 Gateway 的 `resourceFinish`。`originKind` 表示归属类别，不标识具体调用者或模型用途。`acknowledged` 表示 Runtime 收到并解析了成功响应；为 false 时 Runtime 未能确认结果，但协调器仍可能已提交。`[model-turn-tail-timing]` 在同一 Runtime 时钟上另行关联非重试完成事件与已提交到内存的 `assistant/message` 或 `assistant/attempt`、`step/end`（多步轮次最多保留 16 步）及 `turn/end`，不记录提示、回复正文或异步持久化刷盘耗时。

提供方在进入有界注册队列前，捕获 Session 范围、签名交互调用者或明确的基础设施归属。归属解析失败会立即拒绝。捕获调用方范围后，由 Runtime 服务负责注册、重复轮询和完成结算。尚未发送的请求被取消时，会独立于此前的 HTTP 请求释放本地排队容量。已验证且仍有效的条目串行注册；已尝试注册的请求则保留精确的完成记账，直到得到确认。

它使用已提交的节点策略与串行操作身份。提供方在 Gateway 核验该精确操作后交付活跃许可。一次轮询涉及多笔操作时，提供方会在交付前逐笔复核活跃结果。`requestTimeoutMs` 默认为 5000，`cleanupTimeoutMs` 默认为 30000，清理预算必须大于单次请求。许可取消跟随提供方生命周期、调用方和操作，不依赖不确定确认后已移除的本地条目。销毁时取消所有者，在该预算内等待确认清理，并保留不确定占用。之后精确的原所有者仍可通过捕获的私有传输报告静止状态。提供方仅接管凭据与源地址均匹配的启动器注册。超时后等待已取消的请求结束，再重新注册。模型流结束后可将确认工作交还提供方，Gateway 确认前持续计入占用。

个人模型预留可随立即授予的许可携带确认，表明 Gateway 已在同一事务内复核执行范围。Runtime 消费该操作的精确许可。缺少确认时，Runtime 发出带 `x-dsh-active-model-check: 1` 的状态请求。单个个人模型请求排队时，协调器可提供变更游标，让 Runtime 立即发出下一次状态请求。协调器在本地等待压力采样或完成更新，然后核验预留和当前权限。缺少游标或有多个待处理操作时，使用定期批量查询。实际派发模型请求时仍复核当前执行权限。

未启动请求的撤销回执因网络或服务端故障丢失时，提供方暂停新申请，使用原序号和操作 ID 重试撤销。若登记也未获确认，提供方会再读取已提交的下一序号。所有者冲突或序号不一致时停止准入。重试模型完成报告时，只有原所有者确认调用结束才能解除不确定占用。重试间隔从 `requestTimeoutMs` 开始倍增，上限为 `cleanupTimeoutMs`。销毁时停止后台重试，并在剩余清理时间内发送最终报告。先前上报过不确定状态、后来确认结束但释放回执丢失的操作也会补报。

<a id="model-experience"></a>
## 模型体验

没有直接影响；请求上下文仅完成宿主操作认证，不贡献任何模型输入。

#### KV Cache 影响

无；本包从不组装或发送提供方请求。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

- **仅限 Gateway 启动的运行时** — 未提供有效私有启动凭据时加载插件会导致启动失败。
- **请求上下文不是执行授权** — 保留的 `current()` 主体标识起始分发。后台、委派和恢复工作必须使用 [Execution Authority](../execution-authority/README.zh.md)；先前请求不能证明当前特权。
- **短期断言** — Gateway 的交付默认值把 `HGW_PRINCIPAL_ASSERTION_TTL_MS` 设为 30 秒。已验证主体会固定其项目 scope 模式；活动事件 socket 只有在 Gateway 重新验证资格后才能取得另一份短期签名。Session 消费方使用 `ctx.collaboration` 取得当前成员身份与 ACL 决定。代理过期和访问失效处理由 [Gateway](../../../gateway/README.zh.md) 负责。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
