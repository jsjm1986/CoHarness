---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-host-apiproxy

[English](README.md) | 中文

`session.fork` 的可选字段 `forkPurpose` 只接受 `sidechat`。初始化函数不可用、源会话已归档或属于子智能体时，Host 会拒绝请求。初始化前再次核对写权限。项目成员和管理员均不能查看或处理独立 Host 的恢复标记。

持久化跨对话请求可在 `session.prompt` 中指定 `consultFrom` 和预留的咨询 ID。Host 核验源会话权限，复制到最近一次结束的轮次，只接受发往该分支的排队请求。分支只能调用绑定的回信工具，空闲后归档。历史不足或权限不符时投递失败，原对话收件箱保持不变。

实时助手通知使用不透明的 UUID 关联 ID。同一会话生命周期内的 ID 共享随机命名空间，便于压缩转发复用重复字节。事件顺序和重连游标由帧载荷提供。

所有客户端共用的 API 网关由三部分组成：TypeScript API 约定（`src/api/`，不依赖 Node，可从浏览器导入）、fetch 载体对（`src/fetch/`：宿主侧的 `toFetchHandler`，以及客户端侧的 `AbstractApiClient` 与平台子类）和宿主侧实现（`src/api-proxy.ts`：`createApiProxy` 加上默认导出的 `ApiProxyService` 网关插件，其配置为 `{nativeOpen?, sessionExportCompressionLevel?, coldBlankProbeMaxBytes?, coldSummaryCacheMaxEntries?, coldSummaryCacheMaxBytes?, workspaceFileMaxBytes?, workspaceFileMaxLines?, workspaceFileMaxEntries?, workspaceFileMaxResources?}`，提供 `ctx.apiProxy`）。该包不注册任何路由；HTTP 等载体自行包装 `ctx.apiProxy`。随发行版交付的 Web 组合位于 [`packages/bundle/web-app/cordis.patch.yml`](../../bundle/web-app/cordis.patch.yml)，其默认 Agent（智能体）模型选择属于 base 组合包中的 [`@deepseek-ai/dsh-agent-default-model`](../../core/agent-default-model/README.zh.md)。

版本化准备接口接收原生 `session.create` 和 `session.history` 请求。新建可登记 Host 的默认工作区并返回其位置。打开历史要求 Session 可读且未归档。`/api/admit/v1/session.prompt` 要求固定的请求 ID，并在核验收件箱事件落盘后返回成功。带回执的入队事件与草稿前缀一起落盘，输入仍在排队时即可确认。核验只读取该序号的已提交事件，允许模型同时追加后续输出。响应丢失后使用原账号、电脑、Runtime、Session 和请求 ID 调用 `/api/admit/v1/session.status`。传入 `confirmInput: true` 时，已确认的回执提供该次操作专用的 `inputProof`，供客户端匹配待确认输入。状态查询不会投递消息。当前个人 JSONL 日志的提供方只定位和校验一次已提交前缀，即可读回该回执。

以同一草稿标识重试创建时，会复用正在提交或已提交的工作区成员关系。提交失败后可重试，无需重建会话。

当网关输入被单独领取后，钩子在第一步开始前中止了该轮，重新认证的同一提交者可用相同请求 ID 和内容重试。用户取消、已记录执行步骤或之后有其他活动时，沿用原回执。重新受理成功前，观察该任务会返回 `interrupted`，其他排队任务的状态保持不变。只有发起人仍独占本轮时，跨对话回报才可唤醒等待。

Runtime 换代后，若未落盘项目草稿的创建者仍持有有效预留，回执查询可返回 `unknown`。排队补发按预留的目录、可见性、组合和已保存的模型选择重建同一个 Session。发送准入会检查当前模型政策。如果原模型已被禁用，创建者可重选获准的模型并发送保留的文字。查询回执不会让草稿落盘。

携带版本化操作 UUID 的持久提示请求通过 `x-dsh-host-admission-ms` 报告 Host 受理耗时。字段区分会话授权、Agent 准备、等待 Agent 受理、签注执行身份、收件箱追加、刷盘和核验。`inboxAppend` 内的 `inboxPublish` 截止到发送插入通知，`inboxWake` 衡量该次调用剩余的同步工作。字段值为毫秒。

Mux 实时队列快照可复用相同事件序号下已校验的收件箱投影。初始快照和缺少该投影的组合可以读取 Agent 持有的队列。

`workspaceFiles.*` 在 Session 授权、canonical containment、符号链接检查和已组合的 `workspace-files/authorize` 目录策略通过后，读取 Session 相对文件。本地读取只需 Session 头。绑定 SSH 的 Session 通过 Agent 的远端文件系统读取，冷会话会先恢复 Agent 并重新核验 SSH 访问权限。Host 在返回相对元数据、UTF-8 文本页或 Base64 窗口前复核文件身份与权限；可选版本保护拒绝混合版本分页。`host.describe.workspaceFiles` 声明支持情况与配置上限：默认每页／窗口 2 MiB、5,000 行、2,000 个目录项和 512 条 Client 元数据记录。Agent 工具继续拥有写入、CAS 与审计语义。`workspaceFileStatConcurrency` 限制每次目录列表并发读取条目元数据的数量（默认 32）。列表失败时会取消同批读取并等待它们结束。在 POSIX 上，查找 `./report:weekly.txt` 这类显式相对路径时保留文件名中的冒号。

Host 的受管 HTTP 媒体读取沿用相同的会话和目录检查，并在返回字节前重新核验权限。预览路径保留会话文件系统里的字面名称，包括开头的 `~`。声明了会话资源的 Host 通知仅发送给当前有读取权限的订阅者。项目凭据信息限于已注册的受管 Provider 引用。

文本页的偏移量和上限均按行计数。最后一页即使恰好达到行数上限，也会报告 `eof: true`。行窗口填满后检查已缓冲文本，或推进提供方迭代器，直到遇到下一个非空分块或结束；分页循环既不追加也不扫描下一行。所选页超过字节上限时仍会拒绝，而不是截断。

`workspaceFiles.readBytes` 接受可选的完整文件大小上限 `maxFileBytes`，等于上限时允许读取。已知文件大小超限时，在提供方读取内容前拒绝；单窗口上限仍然生效。完整文件读取器可从首个字节窗口取得版本，再用该版本保护后续窗口，无需单独请求元数据。提供方未报告大小时，读取器仍约束累计字节数。

`workspaceFiles.renderOffice` 复用文件域的授权、相对路径及版本检查。内容权限探测在查询转换缓存前执行；队列准入后进行有界字节窗口读取，返回前再次核验源文件和权限。结果包含 PDF、缺失字体及转换代次，不暴露 Host 路径或引擎诊断。转换限制由 [Office 提供方](../../document/office-kit/README.zh.md)负责。

`GET`/`HEAD /api/workspaceFiles.download` 与 `POST /api/workspaceFiles.upload` 通过相同的 Session 授权、规范路径包含、符号链接与 `workspace-files/authorize` 校验以流式传输工作区相对文件，不在 RPC JSON 中完整缓冲载荷。`HEAD` 在浏览器开始下载前核验权限与元数据，`POST` 要求 Session 写权限并拒绝目录穿越或符号链接逃逸。`nativeOpen` 拒绝非受信任远程请求，且 `host.describe.canOpenPath` 在非回环请求下返回 `false`。已授权的读取请求通过 `x-dsh-workspace-source` 和 `x-dsh-workspace-version` 响应头标识路径与文件变化。这些值不授予访问权限。

现有 Host 流以 `host/workspace-file-changed` 交付已授权的 Agent 观察，不执行 OS 文件监视。该文件 API 不传输 provider 路径或 `FsTargetKey`。`ApiTransportError.status` 保留 HTTP 401/403/429/503 状态，与 RPC 文件错误分开，且不读取错误响应正文。 Fetch 客户端请求取消被拒绝的响应，但不等待取消确认；HTTP 和流开启回调的失败仍是主要错误，传输所有者继续负责关闭连接。

