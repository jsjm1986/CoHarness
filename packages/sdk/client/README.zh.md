---
description: "English | 中文"
kind: "package-library"
---

# @deepseek-ai/dsh-sdk-client

[English](README.md) | 中文

以子进程方式驱动 DeepSeek Harness 运行时、走 stdio JSON-RPC 的 TypeScript 客户端 SDK——[Python SDK](../../../python/README.zh.md)（`deepseek-harness-sdk`）的设计孪生，共享同一个运行时对端、协议与分层：`DeepSeekHarness` 是高层自有运行 API，`HarnessClient` 是低层协议客户端。包（package）根枚举消费方接口：两层客户端、面向调用方的类型和 `JsonRpcResponseError`；源模块、规范化辅助函数与订阅投递机制不供消费方导入。纯库：不在任何 Cordis 上下文注册；它所 spawn 的运行时进程是一个完整 harness，其组成由自己的 `cordis.yml` 决定。

公开启动选项包括 `dshBin`、运行 profile（默认 `sdk`）、有序 `patches` 和 `dshHome`。省略 `dshBin` 时，客户端解析同版本的 `@deepseek-ai/dsh` 包；未构建的工作区使用其声明的源码启动器。[`dsh-subagent-dsh-sdk`](../../subagent/subagent-dsh-sdk/README.zh.md) 后端使用相同选项。Python 另外负责解析其平台可执行发行产物。

## 概述

`dsh-sdk-client` 让 TypeScript 程序通过 stdio JSON-RPC 启动并驱动完整的 DeepSeek Harness 运行时。使用 `DeepSeekHarness` 可打开会话、发送文本或图像提示词、收集事件与通知流，并在运行时进入 idle 后取得最后提交的助手响应；使用 `HarnessClient` 可直接发送协议请求和订阅通知。调用方可以提供 `dshBin`；否则客户端解析同版本的 `@deepseek-ai/dsh` 可执行文件。客户端跨多次运行持有子进程，公开类型化的传输与协议错误，并在 `close()` 或 `await using` 时回收进程。它适用于调用方能够选择运行时 profile 和启动设置的场景。

## 目录

