---
description: "English | 中文"
kind: "package-reference"
---

# dsh-agent-loop

[English](README.md) | 中文

agent（智能体）的唯一具体实现插件和循环驱动器。其包内部实现满足 `Agent` 接口，并驱动会话、轮次和步骤的生命周期。

这是 harness 中唯一包含具体循环逻辑的包。其他所有内容要么是抽象服务，要么是针对扩展点的插件：新行为应放入插件，而不是这里。

空闲会话的永久清理由工厂持有的 `tryDisposeIdle()` 操作完成：关闭输入前检查真实驱动阶段及同步资源观察者。仅有公开的 `idle` 状态不足以判断，因为维护阶段也保留该状态。普通释放继续遵循既有取消收敛行为。

## 概述

`dsh-agent-loop` 创建全新 agent 或恢复持久化会话，随后通过模型请求、流式响应、工具执行和持久会话历史驱动每个轮次。标准 agent 组合应挂载本包；声明式条目会在启动时启动 agent，公开的 `ctx.agents` API 则支持以编程方式创建和恢复 agent。`maxParallelToolCalls` 限制同时运行的并行安全调用数量，独占调用保留顺序。取消会保留已经流式交付给用户的文本。只有标准的「调用模型、运行工具、重复」生命周期无法满足需求时，才应选择自定义 `Agent` 实现。

## 目录