恢复的历史在 Session 摘要和历史页中携带 `executionRestriction: 'recovery-read-only'`，物理历史传输编码也保留该字段。读取不会挂载历史记录的 Preset。针对保留身份的创建、发送和分叉请求返回相同的类型化拒绝；客户端保留目标与草稿，并提供新建对话入口。现有账号和 Session 权限继续生效。

`session.history` 和 `subagent.history` 接受 `toolCallId`，独立读取调用所属的完整轮次。查询复用现有 Session 观察所有者，不激活 Agent 或计算投影；子会话读取保留目录及父子会话授权检查。该参数不能与分页选择或仅对话详情组合。Fetch 传输压缩轮次但不裁掉前缀；客户端响应大小限制仍会拒绝超大响应。调用不存在时返回空结果，授权、持久化与取消失败仍是错误。

`workspaceChanges.summary` 与 `workspaceChanges.diff` 通过相同的 Session 和目录授权读取已记录的轮次差异。读取完成后重新核验权限，通过已加载或持久 Session 的通知定位不可变记录。内容缺失时返回 null；存储损坏仍作为错误返回。已删除的文件仍可审阅，不用当前内容替代历史证据，也不公开私有存储路径或 Git 对象标识。

只有发起当前任务的账号能收到窗口预览帧：`capturePreview` 请求一帧，`afterFrame` 省略未变化的帧。常规状态查询仅返回可用性。绑定账号的人工审批提示在实时分发和重连时均按操作者过滤，应答时再核验同一项目账号。

`desktop.status` 和 `desktop.confirm` 使用会话写入授权及部署的交互确认控制器，不启动模型回合。未配置控制器且没有已知的提供方或环境限制时，状态返回 null，写入被拒绝；确认绑定页面显示的根会话、节点和桌面。Host 在异步操作完成后复核访问权限，取消或卸载后不能返回迟到的成功响应。

版本化的准备与受理请求在 `x-dsh-operation-id` 中发送 UUID。新建会话使用草稿意图的 UUID。持久提示的提交、回执查询和标签页恢复共用请求 ID，长度为 1 至 256 个 UTF-16 码元。若此 ID 为 UUID，请求头沿用它。其余版本化请求使用 RPC UUID。普通 RPC 省略该请求头。 预留会话的版本化创建请求可通过 `includeInitialHistory` 同时读取首屏对话。Host 核验会话和工作区后，使用同一账号和 Runtime 代次读取活动会话的尾页。尾页放不进历史响应的大小限制时，客户端仍使用同一会话单独读取。

