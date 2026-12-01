---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-subagent

[English](README.md) | 中文

基于一个已配置 `ctx.subagents` 提供方、面向模型的委派工具。更换提供方只会改变传输，不会改变执行约定。

## 概述

使用本包可为 agent 提供一个具名工具，把工作委派给已配置的子 agent 后端。`one-shot` 模式下，调用默认等待子 agent；`continuable` 模式下，调用默认在后台启动持久化子 agent，并返回可用于后续消息的名称。受支持的后端还可公开获准的子级 LLM 提供方、模型与推理等级供模型选择。每个实例均可选择子 agent preset 与深度限制，失败的运行会返回错误，而非部分成功。

## 目录

- [提供方选择与生命周期](#provider-selection-and-lifecycle)
- [配置](#config)
- [并发](#concurrency)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="provider-selection-and-lifecycle"></a>
## 提供方选择与生命周期

每个插件实例把一个 `provider` 绑定到一个 `toolName`；模型不会收到提供方选择器。如需公开另一种传输，请加载另一个名称不同的实例。工具只在其提供方存在时注册，从而避免对同级加载顺序和提供方重新加载的依赖。工具描述遵循 `provider.inheritsParentContext`：新建子 agent（智能体）需要独立提示词，而 fork 子 agent 已能看到父级已完成轮次。常驻 preset 工具卸载时会等待每个 Agent 的工具定义撤回。

每次委派在子模型预检前捕获原运行时。运行时撤下会取消并等待预检，阻止创建子级或 Job。前台结果收集与清理移交继续纳入该运行时的等待；已发布的后台持有者保留独立的取消与清理。它让合并信号贯穿启动和执行，等待 `run.result`，并且在返回前总会等待 `run.dispose()`。只有 `completed` 会返回规范值 `{ kind: 'foreground', runId, output: JsonValue[] }`，并渲染为相同的最终文本。中止、拒绝、token 上限和其他失败都会变成出错的工具结果，其消息依次包含终止原因标题、可选的提供方 `SubagentResult.diagnostic`，以及子 agent 保留下来的部分 assistant 文本。诊断与 `SubagentResult.output` 保持分离，因此被截断的回答不会被报告为成功，也不会与基础设施说明混淆。如果结果收集与 dispose（资源释放）都 reject，出错结果会保留两项失败。

释放失败时，前台 Consumer 在报告错误前，通过 [`retainFailedCleanup()`](../subagent/README.zh.md#one-shot-ownership-and-lifecycle) 把句柄交回原 subagent 服务。后台 Job 保留自身的终止控制。

`backgroundMode` 同时选择后台路由与省略 `run_in_background` 时的默认行为。`one-shot` 默认在前台等待；显式传入 `true` 时，它会注册一个归父级所有的普通 Task，并返回规范值 `{ kind: 'background', jobId }`，渲染为 `started background subagent job <id>`，即使提供方支持可继续子 agent 也不例外。通用 Task 工具负责其后续状态、收集、取消和通知；失败 Task 的 detail 会保留终止原因与同一份可选提供方诊断。`continuable` 在参数省略或为 `true` 时于后台运行；显式传入 `false` 时则在前台等待结果。其后台路由要求提供方具备 `prepareContinuable` 能力，调用 `ctx.subagents.startContinuable()`，并返回 `{ kind: 'continuable', name }`，渲染为 `started subagent <name>`。该路由在 inbox 接受时结算：子 agent 自此拥有自己的轮次，因此该调用既不等待也不收集结果。通过该名称对应会话 id 查看其 transcript（文本记录）仍是其详细输出的来源，可选的全局 `send_message` 工具则向其发送更多工作。每当子 agent 的 Activation 结束，继续执行服务都会投递一条结算通知，其中包含结束结果及可能存在的最终 assistant 消息，且这项投递不依赖 `report`。启动可继续工作不要求加载 `send_message`。见[后台 subagent Agent Note](../../../.agents/notes/implemented/feature/2026-07-08-background-subagent-tasks.zh.md)、[可继续的 subagent Agent Note](../../../.agents/notes/implemented/feature/2026-07-28-continuable-subagent-conversations.zh.md)和[后台优先委派 Agent Note](../../../.agents/notes/implemented/feature/2026-08-11-background-first-continuable-delegation.zh.md)。

一次性后台任务在所有者会话的生命周期记录中保留确切工具调用 id 与根调用 id。即使启动时抛出的值无法渲染，启动失败仍产生失败结果并保留 `producerReported: true`，不会违反生产者 Promise 的约定。

已发布的一次性子级释放失败时，其任务保持存活，并通过进度提示说明清理尚未确认。后续 `job_kill` 会重试释放。释放仍在等待时收到的终止请求，会在该次尝试失败后保留一次重试；重试开始前收到的请求会合并。再次失败时继续保留占用，并要求另一次终止请求。任务只有在清理成功后才结算为失败，保留独立的结果错误，且不交付子级回答。参见[清理归属决策](../../../.agents/notes/implemented/bug-fix/2026-11-01-subagent-job-cleanup.zh.md)。

`agentPreset` 默认让每个子 agent 使用独立的 preset，`allowedAgentPresets` 允许模型通过 `agent_preset` 选择 id；未提供 allowlist 时模型无法覆盖已配置的选择。只有进程内 spawn 提供方支持这些字段——fork 与外部后端会拒绝。两者都必须指向已声明的 preset：位于 preset 内的工具在 Agent 初始化时校验，Host 挂载的工具在加载时校验。模型省略选择时使用已配置的 `agentPreset`，未配置默认值时加入父级当前的 preset 修订。在 preset 插件清单中组合 persona 与工具；包含 `persona` 或 `toolFilter` 的工具配置会在加载时以迁移错误失败。

`subagent-model-selection` 设置分区归项目所有。项目管理者仅可修改 `enabled` 与 `allowedModels`；Host 原子校验两者，并拒绝开启但清单为空的设置。该偏好不覆盖运行时模型授权。

<a id="config"></a>
## 配置

| 键 | 含义 |
|---|---|
| `provider`（必填） | 提供方名称（`spawn`、`fork`、`acp` 等）。 |
| `toolName` | 面向模型的名称，默认 `subagent`；每个已加载实例必须不同。 |
| `enableRunInBackground` | 公开后台模式，默认 `true`；禁用时也会拒绝强制后台调用。 |
| `backgroundMode` | 后台生命周期策略，默认 `one-shot`。`one-shot` 默认前台调用；`continuable` 默认后台调用，要求提供方具备 `prepareContinuable` 能力，并返回持久化子 agent 名称，且不要求加载后续消息工具。 |
| `modelSelectionSettings` | 在组合全新的顶层会话时选择性读取 Host allowlist，以便子 agent 选择 provider／model／reasoning；没有记录策略的恢复会话保持禁用，子会话继承父会话记录的策略，之后的设置修改不会改变已记录的会话。默认 `false`，并要求 model-selection settings 插件。 |
| `agentOptions` | 传给具体提供方的子 agent `provider`、`model`、可选 `reasoningEffort` 和正整数 `maxTokens`；提供方会用显式值覆盖继承的父级选项。 |
| `agentPreset` | 默认的独立子 agent preset id；要求进程内 spawn 提供方。 |
| `allowedAgentPresets` | 非空 preset id allowlist，作为模型可选的 `agent_preset` 枚举公开；同时设置时必须包含 `agentPreset`。 |
| `maxDepth` | 绝对委派深度上限（`0` 禁止委派）；省略时每次委派读取当前 Host `subagent.maxDepth` 设置（初始为 `1`）。数值上限要求 `depthLimit` 能力，缺失时挂载失败。对于预算由子 harness 拥有的进程外提供方，`'provider-managed'` 不发送上限。工具在达到上限时仍然可见；每次尝试启动都会检查调用 agent 的当前深度，被拒绝时返回出错的工具结果。 |

<a id="concurrency"></a>
## 并发

启用 `modelSelectionSettings` 的常驻预设在串行 `agent/created` 初始化期间等待 Agent 作用域内的工具安装。安装冲突会拒绝创建，并回滚尚未发布的 Agent 和 Session；不会在工具不完整时接纳首轮输入。

前台调用和后台调用均并发安全：同一条 assistant 消息中的同级委派会在循环的滚动池（`maxParallelToolCalls`）下重叠执行，结果仍按模型顺序提交。子 agent 在各自的会话中工作，一次运行绝不变更父会话；一次性后台形态对父级拥有状态的唯一写入是注册一个 Task——这是一次同步、可交换、能容忍并发分发的插入，因此重叠的后台调用按分发竞态顺序获得各自的 job id。协调同级工作区效果由模型负责，正如模型已经对后台和可继续子 agent 所承担的那样。见 [并行 subagent Agent Note](../../../.agents/notes/implemented/feature/2026-08-09-parallel-subagent-delegations.zh.md) 和 [并行工具调用 Agent Note](../../../.agents/notes/implemented/feature/2026-07-10-parallel-tool-call-execution.zh.md)。

<a id="model-experience"></a>
## 模型体验

### 工具 schema

#### 模型看到什么

委派描述使用 `running` 与 `inactive` 表示后续可用性；`inactive` 不代表任务结果。当提供方存在时，以当前实例配置的名称公开已生成的默认 [`subagent` schema](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-subagent)。启用的 Session 策略会添加 `provider`、`model` 与 `reasoning_effort`，以及继承和选择指引；提供方必须支持 `agentOptions`。`allowedAgentPresets` 会添加 `agent_preset` 枚举以及取自各 preset 展示描述的指引。提供方是否继承上下文会改变工具描述和提示词描述。启用后台模式会添加 `run_in_background`：可继续模式会记录其默认值为 `true`、运行时结算通知与显式前台覆盖；一次性模式会记录其默认值为 `false`，以及用 `job_output` 收集或用 `job_kill` 停止的 job id。可继续模式还会添加可选的 `name`，作为子级持久化的 subagent 树名称——在调用方的子级中唯一，`lead` 保留，省略时默认为 `agent-N`——`send_message` 与 `list_agents` 用该名称寻址子级。当工具在本次组装的作用域中可见时，一个 `tool:<toolName>` 系统提示词 section 会指示模型同时启动相互独立的可继续委派、在它们运行时继续工作、仅当下一步动作依赖结果时选择前台，并在只剩等待结果时结束本轮而不是休眠或轮询；工具限制会同时移除其 schema 和这段指引。

#### Token 影响

每个父级请求支付固定的 schema 成本；LLM 选择会增加三个参数，preset 选择会增加一个枚举参数和各 preset 的描述，可继续模式会增加可选的 `name` 参数。每个提供方实例增加一个 schema，每个可继续实例还增加一个简短的系统提示词 section。

#### KV Cache 影响

只要提供方实例及其配置不变，前缀就保持稳定。适配器目录变化不会改变定义；子级路由覆盖可能使 fork 子 agent 无法复用继承的父级前缀。

### 模型选择与发现

#### 模型看到什么

Session 携带策略的 settings 控制实例会公开子级 LLM 选择字段与 `list_subagent_models`。可选 `ctx.llm` 服务不可用时，调用会失败。发现只返回精确路由策略中的已注册提供方与已公布模型；未授权提供方会在调用其适配器目录前被拒绝，精确查询也必须先获准，才会解析模型的推理强度与默认值。执行阶段会独立强制同一策略。

#### Token 影响

启用的组合中存在一个固定发现 schema。只有模型调用工具时，目录内容才进入 transcript。

#### KV Cache 影响

适配器注册与目录变化不会改变 schema 前缀。每个发现结果都追加在可复用前缀之后。

### 系统提示词

#### 模型看到什么

当 `enableRunInBackground` 与 `backgroundMode: continuable` 同时设置时，模型还会读到 `tool:<toolName>` 系统提示词 section，指示它把相互独立的可继续委派一起启动、在它们运行时继续工作；当只剩等待它们的结果时，结束本轮，而不是休眠或轮询。使用默认工具名 `subagent` 时，section 文本为：

##### 工具指导 section

```markdown
Use subagent in the background by default. Start independent delegations together in one assistant message and continue useful work while they run. Set `run_in_background: false` only when your next action depends on that subagent's result. When a background run settles, the runtime sends you a notice containing its outcome and any final assistant message. When only waiting for their results remains, end your turn instead of sleeping or polling; the next result starts a new turn.
```

#### Token 影响

每个可继续实例一个简短固定 section，只要工具在作用域内，就由每个父级请求支付。

#### KV Cache 影响

只要 section 文本与工具存在性不变，前缀就保持稳定；移除工具或更改 section 会建立不同的父级前缀。

### 运行时深度上下文

#### 模型看到什么

当调用方 agent 达到或超过某个可见工具的有效数值深度上限时，一条可选的运行时上下文快照会告知它直接完成工作。每次请求都会重新解析上限，包括设置变更或会话恢复之后。隐藏工具与 `provider-managed` 上限不贡献深度文本。对于深度为一、上限为一的子 agent:

##### 深度上限提示

```markdown
Delegation depth for `subagent`: current 1, maximum 1, remaining levels 0. Do not call `subagent` at this depth; carry out the work directly.
```

#### Token 影响

每个达到上限的工具向 user 角色运行时上下文快照贡献一条简短文本。未变化的快照不会重复追加；低于上限的 agent 不接收额外文本。`includeRuntimeContext: false` 会抑制这条提示，但不改变运行时的深度拦截。

#### KV Cache 影响

深度变化不改变系统提示词或工具 schema。更新后的运行时上下文追加在既有历史之后；如果模型仍尝试委派，提供方依然会拦截。

### 前台结果

#### 模型看到什么

调用会保留描述与提示词。成功时只包含子 agent 的最终文本；其他结果变为 `Error: <stop reason>`，随后在存在时附上安全的提供方诊断，再附上任何部分 assistant 文本。子 agent 中间步骤不会进入父级。

#### Token 影响

提示词与结果保留在父级历史中，直到上下文压缩（context compaction）；子 agent 工作上下文留在子 agent 中。

#### KV Cache 影响

仅追加；新增可见内容位于可复用请求前缀之后，不会使现有 KV Cache 条目失效。

### 后台结果

#### 模型看到什么

在配置的可继续模式下，启动时返回内容恰为 `started subagent <name>`；在配置的一次性模式下，则返回 `started background subagent job <id>`。一次性模式下，通用 Task 接口提供后续状态、最终输出、取消响应与通知；若结果携带提供方诊断，失败状态的 detail 会包含它。可继续模式下，本工具不返回自己的结果：子 agent 的结算以服务负责的通知到达父级，独立加载的 `send_message` 工具投递后续消息，而通过其 id 查看子 agent 的 transcript（文本记录）即是其详细输出来源。

#### Token 影响

确认消息会被保留；一次性最终输出只在收集或注入时进入父级历史，而可继续子 agent 的输出绝不会通过本工具返回——其结算通知独立于任何工具结果到达。

#### KV Cache 影响

仅追加；新增可见内容位于可复用请求前缀之后，不会使现有 KV Cache 条目失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- **后台运行不通过本工具公开结果**：一次性任务的最终输出通过通用 Task 接口收集，可继续子 agent 的输出留在其自身会话中，按其会话 id 读取。结算通知会说明该子 agent 如何结束，并携带可能存在的最终 assistant 消息，但它不是本次调用的返回值，也无法在此等待。
- **等待中的一次性实例较晚才发现重复名称**（`TODO(subagent-dup-toolname)`）：可继续实例会在插件应用期间预留提示词 section 名称，但若要阻止等待中的一次性实例回滚提供方注册，仍需要一份预期名称注册表。
- **每个实例的子 agent 策略固定**：其他模型、preset 或深度上限都需要另一个名称不同的工具。只有进程内 spawn 提供方接受 `agentPreset`/`allowedAgentPresets`；其他后端在加载时拒绝。
- **清理持续失败时，一次性任务保持存活**：所有者与服务的释放可能一直等待，直到另一次终止尝试能够确认资源释放；系统不自动重试，也不设放弃清理的期限。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