- [服务：`AgentLoop`（ctx 键：`agentLoop`）](#service-agentloop-ctx-key-agentloop)
  - [计划停止](#planned-shutdown)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="service-agentloop-ctx-key-agentloop"></a>
## 服务：`AgentLoop`（ctx 键：`agentLoop`）

启动配置和兼容入口 `ctx.agentLoop.create` 都通过调用方作用域的 `ctx.agents` 注册表创建或恢复 Agent。若在 `step/start` 前准备失败，驱动器将尚未进入历史的消息放回原队列。取消时仅在设有 `keepInbox` 时归还，明确拒绝会消费本批输入。

### 公开 API

驱动器在准备或加载 Session 前检查根作用域持有的[执行准入](../agent/README.zh.md#create-or-resume-an-agent)。恢复的历史身份不能通过配置式或编程式 Agent 消费保留的 inbox 消息；新身份继续遵循普通循环与权限检查。

创建与恢复期间，工厂预留标识并在私有状态下构造会话、Agent 和带作用域的上下文。初始化和同步提交成功后，工厂写入私有历史，登记会话并发送 `session/created`。随后登记 Agent，等待 `agent/created` 完成后启动驱动器。初始化失败时释放标识，不发布会话或 Agent，也不保存新会话的初始历史。Setup 作为受信任的同进程组合代码，接收完整的带作用域 `Context`，并且不得驱动尚未发布的 agent。普通的类型化身份与选项输入按只读约定借用；seed 事件和会话元数据会跨越持久会话边界，因此系统会对其进行验证并创建快照。可选的 `AbortSignal` 只取消加载／setup／发布，并在返回的 handle 可见前分离。

内部发布操作返回 Promise，并在 setup 事务的回滚处理范围内等待完成。Setup 与发布在维护任务中执行：唤醒输入排队到发布成功，发布失败则先抑制排队唤醒，再清理并拒绝创建。取消会清除已有唤醒请求，即使使用 `keepInbox`；普通取消后，新的唤醒输入仍可恢复保留的任务。以 `disposed` 取消的维护任务不会重放待处理唤醒。创建监听器不得等待 `agent.whenIdle()` 或自身所有者的卸载。`agent/created` 监听器按顺序执行并等待完成，拒绝会回滚发布。

配置指定的 Session ID 仍在使用时，启动会报告 `agent-loop/config-start-failed`。重载与卸载重叠时，启动会等待已进入清理阶段的旧实例释放注册。

调用方 fiber 与 AgentLoop 提供方共同拥有 agent。创建会话期间，任一所有者卸载都会取消写入句柄的申请。工厂释放预留标识，并关闭取消后才到达的句柄。`AgentFactory.createAgent(ownerCtx, options)` 与 `resume(ownerCtx, options)` 显式接收调用方所有权，而工厂为 `sessions`/`llm`/`tools`/`systemPrompt` 保留自身的依赖上下文；这样，调用方可以只注入 `agents`，而不会缩减新 agent 的服务接口。调用方卸载、handle dispose（资源释放）或提供方卸载都会汇合到同一个记忆化的完全停稳边界。提供方关闭会同时等待资源 teardown，以及已经观测到停用的公开 create/resume 包装层，因此依赖消失后，任何 continuation 都无法继续发布。工厂卸载时在整个作用域清理期间保留 inbox 投影与轮次边界投影，包括作用域内 abort 监听器发起取消的时刻，直到所有 Agent teardown 和启动任务结束；清理失败不会使这些投影提前释放。 循环停止时会取消配置式确切 ID 启动对持久层的等待。配置式恢复归打开会话的持久层所有，该持久层撤回时恢复出的 Agent 会完成收尾。

挂载 `ctx.sessionPersistence` 后，每条创建入口（包括 `ctx.agentLoop.create()`）都会在发布前取得一个写入 `SessionHandle`。调用方 fiber 从请求发起时起就拥有它。卸载调用方会取消等待、释放会话标识并关闭迟到的写入句柄。新建流程通过句柄登记 header，恢复流程打开已有 id。句柄由已发布的生命周期持有，并在 Agent 与 Session 完成排空后关闭，因此第二个写入者会在发布前被拒绝，销毁后 id 可以再次使用。

每个 agent 与其会话共享一个由调用方选择的 `SessionId`，并假设它在全局唯一；意外的 UUID 冲突不属于受支持模型。两个使用同一 id 的并发操作都可以进行准备，但最终的 `enter()` 调用会裁决发布，所有失败方都会回滚各自的私有资源。每次 detach 都绑定到确切进入的对象，因此陈旧 disposer 无法移除之后出现的同 id 替代项。在创建事件分发期间请求的 detach 会等待该次分发结束，包括拒绝的情况，从而保留 created/disposed 配对。Teardown 按以下顺序执行：停止并排空 → 撤销作用域 → detach agent → detach 会话。私有作用域清理完成后，该 id 即可复用。不具否决能力的普通 `agent/*` 通知通过 `agentEvents(ctx, agent)` 发出；逐步骤组装通过 `assembleContextFor(agent)` 完成。

- `ctx.agentLoop.create(id: SessionId, options?: AgentOptions, meta?: { cwd?: string }): Promise<Agent>`：在确切共享的 agent／会话 id 下异步创建，不运行 setup，并随调用方 fiber 一同 dispose。声明式配置把 `agents[].id` 视为稳定 label，通常会先生成 `${label}-session-<uuid>`，再调用此边界。应用也可以提供稳定且确切的 `sessionId`：首次使用时创建；重新挂载且持久化内容已存在时，则恢复已经实体化的历史。`resumeSessionId` 要求并加载现有的持久化 id，且与 `sessionId` 互斥。这样，默认情况下每次重启都会创建新会话，从而避免冲突，也无需保留第二个实时路由身份。

`AgentLoop` 还实现 `AgentFactory` 约定，并通过 `ctx.agents.setFactory(this)` 注册自身，因此插件会通过 `ctx.agents` 创建／恢复 agent：

- `ctx.agents.create({ sessionId, meta?, seed?, agentOptions?, setup?, signal? }): Promise<AgentHandle>`：使用调用方提供的共享 id 以编程方式创建。它会等待尚未发布的 setup 事务，然后才返回；`meta` 携带 cwd／谱系／seed 边界元数据，`seed` 则在会话边界验证并快照持久值后，重建 fork 子级的前缀。`signal` 只在此 Promise 结算前生效。返回的 [`AgentHandle`](../agent/README.zh.md) 拥有确切的 teardown 能力。
- `ctx.agents.resume({ resumeSessionId, agentOptions?, setup?, signal? }): Promise<AgentHandle>`：通过 `ctx.sessionPersistence` 加载持久化会话（参见[会话持久化](../../../.agents/notes/implemented/architecture/2026-06-14-session-persistence.zh.md)），使用同一 id 注册 agent，重建历史，然后针对全新且尚未发布的 agent 作用域等待 setup，再执行受回滚保护的发布。轮次编号和派生历史从已加载日志继续。此操作要求存在会话持久化后端（不会硬注入，因此非持久化 demo 仍能工作；缺少持久化时，`resume` 会以明确错误拒绝）。`signal` 仅用于创建。返回 `AgentHandle`。

配置驱动的 `ctx.agentLoop.create()` 路径让循环 fiber 拥有其 agent（该路径只返回裸 `Agent`，不产生 `AgentHandle`）。对于以编程方式创建的 agent，handle 持有者是唯一面向消费方的 teardown 能力；AgentLoop 提供方卸载是一条独立的结构性 teardown 边，而不是向应用代码公开的另一个 handle。

### 注入的服务

`agents`、`sessions`、`llm`、`tools`、`systemPrompt`：全部 5 个接口服务。

### 配置（Schemastery）

```ts
interface Config {
  maxParallelToolCalls?: number // default 10; 1 is serial
  inbox?: {
    maxMessages?: number // default 10,000; pending messages per agent
    maxBytes?: number // default 16 MiB; pending UTF-8 bytes per agent
  }
  agents: Array<{
    id: string                 // required
    provider?: string
    model?: string
    maxTokens?: number         // positive per-request output-token cap
    resumeSessionId?: string   // load this persisted session instead of creating one
    cwd?: string               // optional workspace cwd for the fresh session
  }>
}
```

通过配置创建的 agent 会自动启动。模型调用同时需要 `provider` 和 `model`；`agent/request` 可以在分发前补齐缺失的这一对值。可选的正数 `maxTokens` 会为每次对话请求提供初始输出上限，并记录在请求 header 中。`maxParallelToolCalls` 限制每个 agent 针对并行安全调用使用的滚动池，默认值为 `10`；它同时也是 `agent-loop` Settings 段的全部内容，因此叠加在该条目之上的用户层无需重启即可限制下一组工具调用，而非正整数的值会在写入时被拒绝，而不是到那一组时才失败。在 Gateway 项目作用域中，只有项目 owner 或组织管理员可以写入该分段；普通成员继续使用当前有效上限，但没有写入路径。`agents` 刻意不在该段中——它在服务启动时被消费一次，所以存储的改动只会看起来生效。`cwd` 仅应用于全新会话，而 `resumeSessionId` 保留持久化元数据。通过配置创建的 agent 使用部署 persona；编程式 setup 可以按 agent 遮蔽它。该插件为每个 agent 提供 `provider`、`model` 和 `cwd` 提示词变量；harness 身份与部署 persona 属于 `dsh-system-prompt`。

### 包内部具体驱动器

具体 `ReactLoopAgent`、其 inbox 与运行控制均为包内部实现。包根只导出插件／服务／配置约定，包导出映射不提供 `./src/*` 逃逸路径；生命周期拥有方通过 `ctx.agents` 创建 agent，而不是点名、构造或启动驱动器内部组件。一个准备完成的会话只能由一个具体驱动器认领；所有可观测行为都通过会话事件和 `agent/*` 事件分类体系发生。

统一的 `send()` 原语按（`target` × `wakeup`）路由内容与来源；`followup`/`steer`/`inject` 是它的固定预设别名。`followup()` 追加到 `next-turn` FIFO 并唤醒驱动器，`steer()` 追加到 `next-step` inbox 并唤醒驱动器，`inject()` 则追加到同一个 `next-step` inbox，但不唤醒驱动器。在轮次边界，驱动器会先打开持久轮次，再原子领取待处理的 next-step 输入和一条排队提示词；在步骤之间则只领取 next-step 输入。领取操作通过仅执行删除的 splice 移除整批消息，并为每条消息各发出一次 `agent/inbox/claimed { message, turn }`。随后 `agent/pre-step` 返回拒绝结果，或返回将进入拟议步骤的完整消息。拒绝后，已领取批次保持已删除，并关闭不含步骤的轮次；领取后插入的输入仍等待后续处理，而空闲注入会一直等待，直到 follow-up 或 steering 唤醒驱动器。批次中的运行时上下文候选项只标记位置而不提交组装时文本：每次请求准入尝试都会刷新已注册的运行时上下文，并在已接纳输入之后提交其当前快照。 当前轮次关闭前未被消费的非唤醒上下文保留在队列中，等到唤醒输入打开下一轮。

插入消息时检查操作后的消息总数和字节数。恢复的队列超出当前限额时，仍可领取或移除消息。

每个发生变化的队列记录一条规范化的 `agent/inbox/spliced` 事件。领取或清空两个队列时，两条事件一起提交。步骤单独发布 `step/start`，随后一起提交初始系统消息和已接收的输入。若提交失败，驱动器把未进入历史的消息放回原队列的最前面。写入器拒绝后续事件时，恢复会话时再补回消息。投影注册表同步折叠该事件，因此 `Session.append()` 返回时实时投影已反映该 splice。插入、编辑、移除、领取与取消都通过同一组标准 splice 坐标回放。普通删除携带 `outcome: 'canceled'` 并发出 `agent/inbox/discarded { message }`；领取使用不带 outcome 的纯删除并发出 `agent/inbox/claimed`。每次插入都会发出 `agent/inbox/inserted { message }`。`MessageId` 在两个待处理列表之间保持唯一。字节配额按 UTF-8 JSON 计算，队列中保留的不可变消息可以复用已测得的大小。需要被移除消息的消费方使用 claimed 或 discarded 通知，而不是依赖 splice 前的 `session/event` 视图。

AgentLoop 向 `sessionProjections` 注册 `turnBoundary`。Host 状态记录当前轮次与最近的步骤边界。对于当前轮次和最近已结束的轮次，还会记录追加到文本记录的首条用户输入与最后一条助手消息的序号。正文保留在会话日志中。客户端视图包含最近一轮的轮次编号、开始序号、开始和可选的结束时间戳，以及已结束轮次的累计毫秒数。匹配的 `turn/end` 只累加一次非负时长，包含取消与失败的轮次。步骤变化时沿用原客户端值。

<a id="loop-lifecycle-agentts"></a><a id="understand-the-implementation"></a>
### 循环生命周期（`agent.ts`）

驱动器在其整个生命周期内拥有一个 agent，并在 `ctx.agents.withInitiator(agent, ...)` 内运行。`AgentLoop` 为其服务生命周期注册 host-only 的 `inbox` 投影，使冷读取在 Agent 存在之前与全部卸载之后均可用。其包内私有的 `ReactLoopInbox` 使用该共享投影执行结构化命令和仅限循环的领取。包私有的编排入口点会恢复确切的 Agent，一次性派生 `agent.session`，并让操作局部的辅助函数捕获它，而不是通过浅层接口继续传递具体驱动器或每次操作的 `Session`。如果显式 `Session` 正是辅助函数的实际接口，该辅助函数会保留它；创建、持久化加载、未发布 setup、服务、worker、进程、持久化和 wire 协议则继续保留各自的显式身份。[agent 服务](../agent/README.zh.md#initiator-scope)规定传播、teardown 和分离工作规则。

取消时保存的助手消息只保留筛选后文本与推理所对应的重放条目。每次提供方调用成功结束时，都会恰好追加一个 `assistant/message` 完成锚点，包括无内容调用和以 `max-tokens` 结束的调用。该锚点原样记录组装后的内容，在 `sourceEventSeqs` 中列出确切的分片 seq（流没有分片时为 `[]`），并在用量可用时包含用量；空内容不会进入派生消息历史。轮次取消打断流式输出时，如果非空文本或推理内容已送达用户，循环也会追加一个带 `interrupted: true` 的锚点。该锚点引用对应的分片 seq，并把已渲染的前缀放入派生消息历史，使下一次请求包含用户看到的内容。未分派的工具调用会被省略，空流或只包含工具调用的流不会生成锚点；提供方故障也不提交 assistant 内容（[决策](../../../.agents/notes/implemented/architecture/2026-08-10-cancelled-stream-prefix-finalize.zh.md)）。

在 `agent/request` 返回提供方／模型调用配置后，循环会调用 `ctx.llm.prepareCall()`，在活跃轮次信号的控制下校验由适配器负责的字段，并填入配置的推理（reasoning）强度和输出 token 默认值。准备完成的调用会在这次异步解析、`request/header` 日志记录和最终分派期间保留同一项确切的适配器注册，因此 HMR（热模块替换）不会把某个适配器的能力解析结果与另一适配器的请求混用。请求 header 会记录生效配置以及哪些字段来自适配器。下一次 waterfall（瀑布式事件）前，循环会从提议中移除这些带标记字段，使当前精确路由重新填入自身默认值；未带标记的显式设置会跨步骤和路由变化保留。没有已注册适配器的路由会保留原定配置，使 `llm/stream` 监听器可以接管并短路该请求；最终分派仍会以 `NO_ADAPTER` 拒绝未得到处理的路由。新循环实例在恢复时会遵循同一套适配器默认值标记规则。

取消时，循环在 `turn/end` 中记录一份新的 `AgentCancelCause`，保留调用方的 `kind` 和 hook 的 `reason` 文本。实时 `AbortSignal.reason` 仍是调用方的那个对象，传输层可能向其添加属性——Node 的 fetch 会给它赋一个 `stack`——因此这份拷贝既让该调用栈不进入日志，也让结束事件保持可追加。

插件失败会结束当前轮次，而不是结束循环。最终适配器选择、分发与迭代失败会以终止错误或中止结束的形式由 `ctx.llm` 传来，并进入 `agent/request-error`；middleware、结果处理、工具及其他扩展失败仍会抛出并直接关闭轮次。恢复逻辑会接收请求坐标、不可变的提供方事实、准备完成的适配器注册所捕获的不可变重试策略以及轮次信号；middleware 接管未准备路由时，该策略缺失。处理失败的监听器返回 `{ kind: 'retry' }`；未被处理的失败是终态。AgentLoop 为当前准入操作或轮次拥有一个取消信号。有效的 `cancel(cause)` 在未设置 `keepInbox` 时清除待处理工作，并以协作方式中止该信号；空闲取消是空操作。abort 触发后、活动收敛到空闲前到达的唤醒输入会被锁存（`wakeRequested`），并在 driver 自身的收敛边界重放，无需再发一条唤醒 send 即可执行；正常轮次收尾微任务中到达的 follow-up 或 steer 会持续跟踪到认领，并重新拉起新的 driver；取消、pre-step 拒绝和 driver 失败仍会让保留的 inbox 工作停放。`disposed` 取消从不锁存，而 agent 已处于空闲时发送的唤醒总是打开自己的 turn 边界（即使消息已被清除，状态也会显示瞬态 `idle → running → idle` 对）。持久 `turn/end` 为 `user` 和 `parent` 记录 `aborted`，dispose 则记录 `disposed`；未分发的模型工具调用会收到合成的 `tool/call` 与 `ABORTED_BEFORE_DISPATCH` 结果对。取消原因只影响报告方式，不影响如何处理在取消后完成终结的结果上下文。dispose 会等待忽略信号的工作完成，然后才从注册表移除。[显式取消决策](../../../.agents/notes/implemented/architecture/2026-07-16-explicit-turn-cancellation.zh.md)与[取消收敛窗口唤醒锁存](../../../.agents/notes/implemented/bug-fix/2026-08-07-cancel-convergence-wake-latch.zh.md)规定生命周期与竞态约定。

释放时停止启动新的轮次和维护任务，已接收的活动仍可结束会话写入。如果有等待确认的写入，释放操作先取消活动，再等待写入确认。随后进入的待确认写入也会结算，之后才处理 inbox 并关闭写入器。

在步骤内，独占调用形成屏障；并行安全调用使用有界滚动池，并在启动前重新分类。只有分发和调用主体的执行会发生重叠。策略、持久结果和结果上下文仍保持模型顺序。中止会阻止启动新的调用，等待已启动调用的结果处理完毕，并保留其完成终结后的结果上下文，不区分取消原因。内部调度器故障会停止新的分发，等待已启动的分发，然后在不虚构工具结果的情况下到达轮次错误边界。

### 插件负责的内容

超出「调用模型、运行工具、重复」的所有内容，都属于监听事件分类体系的插件：
- 钩子与策略：相关的 `agent/*` 检查点，加上受守卫保护的 `tools/pre-execute` → `tools/execute` → `tools/post-execute` → 定义拥有的 `finalizeContent` → `tools/result` 流水线；确切事件签名与 mode 位于 [core.md](../../../docs/subsystems/core.zh.md#cordis-surface) 与 [tools.md](../../../docs/subsystems/tools.zh.md#cordis-surface) 的生成区块
- 压缩（compaction）：在 `agent/pre-step` 上观测压力；在 `agent/request-error` 上进行规范的溢出修复
- 模型请求恢复：`dsh-llm-retry` 在 `agent/request-error` 上记录并等待针对确切提供方配置的 normal 或无界退避，发出不进入表层的 `llm/retry` 状态，然后返回重试动作
- 沙箱、权限、计划模式：使用 `tools/pre-execute` 提供可扩展的拒绝／询问，使用 `tools.guard()` 提供单调拥有方策略，使用 `tools/post-execute` 处理结果决定，并使用 `tools/result` 进行最终观测
- subagent：在循环外部实现为 `ctx.subagents` 提供方；进程内提供方使用 `ctx.agents.create()` 创建 agent，并通过其拥有的 `AgentHandle` 执行 teardown，而通用的 [`ctx.jobs`](../../jobs/jobs/) 与 [`dsh-tool-subagent`](../../subagent/tool-subagent/) 负责后台收集。
- 持久化：`session/event` 发生后立即安排延后写入；`session/flush` 是显式观测屏障
- UI：`session/event`（assistant token 流、边界、工具活动）+ `agent/*` 控制事件（`agent/status`、`agent/created`/`agent/disposed`）

<a id="planned-shutdown"></a>
### 计划停止

托管启动器在卸载 profile 前调用 `ctx.agentLoop.stopForShutdown()`。工厂关闭创建、恢复和新 inbox 提交入口，中止活跃轮次与维护任务，并等待 Agent 作用域清理。两个 inbox 中已经准入的用户输入会保留在日志里，恢复后等待下一次唤醒。作用域所有者仍可在清理期间撤回各自排队的合成消息。

随后各 Agent 封存 Session 日志，在持久化组件仍挂载时刷新日志，并在关闭写入句柄前从存储验证最终事件序号。轮次或步骤未关闭、检查点失败或缺少必需的尾部事件时，停止操作会拒绝。托管启动器也会将卸载中的 fiber 报告的错误视为清理失败。空 Session 可以不物化。从未开启轮次且没有待处理输入的浏览器草稿也可以继续延迟物化。

仅使用历史的步骤读取已记录的会话内容，并保留两个收件箱队列。返回 `park` 会以阻塞原因关闭拟开始的轮次，输入仍然处于待处理状态。

<a id="model-experience"></a>
## 模型体验

### 完整对话请求

#### 模型看到什么

每个步骤中，循环会发送会话的派生消息与可见工具 schema。非空的 `system/message` 节点承载提示词。存在 `source.sections` 时，循环用空行连接文本块再比较，首次请求由此保留原始来源信息。空渲染文本会从派生历史中清除所有提示词版本。它提供 `provider`、`model` 与 `cwd` 变量值，但不添加固定文案。`cwd` 变量指向 Session 的原始项目目录；当前生效目录由 `working-directory:current` 运行时上下文承载。旧提示词缺少分区信息时，循环会用完整的渲染结果重新比较。

#### Token 影响

系统文本与 schema 在每个步骤都会再次计入，在 `in-history` 路由上，每个保留的提示词版本都会持续计入，直到压缩将其遮蔽或提示词协调将其清空。逐 agent 作用域决定贡献，而权威组装 waterfall 可以改变最终请求，并使其监听器负责保持协议连贯。

#### KV Cache 影响

只有在同一提供方与模型路由下，且系统文本、schema 与此前历史都保持逐字节一致时，请求才保持仅追加。渲染后的提示词未变时，缓存前缀得以保留，除非不具备能力的路由或新请求序列必须归并保留的历史内系统节点。原地替换某个系统节点的提示词变更会使请求从该节点的第一个 token 起就不同——该节点是第 0 号节点时则整个请求都不同——因此提供方前缀缓存从那里开始未命中；当已准备调用声明 `systemPromptUpdate: 'in-history'` 时，同一请求序列延续期间的非空提示词变更会追加到已缓存历史之后，因此直到该历史末尾的前缀仍可复用。schema 或组合变更则从第一个改变的请求 token 起使复用失效。

### 保留的消息历史

#### 模型看到什么

已接纳的 user 消息、assistant 消息、工具调用与结果、注入上下文与 steering（中途引导）都会记录，并在后续步骤中发送。原始流分片、生命周期边界与其他仅写入日志的事件会被排除。

#### Token 影响

输入会随每条表层消息增长，直到压缩替换遮蔽较旧节点；包含多个步骤的工具轮次会在每个步骤重新发送累积的历史。

#### KV Cache 影响

普通历史增长仅追加，并保留可复用条目。表层替换或压缩会从第一个被遮蔽的历史 token 起使复用失效。

### 取消后未分发的调用

#### 模型看到什么

如果后续请求回放一个中止的步骤，取消所阻止分发的每个工具调用都有错误码 `ABORTED_BEFORE_DISPATCH`，结果文本为 `Error: tool call aborted before dispatch`。

#### Token 影响

每个跳过的调用都会在历史中保留一个固定错误结果，直到压缩将其遮蔽。

#### KV Cache 影响

仅追加；每个合成结果都位于可复用请求前缀之后，不会使现有 KV Cache 条目失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- **分类是一元的**：安全性取决于比较同级调用或资源的调用必须保持独占（参见[设计原理](../../../.agents/notes/implemented/feature/2026-07-10-parallel-tool-call-execution.zh.md)）。
- **直接释放根上下文**时，同级持久化监听器可能先卸载，活跃 Agent 最终的 `turn/end` 可能只保留在内存中。
- **配置 label 默认对应新会话**：省略 `sessionId` 时，每次启动都会创建新的 `${id}-session-<uuid>`；如需确切的恢复或创建行为，必须显式提供稳定的 `sessionId`，而 `resumeSessionId` 要求已有持久化历史。
- **配置 agent 没有逐 agent persona 字段或 setup 钩子**：它们使用部署 persona；只有编程式 `ctx.agents.create()` / `resume()` 工厂选项支持带作用域的 persona／工具组合。
- **没有内置轮次预算**：工具调用或 steering 会让当前轮次继续；限制失控轮次的策略必须从既有生命周期扩展点（如 `agent/turn-stopping`）执行取消。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