Fetch 载体将 [Connection 历史上限](../../client/connection/README.zh.md#host-configuration) 应用于无游标且采用 `detail: 'conversation'` 的准备页。更早的页面和完整详情继续使用普通历史分页。恢复已保存的个人根会话时，调用方可请求 `restoreSelection: true`。会话处于活动状态、可见且具有工作目录时，Host 可以在有界尾页中附带 `restoredSelection`。

Fetch 载体为带操作 ID 的准备响应附加 `x-dsh-host-prepare-ms`。数值字段记录正文解码、对话处理以及按需读取初始历史的耗时。对话处理包含响应前完成的执行登记。

Host 为 `hostSessionLifecycle` 保存创建、恢复与 fork 句柄。永久清理只释放这些确切的空闲所有者，并将标识预留保持到存储删除和 Gateway 回执完成。忙碌或所有权不明时，在删除前拒绝。

`host.describe.runtimeTarget` 根据受管启动凭据标识运行时及凭据中提供的已登记电脑。独立 Host 声明个人作用域。可在浏览器使用的 API 导出规范 Client Session 地址，以及与 Host 授权共用的显式 Remote Session 路径策略；这些辅助函数不改写任意载荷字符串，也不改变持久 ID。

`host.describe.computerUseUnavailableReason` 返回同一已知提供方或环境限制，不创建 Agent，也不读取个人确认。类型化客户端保留此可选字段；缺失表示环境未知。桌面对话框在连接恢复期间使用此信息；明确读取状态仍核验 Session 权限，并可发现新配置的提供方。

## 概述

使用 `dsh-host-apiproxy` 作为共享 API 网关：零依赖、浏览器可导入的 TypeScript API 契约、一对 fetch 载体，以及每个 HTTP 载体包装的宿主侧 `ApiProxyService`（`ctx.apiProxy`）。其 `workspaceFiles.*` 方法在授权、包含性与版本防护下按公开界限提供会话相对文件读取。

桌面状态返回经 Session 授权的 `DesktopStatus`：标注实时占用、申请或排队阶段与空闲过期的完整确认、`{ unavailableReason: 'headless' | 'disabled' }`，或无限制与政策时的 `null`。提供方或环境限制会在进入部署政策或驱动前以 `desktop-unavailable` 拒绝确认。读取可用性之前仍先检查 Session 权限。

## 目录

- [共享 Agent 默认值（`agent-default-model` Settings 分节）](#the-shared-agent-default-agent-default-model-settings-section)
- [约定层（`/api`）](#contract-layer-api)
- [载体层（`/client` + 根路径）](#carrier-layer-client--root)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="the-shared-agent-default-agent-default-model-settings-section"></a>
## 共享 Agent 默认值（`agent-default-model` Settings 分节）

`ApiProxyService` 消费 `ctx.agentDefaultModel`；它不持有提供方／模型配置或 Settings 分节。共享服务在 `agent-default-model` 下注册 `{provider, model, reasoningEffort?}`：base 组合包的组合条目是底层，`settings.yaml` 把用户选择叠加其上。

会话每次访问时都按三级解析模型选择：本进程内作出的选择，其次是该会话日志中最新的 `request/header`，最后是这个默认值。已经跑过一轮的会话从自己的日志推导选择，空白会话则能观察到创建之后保存的默认值。

项目会话的 `session.selectModel` 在有持久化服务时保存草稿选择，同时更新当前 Agent。部署默认值保持不变。项目之外接受的切换也会更新部署默认值。响应在默认写入落定前即确认会话内选择：默认保存按提交顺序在后台执行，失败只记日志，不会撤销会话选择。它存储已解析的 `ModelSelection`，包括适配器实体化的默认推理（reasoning）强度。完整分节写入会在所选模型没有推理强度时清除已存值。没有设置提供方的部署保留组合条目，切换只对当前会话生效。

Settings 分节中的 `reasoningEffort` 在 agent-default-model 插件配置中刻意没有对应字段：seam 按字段把用户层合并到组合条目之上，因此缺席的键无法覆盖已有键，组合层中的推理强度会在以后选择没有推理强度的模型时继续存在。推理强度的部署默认值属于按模型解析的适配器 profile。

存储的选择独立于目录成员关系。默认值指向不可用的提供方时，它仍会作为会话的 `current` 送到 `session.models`，让选择器请求用户重新选择，而不是静默选用其他模型。反过来，适配器也可以服务其目录中未公布的模型。

<a id="contract-layer-api"></a>
## 约定层（`/api`）

云听写与回复朗读的授权、内容请求按同一个可读 Session 路由。本地转写和固定的 Host 试听句无需 Session。只有管理者可以更改共享语音设置。

项目成员可查看有读取权限的 Session 的变更视图和工作树基准，设置自动合并需要写权限。项目管理权限不包含个人评审列表、直接改写检出目录或使用宿主的 GitLab 审批通道。

列出或读取 Agent 终端、接管或交还控制权时，代理先通过终端控制器核验 Session 权限，再查找 Agent。每次操作均重新核验调用方授权。

浏览工作区时，目录链接的实际目标须处于授权工作区根目录内并通过目录策略检查。列表跳过指向祖先目录、外部目录和文件的链接。读取时会重新检查目标，覆盖列出目录后链接被改指的情况。

工作区的空白会话改用其他预设恢复时，初始化会将选中的预设追加到原会话。恢复流程在会话对外可用前完成持久化。只有已公开的会话才接受在线写入刷新请求。

直接使用 Fetch 的消费方可通过 `readApiResponseJson`、`readApiResponseText` 和 `readApiResponseBytes` 读取 JSON、UTF-8 文本或完整字节。三者都检查声明长度和实际流入字节数，接受取消信号，并共用默认 16 MiB、硬上限 256 MiB 的预算。二进制读取返回自有缓冲区，不进行文本解码；超出预算时取消正文并拒绝，不发布部分内容。消费方自行检查 HTTP 状态并校验解码后的内容。

协议消息组成一个四象限可辨识联合：发起方 × 请求／响应，与物理通道解耦。四种消息分别是 `ClientRequest`（POST `/api/<method>` 的请求体）、`ServerResponse`（该 POST 的响应体）、`ServerRequest`（SSE（Server-Sent Events）帧）和 `ClientResponse`（POST `/api/respond` 的请求体）。响应始终回显对应请求的 `rpcId`，绝不签发新值。方法的参数与返回值结构只存在于领域接口签名（`SessionsApi`、`HostApi`、`EventsApi`）中；`RpcMethodMap` 注册方法，其他所有位置均通过 `RequestPayload<K>`／`ResponseValue<K>` 派生。Zod schema 以 `satisfies z.ZodType<Wire<T>>` 锚定类型，并分两层解析：先解析信封，再解析业务载荷，随后按方法分发。业务错误由 `RpcResult` 的错误分支承载（`RpcErrorDetailsMap` 封闭错误码集合）；HTTP 状态只表达载体层结果。每个 `/api` POST 都必须声明 `application/json` 媒体类型——否则在分发前即以 415 拒绝，因此跨站「简单请求」（浏览器不经 CORS 预检就会发出）永远无法盲目执行有副作用的方法。

分层与协议决策记录在 [GUI 分层与 RPC 协议 RFC](../../../.agents/notes/implemented/architecture/2026-07-19-gui-layering-and-rpc-protocol.zh.md) 中；浏览器侧消费架构记录在 [Web 客户端架构 RFC](../../../.agents/notes/implemented/architecture/2026-07-19-gui-web-client-architecture.zh.md) 中。

组合 `ctx.collaboration` 后，项目 scope 下的 Session 操作会在观察或修改对话前授权被寻址的根对话，而列表、搜索结果、stream 发布、workspace 引用和已附加 Session 数量会过滤不可读 Session id。只依赖 scope 的写操作要求已捕获的 `rw` 模式，且项目路径会保持在已配置项目根内。Typert Remote 分发使用明确的项目 allowlist：`commands/list`、`fileReferences/list` 与 `sessionReferenceResolver/candidates` 需要 Session `read`；`commands/execute` 与 `goals/*` 需要 `write`；所有未分类或进程级 Remote 都会被拒绝。Host 扩展通过 `registerRemoteSessionPolicy(endpoint, policy)` 声明自己的 Session 级端点——同一名字二次声明会抛错，因此一个端点的访问类只有一个所有者——`lookupRemoteSessionPolicy` 把内建与已注册条目一并解析供分发、wire 映射与 `remoteSessionId` 使用。个人 principal 与没有协作授权要求的独立组合保留普通 API 行为。

首次授权完成前，Host 流最多暂存 1,024 条通知，序列化总量不超过 8 MiB。超限时会丢弃积压的通知并以错误结束该流。

Mux 与 Host stream 仅合并尚未完成的授权请求。每批发布都会复核 Session 可读性，包括已入队的基线、workspace 引用、归档列表和 Session 范围的转发事件。先前读成功不会授权后续投递，中止会丢弃缓冲帧。 每条流执行捕获权限的当前签名期限（包括已验证的 Gateway 事件连接续租），并在到期或权限取消时停止。

调用任一事件流开启方法时都会立即安装监听器，不会等到首次拉取返回的 async iterable。这样可保留连接获准到载体开始消费之间的每一项已提交增量；迭代只负责排空已经开启的订阅，中止或 iterator return 会移除其监听器。

首个回答认领待处理请求之前，系统会对照该请求校验问题响应。多选题的回答项可以同时携带 `selected` 中的请求选项标签与非空 `custom` 文本；单选题可以选择一个标签、填写非空自定义文本，或留空。标签重复、标签未知、id 不匹配、批次不完整以及自定义文本为空都会以 `bad-response` 拒绝。

`session.history` 会读取已附加 Session 的内存状态，或通过持久化的有界分页读取 detached 历史，而不会恢复或发布 agent，然后按追加来源的消息边界分页：`maxMessages` 统计以追加方式进入 surface 的 `user/message` 和 `assistant/message` 事件，因此仅供模型使用的替换副本不占用配额。每一页仍是一段连续的原始事件区间，从而让压缩（compaction）的仅日志 `compaction/summary` 记录与引用它的替换留在同一页。带索引的冷读取使用 512 KiB 持久化页，并把一次 Host 操作限制在 4 MiB 窗口内；长流尚未达到消息配额时，调用方可用 `beforeSeq` 继续读取。Web 的 `detail: 'conversation'` 尾页会在每个 Runtime 内按已附加／分离的来源类型、追加日志身份（分离来源还使用持久化 revision）、请求页大小和投影注册集 revision 放入有界缓存。并行的读后 revision 检查会立即被观察，并在请求结束前等待完成，包括投影失败或取消的路径。分离来源校验使用按 id 查询的 `SessionPersistence.readRevision()`，不扫描会话目录；会话事件、工具注册表或投影 key 变化会使条目失效，其他历史请求仍走未缓存路径。冷读分页游走中出现 `dependency` 失败（打开动作自带的 resume 已附加该会话并追加了生命周期事件，或其他写入者改变了 revision）时，Host 先等待已宣告的进行中创建完成，再由此时已附加的日志提供数据，或按新 revision 重走一次分页，仍失败才把错误交给客户端。冷 projection baseline 折叠也享有同样的恢复：会话若在分页游走与折叠之间附加，tail 改从驻留日志切出，缓存写入随之丢弃已过时的分离 revision 对。没有 seek 分页实现的提供方保留兼容的完整检查路径。

分离会话的末轮意外中断时，带索引的完整尾页可在内存中生成收尾事件。部分尾页可复用同一持久化版本的预备快照中的收尾事件。返回的事件与投影以相同序号结束。历史读取不会把收尾事件写入日志。

`session.historyIndex` 是导航条使用的独立提示性读取。它最多返回 2,000 个轮次范围及 160 个 Unicode code point 的问答预览；冷会话使用带索引的 persistence 提供方，结果绝不包含事件或流式 chunk 正文。浏览器在刷新期间保留上一次成功的索引；选择尚未加载的标记时，只读取到该标记所需的更早页面。对驻留会话，Host 只读取入选标记的文本。预览排除注入的提示、工具调用、中断的回复和以标签开头的回复。每个代理仅复用一份有界的已挂接会话索引。再次读取时复核权限和版本，连续步骤只更新尾部，无需重新扫描先前轮次。

`session.history` 与 `subagent.history` 会在该会话记录的组合中计算工具卡片 presenter：已附着会话使用现有 Agent 作用域，冷读持有 preset 的常驻作用域直到投影完成，无需恢复 Agent。带索引的冷读只从 blank 前缀恢复 `agent-preset/selected`，遇到首个可见对话事件就停止，不会为了选择 presenter 检查大型 tail。因此已附着的 subagent 会显示 child-local presenter；冷读对于只存在于 child 作用域的 presenter 保留通用卡片。

正在执行的轮次在历史尾页中携带 `projections.serverNow`。每次回复时重新采样，包括命中缓存时。运行中的会话在 `session/subscribed` 中也会收到新的 `serverNow`。会话列表省略计时投影。冷会话的分页以已持久化的 `turn/end` 结尾时，可从相同修订、相同游标的完整读取结果更新过期检查点。恢复时临时生成的事件不会写入该检查点。

已挂接的会话仍在运行时，如果对话尾页截断了最近两轮，响应可携带 `projections.historyContext`。本轮提问可携带长度受限的 `rpcId`，用于匹配本地回显。Host 在获准读取的事件快照中按序号最多查找三条消息。每条预览包含事件序号和最多 240 个 Unicode 码点的纯文本。注入的输入、推理块、工具调用和中断的回答不进入预览。列表、实时投影帧和更早的页面不携带预览。Fetch 客户端通过 `responseBytes` 提供解码后的响应正文字节数，供本地分页使用。Fetch 在预览消失的分界点两侧计算完整响应大小。如果文本本身已超出剩余预算，可跳过对该条被舍弃记录的编码。

`session.history` 的尾页（不带 `beforeSeq`）可携带 `projections` 块，记录 `ctx.sessionProjections`（`@deepseek-ai/dsh-session-projection`）中各个客户端可见单元的水位线快照。`asOfSeq` 是这些值共同反映到的最后一个事件 seq（空日志为 `-1`）。网关订阅注册表的变更流，发送包含 `{sessionId, key, value, seq}` 的 `session/projection` mux 帧，并将客户端可见单元的注册集变化合并为 host 流上的 `host/projections-changed` 帧，使客户端在热启停插件后刷新投影基线。每个单元在注册表中校验自己的视图，客户端保留 seq 最大的值。同一 Session 的多个 `contextBreakdown` 值在 mux 队列中等待时，只发送最新的待发送值，并按它原本的发布位置与持久化事件一起按序发送。更早的历史页省略该块，两个投影入口均需挂载注册表。网关的 `sessionListMetadata` 单元为 `session.list` 记录非空内容和最新真人 prompt 的时间。注册表和 attachments 服务同时挂载时，网关的 `imageLimits` 单元通过基线公开 prompt 准入限制，供客户端在提交前显示并执行这些限制。

批量追加在最后一个事件序号发布投影变化。直接调用和远程响应都只包含完整视图。已停止的单元、宿主错误和逐键进度元数据均不进入协议。派生会在发布子会话前核对所选前缀中已存储的部分。

会话日志导出是宿主侧的下载面，不是 RPC：`GET /api/session.export?sessionId=…&includeDescendants=true` 流式返回一个 ZIP，其中每个文件都是会话存储工件的逐字原文（持久化后端的 `readRaw`——按物理编码解码的确切持久化字节，绝非从解析后事件重建），根会话放在其原始基础文件名下，每个子代理后代放在 `subagents/<id>/` 下，可读的文件附件放在 `files/` 下，可读的引用图片放在 `media/<attachmentId>.<ext>` 下（从附件存储读取并校验；共享图片只出现一次）。`HEAD` 会执行相同的根工件准备，并在没有响应 body 的情况下返回状态与响应头，使浏览器 Client 可以在把 GET 交给原生下载管理器前发现流式传输前的失败。每个实时根会话或后代都会在读取原始工件前立即通过权威的 `SessionStore.flush` 持久性屏障；冷会话没有需要 flush 的内存工作。压缩在宿主侧使用 fflate 流式 Zip API 和已验证的 `sessionExportCompressionLevel` 0–9（默认 6），使部署可以在 CPU／延迟与归档大小之间取舍；响应边生成边分块写出，宿主从不把整个归档放进单个缓冲区。响应队列达到 64 KiB 字节高水位后，生产会等待 Consumer pull 恢复正容量；fflate 的同步回调最多只会让该界限多出一次有界输入 push 的输出。请求中止或响应 body 取消会停止血缘与工件工作、终止活跃压缩器，并继续按取消传播，而不会变成 HTTP 500。它要求同时挂载持久化、session-query 与附件服务：任一缺失应答 500，持久化后端不提供每会话原始工件时应答 501，根会话缺失时应答 404，后代缺少存储工件或条目开始输出后读取失败都会中断导出。条目输出前已知缺失或无效的附件会列在 ZIP 内的 `attachments-missing.txt`，每行包含路径和原因。确认导出完整性时请检查这份清单。端点由传输层挂载，`ApiProxy.downloads.sessionLog` 实现它。附件收集也识别版本 6 日志中与工具调用匹配的单个结果包装。

会话标题与其他所有领域一样搭乘这对通用投影机制——历史尾页的 `projections` 块外加 `title` 键下的 `session/projection` 帧。标题不会加入 `session.list`；冷会话在其中仍只有元数据，直到打开或恢复操作附加其日志。`session.rename` 接受用户显式标题（冷会话先恢复），委托给 `ctx.sessionTitle.rename`——被接受的 `session/title` 事件将标题钉住、不再被自动生成覆盖——并返回规范化后的标题及其事件 seq，让 client 在推送帧到达前就结算自己的 `title` 投影格；规范化后为空的标题返回 `title-invalid`。`session.rename` 的可选标记 `preserveForkNumber` 为自动生成的分支编号预留空间。编号本身超限时返回 `title-invalid`。重命名会等待会话的写入检查点。检查点失败时，内存保留已接受的标题，调用方会收到保存未确认的提示。

`session.fork` 将可选事件锚点映射到该锚点处或其后的首个 `turn/end`，使消息操作可包含该消息所在的完整轮次。锚点省略或超过末尾时，选择最后一个已完成轮次；若锚点已在日志中，而其所在轮次仍开放，则返回 `fork-unavailable`，不会向较早位置裁剪。发布后的子会话会先继承源会话的种子历史、cwd、日志中最新的 `ModelSelection` 及谱系，再加入源 Workspace。在协作授权下，Host 会在返回前刷盘子会话持久化以保证随后的读取可见已持久化行，并在挂载 `ctx.sessionProjections` 时随响应携带子会话的列表级 `projections` 块，使客户端无需竞态等待 mux 帧即可识别 `sideConversation` 等子会话投影。如果附加到 Workspace 失败，`workspace-attach-failed` 会携带已发布的子会话 id，供客户端对账。[SessionStore fork 决策](../../../.agents/notes/implemented/feature/2026-06-30-session-store-fork-api.zh.md)记录了为何锚点要映射到该 `turn/end`。

独立救援配置启用默认关闭的 `durablePromptIds`。普通 `session.prompt` 携带有效 `requestId` 时，Host 在授权后按会话、参与者和请求编号查验持久回执。重试时客户端必须保留编号、投递模式、时区和有序内容。若响应丢失后无法取得原编号，须先核对会话历史与任务结果再决定是否重新提交。主动续问使用新编号。回执仅确认输入已持久接收，执行结果另查会话历史。省略编号的旧请求沿用原有语义。

Host 用 `promptReceiptLookupTimeoutMs`（默认 30,000 毫秒）限制 `session.promptStatus` 对归档回执的扫描时间。存储未在该时限内返回时，响应为 `prompt-durability-unavailable`。只有扫描到归档输入历史末尾时才返回 `unknown`。

在 `session.promptStatus` 中传入 `watch` 可凭原参与人的回执观察已确认的活动跨对话任务。宿主在返回状态和游标前再次核验读取权限和提交者身份。只有指定的项目账号能看到待处理的私有审批。观察任务不读取归档历史、不重复刷盘、不启动智能体。只有实际消费该任务的轮次才能将它标记为完成。内存中没有对应回执时返回 `unknown`，先前已持久化的受理记录不受影响。任务自入队起跟踪，回执确认前发生的取消仍会生效。重试同一回执不会重新创建已回收的状态。

`question/requested` 帧中的 `approval` 意图携带可选操作的原始标签，还可以附带多语言文案。文案映射包含英文作为回退。无论显示哪种语言，应答都返回原始选项标签。阻塞式选择也可提供 `displayQuestion`，同样以英文回退。选项可通过 `displayDescription` 单独提供多语言说明。

会话模型选择属于会话领域约定。`session.models` 将当前 `ModelSelection` 与按提供方分组的建议性模型、精确模型的推理元数据和逐提供方查询失败记录分开返回。该选择可能不在这些分组中，也绝不会作为合成行注入；客户端可以提示用户作出另一项选择，而无需把目录变成路由白名单。`session.selectModel` 校验由适配器持有的可选推理强度，并指定下次组装提示词时使用的完整选择。目录成员关系不构成校验：适配器可以解析未列出的模型，而不可用的提供方或不受支持的推理强度会返回 `model-unavailable`。`session.models` 还会报告 `routable`，即当前是否有适配器为所选提供方提供服务。该值刻意不从分组推导，因为适配器可以服务未公布的模型。`session.prompt` 会依据同一事实，在开启轮次之前以 `model-unavailable` 拒绝；客户端禁用 composer 只是提示性设计，这个方法始终可被调用。模型选择投影的 `lastUsed` 保留实际推理档位。`next` 优先采用待生效选择，否则省略适配器补出的默认档位。

宿主目录 `llm.models` 根据调用方可见的分组返回 `routableProviders`。仅当默认提供方及对应模型均可见时，结果才包含 `default`。会话当前选择仍单独返回。

`session.prompt` 和 `subagent.prompt` 接受可选的请求本地 `clientTimeZone` 元数据。若提供该值，Host 会在进入 Agent 前校验 `UTC` 或 IANA Area/Location 并将其规范化；无效输入以 `invalid-time-zone` 拒绝，规范值则与 `rpcId` 一起记录在这条确切的 `user-rpc` 消息上。该值不属于 Session、连接、create、resume 或 fork 状态；非浏览器调用方可以省略它。可继续 subagent prompt 使用与普通 prompt 相同的上传形态图片部分；gateway 会通过 `ctx.attachments` 在 continuation inbox 接受前完成整批准入，continuation manager 再检查子级已解析模型的输入模态。在输入进入收件箱前，`session.prompt` 等待本会话待确认的写入与预设切换结束，并重新检查归档状态。

提示准入仅在内容包含图片时读取 `ctx.attachments`，仅在内容包含文档时读取 `ctx.userDocs`。因此，纯文本提示在未挂载这两种存储的组合中仍然有效，纯文档提示也不依赖图片存储。

网关通过持久化的 `agent/inbox/spliced` 事件重建 `next-turn` 和 `next-step` 两个待处理列表，无需激活 Agent。每次变更后，临时 `session/queue` 帧都会携带完整的收件箱快照。重连时，网关为每个有待处理消息的已挂载 Agent 发送快照。只有 Agent 认领用户输入并允许它进入当前步骤后，模型才能看到该输入。在 `next-step` 内，用户来源的消息携带 `steering` placement，而注入上下文（审批通知、任务完成、附加快照）携带 `context`，领取前不对外呈现。面向单条消息的 `agent/inbox/inserted`、`claimed` 与 `discarded` 通知仍供生命周期观察方使用，但不用于构建队列视图。`session.updateQueue` 通过 `MessageId` 寻址单个项；编辑和移除经已挂载 Agent 的 `Inbox.splice()` 修改队列。认领操作的纯删除 splice 会在 pre-step 准入前赢得竞态，因此之后的操作返回 `queue-item-not-found`。`session.cancel` 仅中止活动轮次并保留待处理 inbox 工作；取消达到完全停稳且结束中的轮次完成 flush 后，AgentLoop 按 FIFO 顺序认领下一条可唤醒消息，浏览器绝不重发或提升它。编辑或移除重建后的队列项可能需要恢复冷会话。客户端不会根据轮次或状态事件推断某项已退出队列。带文档的排队消息在来源中保留文档关联，因此宿主拒绝仅替换正文的编辑。

客户端离线期间，Host 仍为每个活跃的 Session 在内存中累积当前助手尝试。通过授权检查的 mux 基线携带已收到的前缀和持久游标。回复仍在进行时，如果最新提交是生命周期回放之外的保留标题事件，Host 会紧随基线回放该游标上的标题。基线和事件通过相同的 Session 读取检查。订阅接收晚于自身基线的助手流更新。Session 销毁后释放内存中的尝试。

后台任务共用经过授权的 mux。组合中有 `ctx.jobs` 时，网关在每次注册、进度变化、进入 stopping、结算或移除后发布完整的 `session/jobs` 名册，并保留生命周期发布顺序。输出追加不刷新该名册；展开的查看器通过 `jobs.output` 读取字节。只有 Session 已有可见任务时才发送订阅基线；缺少基线表示空集，之后清空集合的移除会发送 `[]`。有主变更与基线按 Session id 读取，不恢复冷 Session。无主变更会发送给 mux 已订阅的每个可读 Session，包括没有活动 Agent 的 Session。线路视图携带展示、状态、时间与输出坐标，所有权、执行作用域及生产者输出上限保留在内部。没有注册表的组合不发送任务帧，一元方法返回 `internal`。`jobs.output({ sessionId?, jobId, from? })` 使用非消费的 `readAt`，返回新鲜视图、保留块、`next` 及丢失信息。带会话作用域的读取要求该 Session 的 `read` 授权，可见其自有与无主任务；未指定会话的读取使用 `captureCollaboration('read')`，仅可见无主任务。未知或越权 id 返回 `job-not-found`。`jobs.kill({ sessionId, jobId })` 要求 Session 的 `write` 授权，转发 `cancelled by the user`，并返回受理结果（`requested` 或 `already-finished`）；名册帧携带最终状态变化。

Workspace 列表与 Session 列表是相互独立的重连基线。`workspace.create({ path })` 会接纳已有的规范目录，并允许由 basename 派生的标题重复。`workspace.insertBefore({ workspaceId, beforeWorkspaceId? })` 提交一次注册表顺序移动并应答完整顺序；单纯重排序会通过 `host/workspace-order-changed` 推送同一份完整顺序，而未知来源或锚点返回 `workspace-not-found`。`workspace.delete` 只移除 Workspace 注册记录，`session.create` 接受可选的预分配 Session id，`host/workspace-changed`、`host/workspace-removed` 与 `host/session-added` 则以任意到达顺序携带已提交的增量。已命名的 id 会按记录的组合收养活动 Session 或恢复持久化 Session，不匹配时以 `agent-preset-conflict`、`session-conflict` 或 `ssh-target-conflict` 拒绝。携带 `reuseWorkspaceBlank` 时，同一命名 id 改为复用候选：仅当其为空白会话、属于请求 Workspace 的非归档成员且可写时，候选运行请求的 `agentPreset` 或配置的默认预设，而非其记录的组合——空白会话没有可重放的轮次，因此此前被删除的预设不会阻塞新建会话——组合变更只在 setup 成功后提交 `agent-preset/selected`。在检查与恢复之间已填入内容或丢失写者的候选保持不变，请求改为创建并挂载全新 Session；草稿保留其记录的预设，仅在该预设未声明时降级为默认。create 响应报告 Session 实际运行的预设。`workspace.archiveSession` 向注册表级全局归档集合添加一个会话，并应答完整的更新后集合；`workspace.list` 携带该集合作为重连基线，`host/archived-sessions-changed` 在每次持久变更后推送完整快照。归档只把会话从各分组视图中隐藏，不触碰其日志和 workspace 记账；既非活动会话也未持久化的会话以 `session-not-found` 失败。`workspace.unarchiveSession` 是幂等的逆操作：它把会话移出集合、恢复其记录的 Workspace 位置，不在集合中的 id 以当前快照应答而非报错。删除注册记录会保留目录和会话日志；相关 Session 仍留在 `session.list` 中，并进入 Ungrouped。`SessionSummary.blank` 与 `host/session-added` 帧携带会话是否有可见对话内容：客户端隐藏空白会话并按 workspace 复用它们，收到可见消息事件后才转为非 blank，`session.list` 仍是重连权威。已附加摘要折叠实时日志。冷摘要信任缓存的 `blank: false`。提示为空白或缺失时，普通会话保持可见，除非 Host 在 `coldBlankProbeMaxBytes` 限额内确认日志为空。默认限额为 1 KiB。浏览器草稿需要有可见内容的证据。后端没有内容元数据时，Host 也会核实超过普通限额的草稿。每次列出会话时，大型或大小未知的草稿按顺序逐份读取，仍受存储提供方的读取上限约束。无法核实的草稿保持隐藏。限额为零时禁用全部探查。异步冷读取结束后，期间已附加的 Session 会改用实时日志生成摘要。`updatedAt` 依次采用实时日志、已核实的存储日志或 projection cache，缺失时回退到 `createdAt`；拾起边界及其他写入都不会提升 Session 排序。

归档响应在异步 Collaboration ACL 过滤前，一并捕获 id 集合及其 `archiveRevision`。`session.prompt` 和 `session.updateQueue` 的 edit/steer 操作以 `session-archived` 拒绝已归档的目标；执行器在内容转换或执行身份标记完成后的最后一个同步准入点再次检查，因此请求处理期间提交的归档会阻止输入插入。队列移除与取消仍然可用。未组合 `workspaceRegistry` 的运行时没有归档集合。[池化会话归档一致性决策](../../../.agents/notes/implemented/bug-fix/2026-10-04-pooled-session-archive-consistency.zh.md) 记录了客户端投影与执行器的设计理由。

同一 ApiProxy 可复用存储提供方的目录读取器。每次读取仍检查当前存储。读取器忙时，并发请求独立读取。Host 仍在返回结果前核验可见性。

Host 本地的 `openPersonalSessionCatalog()` 返回与 `session.list` 完全同序的行，包括活动与持久化 Session 时间相同的情况。首次全量读取后，每次发布都会核对持久化目录的有序版本、活动 Session 的实例及事件序号、已存检查点的身份，即使没有指定变化 ID 也会核对。发生变化或新近可见的行复用列表的草稿、元数据及投影规则。读取器为当前目录保留标量元数据。发布未收到确认时须重新全量读取。装有协作服务的组合每次发布都以捕获的参与者身份重新核验全部可见行。只提供头信息的持久化实现也使用全量读取。

`session.search` 是以 `session.list` 所列会话为范围的有界内容搜索投影。网关向可选的 `ctx.sessionQuery` 服务请求全局排序后的当前内容视图中的用户和助手消息匹配项。对于托管调用者，Host 在发布列表摘要或检索结果前复核当前访问权限。检索会按顺序用后续命中补足撤权留下的空位，仅在另有可读命中时设置 `hasMore`。提供方分页初始请求 20 个命中；如果第一页请求因这一上限被拒绝，网关会依次探测 10、5、2、1，并在续传和陈旧世代重启中沿用探测所得的页面大小。返回的 snippet 最多包含 240 个 Unicode 码点，响应 schema 则会在每个客户端边界独立强制执行该上限。将授权集合保留在宿主内存中，可在不削弱可见性或排序的前提下避开有效大型语料库的 SQLite 变量上限。指定 `archived` 时，在可见会话中先按归档状态筛选，再应用结果上限。

托管检索失败时向调用者返回通用错误。提供方的诊断保留在 Host 日志中。

陈旧的续传会丢弃该提供方尝试中的所有部分结果、去重条目和游标，然后依据最初从列表推导的可见性快照从第一页重新开始，但不会丢弃探测所得的提供方页面大小。上限探测与陈旧重试共用最多 100 次提供方调用的限制（因此最多检查 2,000 个命中）；如果某页命中数超过其请求的上限、续传游标重复，或用尽该调用预算后结果流仍未耗尽，都会直接返回 `internal` 业务错误，不返回部分结果。载体请求信号可取消持久化列表枚举、冷会话摘要收集和每一次搜索调用；即使同时收到上限拒绝或陈旧拒绝，也以取消为准。部署若未挂载该服务，或索引／查询故障无法恢复，也会返回 `internal` 业务错误，以便客户端保留仅基于元数据的匹配项。

目录选择委托给组合的 `ctx.directoryPicker` 后端（[目录选择 seam](../directory-picker/README.zh.md)）；调用组合能力 kind 之外的方法会以 `directory-picker-unavailable` 失败（客户端不需要广播——组合的选择器包自己的 client half 渲染匹配的交互）。在 `native` 下，`host.pickDirectory` 打开一个原生选择器并返回选中路径（取消为 `null`）；该方法需等待用户完成操作，不使用默认的 30 秒一元调用超时，而调用方与连接的中止仍会传播至原生进程。在 `browse` 下，`host.listDirectory` 返回一个按名称排序的目录层级，携带面包屑祖先链、`home` 锚点与宿主判定的 `hidden` 标志。省略路径时，项目请求列出配置的项目根目录，其他请求采用浏览后端的默认值（账户主目录或授权目录列表）。`host.createDirectory` 创建一个经校验的子段。后端的类型化失败 1:1 映射为 `directory-unreadable`／`directory-exists`／`directory-create-failed` 错误码。浏览器载体的前缀级信任栅栏（dsh-client-connection）像覆盖其他所有 `/api` 请求一样覆盖上述全部方法。客户端可按目录列表的可选 `readOnly` 标记禁用新建文件夹。宿主仍逐次检查创建请求。

本地工作区文档在系统应用中打开时，Host 交付核验后的私有副本，保留文件名和系统下载来源保护。交接根目录必须是实际目录。Host 会拒绝符号链接和 Windows 目录联接。POSIX 上的目录必须属于当前用户，并且不允许其他用户访问。对副本的编辑和相对链接均使用其私有目录。需要编辑原件或使用相邻文件时，在文件管理器中定位原件。Host 通过 `desktopCopyMaxFiles`（默认 64）和 `desktopCopyMaxBytes`（默认 512 MiB）限制同时保留的副本。每份副本在完成交接后的 `desktopCopyMinRetentionMs` 内受保护，默认 60,000 毫秒。接纳新副本前会核算现有副本的实际大小，优先回收保护期已过且未修改的最早副本。若已编辑、被占用或尚在保护期的副本导致容量不足，可定位原件或稍后重试。Host 关闭时取消并等候原生打开请求结束，仅清理交接目录中独存且未修改的副本。即使应用报告启动失败，也会保留已编辑或改名的副本以及含其他文件的目录，这些文件仍计入限额。异常退出后，同一电脑、同一配置主目录下的下一次桌面打开会在系统临时目录中核对回执。已退出进程留下的近期副本和已修改副本仍计入限额，只有过期且未改动的副本才会回收。没有回执的旧目录保持原状。启动器接受请求后，`copyRecordWarning` 表示副本保留记录更新失败。

传给 `host.openPath` 或 `host.fileApplications` 的路径必须存在于默认或已登记的本地工作区内，物理路径必须与请求一致。组合中有文件系统提供者时，路径还须通过它的往返验证。普通文档可以使用默认应用或操作系统当前列出的关联应用打开。普通目录由文件管理器浏览。可运行文件、应用包及其他不支持的文件类型可以用 `action: 'reveal'` 显示位置。预设与设置文档由服务端解析并交给各自的打开器。对于 `.html`、`.htm`、`.xhtml` 与 `.svg`，macOS 和桌面 Linux 会优先使用能够确定的默认浏览器；无法确定时回退到上述应用交接。WSL 通过 `wslpath -w` 转换 Linux 路径，再将编码后的文件 URI 交给 Windows 资源管理器选择默认应用，浏览器可渲染的文档也遵循此规则。`host.describe.home` 是宿主账户的家目录。Web 客户端用它把 POSIX 家目录路径显示为 `~`；Windows 值仍会上报，但不会缩写。`host.describe.canOpenPath` 会宣告这次交接能否抵达用户可见的桌面：网关显式配置的 `nativeOpen` 优先，注入的 opener 按定义可用，否则平台检测接受 macOS、Windows、WSL 或带 display 的 Linux，并拒绝 headless／容器 Linux。`host.describe.fileManager` 报告服务端桌面支持的显示操作，未知时缺省。浏览器载体对其施加与 `host.pickDirectory` 相同的回环、同源限制；客户端会组合这两个事实后再呈现原生操作。

preset 名单、按会话选择与创作接口由 [`dsh-agent-preset-registry`](../../preset/agent-preset-registry/README.zh.md) 生成的 `agentPresets` Remote 面承载：`agentPresets/list` 报告每个 preset 的 `trust`、默认值标记与 `broken` 原因；`agentPresets/select` 在会话没有可见对话内容时重组其 agent；`agentPresets/read`、`copy` 与 `deletePreset` 管理组装本身。项目协作向每位成员开放名单、把创作钉在 `canManage` 上、并直接拒绝 `agentPreset.openDocument`；`dsh-client-connection` 同样把创作 Remote 与 `openDocument` 固定在环回地址——组装指明了一个会话所运行的插件，因此读取它是侦察，而 copy/delete/openDocument 管理名单并驱动宿主桌面。`list` 与 `select` 保持为普通方法：名单只携带 id 与信任级别，每个 preset 选择器都需要它；而选择一个 preset 并不比 `session.create` 自带的 `agentPreset` 多给任何能力，何况默认 preset 本就带着 bash。

`agentPreset.openDocument` 是该领域仅存的一元 RPC。它把一个本地创作 preset 的**目录**交给平台打开器——请求只携带 id、绝不携带路径，因此没有任何浏览器载荷能选中任意文件系统目标；部署没有原生打开器时回答 `{ opened: false, path }` 供界面以文本展示，随附 preset 以 `agent-preset-read-only` 拒绝，而网关的 `nativeOpen` 配置可在平台探测（`canOpenNativePath`）失真处钉死该能力。

`command.*` 与 `skill.*` 领域通过 `sessionId` 寻址 Session。命令操作沿用 `session.*` 的路径恢复冷会话。技能读取先核验访问权限，再解析已挂载 Session 的当前工作目录与 preset 作用域，不激活 Agent。可选的 `workingDirectory` 服务提供目录；未挂载它的组合使用会话头的项目根目录。存活 preset 内的技能注册表优先于 Host 注册表；冷读取持有已记录 preset 的常驻作用域，直到提供方完成读取。Preset 不可用时使用全局作用域。

`skill.list` 返回每个允许用户调用的技能及其 `modelInvocable` 标志，包括仅限用户的条目。`skill.get` 按名称读取当前 Markdown 说明，不返回提供方路径或元数据。缺失或隐藏的名称不返回预览；加载前与取得定义后都会检查可见性。两种读取都把取消传给提供方。预览不会展开参数、执行内嵌命令、调用技能或改变 Session 历史。调用仍使用普通 `session.prompt` 文本：`dsh-tool-skill` 识别以空白为界的 `/name` token，并在模型步骤前注入 `<skill_content>`，Web、TUI 与 ACP 的行为一致。

`command.execute` 在宿主侧运行一条斜杠命令行，语义为纯准入：响应报告该行是否解析到处理器，并在解析到时回带铸造的生命周期 `commandId`（将本次确认与流节点关联）；结局经由持久落账并在 mux 流广播的 `command/run`/`command/done` 生命周期事件对承载。命令处理器运行超过 30 秒的传输健康时限仍属正常，因此 `command.execute` 仅携带调用方／连接取消信号；该信号可取消正在运行的处理器。`commands/change` 搭乘转发事件帧作为注册表级目录失效信号：客户端重新拉取 `command.list` 而不是做差分。转发的 `agent-preset/selected` 是它按会话粒度的对应物，由落账的选择提交点发出：重组空会话的 agent 只是重新挂接其 scope，不产生任何注册，因此该会话组成所决定的两份目录（`command.list`、`skill.list`）都会失效，却没有任何注册表变化来宣告它。

用途受限的 `plugin-admin` 请求在 Plugin Manager 重新核验权限后，可描述或原子修改 Profile 设置。管理员写入必须携带 `expectedRevision`；账户归属的命名空间保持只读。此路径不向普通项目成员授予部署配置权，也不开放 `settings.openDocument` 或整节替换。

`settings.*`、`credentials.*` 与 `llm.*` 领域是配置页协议。settings 领域服务于每一个已注册 namespace：在本仓库之外分发的插件只要注册自己的分节即可变得可从浏览器配置，无需改动这里；本代理也不再自设边界——没有任何注册应答的名字会折叠为 seam 自己的 `settings-rejected`。由哪个界面渲染某个 namespace 是浏览器的决定（插件配置页按 namespace 为其卡片编键），从不由本代理决定。`settings.describe` 为每个 namespace 提供其序列化 schemastery schema、脱敏后的分层值（resolved/`base`/`user`——字段出现在 `user` 中即标记其被用户覆盖）、`secrets` 槽位列表、该分节的 `revision`，以及布尔型 `hasDocument` 能力标志。浏览器不会收到 Host 路径：无路径参数的 `settings.openDocument` 会请求提供方准备文档，再把由 Host 解析出的结果交给原生打开器，因此任何浏览器载荷都无法选择任意文件系统目标。`settings.update`/`settings.replace` 写入用户层；`settings.mutate` 则在已存分节上施加路径 op（`set`/`unset`），这是持有脱敏视图的客户端的删除路径——据此重建分节再整体替换，会删掉协议从未回传过的那些机密。任何写入都可携带 `expectedRevision`；陈旧的期望值会以 `settings-conflict` 连同两个 revision 作答，而不是覆盖先落地的那个写方，其余每种 seam 拒绝则折叠为 `settings-rejected`。secret 角色的值绝不在任何一层搭乘任何响应；secret 只沿一个方向跨越协议——在 `update`/`mutate` 载荷或 `credentials.set` 之内。`credentials.describe` 返回不含值的视图（`configured`/`source`/`writable`），`credentials.set`/`credentials.unset` 则把被遮蔽引用的拒绝映射为 `credential-rejected`。`llm.providers` 把可配置提供方目录与存活路由合并（休眠条目携带 `active: false`；未声明的存活路由追加在后，不带 settings 地址），`llm.models` 则是与会话无关的目录。`llm.discoverModels` 询问页面尚在起草的提供方端点：`settingsNs` 选出懂得读取该列表的适配器家族，端点、协议与密钥则来自表单而非存储。它什么都不写——回复是候选，只有随后的 `settings.mutate` 才决定路由服务什么——因此其 `apiKey` 是 secret 可以搭乘的第三个载荷（另两个是 `settings.update`/`mutate` 与 `credentials.set`），且绝不被存储或回显。host 从不存储或回传它；与另两者一样，它确实会搭乘客户端的出站信封，`subscribeEnvelopes()` 的观察者能看到——为该 tap 做脱敏是整个配置面的改动，而非本方法一家的事。每一种拒绝（无人服务的 namespace、没有可读列表的协议、不可达端点、被拒凭据）都折叠为 `model-discovery-failed`，消息携带适配器诊断，details 标明请求的端点。Host 会在两者中遮盖本次提交的密钥。失效通知让每个面无需轮询即保持收敛。`settings/document-updated` 与 `credentials/reference-updated` 搭乘原样转发事件帧（见下），因此解析值未变的原始设置变更同样能到达客户端，凭据失效通知也仍然只带引用名、绝不带值。`llm/adapters-updated` 与 `settings/document-updated` 一并原样转发；具体模型消费方直接订阅这两个 owner 事件，因为拓扑提交和设置文档都能独立改变其目录。浏览器载体把整个配置面（含读取与原生操作：`settings.describe`/`openDocument`/`update`/`replace`/`mutate` 与 `credentials.describe`/`set`/`unset`）限制为仅接受来自回环地址的同源请求——即 `host.pickDirectory` 所在的特权集合。未装 settings 或凭据提供方的组合会以指名缺失插件、包含解决建议的 `internal` 错误应答这些领域。

`settings.describe` 在只读应答中标记 `writableReason`（`project` 或 `provider`），让浏览器说明限制来自共享项目运行时还是设置提供方。

<a id="carrier-layer-client--root"></a>
## 载体层（`/client` + 根路径）

受保护的 `callUnary` 准备元数据仅接收续等凭据和保留的 RPC ID，不能覆盖操作、路由、媒体类型或身份头。普通载体不重试 HTTP 失败；只有受管准备客户端在核验操作尚未执行的启动响应后负责续等。

`AbstractApiClient` 持有全部协议不变量：签发 rpcId、包装／解包信封、Zod 解析、SSE 帧解码、一元请求超时，以及按微任务批处理的信封观测（`subscribeEnvelopes`）；平台子类只提供 `doFetch` 传输环节。截止时间句柄只在宿主定时器提供 `unref` 时调用它，因此共享客户端同时支持浏览器数字句柄和 Node 超时对象。成功的一元 JSON 响应会在 schema 解析前通过可配置的 16 MiB 字节预算（最高 256 MiB）读取，超限 body 由 `ApiResponseTooLargeError` 标识。相同的有界 reader 也会导出给直接浏览器消费方读取文本响应。SSE reader 会拒绝未终止的分片，并在保留帧超过 8 MiB 时取消；分片 frame 文本每个 frame 只合并一次。每个 `events.mux` 或 `events.host` 队列最多缓存 1,024 帧，序列化信封总量不超过 8 MiB。任一上限被突破时，队列会丢弃积压帧，发送一条 `internal` 流错误后结束。`InProcessApiClient` 以 `toFetchHandler(api)` 为基础，仍是同构接点：它运行完整的协议序列化与校验路径而不经过网络，供需要该路径的调用方和载体测试使用。产品的 `dsh --profile headless` 是直连 core 的入口，不挂载本包。

Host 对每个排队事件只序列化一次，容量统计和发送共用同一份内容。队列外的普通请求按当前载荷序列化。Fetch 客户端只接收方法名与载荷类型一致的流式帧。发生取消或超限时，调用方无须等待传输层确认清理。显式请求选项会覆盖已有 Request 的对应字段。

工作区置顶顺序经过可见性筛选后，仅在顺序仍为最新时发布。历史来源序号必须是非负整数。导出以 `file` 作为无名附件的显示名称，并要求活动日志取得持久化确认。提示接收记录的私有检查点按不可变批次保存，旧版检查点从 Session 日志重建。

直接的 `SessionsApi` / `SubagentsApi` 与 `IApiClient` 历史结果仍是展开后的 `{ events, hasMore, projections? }`，外加可选的 `omittedSpans`。`detail: 'conversation'` 在分页之后省略已完成追加来源 `assistant/message` 之下的历史 `assistant/chunk` 游程，并报告这些闭区间 seq 范围；缺失的 `detail` 与 `'full'` 保留全部事件。成功的 Fetch `session.history` 与 `subagent.history` 响应使用物理 `records`（含无损打包的剩余 chunk 行），并往返 `omittedSpans`；客户端先校验并展开，再暴露逻辑结果。大小目标按完整未压缩 `server-response` JSON 的 UTF-8 字节计量，且只在完整的追加来源消息组处截断；后缀裁切会把 `omittedSpans` 限制到返回后缀内的 seq。响应保留能装入预算的最长连续完整消息组后缀。一个不可分割的消息组可以超过该目标。畸形打包记录会在运行时状态变更前失败；未知的普通或扩展 chunk 事件仍按普通事件处理。持久化、会话格式与 Conversation 组装不变。[`historyPageTargetBytes`](../../client/connection/README.zh.md) 持有部署目标；[无损历史线分页决策](../../../.agents/notes/implemented/architecture/2026-08-14-lossless-history-wire-pagination.zh.md) 与 [两档会话历史传输](../../../.agents/notes/implemented/architecture/2026-08-18-conversation-history-tier.zh.md) 记录原委。

`inbox` 投影从 Session 自有的持久化 splice 重建待处理输入，不恢复 Agent。历史读取仍由 Gateway 授权控制；冷队列修改继续要求 live Agent。

项目 RPC 准入、工作区读取、会话列表和本地打开能力提示遵循[应用授权要求](../../context/collaboration/README.zh.md#application-authorization)。

如果项目答复已预留会话的下一序号，提示提交会等待该写入获确认，再次检查目标后才将新输入排队。

<a id="model-experience"></a>
## 模型体验

没有直接影响；线上契约与 fetch 载体只搬运已组装的消息，不注册任何模型可见内容。

#### KV Cache 影响

无；本包从不组装或发送提供方请求。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- **转发的 Remote 事件寄居在这套 legacy 帧联合里**：`host/remote-event` 住在 `HostFrame` 中，是为了让投递路径复用现有宿主流、不必新开第三条下行通道，因此读起来像是本包拥有 Remote 事件契约。并非如此：名单归 `dsh-api-remotes`，消费端动词是 `ctx.remote.$on`。将来宿主流整体搬离本包时，该帧随之搬走，消费端契约不受影响（[原委](../../../.agents/notes/implemented/architecture/2026-08-10-remote-event-delivery.zh.md)）。
- **待处理交互状态位于宿主侧**。每个 Cordis 根独立传递交互模式。即使在嵌套异步调用中，另一个宿主的本地操作仍沿用该宿主自己的模式。POST `/api/respond` 返回 `RpcReceipt`。宿主分别维护问题和审批两张表，均按 RPC 标识查找。
- **预留 seam 不进入 `RpcMethodMap`**：`prompt.mode: 'inject'`、`job.list` 和描述字段 `hostInstanceId` 都是已记录的预留项；模型发现使用 `llm.models`。未知方法会在信封解析时直接失败，而不会返回「尚未实现」错误码。
- **没有协议版本字段**：客户端与宿主一同发布；只有出现独立发布的客户端后，`host.describe` 才会增加版本协商字段。
- **Linux 原生选择器依赖桌面工具**：在 `native` 能力下，Zenity 和 KDialog 均未安装时，`host.pickDirectory` 会给出包含解决建议的错误提示；组合层面的回退是 browse 后端（见 [native 后端 README](../directory-picker-native/README.zh.md)）。
- **冷列表中普通会话可能保持可见且排序偏旧**：projection cache miss 或陈旧的 `lastPromptAt` 会回退到 `createdAt`，除非符合资格的小工件提供精确折叠，因此最近工作过的大 Session 可能在下一个 checkpoint 前排得偏低。普通会话的空白日志大于 `coldBlankProbeMaxBytes` 或后端不提供 `locate()` 时，该会话保持可见。回退路径在 `readFrom()` 前检查大小。工件并发增长可能增加回退读取的成本，空白状态的安全方向保持一致。[有界空白验证决策](../../../.agents/notes/implemented/bug-fix/2026-08-13-bounded-cold-blank-verification.zh.md)规定了这个安全方向；权威且精确的最近时间索引仍属于[最后活动索引提案](../../../.agents/notes/proposed/architecture/2026-07-29-durable-last-activity-index.zh.md)的范围。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
