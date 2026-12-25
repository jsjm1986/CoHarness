---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-sdk-jsonrpc-server

[English](README.md) | 中文

`jsonrpc` 插件通过 stdio 提供以换行符分隔的 JSON-RPC，使进程外 SDK 客户端能够驱动 harness agent（智能体）。[`HarnessSdkJsonRpcServer`](src/server.ts) 负责协议方法和通知；传输与具名协议类型位于 [`dsh-sdk-protocol`](../protocol/README.zh.md)，与客户端 SDK 共享；[`jsonrpc-demo`](../../examples/jsonrpc-demo/README.zh.md) 提供外围的 `cordis.yml` 应用。

## 概述

`dsh-sdk-jsonrpc-server` 通过 stdio 服务 SDK 协议格式（wire format），使进程外客户端能够驱动 harness agent（智能体）：它为每个 `sessionId` 打开一个会话、把用户提示词排入队列，并把每个会话事件与 agent 状态转换流式发回客户端。把它作为 `jsonrpc` 插件挂载到 Loader 组合中；外围插件树提供其余一切——agent、模型适配器、持久化与工具。Stdout 只承载 JSON-RPC 帧，因此部署不得组合 stdout logger。它通过 dispose（资源释放）根运行时并以 0 退出应答 `shutdown`；EOF 与信号退出归 app bin 负责。

## 目录

