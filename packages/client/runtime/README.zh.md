---
description: "客户端核心服务：SlotRegistry、SessionRuntime（scope 树与对象层）"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-runtime

[English](README.md) | 中文

受管入口随部署信息读取下载与分享开关。浏览器导出生成的内容前会向 Gateway 申请，申请只携带拟用文件名，不传输文件内容。

客户端 cordis 启动与不依赖 React 的对象服务：SlotRegistry 包装 SlotCore 并提供 renderer 数据源；SessionRuntime 拥有 Session 对象、列表与 scope 状态，以及供已注册 conversation view target 共用的事件窗口与历史分页。WorkspaceRuntime 依赖 SessionRuntime，拥有 Workspace 对象、列表／操作、默认目标派生、历史优先的 Workspace 入口（`openWorkspace`）、Workspace 重连入口（`connectWorkspace`），以及不带草稿选项的 New Session 全新 Session+Agent 铸造（`startSession`）。运行时把共享 Host 流分发给 Session 与 Workspace 所有者，并把每个通用 `host/remote-event` 帧交给 `ctx.remote.$dispatch`；各领域包通过 `ctx.remote.$on` 订阅自身 owner 事件，并自行决定使哪些缓存或会话行失效。客户端会话由 Host 创建；目录成员关系本身不分配浏览器 scope。首个显式引用创建本地代次，最后一个引用释放后销毁 scope 和历史窗口，但不终止 Host Agent。每个 `Session` 持有一个通用的 `ProjectionValueStore`，由历史记录尾部的 `projections` 块播种，并经 `session/projection` 帧按 seq 高者胜更新；领域键（含 `todos`）经 `projections.faceOf`／`useProjection` 读取，不经 `ConversationSnapshot`。该 store 还会通过 `SessionSummary.projectionValues` 发布一份引用稳定的完整值映射，使全局列表消费方无需为每个会话创建订阅，即可复用同一组投影。

阅读提醒按已验证的账号、Runtime 和项目记录完成状态与手动未读标记。这些状态只保存在浏览器中。身份缺失或存储不可用时仅在内存中保留。首次加载列表不会把已有历史标为新消息。恢复提醒时先比较可见内容的序号，缺少序号时才比较修改时间。打开会话会清除待查看的完成和失败提示。

受管多电脑入口分别读取已授权的 Runtime 列表和会话、工作区分页。展开电脑只读取对应 Runtime 的目录，此操作无需启动 Host。打开或新建对话时，客户端固定目标 Runtime，核验原生回执，并合并此次确认的工作区成员。用户重试同一次新建操作时，沿用原会话和预留标识。 经验证的新建回执可以直接用所属电脑的实际历史尾页初始化该会话。较早的 Host 或过大的尾页会对同一会话单独发起授权读取。首次连接时用事件流的订阅水位核对该尾页，出现缺口或后续重新连接时补读。

可继续的子会话丢失发送回执时，已打开的 Session 会为相同草稿和投递模式的重试保留请求 ID。收到确认后，再次发送会使用新 ID。

冷新建与历史准备只续等经核验的 Gateway 待启动凭据，保留原载荷和确切目标。每次请求沿用普通超时；第一份凭据给出总等待上限，后续响应不能延长。取消、网络响应丢失、凭据无效或变化以及普通 HTTP 失败均不自动重放。热准备仍为一次请求，标签页草稿和选择继续由现有 Session runtime 持有。 对话意图失败时只发布安全类别（`denied`、`preset-unavailable` 或 `unavailable`），并保留原操作 ID 和预约身份。Host 诊断消息和详情不进入展示状态；显式重试会清除类别并复用同一意图。 排队消息恢复按连接退避查询原回执，原所属 Host 确认就绪后可立即查询。

账户工作台在此对象层上增加惰性的 `SessionRuntimePool`。池只为当前账户聚合列表和标准 props 查询，每个目标运行时仍保留自己的 API client、ConnectionController、SessionManager、事件流和 scope 资源。运行时组装提供镜像工厂，为每个目标连接创建自己的工作区镜像。目标只有在 Gateway 校验成员关系并签发绑定 generation 的 principal 后才会接入；移除面板只释放其引用，不会停止 Host 任务。独立消费方持有引用期间，目标连接继续保留。 Runtime 的来源快照、目标和可见会话集合都未变化时，复用该 Runtime 的会话列表。工作区通知只在草稿变化或前次写入需要重试时保存标签页恢复索引。

已认证的浏览器页面在本标签页的 session storage 中，以 `dsh.sessions.current.v3.<accountId>.<runtimeId>.<target>` 保存引导连接的选择，其中 `<target>` 为 `personal` 或 `project-<projectId>`。只有已认证页面的确切 Runtime 能确定该命名空间。刷新时，在初始列表请求期间并行恢复本标签页的历史；账号与 Runtime 基线仍决定其可见性。缺少确切身份或作用域记录时采用通常的历史优先选择。旧的 local storage 记录保留但不被接纳。独立 Host 和显式载体保留既有选择行为。

