---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-connection

[English](README.md) | 中文

协议消费层：客户端插件的 apply 会挂载 `ctx.connection`（共享 API 客户端 + 当前页面的 loopback 状态 + 可观察且按 generation 生效的 `hostDescription` + 单消费方流循环启动器）；导出表层携带协议约定类型、`AbstractApiClient` 抽象，以及循环的 sink／配置类型。每次就绪握手成功后，先调用 `onBeforeConnected`，再发布 connected 状态和完整的 `host.describe` 值，随后调用 `onConnected`；缓存帧仍保留到该回调返回。消费者在描述订阅者恢复私有资源前撤回旧 generation 状态。在第一个回调中停止或替换 generation 会阻止其发布。generation 失效或显式 stop 会清空它，因此原生能力消费者不会保留已经断线的判断。浏览器载体以 HTTP POST 发送 unary／respond，并为 `events.mux` 与 `events.host` 各开一条只下行的 WebSocket；进程内载体满足同一双流抽象。Host half 持有唯一 `/api` route 及其 Fetch bridge；已注册的 Typert interceptor 会先认领自己的 Remote endpoint，未认领请求再回退 API Proxy。Loopback hostname 判定逻辑留在包内部：`/api` Host fence 与 WebSocket upgrade 会直接使用它，其他客户端插件则消费派生的 `ctx.connection.isLoopback` 状态。node 半侧的 `/api` 路由让特权方法集（`host.pickDirectory`、`host.openPath`，以及整个配置面——`settings.describe`/`openDocument`/`update`/`replace`/`mutate` 与 `credentials.describe`/`set`/`unset`；读取与原生操作也在内，因为 describe 会返回已暴露的配置、打开操作会作用于 Host 桌面，而探测任意引用会报出某条凭据来自何处——以及 agent（智能体） preset 的创作面——`agentPresets/read`、`agentPresets/copy`、`agentPresets/deletePreset` 与仅存的 `agentPreset.openDocument` RPC，以及 Remote 载体上的 `llm/discoverModels`（与其 dotted 同名方法并列）——因为组装指明了一个会话所运行的插件，读取它是侦察，而 copy/delete/openDocument 管理名单并驱动宿主桌面（创作只有复制一种写入，因此这些方法都不接收组装文本或路径）；`agentPresets/list` 与 `agentPresets/select` 不在其中——名单只携带 id 与信任级别，而选择一个 preset 并不比 `session.create` 自带的 `agentPreset` 多给任何能力，何况默认 preset 本就带着 bash）以空信任表过信任 fence，从而钉在回环——已声明的 `trustedHosts` 授权可达其余全部方法，而这些方法在真正的认证层出现之前仍只限回环本机。平台载体与 ConnectionController 循环属于包内部；apply 负责选择并驱动它们。下行边界见 [WebSocket 下行载体 Agent Note](../../../.agents/notes/implemented/architecture/2026-08-04-websocket-downlink-carrier.zh.md)。

`ConnectionHandle.forTarget(target)` 会为经过认证的 Gateway 运行时目标创建独立的浏览器 API 和流所有者。目标会作为 `dshTarget` 选择器附在 HTTP、WebSocket 和通用 RPC 请求上；调用方仍必须从账户目录取得目标，Gateway 会在签发 principal 前重新校验成员关系。

在独立救援页面中，Web 传输层仅为同源的 `session.prompt` 和 `session.promptStatus` 请求附加当前文档的 `x-dsh-rescue-receipts` 标记。两项调用仍须通过原有浏览器准入与会话授权。每次提交指令时，客户端都生成新的 `x-dsh-rescue-attempt`。只有请求原址或身份层绑定的默认个人目标直接返回 403，且 `x-dsh-rescue-not-dispatched` 与本次编号一致时，客户端才认定请求在分发前被拒绝。

目标句柄在流关闭后保留身份，后续所有者可以重新打开；较早所有者的清理器或身份回调不能停止替代它的新流。