- [组装](#wiring)
- [配置](#config)
- [stdout 即协议](#stdout-is-the-protocol)
- [关闭与退出语义](#shutdown-and-exit-semantics)
- [协议说明](#wire-notes)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="wiring"></a>
## 组装

`inject: ['agents']`。服务器按 `sessionId` 获取或创建一个 agent。只有服务对生命周期建立快照时记录的 `local` 标志为 true，服务器才会转发 subagent 完成事件；提供方名称、子级 id 和持久化谱系均不能证明本地性。已注册的适配器优先；尚无适配器负责的 `deepseek-official` 路由会挂载 `dsh-llm-deepseek`，任何其他尚无适配器负责的提供方都会导致初始化失败。其他能力由外围 `cordis.yml` 提供。

<a id="config"></a>
## 配置

`maxTokensAsSuccess` 默认为 `false`，且只影响 `subagent.finished` 上由部署映射的状态；根会话提示词没有提示词级状态。`JsonRpcConfig.input`、`output` 和 `exit` 是仅供运行时使用的传输钩子；生产环境使用进程 stdio 和 `process.exit`。JSON-RPC 传输默认限制输入行 1 MiB、待处理请求 1,000 个、并发入站处理器 100 个、排队输出 8 MiB。服务器另行限制存活 session 1,000 个、提示词内容 4 MiB 和 1,000 个内容块；所有上限都可配置为正整数，超限工作会被拒绝。

子会话初始化成功后，SDK 先收到 `subagent.started`，再按日志顺序收到本次初始化追加的事件，每个事件只发送一次。初始化失败时不发送子会话启动通知或私有事件。

<a id="stdout-is-the-protocol"></a>
## stdout 即协议

Stdout 只承载 JSON-RPC 帧。部署不得组合 stdout logger；诊断应写入 stderr。

<a id="shutdown-and-exit-semantics"></a>
## 关闭与退出语义

插件响应 `shutdown`，刷新响应并 dispose（资源释放）根上下文，使 SDK 持有的 agent、订阅和持久化达到完全停稳，然后以代码 0 退出。EOF 和信号退出由 app bin 处理，后者也会 dispose 根上下文。仅卸载此插件会停止服务，但不会退出进程。

关闭时会取消初始化发起的模型查询，并等待初始化结算。

<a id="wire-notes"></a>
## 协议说明

服务端在打开会话或路由原生命令前校验 `session/prompt` 和 `session/query` 的显式 `timeZone`。普通提示将规范化的 UTC 或 IANA 时区名写入 `source.clientTimeZone`。原生命令及未传时区的提示均不写入该字段。

存在 Loader 时，`initialize` 会先等待其加载完毕，然后最多等待 `startupWaitMs` 毫秒，供 MCP 管理器完成首次连接。服务器默认值为零，SDK profile 设为 5,000 毫秒。到期后继续初始化，尚未连上的服务器可在后续请求中提供工具。`initialize.serverInfo.name` 的协议稳定值为 `deepseek-harness-sdk-runtime`。可选的正整数 `initialize.maxTokens` 会成为每个 SDK 创建的 agent 及其进程内后代的请求输出上限；非法值会使初始化失败，省略时则不发送 SDK 上限，并应用所选适配器或提供方路由的默认值。`session/prompt` 将一条带标识的用户消息排入队列，并立即返回 `{ messageId }`。服务器将已提交的会话事件作为 `session.event` 流式发出，并将整个 agent 生命周期的每次状态转换作为 `session.status` 发出；它不会把某条助手消息或 `turn/end` 归属于该提示词。会话检查点策略决定这些事件何时落盘。同一会话上的独立请求可以继续排入更多工作。持久化根目录和 persona 由 `cordis.yml` 提供。

`session/query` 路由单个输入：先校验内容块再创建会话；若首个文本块以受支持的命令定义开头（按定义 id 匹配而非显示名），经 `dsh-commands` 原生执行，其余输入则按普通提示词入队。命令执行返回 `{ kind: 'command', execution }`，发出 `command/run`/`command/done` 会话事件，并在 `session.query.completed` 处结束该查询；提示词返回 `{ kind: 'prompt', messageId }`。未识别的斜杠文本按字面提示词保留；参数空白原样保留，包括 Unicode 分隔符；识别到命令后混入非图片内容会直接拒绝而不执行；原生受理遵循各定义的图片附件规则。首次查询可先打开 Agent 以读取其作用域内的命令目录。准入失败后，服务器等并发请求结算，再释放日志仍为空且允许空闲回收的 Agent 所占用的名额。

并发的原生命令各自保留调用归属和完成标识。后续输入归属于将其入队的命令。若 Agent 空闲时仍有未领取的输入，完成通知对仍在队列中的输入报告 `blocked`，对已撤回的输入报告 `aborted`。轮次领取这些输入后，命令观察该轮次的结果，并在 Agent 完成排队活动后报告完成。创建或恢复目标的命令还会观察该目标的自动轮次，包括目标终止所在轮次的最后回复。即使另一条提示词已经入队，完成通知也保留该命令自己的回复和结束原因。

两条 opt-in 的服务器到客户端流程桥接运行时的交互能力：`initialize.approvalRequests` 把 `approval/request` 调用转发给客户端，并在拒绝或传输丢失时按拒绝关闭审批；`capabilities.userQuestions` 仅为 SDK 直接创建的 agent 转发 `user-question/ask` 批次，提问方撤回时发出 `user-question.cancelled`。两者对组合中无关的 agent 均不生效。

`session/resume` 在初始化后接受持久化的 `{ sessionId, permissionMode? }`，待其 Agent 就绪后返回 `{}`。它通过 `agents.resume()` 加载历史、修复最后一个被中断的轮次，并保留存储的起始目录和当前有效目录，同时应用初始化时选定的模型路由。它不发送新输入。会话缺失、不可读、不兼容或被占用时，请求失败且不创建替代会话；已经持有或仍在打开的 id 视为被占用。对正在恢复的标识发送提示词时，会等待恢复完成；shutdown 会等待进行中的恢复并释放其 Agent。历史事件保留在日志中，不会作为新通知重新发送。

服务器在打开会话前校验传入的权限预设，并在智能体接收工作前应用它。省略 `permissionMode` 时保留已保存的选择。使用[智能体预设](../../bundle/sdk-preset/README.zh.md)时，服务器先挂载会话选定的工具和指令，再发布智能体。子智能体须通过其根会话恢复。

`session/wait` 观察已有 SDK 会话，直到受管理后代及其触发的根 Agent 后续轮次完成。它拒绝未知或已释放的根 Agent，不会创建会话，并在后代检查期间根 Agent 持续空闲后响应。收件箱消息处于停放状态的空闲子级继续驻留，但不延迟此响应；后续唤醒输入可使其继续运行。完成前发出的会话通知在 stdio 传输上先于响应到达。Agent 的运行时错误会保留在对应的确切会话中，直到后续提交的 `turn/end` 记录结果；否则等待请求会失败，即使错误发生在等待请求之前。终止事件已经记录的错误仍通过会话事件表达，后续成功的活动会清除较早的运行时错误。

<a id="model-experience"></a>
## 模型体验

### SDK 用户消息

#### 模型看到什么

对于每个已接受的 `session/prompt`，文本和持久内容引用会原样进入一条用户消息。附件存储会校验并提交整批内联 `SdkEncodedImageBlock`，首条提示词随后才开启会话。会话日志保留这些图片的内容寻址引用。系统提示词和工具 schema 由组合中的插件提供。

#### Token 影响

依数据而定的用户消息 token 会进入保留的会话历史，并在后续轮次中重复发送，直至另一个包将其压缩（compaction）。JSON-RPC 帧、会话通知与服务器内部记录不会增加模型上下文 token。

#### KV Cache 影响

仅追加；新可见内容位于可复用请求前缀之后，不会使现有 KV Cache 条目失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- **协议没有逐会话关闭或提示词取消方法**：已保留的 SDK 会话会一直存活到进程关闭。
- **没有逐提示词结果**：`MessageId` 只标识 inbox 准入；拥有自动化活动区间的客户端必须自行定义并观察该区间。
- **stdout 纯净性由部署保证**：外围配置仍可能加载 stdout logger 并破坏 JSON-RPC 通道；此插件不会检查或否决同级 logger。
- **自动挂载适配器仅支持 DeepSeek**：`initialize` 可以复用任何预先注册的模型适配器，但唯一的回退行为是挂载 `dsh-llm-deepseek`。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