直接读取 JSON、文本或完整二进制响应的浏览器消费方共用 Host carrier 的[有界 reader](../../host/apiproxy/README.zh.md#contract-layer-api)。这些 helper 执行响应字节上限和取消；端点自己的校验仍由消费方负责。

对于每条可到达本地根 Agent 或可继续子 Agent 的提示词，运行时都会采样浏览器当前的 `Intl.DateTimeFormat().resolvedOptions().timeZone`，并只把该值附加到这一次 Session 或 subagent 提示词 RPC。该值既不缓存，也不包含在 Session 创建或 fork 状态中，因此旅行与并发标签页都能保留消息本地的来源信息。浏览器若无法提供非空时区，会在本地拒绝该提示词，而不会悄然使用部署状态代替。

提供 `acceptsPersisted` 的快照存储会在发布前校验从浏览器存储解码的值。无效值会保留初始状态，用户仍可正常编辑。清理期间即使浏览器拒绝访问本地存储，会话也能释放视图。

设置所有者共用本包定义的不依赖 React 的 `SettingsScopeSpec`、`SettingsScope` 与快照类型。`settingsFieldControlState(scope, field)` 解析存储该字段的来源；复合 scope 提供 `getFieldControlState`，单一来源的 scope 使用命名空间快照。ui-settings 拥有 `ctx.settingsScope.bind(spec)`、对应的 Host 传输、schema 校验与生命周期；详见[该包的约定](../ui-settings/README.zh.md)。

`SlotRegistry.bindStore(handle, sessionId?)` 解析已注册 handle 对应的框架实例。服务消费方与渲染入口共享该实例，并通过已声明的 actions 写入；未注册的 handle 或缺失的 Session 作用域会抛错。

`Session.readCallHistory(callId, signal)` 通过已注册的 Conversation 定义组装独立聊天快照。它使用该 Session 的普通传输或带父地址的子会话传输，详情与可见历史分开，并随读取者或 Session 生命周期取消。调用者持有读取结果，不另建 Session 或持久缓存。

当前窗口的任一历史读取返回 `session-not-found`、`collaboration-forbidden`、`subagent-not-found` 或 `subagent-unauthorized` 时，运行时清除可见历史、摘录、队列、投影和尾页缓存。重新打开前，运行时忽略迟到的历史帧。临时错误和旧窗口的迟到响应保留当前对话。

池化浏览器 Session 键编码所属 runtime 与原始 Host ID。列表、作用域 store、Workbench 窗格、保留的 binding、文件观察及已声明的 Remote 事件地址使用该键；runtime 保留原始 wire ID 和持久事件。多个 runtime 共有的裸 ID 会被拒绝，不会任意选择归属。`host.describe.runtimeTarget` 在打开历史前固定引导连接身份。已保留的 generation 不能改标为另一个 runtime。同一页面只在浏览器 Session 键、Runtime 和电脑均相符时才复用被中断的打开草稿。每个新建请求保留独立标识。即使编辑器复用了已保存的草稿，调用方仍能获知本次选择触发的准备操作何时结束。

`runtimeEnvironments` 只发布已授权的管理目标，不打开连接。显式管理页面只准备并保留所选 Runtime。工作区资源提供者、文件元数据缓存和变更观察器都包含 Runtime UUID，因此不同电脑上同名的个人 Session ID 与路径保持独立。

`usingRuntime` 在发现、异步操作和后续 Session 引用接管期间持有目标，不授予权限。消费者合并导航与所有者生命周期；取消只释放本次操作的持有，不释放其他消费者。引导目标和其他目标都等待各自的首个 Session 列表基线。其他目标的发现过程使用其连接配置的就绪时限，并将首次 Session 列表读取计入该时限。

明确打开目录或 Session 时，通过现有账号范围接口准备已停止的受管 Runtime，目标为操作捕获的 UUID。请求不导航页面，也不更新共享选择 Cookie；元数据发现保持被动。取消信号与引导连接配置的元数据时限共同约束准备过程；返回其他目标时直接失败，不替换分配。

从电脑入口新建对话时，`WorkspaceRuntime.createRuntimeSession` 使用操作捕获的 Runtime 和所选工作区。空电脑先注册目标 Host 的默认目录，再创建 Session。创建请求明确包含工作区归属，属于其他 Runtime 的工作区会被拒绝。导航持有目标直到历史打开；后续目录元数据刷新不延长对话的就绪等待。

同一运行时的并发 `ensureSession` 调用只共享尚未完成的 Workspace 归档读取，包括其他运行时的初始归档同步。读取完成后即丢弃，后续验证重新拉取。每个调用者可独立取消，最后一个调用者取消未完成的读取；重连、目标释放、账号撤回或销毁阻止迟到响应安装归档事实。带版本的归档帧优先于较旧响应。

引导连接明确失去授权时，先撤下池内所有 Session，再由 Connection 执行页面清理与重载。其他 runtime 被拒绝只撤下该 runtime。普通重连失败保留当前账号已授权的缓存。

Session 权限目录要求存在当前所有者。撤下 runtime 时，先移除 Session 列表归属，再允许连接释放发布后续目录变化。未解析或已撤权的 Session 没有目录，不会回退到其他 runtime 的选项；在途读取在返回前复核归属。

`addressRuntimeUrl(URL, target)` 将固定的 Runtime 选择参数写入现有 URL。电脑元数据尚未获得时，消费方仍据此绑定目标；明确的文档位置继续独立按账号和电脑寻址。

已恢复的历史 Session 在列表与历史响应中携带 `executionRestriction: recovery-read-only`，包括直接链接和按地址访问的子会话。显式选择只读取历史，不发布 Agent。工作区启动不会重新激活已恢复的空白会话，重新进入工作区也不复用该空白会话或其草稿预留身份；已保存的输入草稿仍归属于历史 Session。此限制不改变成员资格或文件权限；新 Session 继续沿用现有创建与执行检查。

已认证的受管页面可使用准备接口读取活动根会话的首个历史窗口。已订阅的 Host 必须与已验证部署上下文或分阶段入口确认的账号与 Runtime 归属一致。已保存的根会话与初始列表并行读取；首次访问且没有保存根会话时，先由 Workspace 与 Session 基线选出符合条件的对话，再读取其历史。会话选择仍遵循可见性与归档投影，历史分页及事件缺口修复沿用普通请求。

## 概述

使用 `dsh-client-runtime` 作为客户端对象层：它引导 Cordis 浏览器上下文，持有 `Session`/`Workspace` 运行时对象、共享宿主事件流的分发、投影存储与会话视图订阅的历史分页。客户端会话一律由宿主创建；域包经此层读取属主事件与投影切片，自身不持有会话状态。

## 目录

- [权限资格](#permission-qualification)
- [Workspace 文件资源](#workspace-file-resources)
- [Slot 声明注入](#slot-declaration-injection)
- [Session 所有权](#session-ownership)
- [Workspace 与 Session 列表](#workspace-and-session-lists)
- [New Session 与 blank 镜像](#new-session-and-the-blank-mirror)
- [待处理队列投影](#pending-queue-projection)
- [Conversation 组装](#conversation-assembly)
- [Trajectory 请求数据](#trajectory-request-data)
- [PTC mode 子调用树](#ptc-mode-child-call-tree)
- [Session 标题投影](#session-title-projection)
- [模型重试投影](#model-retry-projection)
- [会话 fork](#session-forking)
- [会话模型选择](#session-model-selection)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="permission-qualification"></a>
## 权限资格

`SessionBinding.hostDescription` 保留所属会话连接的描述源，也涵盖工作台单独暂存的运行时目标。现有 UI 策略携带当前账户的派生权限资格。`permissionAvailabilitySource` 观察这两个来源，不缓存第二份目录；未知目标不会借用其他窗格的独立本机状态。

<a id="workspace-file-resources"></a>
## Workspace 文件资源

`WorkspaceResourceRegistry` 按明确的 runtime 目标和 Session 相对资源地址保留元数据。启动连接使用独立的 `base` 身份；各项目连接在 Host 握手声明支持文件后，以自己的 API client 注册 `workspaceResourceProvider(api)`。文件请求不从当前焦点面板推导目标。Host 的 `workspaceFileMaxResources` 配置限制每个 runtime 保留的记录数；空闲记录按使用顺序淘汰，全部记录活跃时拒绝超限接入。在本机用系统应用打开文件时，调用方明确指定启动连接，即使界面已切到另一台电脑。客户端重新导出 `supportsDesktopDocument(path)` 供界面检查文件扩展名。Host 会在每次收到打开请求时核验文件和工作区。`workspaceEntryPath` 为 Host 列出的 `report:weekly.txt` 这类相对名称加上 `./`，使预览和变更通知使用同一个本地标识。

订阅与 pin 共用元数据读取，最后一个持有者释放时取消未完成读取。文件变化由现有 Host 流交付，打开更多文件不会增加流。重连取消旧代次请求并复核活跃元数据；空闲资源若保留连接不可用的失败，在连接恢复后再次被订阅或 pin 时复核。版本不同则标记 changed，直到显式重新加载。临时失败保留元数据，权限拒绝、provider 移除或 runtime 移除会清除它。权限失败使用稳定错误代码，包括 HTTP 401/403 对应的 `access-revoked`；未收到 HTTP 响应的请求不能授权另一次读取。预览内容只保存在视图中，通过有界且带版本保护的 RPC 读取。

`source(request)` 暴露原生 `getSnapshot`/`subscribe` 快照协议，消费方通过渲染器的 `keyedHooks` 机制绑定它，而不直接持有 registry。

工作区上传、下载和「保存到我的文档」都会从浏览器会话标识中取出 Host 使用的原始编号，并绑定所属 Runtime 和账号。若显式指定的 Runtime 与会话不符，客户端会在发送请求前停止。`downloadBrowserFile` 先用 HEAD 检查附件，再将同一地址交给浏览器。插件通过 `observeUserDocSave(ctx)` 使用可选的 `ctx.userDocSave` 服务。

`ui-documents` 插件为已登录的工作区提供 `ctx.artifactShare`。显示分享操作前检查 `available()`。调用 `open` 时传入工作区文件及其所属会话和 Runtime。切换当前对话后，分享窗口仍使用原文件来源。

<a id="slot-declaration-injection"></a>
## Slot 声明注入

用 `ctx.slots.register(options, component)` 向插槽添加一个条目。用 `ctx.slots.registerFactory(options, component)` 定义可复用的组件工厂。两者都返回与调用方插件生命周期绑定的释放函数。

`ctx.slots.inject(name, callback)` 将完整的 `SlotMap` key 作为贡献项的依赖，适用于贡献方插件可独立于声明条目激活的情形。声明存在时，它会同步运行 `callback`，否则等待；声明折叠会 dispose（资源释放）回调 effect，重新声明则会再次运行回调。控制器归调用方的插件 fiber 所有，因此卸载贡献方会取消等待或移除其活跃注册项。直接调用 `slots.register()` 向未声明 slot 注册仍会抛出异常。

回调返回一个同步 disposer 或由多个 disposer 构成的 iterable。因此，generator 可以 yield 多个 `slots.register()` 调用，并将它们组成一项事务：setup 失败会回滚先前 yield 的 effect，teardown 则按逆序运行它们。声明生命周期使用专用的单调 declaration epoch（声明代次），因此，即使折叠与重新声明合并在同一次 renderer 通知中，回调仍会重启，而普通条目变更不会重启它。声明绑定的 teardown 与账本变更同步运行，在同一 tick 内的后续注册之前释放运行时资源。详见 [slot 声明注入决策](../../../.agents/notes/implemented/architecture/2026-08-05-slot-declaration-injection.zh.md)。

<a id="session-ownership"></a>
## Session 所有权

`retain(target, { source, signal? })` 持有确切的本地代次，并启动共享历史打开过程。`binding` 可立即使用；`ready` 等待当前引用的打开尝试，重连中断首次加载时会继续等待替代读取。当前读取失败仍会使就绪等待完成，其错误保留在 binding 中。取消等待不会释放引用，也不会取消其他消费方。清理时调用 `release()`、使用 disposal 协议，或者通过 `using(target, options, operation)` 在回调结束后释放。根节点销毁会使所有引用失效，包括尚未完成的就绪等待。

`binding()`、`scope()` 和 `provideInfoFor()` 只借用仍被持有的代次。`retainInfo(id)` 观察不可变的来源计数，不创建 scope 或读取历史；同 ID 重建后，观察源身份仍稳定。会话选择与 Workbench 适配器共用这一分配器。输入草稿和正在提交的操作分别持有引用，使切换视图不会丢失输入。目录移除不释放这些所有者；明确撤权仍必须销毁所属运行时。

Gateway 调用会保留目标 Runtime，直到最后一个调用释放它，包括当前列表之外的 Session。撤回账号后立即停止访问这些作用域和作业。每个展示中的 Session 都从所属 Runtime 读取持久提交能力。

`provideInfoRevision` 通知 provide bundle 的安装、退役或重建，也覆盖运行时池中的非当前 Session。其数字快照不含历史或绑定对象。显式渲染选择器随该数据源变化解析自身 bundle；`currentProvideInfo` 保持由当前选择确定的身份。

私有浏览器呈现记录的所有者通过 `sessionPersistenceKey` 区分已验证主体、运行时和原始 Session id。读取要求会话当前在目录中可见。按代次发布的 Host 元数据重新连接时，文档已确认的 Gateway 账号保留私有键；账号失效时撤销该归属。明确的 `forget` 意图允许在目录撤下后，以当前主体清理已退役记录；它不恢复读取权限，也不允许未验证账号删除数据。

每个 scope 的对象身份独立于持久 Session id。作用域事件分发与 `sessionOf()` 必须匹配确切代次，因此异步清理不会把旧 context 路由到替代对象。详见[所有权决策](../../../.agents/notes/implemented/architecture/2026-09-23-client-session-references.zh.md)。

`beginNavigation()` 取代尚未完成的视图选择意图，并返回取消信号。传入 `{ blockInputFor: sessionId }` 会为来源 Session 发布当前标签页内的输入锁定；`finishNavigation(signal)` 只解除该意图自己的锁定。新会话准备期间保留原视图、草稿和运行任务，同时拒绝向原对话提交，直至准备结束。异步导航在加载完成后、选择视图前检查信号；`open`、`openSubagent`、`clear`、目标切换与明确拒绝访问都会使旧意图失效。被取代的请求仍将已完成的 Host 操作保留在目录中，并保留当前视图和草稿。插件发起的请求还须响应插件销毁。

个人选择恢复持有自己的准备输入框，直到其他导航取代它或确切的 Session 输入框接纳它。被取代时仅移除该恢复的空输入框；已输入文字保留为当前页面的已保存意图，仍属于原电脑和 Session。明确重试取得新的导航生命周期并重新检查当前访问权限。成功转移会在打开 Session 前解除恢复自身的取消监听。所有尚未完成的恢复读取都被持有至结束，包括取消后与后续重试重叠的读取。已恢复的工作台窗格保留各自草稿及运行中的 Host 任务。

每次连接通过校验后，在 connected 状态与 Host 描述可见前先发出 `connection/will-reset`。消费者同步撤回旧的客户端验证，描述订阅者才能恢复私有布局。Runtime 随后发出 `connection/reset`，再准备新的 Workspace／Session 列表基线或已保存历史的所有权。首次连接通过校验后，Runtime 会在读取 Session 列表基线的同时打开已保存普通根 Session 的会话尾页。这一个尚未展示的窗口不创建 Client scope、引用、历史索引或 Agent。目录与 Workspace 归档投影仍决定最终选择；首次获准获取的引用接管同一次打开。导航、目标或账号撤销、断连、基线缺失或失败，以及根节点销毁都会释放尚未接管的窗口。Runtime 持有尚未完成的读取直到结束，根节点销毁会等待它。带地址的子会话仍走目录确认后的恢复路径。

`commitSessionNavigation()` 在打开尝试完成前持有目标，确认历史可用后只提交当前意图。接收视图先获取自己的引用，再释放临时引用。加载失败保留原视图；取消同时抑制过期提交和过期错误。`SessionReference.ready` 的语义不变：它表示尝试结束，不等同于加载成功。

<a id="workspace-and-session-lists"></a>
## Workspace 与 Session 列表

刷新列表期间，实时消息可能指向列表外的会话。客户端合并这些新 ID，再补拉一次。首次刷新已经返回或 Host 事件已经处理的 ID 无需补拉。读取失败后，后续实时消息可以再次触发刷新。

修改远端 Workspace 时，客户端先准备所属 Runtime，再使用原始 Workspace ID 提交。只有来自同一 Runtime 的非空 Session 摘要能清除该草稿。

已认证的 Web 客户端按账户、运行时和作用域保存侧栏预览，有效期为 24 小时。Host 的实时会话列表确认成员资格后，客户端才会打开已保存的会话正文。仅已获 Host 确认的工作区改动和归档状态会写入侧栏缓存。退出或切换账户时，浏览器会清除两层存储。

应用加载期间，已认证的 Web 文档可以提供 `startupDraft` 输入桥接。Runtime 核对桥接提供的账号、节点、Runtime 和范围与当前文档一致后，才将其作为提前读取 Session 历史的依据。

`WorkspaceRuntime.startInitialSelection()` 在等待首次列表基线及准备好的 Session 时，通过工作区列表发布可选标记 `initialSelectionPending`。完成、被新导航取代、工作区基线读取失败、准备失败或释放都会移除标记。释放只取消本次导航等待，不影响其他历史读取者；失败后仅在权威列表输入变化时重试。

未变化的 Session 行在 runtime 和账号池中保留相同的 `SessionSummary` 引用，因此选择器可用 `Object.is` 比较行。manager 行或所属 runtime 描述变化时会产生新摘要；项目标签、可见性和项目归属均参与失效判断。工作台检查发现没有闲置 Runtime 可释放时，保留两份目录快照。[投影决策](../../../.agents/notes/implemented/architecture/2026-10-23-client-list-projection-reuse.zh.md)记录了身份与缓存生命周期规则。

Workspace 和 Session 列表各自具有单调的 `pending` → `ready` 基线阶段，也有各自的刷新活动／错误状态。列表请求期间到达的增量插入或更新／移除／顺序帧与一元变更回显会在其响应之上回放。每次成功的 Workspace 基线都会重新建立 Host 持久 Workspace 顺序，因此重连会接纳该客户端离线期间提交的变更。`WorkspaceRuntime.insertBefore` 会立即安装乐观顺序；只有最新一元回声可以替换它，更新的 Host 顺序帧优先于旧回声，而最新请求被拒时会恢复最近一次由 Host 确认的顺序，不会恢复更早且尚未提交的拖拽。已移除的 Workspace id 会保留进程本地删除标记，避免延迟到达的 changed 帧将其复活。Workspace 新近程度只在两条基线都 ready 后派生，且绝不改变 Workspace 列表顺序。刷新只重放已接受的工作区更新，列表中较新的记录不会被较旧的更新覆盖。

首次验证引导 Runtime 身份时，会保留尚未完成的初始 Workspace 选择。若所属 Host 验证了同一账号与 Runtime，并返回选择摘要，已保存的个人根会话可在连接及列表加载时呈现一页有界历史。其他初始选择仍等待两个权威列表与历史打开完成。发送前需要验证 Host 目标。`connection/reset` 以 `initialConnection: true` 标记首次握手。后续握手传入 `false`，省略参数则请求普通重新验证。清空选择或更换目标会取消待完成的导航与尚未接管的已保存历史请求。详见[引导选择决策](../../../.agents/notes/implemented/bug-fix/2026-10-24-bootstrap-runtime-initial-selection.zh.md)。

`SessionListState.state` 和 `error` 直接投影 manager 的基线活动与最近失败，独立于 `phase`。池化汇总列表报告已鉴权基础 Runtime 的活动；`currentScopeList` 排除额外工作台目标。`sessions.refresh()` 与 `workspaces.refresh()` 复用各自所有者尚未完成的基线读取，通过既有列表状态发布失败，不因 wire 或传输失败拒绝 Promise。账户授权撤回后的显式 Session 刷新不执行读取。

每个连接代次持有自己的 `workspace.list` 基线。在基础连接上，Workspace 所有者与 Session 池的归档分区共享同一份基线。各个池化目标并行启动各自的 `workspace.list` 与 `session.list`。共享结果包含 Workspace 帧回放与版本单调合并后的归档信息；读取失败或取消时不发布结果。断线与销毁会使待完成的基线失效，迟到结果不能更新新一代连接或其他目标。

导航需要核对归档状态时，即使 Session 列表已就绪，也会等待目标尚未完成的工作区基线。取消本次等待不会取消基线读取。基线结束后的热态导航重新读取，以确认会话是否归档。并发的热态检查共享尚未完成的重读；不再有所有者需要该结果时，可以取消重读。

实例持有的 `VerifiedProjectDisplayCache` 在 `sessionStorage` 中按 `(origin, account, nodeId, projectId, runtimeId)` 缓存已核验的项目名称与根路径以消除 `#id` 闪烁，同时仍要求实时元数据复核并在 401/403 或账号清理时驱逐。

Session 刷新保留已有身份的相对顺序，并将新行放在 Host 基线中紧随其后的最近已知身份之前。索引化的锚点以线性工作量合并替换目录；首次成功基线直接采用 Host 顺序。

`SessionSummary.pendingInteraction` 将阻塞 Session 的实时用户操作分类为 `approval`、`plan-review` 或 `question`。`SessionManager` 依据稳定的请求标识跟踪可应答请求的 requested/resolved mux 帧，即使 `Session` 对象尚未实例化也不例外；实例化前的缓冲会保留每个仍有效的请求，替换回放产生的重复项，并移除已解决的请求，因此打开 Session 时，列表状态始终有一个对应的可应答 `PendingWait`。审批与问题并发时，第一个 pending 问题具有更高的呈现优先级，以匹配 composer 路由；只有满足 plan-review composer 二元呈现约束的请求才会保留独立的 `plan-review` 状态。该状态的作用域限定在连接代次内：断连时清除，mux 打开时的回放只恢复仍处于 pending 的请求。

`WorkspaceRuntime.delete(workspaceId)` 在一元响应成功后从客户端投影中移除注册记录；对应的 `host/workspace-removed` 帧具有幂等性，并负责同步其他标签页。Session 状态与当前 Session selection 相互独立，因此 Workspace 消失后，其已纳入客户端投影的 Session 会立即投影到 Ungrouped 下。

`WorkspaceListState.archivedSessionIds` 镜像 Host 的注册表级全局归档集合（一个按 Host 顺序的 `readonly SessionId[]`，仅在成员变化时才替换；需要 O(1) 查询的消费方自建临时 Set）。Workspace 镜像与引导 Session 分区会合并旧式无版本或相同 revision 的归档事实；带版本的 carrier 携带 `archiveRevision`，更新 revision 会替换集合。接受过版本快照后，旧的无版本或过期 carrier 会被忽略。这个可 reset 的规则让 Gateway Admin 能恢复会话，同时阻止旧响应重新隐藏或复活错误的行。`WorkspaceRuntime.archiveSession(sessionId)` 通过 wire 归档；投影层在当前 selection 落入集合时清空为 New Session 视图状态。各分组视图在所有位置隐藏集合成员，而会话行本身仍留在列表 store 中。

SlotRegistry 分别为 renderer 提供 `useSessions` 与 `useWorkspaces` 的裸 observable；ui-renderer 创建钩子。Workspace 业务状态不会进入 `SessionListState` 或条目 store。

`abbreviateHomePath` 是 Web Workspace 悬停卡片与 Tool 摘要使用的仅展示 POSIX 家目录缩写；Windows 盘符或 UNC 路径保持原样，缺失、空或文件系统根的 home 不改写路径。

`indexSubagentDescendants()` 从保留的列表镜像中派生每个 parent 的后代总数与运行中后代数。它只沿不间断的 `origin: 'subagent'` 祖先链追踪，因此普通 fork 会开启独立的归属子树；遇到环时，追踪会停止但不会抛出异常，缺失的 parent 则会保留为无害的键，直至其摘要到达。

`SessionListState.jobsBySession` 按 last-wins 镜像宿主的 `session/jobs` 帧，以会话为键，不需要 Session 实例。被清空的集合存为缺失的键，因此「缺失」与 `[]` 是同一种表示，消费方永远不必检测哨兵值。两处清理让它不至于比它所反映的真相活得更久：`session/subscribed` 丢弃该会话的镜像，因为新一代只为非空集合发送 baseline，被留下的列表会变成幽灵；`host/session-removed` 再丢一次，因为 owner 销毁是在 mux 流上移除记录的，而移除帧走 host 流，两者没有相对顺序。

`SessionListState.observedJobs` 承载 `sessions.observeJob(sessionId, jobId)` 累积的实时输出视图：每个任务一条引用计数的轮询循环按观察节奏发出 `jobs.output` 读，每次响应推进 `from` 游标并对保留尾部限长；业务拒绝存为终态 `error`，传输失败会重试，最后一个观察者释放时中止循环并丢弃该条目。`sessions.killJob(sessionId, jobId)` 发出 `jobs.kill` 并仅以受理结果作结——行的收敛走下一帧 `session/jobs`。

`SessionRuntime.search(query, signal, progress?, archived?)` 是基于 `session.search` RPC 的无状态操作。可选回调独立发布各已连接 Runtime 的结果及待完成或失败状态；最终 Promise 仍返回合并结果。搜索不会建立新的 Runtime 连接。取消后不再发布进度，结果身份始终包含 Runtime。它返回经过排序的会话／snippet 对，但不会将查询条件、加载状态或错误状态写入共享 Session 列表，因此每个 UI 所有者都自行负责防抖、取消、抑制陈旧响应和回退呈现。`searchResultLimit` 将 `SESSION_SEARCH_RESULT_LIMIT`——即响应 schema 自身强制执行的上限——作为注入的呈现数据重新公开，使客户端插件无需复制该值。它是协议常量而非逐连接状态，因此连接 handle 不携带它。可选参数 `archived` 为 `true` 时只搜已归档会话，为 `false` 时只搜未归档会话，省略时搜索两者。

Sessions Pool 保存当前账号下已连接且已核验的 Runtime 和电脑组合的最近一次成功列表读取耗时。测量从浏览器发起 RPC 到解码回复，最多 32 条，在内存中保留 30 秒。账号验证变化、连接换代或目标释放时清除相应数据。采样复用 Sessions 服务正常发起的读取。

<a id="new-session-and-the-blank-mirror"></a>
## New Session 与 blank 镜像

`ctx.conversationIntents` 在当前浏览器标签页中将输入内容绑定到所选 Runtime 和预留的 Session。`workspaces/start-prepared` 会立即打开可编辑的输入框。进入已有对话时，`conversation/prepare-input` 先读取获准访问的草稿，再由 `conversation/append-input` 追加输入。`ctx.gatewayEntryRequests` 在本标签页内合并相同的目录读取，最后一个使用方退出时取消请求。

多电脑模式下，浏览器只保存已确认的草稿标识和修订号。复制标签页会向所属电脑读取该修订并保存独立副本。临时断线后可重试同一版本；超过保留窗口时，输入继续留在本标签页。节点确认编辑后，若标签页无法保存或清除恢复指针，可重试本地指针更新，无需重发原编辑。重试时优先保存较新的文字。

成功挂接工作区后，空白 Session 的列表行会携带仅客户端使用的 `workspaceId` 提示，因此 Host 刷新期间占位行仍留在目标 Workspace 下；首条可见内容或移除后提示会清掉，且不会发送到 wire。创建通知可以补全缺失的预设。已确认的预设选择优先于迟到的创建通知。若会话已发布但挂接失败，空白会话仍可见，不带请求中的工作区提示。

浏览器拒绝访问存储对象时，草稿预留保存在内存中。`WorkspaceRuntime.connectWorkspace(workspaceId)` 解析 Workspace 重连最终落入的会话——`openWorkspace` 的历史回退以及携带草稿的新会话启动：它从列表镜像收集该 Workspace 的既有空会话（`blank && cwd == workspace.path && sessionIds.includes(id)`——Host 自己的成员规则，绝不只按 cwd，避免劫持 cwd 匹配但未入账的空白会话），排除已归档行，再让 `SessionRuntime.createOrReuse()` 返回首个与插件创建选项兼容的候选项，或者创建新会话。新建分支携带稳定的 draft id 和预分配 Session id；收到可见消息前，这对身份会保存在受限浏览器存储中，因此刷新或并发的草稿启动操作会复用同一 reservation，但不会保存凭据。草稿预留保存原始 Host ID；仅对池化创建返回值解码回该表示，避免再次创建时把浏览器键预留为新的 Session。共享的 `startSession` 操作优先使用明确指定的 Workspace，其次使用当前 Session 所属 Workspace，再其次使用派生的最近活跃 Workspace；一个 Workspace 都没有时则清空选择，进入空白 New Session 页面。不带草稿选项的 `startSession` 调用始终新建 Session+Agent：只携带 Workspace 身份发送 `session.create`，不提供成员空会话，也不采用该 Workspace 未完成的草稿预留——预留 Session 会按其记录的组合恢复，因此裸调用将其留给草稿流程复用或退役。同一 Workspace 的并发裸调用合并到进行中的创建；重连复用尝试与已完成的创建各自只服务自己的调用方。携带草稿初始化的 `startSession(workspaceId?, options?)` 仍走重连分支：`prompt` 为最终保留的 Session 预填编辑器（不发送），`clearPreviousDraft` 先丢弃其草稿文字；`conversation/draft-initialize` 事件只作用于已提交导航所保留的 Session，被取代的导航不会写稿。`SessionSummary.blank` 镜像 Host 的“没有可见内容”位：由 `session.list`／`host/session-added` 帧播种，只有收到非空对话事件才转为非 blank，因此已受理但最终为空的轮次仍可复用；列表重拉会在合并本地已观测证据后重新对齐。列表界面隐藏 blank 行；store 保留每一行。`SessionRuntime.create` 接受可选的、由调用方预先分配的 SessionId，失败时抛出 `SessionCreateError`（携带 `requestedSessionId`）。

新建根会话时，`createRuntimeSession` 把指定的预设和可见性传给所选 Runtime。独立会话使用该 Runtime 的默认工作区，原有草稿和预留保持不变。

`WorkspaceRuntime.openWorkspace(workspaceId)` 从现有列表快照中选择该 Workspace 最新的、当前用户可见、非空、未归档的根 Session，不额外请求列表；没有符合条件的历史 Session 时委托 `connectWorkspace`，因此调用方仍会得到正常复用或新建的空会话。启动流程与 Hero 工作区选择器使用历史优先入口，明确的新会话操作走 `startSession` 的两个分支。

`sessions/prepare-create` 是创建根会话时使用的 Client waterfall。`SessionRuntime.create()` 与 `SessionRuntime.createOrReuse()` 会在复用空会话或分发 RPC 之前，让调用方提供的 `SessionCreateOptions` 经过该事件；监听器可以增加插件自有字段或拒绝整个操作。随后，`createOrReuse()` 会把完整准备后的选项与每个空白候选项交给 `sessions/confirm-blank-reuse`。确认监听器调用 `next()`，并在插件自有创建字段与既有根会话不匹配时返回 false；只有全部监听器都接受，候选项才会被复用。每个 waterfall 监听器都必须先调用 `next()`，再应用自己的贡献，让独立插件能够组合。`SessionCreateOptions.agentPreset` 指定对话运行的组合，省略时使用 Host 默认值；复用的空会话按此次选择运行而非沿用其原记录的预设，被 Host 拒绝的候选项保持不变，响应返回新创建的 Session，并由权威列表拉取校准其陈旧行。当请求的预设已不在名单中时，自动回退到默认值并重试一次，而不是让创建失败。fork 与 subagent 均不使用这两个事件。

`Session.composerPhase` 把任何可见的非命令 Chat Node 视为对话内容，因此客户端插件可以在不打开轮次的情况下投影持久用户输入，而仅包含通用命令行的窗口仍保持 Host blank 状态。列表隐藏和空白会话复用仍遵循 Host blank 位。缺少插件输入 Node 的历史窗口会恢复该空白状态，直到加载更早页面后该 Node 恢复。

<a id="pending-queue-projection"></a>
## 待处理队列投影

`ConversationSnapshot.queue` 是 Host 提供的 `agent.inbox.nextTurn` 权威瞬态快照；待处理的 next-step steering（中途引导）不进入此投影。每行携带其 `MessageId`、所有内容块均为文本且来源未附带文档时的完整可编辑文本，以及扁平化预览；图片块会从预览中省略，因为对话 dock 会单独渲染其持久化缩略图。Host 根据持久 `agent/inbox/spliced` 变更派生完整 `session/queue` 快照，并在重连时发送基线；面向单条消息的 `agent/inbox/inserted`、`claimed` 与 `discarded` 通知不用于重建该投影。`Session.updateQueue()` 经 Host 侧 `Inbox.splice()` 发送编辑／移除操作，客户端不做乐观变更，因此下一份 Host 快照是唯一可见的提交结果，claim 竞态则可能呈现 `queue-item-not-found`。

`session.beginSubmission` 在调用方开始序列化和发送之前，同步地把一条本地回显写入 `SessionSnapshot.pendingSubmissions`，使会话界面能在提交点击的同一帧渲染该消息。Session 依据自身实时 running 状态与请求 mode 固定 `transcript`、`queued` 或 `steering` 位置；prompt 的 `requestId` 即关联身份，Host 会把它回显为持久 user source 的 `rpcId`。每个身份都会跟踪其队列与 splice 位置：queued 与 steering 回显在 Host 发布已接受的队列身份后延迟一个动画帧退役；transcript 回显等待持久录取——已录取回显会一直登记到携带它的队列发布移除其行为止。仅从队列移除并不构成失败证据：`canceled` splice 会立即使被移除的回显失败，而已离开队列且未录取的回显会在移除之后记录的下一条 `request/context` 或 `turn/end` 边界处失败。新的 follow 基线会把所有在 `asOfSeq` 及之前已被队列观察到的身份按已观察接受，即使其持久录取不在已加载窗口内。缓冲、重放或从更早历史页补入的持久用户消息即使早于已安装历史窗口，也会确认身份匹配的提交；处理该回执不会追加旧内容或重放旧队列变更。当首次打开或重连修复把未决 transcript 回执留在恢复尾页之前时，Session 会按连续顺序最多补读 `MAX_HISTORY_EXPANSION_PAGES` 页更早历史；找到回执时只 prepend 到达该回执所需的页面，未找到时丢弃这些读取结果，而不是扩大驻留窗口。此前为空的完整窗口在重连尾页修复后可以恢复 `hasMore`，因为之后的输入录取可能已经创建更早前缀。已识别的 prompt 失败与 `abandon()` 会立即使未录取回显退役；销毁则按已观察处理已录取回显、按失败处理其余未决回显。每次退役恰好触发一次 `onRetire`；已观察的退役携带按内容顺序排列的持久图片引用，以便 composer 释放成功的草稿。回显只存在于 Client 内存中；重新加载与重连后，会话仅从持久事件重建。

本地回显会在提交期间显示进度。宿主收件箱观测或托管持久回执确认同一请求后，回显显示电脑已收到。对应队列或对话事件到达后，由事件接替回显。

在明确所属电脑的受管对话中，排队发送可以等待短暂断线恢复。原标签页保留草稿和完整的[请求 ID](../../host/apiproxy/README.zh.md)，包括插件附带的目标。所属 Runtime 确认受理后，标签页只清除对应回执，下一条指令可以立即发送。每次补发前读取持久回执，并重新核对账号、电脑、Runtime 和 Session。目标变化、明确拒绝或等候到期时，输入框保留草稿并恢复操作。自动补发适用于排队输入。

独立救援在未分配远端运行实例的个人会话中使用当前标签页的待确认回执。响应丢失时，客户端向已认证的宿主核对原输入。回执状态未知时，用户只能手动重试相同输入，客户端沿用原请求 ID。确认后再次发送相同文字会创建新请求。确认前请保留原标签页和访问地址，跨来源打开的页面无法继承回执。密钥轮换后，只有确认首次发送在分发前被拒绝，客户端才释放该请求 ID。草稿仍在旧页面中，请在刷新前复制。普通 403 或重试遭拒时，原回执仍待确认。

<a id="conversation-assembly"></a>
## Conversation 组装

会话在视图切换期间保留 Host 采样时间与本地接收时钟。预取时在收到响应的那一刻记录样本，重新打开缓存页不会将时钟拨回。重新订阅或读取历史时，即使事件序号没变也能校时，无需重新发布投影。

会话重放与[模型流](../../llm/llm/README.zh.md)一致，保留使用完整自定义元素名的普通 XML 示例。

`resourceFailure(code)` 为已知的资源错误选择本地化提示，并标明能否恢复草稿。未知错误码沿用常规错误展示。

每个 `Session` 都把连续事件窗口交给 `ConversationNodeAssembler`。`open()` 与 `loadOlder()` 在该会话尚未补全时请求 `detail: 'conversation'`；`ensureHistoryDetail()` 拉取 `detail: 'full'` 并按 seq 合并。窗口的 `baseSeq` 与尾部包含 `omittedSpans`，因此 conversation 档空洞不是 mux 缺口（[两档会话历史传输](../../../.agents/notes/implemented/architecture/2026-08-18-conversation-history-tier.zh.md)）。

进入会话时先打开尾页。运行期间，浏览器检查是否已有本轮和上一轮的起点。找到两者、向前补满三页、已接收的 Fetch 响应达到 512 KiB 或经过四秒时停止自动补页。已有本轮问题和上轮回答的预览时，字节预算降为三分之一。最后一个响应可能超过字节阈值。`historyCoverage` 独立于详情档位，区分未加载、部分加载和完整窗口。重叠补页保留早先的行，按序号合并缺失区间。流式读取复用当前快照，追加普通文本时跳过已解析的前缀。首张连续的补页到达后即可阅读，无需等待后续请求。实时缺口修复可取消自动补页。切回时可复用已验证的内存尾页及其进度，总计最多保留 600 个事件，额外响应最多 768 KiB。手动加载的页面不会扩大该缓存。补齐详情后，原字节计数无法涵盖的额外前缀不再进入缓存。切回过期尾页时只发起一次刷新，修复缺口时复用已获取的连续页面。

辅助导航索引 `session.historyIndex` 独立加载。切回时，同轮连续的工具和步骤事件可以在本地更新末条标记。遇到缺口、新问题或新回答时重新读取索引。仅有部分内容的轮次仍可通过导航标记请求轮首。运行期间每次跳转最多向前补六页，响应达到 1 MiB 时停止，之后可从已加载的最早连续页继续。空闲时启动的长距离跳转若遇到新一轮开始，会在当前页后停止。只有空闲时滚到顶部附近才会自动请求一页。详见[运行中历史恢复](../../../.agents/notes/implemented/bug-fix/2026-12-21-running-history-reentry.zh.md)。

插件注册业务 Definition，把单个事件映射为稳定的 `{kind, id}`，在唯一 start 事件处创建 State，折叠有关联的 update，再为已注册的视图目标构造最终节点。Assembler 负责 Context 索引、只读前序 Context 查询，以及引用稳定的 Turn/Step Location 索引。实时 append 只对每个 Definition 求值一次，并且只更新命中的 Context；加载更早分页时保留已有 Context 与节点身份，只匹配新 prepend 的事件，并重放前序依赖或 Location 事实发生变化的 Context。恢复尾页的序号与已打开窗口相接时，重连会将尾页合并进窗口。两者不相接时，处于舞台的会话最多向前读取三页，只有这些页连续接上已加载窗口才一起合并。读取的页面无法在上限内接上窗口，或会话不在舞台上时，恢复会安装已读到的尾页。补载明细只填充请求时的窗口。对话与事件视图保留实时回答片段，等待流结束帧发布暂存消息。

`IncrementalAssistantBlocks` 用追加的 chunk 片段维护助手输出。文本、推理和工具参数前缀只在消费方请求快照时拼接并清理，因此长流不会在每个 chunk 上复制完整前缀。

Assistant 尝试退役时会移除其瞬时匹配，仅重放受影响的 Context 及前驱读取者；无关历史 Node 保持身份不变。仅由瞬时内容构成的 Context 消失时，其 Location 数据也一并移除；现有 upsert 协议无法表达删除时，视图使用缓存的未变 Node 进行替换。时间线重新索引仍遍历已加载窗口。

连接 generation 恢复后，`SessionManager` 会对驻留会话的历史重建执行 single-flight，同时最多允许四个并发，并优先当前选中的会话。断开连接会丢弃排队工作；进行中的读取由 Session generation 栅栏取消。scope dispose 还会在释放 Session 实例前取消未完成的初始 history 读取。

已打开的 Session 在后台修复历史期间继续显示序号连续的实时事件。本地历史覆盖重连基线的持久游标后，恢复当前回复的流式前缀。后续为同一水位发出的请求复用正在读取的历史。遇到真实缺口时，先补齐缺失区间，再显示后续事件。

多电脑受管连接恢复时，已打开的根对话收到已验证的 Mux 订阅后即可继续显示。当前窗口已覆盖游标时无需读取历史。缺少的事件通过原账号、Runtime 和所属电脑的预备历史读取补齐。历史页和对话保持事件顺序，新的 Host 元数据和交互请求等到状态流打开后再交付。

Definition 作者只根据当前事件完成匹配，为每条关联事件提供稳定业务 id，并保证 update 能按日志 `seq` 回放；renderer 只消费最终 Node data 与受限 Location value，不扫描 Session 或 Chat 集合。完整注册和分页路径见 [Conversation Node 实操手册](../../../docs/cookbook/adding-a-conversation-node.zh.md)。

`ui-conversation` 注册内建 Chat Definition 与 keyed Chat snapshot builder。append 来源的 user、assistant 和 Tool result 构成人类可见记录；仅供模型使用的 replacement 副本不进入 Chat，compaction 检查点除外，它会成为独立标记，并在更早分页补齐 summary 溯源后更新。持久 inbox splice Context 能把 next-step 用户消息判定为 steering，无须让 inbox 状态成为 Session 特例。上下文消息保留生产者记录与 form。StatsLine 读取 `ConversationSnapshot.chat.legacy.nodes`；Session 则把该 legacy slice 镜像到顶层 `nodes`、`partial` 和 `runningCalls` 公共兼容字段，无须运行第二套业务 fold。`ui-trajectory` 在同一个 Session 窗口上注册独立 Definition 与 target builder；它保留现有的 stage-oriented view model，既不消费 Chat 兼容字段，也不运行另一套 history fold。

Chat builder 为每个 Session 保留一个 mutable keyed store。内容更新只通知受影响的 node key；结构变化才重建顺序和 Location 成员关系；prepend 只增加行，不替换既有 keyed value。每个 Assistant chunk 都会更新 Definition State，但最多每个 animation frame 请求一次物化；final message 与 Turn/Step 关闭会立即发布。成功的 `assistant/message` 结算在其流结束时即发布，而该尝试的瞬态行会一直显示到匹配的 `step/end`；被中断的 message 与 attempt 仍在流结束时结算。当已有保留结算在等待其 step 边界时，新到达的流尝试会请求 rebaseline。参见 [Client Tool 展示所有权决策](../../../.agents/notes/archived/architecture/2026-08-08-client-tool-presentation-ownership.md)。

<a id="trajectory-request-data"></a>
## Trajectory 请求数据

Trajectory Definition 组装出一条按时间顺序排列、以用途为判别字段的提供方请求流。助手请求始终携带数值型 `turn` 与 `step`；压缩请求携带 `step: 0`，其 `turn` 所有者可以是 `null`。这个 null 所有者表示手动压缩独立运行在两个轮次之间，并不表示它属于任一相邻轮次。由取消定稿的 `assistant/message` 会保留持久结果 seq 和提供方信息，但不会将请求标记为完成；`step/end` 会把该请求归类为错误。`session/end-seed` 边界会在边界时刻将未匹配的压缩请求以错误状态结束，错误固定为 `Compaction was interrupted before completion.`；后续 start 会投影为独立请求，而不会覆盖这项遗留的未匹配请求。

<a id="ptc-mode-child-call-tree"></a>
## PTC mode 子调用树

每个 `ToolCallBlock` 都通过 `subCalls` 按启动顺序递归拥有自己的子调用。Chat 的 Tool Definition 按 call id 关联 root call 与 result，把 Code Dispatch 的 start/settlement 记录折叠进该 root Context，并投影为一棵 keyed 递归树；child call 不会成为独立 Chat root。start 落在已加载窗口之外时，其 settlement 仍以 `callTime: null` 渲染。一次 child 更新只复制其祖先链，因此未变化的 sibling 保持对象身份。会引入环或超过固定 256 层深度上限的边会被消费，但不会修改树。Trajectory 的 Tool Definition 为自己的 target 独立组装同一种嵌套数据契约。

<a id="session-title-projection"></a>
## Session 标题投影

`SessionManager` 独立于列表和 Session 实例到达情况，保留最近一次通过验证的 `session/title` 控制快照。seq 更高的事件会替换旧快照，标题时间戳计入列表新近程度；订阅基线会先丢弃 seq 超过其 `lastSeq` 的任何已保留标题，再接收可选的折叠标题。显式移除 Session 也会清除已保留标题。因此，面向客户端的 `SessionSummary.title` 只包含实际的持久化标题；`displayTitle` 始终存在，并依次回退到 cwd basename 和 Session id。冷态持久化会话会保持该回退值，直到打开或恢复会话，促使主机折叠并投影由日志支撑的标题。`ISession.rename` 用 unary 响应中的 `{title, seq}` 直接结算 `title` 投影格，遵循同一 seq 高者胜规则——列表行和所有 `useProjection('title')` 读者在推送帧到达前即更新；推送帧随后重放同一 seq 时为无操作。完整历史投影快照确认截至该序号缺失的键。同序号或更早的帧及列表局部更新无法恢复这些键。订阅回退到快照之前，或宿主插件热更新发出 `host/projections-changed` 帧时，该缺失记录失效，以便新的尾页基线在不重置待处理交互的前提下补充新增键或移除已撤回键。

<a id="model-retry-projection"></a>
## 模型重试投影

Host 所属的 LLM（大语言模型）retry invariant 会在持久追加边界验证按提供方路由的 `llm/retry` 与 `llm/retry-started` 记录，包括标识、顺序、计时器、整数、状态、提供方延迟和非空诊断字段约定。客户端的 Retry、Assistant 与 Turn Error Definition 把这些记录和 Assistant、Turn／Step 事件一起折叠：失败步骤的流式输出片段会被移除，并在 retry 事件的序列位置插入一条持久重试提示。该提示在匹配的 started 记录到达前为 `scheduled`；如果所属 Step 或 Turn 先关闭，则标记为 `cancelled`，started 记录到达后则标记为 `started`。normal mode 提示携带其有限上限；always mode 提示保持显式无界。没有重试的终态 `turn/end` 错误会从持久消息与可选错误码投影出一个 `turn-error` 节点；AUTH 投影会把可能回显凭据片段的提供方文案替换为 `API key is invalid`，Gateway 会话持久化和授权内部细节会改为安全的重试提示，不暴露解析器或存储细节。进入重试的失败只保留该次尝试的重试提示。窗口重建与历史回放使用同一组 Definition，因此刷新既不会让已丢弃的分片重新出现，也不会丢失终态失败反馈。可见但尚未定稿的输出会在终态错误旁冻结为中断的 Assistant 节点。

reason 为 `max-tokens` 的 `turn/end` 会在该轮位置投影出一个 `turn-max-tokens` 节点：一条 warning 样式的本地化提示，说明回答在单次请求的输出 token 上限处停止，已截断的输出保留在对话流中，并提示发送“继续”可在新一轮接着输出。事件本身不携带 token 数量，提示因此不显示任何数字。窗口重建与历史回放使用同一 Definition 重建该节点，刷新和恢复后结束原因保持一致。

<a id="session-forking"></a>
## 会话 fork

将 `forkPurpose` 设为 `sidechat` 可请求可选的[侧边对话](../../experimental/client-ui-sidechat/README.zh.md)初始化函数。请求沿用现有运行环境和项目路由。调用方在侧栏打开返回的子会话之前必须确认源会话仍处于选中状态。

`ISessions.fork({sessionId, forkPurpose?, atSeq?, increaseTitle?, onRenameFailure?})` 只在子会话摘要已能在本地寻址后才完成；该摘要携带源会话的谱系、cwd、`visibility`／`projectId` 以及响应自带的列表级 `projections`，且 `blank: false`，由调用方决定是否打开。`increaseTitle: true` 会在 client 端根据源会话的持久化标题重命名子会话：尾部 `(N)` 或 `（N）` 递增并保留括号样式，其余标题追加 ` (1)`；源会话没有持久化标题时跳过改名。改名失败时保留子会话。若传入 `onRenameFailure`，它会收到拟用标题，调用方仍能取得子会话 ID。未传入时 promise 拒绝。这些选项仅在客户端使用。即使响应为 `workspace-attach-failed`，其中仍会标识 Host 已发布的子会话，因此 `SessionManager` 会先将这一部分成功对账，再让 `SessionForkError` 到达调用方，避免重试创建重复的子会话。客户端在后续改名时请求 `preserveForkNumber`，由 Host 为完整编号预留空间。

<a id="session-model-selection"></a>
## 会话模型选择

每个常驻 `Session` 都拥有一个 `modelSelection` 快照，其中包含当前模型选择、按提供方分组的目录、逐提供方失败记录，以及 `idle`／`loading`／`ready`／`selecting`／`error` 状态。历史记录会建立或刷新当前模型选择，打开选择器会刷新目录；选择失败会保留上一次模型选择和可用分组。目录与选择操作共用单调递增的代次，因此较旧响应无法覆盖较新的模型选择。重连重建会恢复 Host 报告的模型选择，同时不替换未变化的选择子结构。

每个 Session 从自身的 `inbox` 投影存储读取冷会话待处理输入，保持 runtime 隔离。Session 释放时关闭投影订阅。

<a id="model-experience"></a>
## 模型体验

无，因为会话对象层会选择后续 Host 请求使用的提供方／模型路由，但不添加任何模型可见内容。

#### KV Cache 影响

更改模型选择可能改变提供方侧的缓存复用，或使其失效；该包本身不会改变提示词前缀。

## 已知限制与暂缓事项

<a id="known-limitations-and-deferred-work"></a>

- **`loader.unload` 是 stub**：它会抛出 not-implemented；客户端没有从 fiber dispose 到注册与样式移除的卸载链。
- **插件 bundle 从该包导入值时必须使用 `/client` 子路径**：裸包名不在 loader externals 表中，会内联第二个模块实例；其私有 scope-tag Symbol 永远无法匹配。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>

入口所属的 `deploymentContext` 服务在资源转发前读取 Gateway 策略，为个人目录、文档和协作界面提供展示与聚合信息，与选中的 Runtime 分离。同源消息只通知策略修订号失效；刷新不改变当前选择或草稿。本机入口保留当前本机 Runtime 的私有工作区隔离。参见[部署模式](../../../gateway/docs/deployment-topology/README.zh.md)。 标签页保留个人对话的 Session、Runtime 和上次核验的电脑身份，直到用户完成新选择或主动清空。断线后须由原电脑重新授权历史，编辑器才能发送。切回页面、主动刷新环境及重试都会重新核验当前使用权，无需启动 Runtime。并发请求共用串行刷新；读取期间收到的请求合并为随后的一次读取，调用返回的 Promise 等到该次结果发布后才完成。切回页面还会读取视窗内已展开的目录。 中心提供的 `/account/api/workbench/context` 根据治理数据校验本标签页的精确 Runtime、账号及入口范围，无需联系该 Runtime 所在电脑。节点所属项目的名称与路径仍保存在所属电脑；在明确向该节点读取之前，目录只展示管理标识。