客户端 handle 还暴露可观察的连接状态与立即 `reconnect()` 操作。WebSocket 下行心跳允许连续两次 Pong 丢失后再安排终止，在保持卡顿主机可恢复的同时容忍一次繁忙事件循环。

浏览器 Session 地址携带 runtime 身份，但不改变 Host ID。应用注册唯一地址解析器；`api` 路由已声明的 Session 字段，`wireApi` 仅供持有原始 ID 的 runtime 所有者使用。Remote 路由还接受生成的 Agent lookup 字段及应用声明的 JSON 路径；无关载荷字符串绝不改写。受管 Host 必须先声明 runtime 目标，缓冲帧才会对消费者可见。引导连接属于项目时，显式个人目标仍使用独立连接。

一个页面固定其已验证的 Gateway 账号。只有文档身份约束拥有连接时，才提供可选的 `onPrincipalChange` 清理回调；显式传输和 fixture carrier 不声明这一能力。fetch 包装仅覆盖同源 `/api` 和 `/account/api/` 请求，携带 `x-dsh-expected-principal-id`；socket 等待首次 HTTP 身份结果后携带 `dshPrincipal` 建连。Gateway 将其与已认证用户比较，并返回 `x-dsh-principal-id`。明确不一致、认证被撤销或引导运行时访问被拒绝时，旧请求先中止，Runtime 所有的 Session 与 slot 状态撤下，然后重载页面。临时连接失败导致身份缺失不会被当成另一个账号。不带预期身份字段的旧客户端继续遵守服务端授权。

已停用的页面等待浏览器返回 IndexedDB 删除结果后再重载，仍有连接阻塞删除时继续等待。浏览器报告终止性的存储错误时，页面记录错误后重载。页面只从重新验证的账号范围恢复本地缓存。

已认证的 Gateway HTML 提供带版本的账号 ID 与 Runtime 目标，在网络初始化之前固定页面。两条事件 socket 与 `host.describe` 可以并行建立，但描述校验与两条物理连接全部成功后，业务帧和连接基线才会可见。账号或描述中的 Runtime 不一致会撤下页面。存在但畸形的输入会使插件加载失败；输入缺省时保留先描述、后建连的握手。fixture 与显式载体忽略这份 HTTP 输入。未显式指定 runtime 的请求使用该固定目标，包括项目活动分页；其他标签页更改作用域 cookie 不会重定向它们。应用生成的私有预览及下载 URL 使用 `privateResourceUrl`，让浏览器原生导航携带同样的账号与 runtime 核验；公共链接保持不变。账号偏好请求明确要求 JSON。成功响应返回其他媒体类型时报告格式错误，保留账号作用域。

`ConnectionHandle.documentIdentity` 提供已校验的账号与初始 Runtime，用于划分浏览器状态的存储命名空间。独立页面、fixture 与显式载体不提供该值。派生目标 handle 共享原始页面的身份，该值不授予目标访问权限。

HTTP/1 或协议未知的页面跨各 Runtime 最多允许三条后台请求同时等待响应头，其中读取最多两条，包括被动桌面状态查询。会话激活和插件清单同步优先于排队中的导航读取和辅助目录。HTTP/2 和 HTTP/3 可并发执行这些操作。显式高优先级请求、主动刷新桌面状态、新建对话、发送、草稿操作、工作台搜索和翻页直接发出。取消排队中的操作会在到达 Gateway 前撤销请求。连接测量见[调度决策](../../../.agents/notes/implemented/architecture/2026-11-22-browser-advisory-read-scheduling.zh.md)。

fetch 包装把原生请求拒绝标识为 `ApiTransportError`，状态为 `0`、代码为 `request-unavailable`；它保留原因且不重试。这只标识未收到 HTTP 响应，不表示已诊断为断网或已知服务端结果。已取消的请求保留 signal 的原因；身份失败和响应解码缺陷不归类为网络失败。HTTP 与 RPC 失败语义见 [fetch 传输器](../../host/apiproxy/README.zh.md)。