- [DeepSeekHarness](#deepseekharness)
- [HarnessClient](#harnessclient)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="deepseekharness"></a>
## DeepSeekHarness

可调用 `session.run(input, { timeZone: "Asia/Singapore" })` 传入本次提示的用户时区。`harness.run` 也支持这一选项，`client.prompt` 则通过第三个参数传入。默认不发送时区，也不沿用上一次的值。

```ts
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client'

await using harness = new DeepSeekHarness({
  profile: 'sdk',
  dshHome: './.harness',
  provider: 'deepseek-official',
  model: 'deepseek-v4-flash',
  maxTokens: 49_152,
})
const result = await harness.run('say hi')
console.log(result.finalResponse)
```

子进程在首次使用时惰性启动，并在多次 `run()` 之间持续归实例所有；必须 `close()`（或 `await using`），子进程才总能被回收。`start()` 记忆化 `initialize` 握手（工作区 cwd——在通过协议传输之前解析为绝对路径——加 provider/model 路由和可选的正整数 `maxTokens` 输出上限）；握手失败会回收运行时并换入全新客户端，后续调用用新子进程重试（直到终结性的 `close()`）。该上限作用于根 agent（智能体）的每次请求，并由进程内后代继承；压缩（compaction）插件单独持有摘要上限。`session(id?)` 打开具名或全新的会话句柄。

`await harness.resumeSession(savedId)` 从配置的 `dshHome` 恢复持久化会话，并返回可调用 `run()` 的 `HarnessSession`。请保存原会话 id，并沿用其 home 和工作区。恢复会保留对话历史及其目录、修复最后一个被中断的轮次，且不发送新输入。会话缺失、不可读、不兼容或被占用时，请求失败且不创建替代会话。`session(id)` 仍是当前进程内会话的惰性句柄，不会请求持久化恢复。此 API 不恢复 shell、浏览器或其他外部进程。

要在恢复的工作运行前更改权限，传入 `await harness.resumeSession(savedId, { permissionMode: "read-only" })`。省略该选项可保留原权限预设。指定 `profile: "sdk-preset"` 可[按会话选择工具与指令](../../bundle/sdk-preset/README.zh.md)。

`run(input, { sessionId?, onNotification? })` 接受文本或 `SdkPromptContentBlock[]`，两者都经由 `session/query` 路由。首个内容块以已注册命令开头的文本会原生执行该命令，并在 `session.query.completed` 处返回其命令结果；其余输入拥有一个活动区间——将提示词排入队列，等待其 `MessageId` 出现在确认已入队的 `agent/inbox/spliced` 通知中，然后持续收集到整个 agent 下一次进入 `idle`。会话检查点策略决定已入队提示词何时落盘。两条路径都返回 `RunResult { sessionId, finalResponse, finishReason, events, notifications }`。`finalResponse` 是该区间内根会话最后提交的助手文本，并非因果上归属于该提示词的响应；steering（中途引导）、注入的上下文和其他排队工作都可能在 idle 前参与其中。`events` 包含根会话事件，`notifications` 还包含通过 `subagent.started` 发现的后代，均按协议传输顺序排列。缺少匹配的 `command/run`/`command/done` 生命周期的命令完成会引发 `SdkProtocolError`；路由、传输丢失、超时和协议违例都会导致拒绝，而不会退回提示词重试；模型结果仍可在事件流中观察，但不会归属于某一输入。如需字面斜杠文本，`HarnessClient.prompt()` 仍按普通提示词入队。

<a id="harnessclient"></a>
## HarnessClient

自有运行 API 之下的协议客户端：显式 `start()`/`initialize()`/`prompt()`/`request()`/`close()`，外加通知订阅。`prompt()` 在运行时接受排队消息后立即返回该消息的 ID，绝不等待 agent 活动。`onRequest(handler)` 在 initialize 握手以 `approvalRequests: true` 显式 opt-in 后，应答 `approval/request` 等运行时至客户端请求——处理函数必须在 `start()` 之后安装，`close()` 之后不可再安装；处理函数抛错会使该审批按拒绝关闭。`onUserQuestion`（启动选项）应答 `user-question/ask` 批次，在 initialize 中通告 `capabilities.userQuestions`，并在取消、断连或关闭时中止未决提问。`resumeSession(sessionId)` 在运行中的运行时内恢复持久化会话，并在其 Agent 就绪后完成。`subscribe(filter?)` 返回 `NotificationSubscription`（可等待的 `next()`、非阻塞 `tryNext()`、异步迭代）；`subscribeSessionTree(id)` 把范围限定到一个会话及从 `subagent.started` 血缘边发现的后代——运行时对上下文内每个会话都发通知，范围限定在客户端完成，与 Python SDK 完全一致。只有子会话仍属于通知中指定的父会话时，`subagent.finished` 才会解除这层关系。`maxSessionRelationships` 独立于 `maxNotificationQueue` 限制活跃谱系，默认 10000；超限时通过 `TransportClosedError` 明确终止通知交付，不淘汰仍活跃的祖先。过滤器关闭自身订阅时，当前帧不会交付给它。拥有完整任务的消费者可以先订阅，再调用 `prompt()`，随后调用 `request('session/wait', { sessionId })`，并通过 `tryNext()` 取完已排队的通知；这会等待受管理后代及其触发的根 Agent 摘要轮次，而 `HarnessSession.run()` 仍以首次空闲作为活动区间终点。`validatedSessionEvent()` 在事件进入输出折叠前，校验事件封装及 SDK 读取方使用的 assistant／turn 字段。本包导出有明确类型的错误：`JsonRpcResponseError`（协议错误响应，保留 code/data）、`RequestTimeoutError`（配置的时限已到）、`SdkProtocolError`（响应超出文档化协议）、`TransportClosedError`（运行时已消失——消息携带退出码与有界 stderr 尾部）。

`close()` 先请求协议 `shutdown`（受 `shutdownTimeoutMs` 约束，默认 1000 毫秒），然后走 stdin-EOF → SIGTERM → SIGKILL 阶梯（`disposeEofGraceMs` 默认 6000，`disposeGraceMs` 默认 3000）直到进程真正退出。该阶梯为本客户端私有：它运行在任何 harness 上下文之外，无法搭乘 [`dsh-subprocess`](../../subprocess/README.zh.md) 服务——即该 seam 所记录的 SDK 托管传输例外。首次调用后永久拒绝新工作。未完成或已成功的调用共享清理；失败的尝试仍保留其子进程，可再次重试。只有确认进程退出才算完成释放。

活动订阅接收标准输出的尾部帧直至 stdio 关闭，包括子进程退出后才读到的完成事件。显式调用 `close()` 时，进程退出后最多等待 `disposeGraceMs` 读完剩余输出。传输结束后，订阅者仍可读完已送达的通知。尚未收到结束结果的运行会以 `TransportClosedError` 拒绝，即使子进程仍在运行。

`HarnessClientOptions.env` 给定时整体替换子进程环境（`undefined` 继承父进程环境）；凭据策略归调用方——`dsh-subprocess` 的 `scrubbedParentEnv` 是面向隔离启动的共享擦除基底。选择不同的 `dshHome` 会移除继承的 `DSH_MANAGED_DATA_MANIFEST`，避免独立子进程把文件登记到父进程的备份清单。同目录启动会保留该变量；显式完整 `env` 可以指定子进程自己的清单。

客户端公开传输层的行长度、待处理请求、入站并发、输出以及每个订阅的通知队列上限；默认值遵循协议上限，非正数会被拒绝。超时和退出宽限值必须是正的安全整数毫秒，且不超过 Node 的 2,147,483,647 毫秒计时器上限。同一个 session id 的高层 `HarnessSession.run()` 调用会串行执行，不同 session id 仍可并发推进。

<a id="model-experience"></a>
## 模型体验

无，因为这是客户端进程库；模型可见行为存在于所 spawn 运行时组合的插件中。

#### KV Cache 影响

客户端进程中无影响。子进程的 profile、patch、提供方、模型与历史决定缓存复用。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- **显式模块版本**——默认解析会检查已安装的 `dsh` 与 SDK 包版本；显式指定 `dshBin` 时，调用方须提供兼容运行时。
- **无轮次中取消**——协议层没有提示词取消方法；放弃轮次意味着关闭运行时（见协议的 [已知限制](../protocol/README.zh.md)）。
- **没有逐提示词结果或取消**——低层 `prompt()` 只返回入队回执；高层 `run()` 负责从回执收集到 idle，放弃该过程意味着关闭运行时。
- **客户端→服务端通知与服务端→客户端请求**在协议两端都未实现；传输层为未来审批流保留了承载能力。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