## 概述

`ctx.connection` 提供浏览器到 Host 的 Remote 调用、原样 Fetch 响应、页面回环状态、Host 信息、恢复状态和手动重连。唯一的数据源就绪后才发布当前连接代次。结束、失败、撤回或停止时先清空代次，再由 `ConnectionController` 判断是否重试。启动参数有误可在同一句柄上修正。每个运行中的循环仅允许一个消费者。

受管标签页在连接前固定初始 `dshRuntime`，Host 必须确认该身份。明确的文档位置保持独立。参见[浏览器环境](../../../gateway/docs/node-agent/browser/README.zh.md)。

## 目录

- [Host 配置](#host-configuration)
- [/api 浏览器信任栅栏](#api-browser-trust-fence)
- [`/api` WebSocket 下行](#api-websocket-downlinks)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="host-configuration"></a>
## Host 配置

Host 配置项 `allowProjectLocalTailCache` 允许浏览器将最近的项目会话正文保存在 IndexedDB 中，最长保留 24 小时，默认值为 `false`。关闭后，浏览器将在下次通过身份验证访问该项目时删除其已保存的正文。

WebSocket 下行协商逐消息压缩，每条消息独立使用压缩上下文。`websocketCompression` 默认对至少 1,024 字节的消息使用 zlib 级别 3。设置为 `false` 可关闭协商，也可通过 `thresholdBytes` 和 `level` 调整阈值和级别。

Host 的 `rpcTimeoutMs` 配置浏览器有界 RPC 调用，默认值保留为 30000 毫秒，页面及其复用的 Runtime 连接沿用该值。自定义 API 载体保留自己的期限，由用户控制完成的调用和事件流维持原有生命周期。浏览器连接恢复仍通过 `recovery` 独立配置。 目标 handle 也向回执恢复提供配置的随机退避。

`historyPageTargetBytes` 接受正整数，并设置每个完整、未压缩的 history RPC `server-response` JSON 正文以 UTF-8 字节计的目标大小。默认值为 131072 字节。分页会保留完整的 append 来源消息组，因此一个不可分割的消息组可能超过该目标。Fetch 历史响应仍打包剩余的 `assistant/chunk` 游程，并往返 `detail: 'conversation'` 的可选 `omittedSpans`；下载档见 [两档会话历史传输决策](../../../.agents/notes/implemented/architecture/2026-08-18-conversation-history-tier.zh.md)。

`preparedHistoryMessages` 为准备操作返回的对话首屏设置可选的正整数上限，按追加来源的消息计数，也适用于新建对话随回执返回的首页。客户端请求的上限更小时，Host 采用较小值。普通历史读取和带游标的续页采用请求中的上限。

共享的一元载体默认通过 16 MiB 字节预算读取成功 JSON 响应；`AbstractApiClient` 与 `InProcessApiClient` 接受正数覆盖值，以便部署选择更小的上限。有界 reader 接受可选的 `AbortSignal`，调用方断开时会取消 response body。超限响应会在 envelope 解析前被拒绝。

通用 RPC 流在调用方中止时显式取消 response reader，包括正在等待下一帧的读取。结束时移除 abort 监听，并等待正文取消完成后再释放 reader；清理同时失败时保留原始读取错误或取消原因。独立的缓冲 RPC 通道使用配置的请求体上限。答复回执以及带 Session ID 的作业请求都发送至所属 Runtime。相对于文档的私有 URL 保留服务所在的挂载前缀。

浏览器 connection 还会按需提供 Gateway 的账户偏好和项目 Provider 设置 transport。账户偏好请求使用同源、revision 校验和不含敏感值的响应，覆盖语言、外观与六项字体字段、忙碌 Enter、会话展示、代码工作视图和链接打开偏好；项目模型请求覆盖项目 Provider 描述、加密凭据状态、端点发现和 mutation 应答，凭据值不会进入响应。不提供这些路由的 Host 会让 transport 保持缺失，调用方应显示明确的不可用状态，而不是回退到另一个账户的设置。

<a id="api-browser-trust-fence"></a>
## /api 浏览器信任栅栏

Host 应用根在内存中持有一个随机的浏览器直连启动令牌。同一根重载 Connection 后，原启动 URL 仍可使用，即使在重载前更换了 Cookie 签名密钥。新的 Host 根会签发新的启动 URL。Host 凭据提供方单独保管浏览器 Cookie 的签名密钥。更换该密钥后，原 Cookie 会在下次激活 Connection 时失效。

运行配置可通过 `connection/browser-cookie-scope` 返回稳定的版本标识。Connection 在 Cookie 签发和校验时使用它。标识改变后，旧 Cookie 无法通过后续 HTTP 请求和 WebSocket 握手，已建立的连接保持可用。未注册监听器的配置沿用原有 Cookie 签名。

node 半侧在桥接或 upgrade 前守卫 `/api` 下的每个入口（`src/api-request-trust.ts`）。每个请求——无论是否带浏览器标记——`Host` 都必须是回环地址权威、与监听器自身的 bind IP 字面量在任意端口上相等，或与某个 `trustedHosts` 条目匹配：带端口的 `host:port` 条目精确匹配，不带端口的条目匹配任意端口，两侧均按监听器自身的协议做 WHATWG 归一化后比较（DNS rebinding 防御）——不取转发头或 `Origin`。刻意不为无浏览器标记的 HTTP 请求开捷径：明文 HTTP 下浏览器的图片与导航读取既不带 `Origin` 也不带 Fetch-Metadata，因此无标记请求仍可能是被重绑页面发起的、响应可被读走的读取，而 Host 是重绑唯一伪造不了的请求头；WebSocket 浏览器握手会带 `Origin` 并通过同一道比较。非浏览器客户端经由回环地址、监听器的 bind IP 字面量或已声明的权威通过同一道栅栏。当标记存在时，如附带 HTTP(S) `Origin`，则它必须与 Host 权威一致，且 Host 按该 Origin 的协议解析，以支持经由 HTTP 上游的 HTTPS 代理；显式的 `sec-fetch-site: cross-site` 标记一律拒绝。不是纯的、规范形 `host[:port]` 权威的 `trustedHosts` 条目——即 WHATWG 解析读回后与原文不完全一致的——会让插件加载明确报错：否则解析会悄悄授权 `harness.internal/path` 这类笔误里的 hostname，或把悬空冒号、补零端口放大成任意端口授权。HTTP 失败在任何 RPC 分发之前以纯 403 应答，upgrade 失败在启动任何事件流前拒绝握手。非回环组合必须显式信任其服务权威：cordis.yml 中的 `trustedHosts` 与 CLI（命令行界面）的 `--trusted-host` flag 声明具名权威，监听器自身的 bind IP 则独立于该表单独放行。`allowsRemoteAuthorities` 报告 `trustedHosts` 是否放行非回环权威；接受 bind IP 不改变该表。通配的 `dsh web --host` 会在启动时因安全原因被拒绝。这道栅栏是可达性策略，而不是认证；认证运行在它之后。`connection.requestRejection` 随后先询问 `connection/authenticate` provider 监听器——第一个已定义的应答即生效：`'allow'` 无浏览器凭据即放行，`'deny'` 即使存在已签发的 Cookie 或存活启动令牌也拒绝，`undefined` 则先回退到以非 Cookie operator 凭据形式呈现的启动令牌本身——`Authorization: Bearer <token>` 或请求 URL 上的 `?token=`——再回退到 index 路由 `?token` 交换所签发的、按权威绑定的 Cookie。已呈现但错误的 operator 凭据在 Cookie 回退之前以 401 拒绝，而不是借其洗白。Operator 连接携带交互模式——`?interactions=` 或 `x-dsh-interactions` 负责声明，客户端的 `createOperatorTransport` 在每个 API、socket 与通用 RPC URL 上同时设置这两个参数，准入则把模式绑定到请求作用域：未声明的连接默认 `'none'`，收不到任何可回答、结算或转发的交互流量；声明 `'answer'` 则保留页面的完整参与能力。经 TLS 监听器签发的 Cookie 带 `Secure`，并把 `https:` 协议编入其名称与签名 audience，因此 HTTP Cookie 无法在同一权威上认证 TLS 监听器；只有挂载监听器自身的协议决定，而非 `publicUrl` 公告或转发头。同一顺序同时守护 `/api`、通用 RPC 通道、WebSocket upgrade，以及——经由 `connection.authorizeIndex`——在 `frontend-static` 提供之前的 index 本身。`connection.isTrustedRequest` 单独暴露这套 Host/Origin 浏览器信任栅栏（不执行认证），使自定义 Host 路由无需读取私有字段即可复用宿主的权威策略。provider 放行仍须通过这道栅栏。已注册的 `loopback` 子树与 endpoint 以自身声明的机器栅栏作为全部准入，从不询问 provider。决策记录：[api 浏览器信任边界 Agent Note](../../../.agents/notes/implemented/architecture/2026-07-28-api-browser-trust-boundary.zh.md) 与 [浏览器会话认证 Agent Note](../../../.agents/notes/implemented/architecture/2026-10-01-browser-auth-web-transport.zh.md)。

<a id="api-websocket-downlinks"></a>
## `/api` WebSocket 下行

Host 按 `websocketHeartbeatIntervalMs`（默认 30 秒）向每条打开的下行连接发送 WebSocket Ping 控制帧；浏览器在协议层回复 Pong。这些帧不会进入应用流，插件销毁时会停止定时器。

每条浏览器下行连接使用带 head index 的队列，并限制为最多 1,024 个 frame 和 8 MiB 编码数据。消费者停滞时会关闭该 socket，让 connection generation 重新连接，而不是保留无界突发数据。

`/api/events.mux` 与 `/api/events.host` 各接受一条 WebSocket upgrade，并只向浏览器发送对应的 `ServerRequest` 文本消息；客户端不会在这两条事件下行 socket 上发送业务数据。需要在 `/api/` 下进行低延迟双向文本通信的 Host 插件可通过 `ctx.connection.ws.handle(path, handler, options)` 注册精确 upgrade 路径，复用同一套 Host/Origin 信任栅栏、认证、`connection/request` waterfall、可选升级前 `authorize` 校验、`maxMessageBytes` 负载上限（默认 256 KiB，二进制帧以 `1003` 关闭）、仅在存在活跃连接时运行的共享协议 Ping/Pong 心跳，以及先中止并排空在途 `authorize` 再关闭通道的有序销毁。注册插件拥有升级路由和对应 socket，并在自身作用域中解析当前 Web 载体。任一事件下行 socket 结束都会使当前 connection generation 失败并重建两条流，连接就绪仍要求两条事件 socket 均已打开且 `host.describe` HTTP 调用成功。Host teardown 会终止活跃 socket、中止各自的 source，并等待清理完成后再返回。普通网络 GET 事件下行路径会返回 426，不保留 SSE（Server-Sent Events）回退；`toFetchHandler` 的 SSE 编解码只服务进程内同构载体。

客户端结束连接代次时，WebSocket 读取器丢弃已排队的帧并请求关闭 socket。浏览器完成旧 socket 的关闭流程期间，新连接即可建立。

已认证的浏览器重连时，Mux 打开且 `host.describe` 确认仍是原 Runtime 和所属电脑后，可以提前向对话提供 Mux 帧。消费者只接收现有视图能应用的帧。Host 元数据与其他帧在连接完整就绪后按原顺序交付，连接代次结束时取消其恢复读取。

取消连接代次会立即结束其中的读取。控制器请求两个迭代器收尾，并丢弃晚到的帧和错误，因此自定义传输的清理延迟不会拖住新代次。底层资源仍由自定义传输关闭。

`onFailure` 保留原始 `kind` 和 `error`，并为首次非预期终结附加可选 `diagnostic` 元数据：来源、固定原因分类、opening／connected 阶段、相对耗时，以及可取得的 WebSocket `closeCode`／`wasClean`。普通流 EOF 会报告不带 HTTP 状态的固定 transport error；正常 Client 取消不报告故障。重试 warning 只包含这份元数据，不包含 URL、query、关闭原因文本、错误文本、payload 或 Session ID。`clientGeneration` 仅统计当前 Controller 的连接尝试，不代表 Host 进程代次；关闭码本身不能定位 TLS、代理或服务端故障。首次故障归因的理由见[载体决策](../../../.agents/notes/implemented/architecture/2026-08-04-websocket-downlink-carrier.zh.md)。

`connection/request` 是 Host 侧包围每个已通过浏览器信任栅栏请求的 waterfall。它接收请求进入时的 Node header，以及取值为 `http` 或 `upgrade` 的 `kind`，并在 RPC 分发或事件流开启前完成。认证与请求上下文监听器必须将 header 视为不可变值，并调用 `next()` 让独立插件组合；不委托会阻止后续监听器与载体处理器运行。 upgrade 分发还提供由 socket 所有的 `signal`，在关闭或错误时中止；保留事件流权限的监听器必须使用该信号作为生命周期，而不能使用 waterfall 完成时间。

托管 Web 部署可将 `browserPerformanceSamplePercent` 设为 0 至 100 的整数。Host 在页面引导信息中传递采样比例。独立 Host 默认为零。采样阶段和保留策略见 [Gateway 性能诊断](../../../gateway/README.zh.md#performance-and-runtime-admission)。

Host 配置项 `serverTiming: true` 为 ApiProxy 回退 POST 响应添加固定名称的数值 `Server-Timing` 指标，默认为 `false`。`dsh_conn` 从 Runtime 请求通过信任检查后开始，覆盖请求上下文 waterfall、请求体接收及响应构造；`dsh_rpc` 覆盖一元负载校验、调用及 JSON 构造。waterfall 前的浏览器信任拒绝、Gateway 处理、网络传输、响应体消费、GET 流／下载和已注册 Remote 路由不在这些计时内。响应头不包含请求标识、路径或内容。Gateway 根据 `HGW_PERFORMANCE_ENABLED` 提供该选项；[计时决策](../../../.agents/notes/implemented/architecture/2026-10-26-runtime-unary-timing.zh.md)定义解读方式。

<a id="model-experience"></a>
## 模型体验

无。协议消费层只在浏览器与主机之间搬运已经组合好的消息；这里没有任何内容进入模型请求。

#### KV Cache 影响

无；该包既不组装也不发送提供方请求。

## 已知限制与暂缓事项

<a id="known-limitations-and-deferred-work"></a>

- **History 可用性由 Host 决定**：该 carrier 只传输有界的 `session.history` 响应；部署能否在不恢复 Agent 的情况下读取冷日志，属于 Host 持久化提供方的职责。
- **明文 HTTP 监听器会在传输中暴露载体 Cookie**：此类部署无法给浏览器 Cookie 标记 `Secure`，因此在网络上提供同一权威可能泄露会话 Cookie；在 Web 载体（[`dsh-host-webserver`](../../host/webserver/README.zh.md)）上配置 TLS 会给 Cookie 标记 `Secure` 并将其限定在 TLS 内。
- **`/api` 桥把每个请求体整体缓冲在内存里**：`maxRequestBodyBytes`（默认 288 MiB，按默认 200 MiB 图片总量上限经 base64 膨胀加信封余量得出）因此同时是单请求的驻留内存上界；要降低它而不缩小图片限额，需要流式请求体路径。
- 外层桥和内层 Fetch 解析器共用同一个 `maxRequestBodyBytes` 值，因此已准入的图片 envelope 不会再被较小的解析器默认值拒绝一次。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
