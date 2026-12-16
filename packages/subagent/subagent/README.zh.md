---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-subagent

[English](README.md) | 中文

subagent seam 允许一个 agent（智能体）通过具名提供方把工作委派给子 agent。调用方统一使用 `ctx.subagents` 服务 API；提供方决定子 agent 在当前进程、其他进程，还是通过未来的传输方式运行。

[subagent 家族概述](../README.zh.md)列出了实现和面向模型的消费方。本包负责提供方注册表、共享请求和结果约定、持久描述符以及可继续子级编排。多个具名提供方可以在该约定背后共存。

## 概述

使用 `dsh-subagent` 把工作委派给具名子 agent、收集结果，并在整棵 subagent 树上继续具名的子级对话。一个组合可以并排提供进程内、ACP（Agent Client Protocol）、SDK、Codex 或 Claude Code 子级。需要单个结果时选择一次性子级；需要后续消息与中断能力时选择可继续子级。你还可以检查可用子级及其模式、活动状态与谱系，而无需加载或恢复它们。启用时需要至少一个受支持的子级后端和一个委派工具。

## 目录

- [服务 API](#service-api)
- [配置](#configuration)
- [能力](#capabilities)
- [子级 preset](#child-presets)
- [持久化描述符](#the-durable-descriptor)
- [恢复子级组合](#restoring-child-composition)
- [委派深度](#delegation-depth)
- [委派策略](#delegated-policy)
- [一次性所有权与生命周期](#one-shot-ownership-and-lifecycle)
- [可继续子 agent 与 Activation](#continuable-children-and-activations)
- [父级持有的目录](#parent-owned-catalog)
- [Agent 名称](#agent-names)
- [生命周期事件](#lifecycle-events)
- [收集模型](#collection-model)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="service-api"></a>
## 服务 API

`SubagentRuntime` 具有以下操作：

| 成员 | 含义 |
|---|---|
| `registerProvider(provider)` | 按名称注册一个可信的同进程实现。注册受 effect 作用域约束；移除注册会阻止新的启动，但不会撤销已返回给调用方的运行。重复名称会明确报错。 |
| `getProvider(name)` | 返回提供方；不存在时返回 `undefined`。 |
| `list()` | 按插入顺序返回提供方名称。 |
| `start(name, request)` | 校验普通调用方请求，解析其已分离的 `one-shot` 描述符，然后等待提供方发布真正的一次性子 agent。兑现时返回由持有方拥有的 `SubagentRun`；提供方负责拒绝发布时的启动回滚，发布后的轮次故障或基础设施故障则通过该 run 结算。可继续子 agent 绝不通过此操作进入。 |
| `retainFailedCleanup(parent, run)` | 把前台失败清理移交给原服务与确切父级。后续准入与服务释放会等待它；持有者拥有的后台 run 保留原控制。拒绝其他运行时或父级的句柄。异步观察返回的释放确认。 |
| `startContinuable(spec)` | 建立一个持久化的可继续子 agent，并投递其初始提示词。子 agent 的 inbox 一接受该提示词，调用就会兑现为 `{ childId, name, messageId }`，无需等待轮次开始，也无需等待消息写入会话日志。在此之前发生的任何失败都会使调用被拒绝，不返回任何 id，并完全回滚该子 agent，包括其同级名称预留。`spec.name` 申请一个在创建者的子级中唯一的持久化名称——以字母开头的 1–32 个小写字母、数字或连字符，且不得为 `lead`——省略时选择第一个空闲的 `agent-N`；兑现的 `name` 是面向模型的、相对树 root 的路径，当 root 之下任一环节未命名时则为子级会话 id。如果在线注册表或已配置的持久化已经占用调用方预留的 `childId`，则拒绝该身份。要求 `ctx.agents`、会话持久化以及具备 `prepareContinuable` 能力的提供方。准备期间更换注册会使启动以 `PROVIDER_CHANGED` 失败。 |
| `sendMessage(sender, targetId, content, { signal })` | 把一条模型撰写的消息从确切在线的 `sender` steer 到其 subagent 树中的另一个成员——root、同级、更深的后代或发送方自己的父级——并返回被接受的 `MessageId`。发送方必须是在线的树 root 或驻留的可继续成员；目标必须属于同一棵树且不能是发送方自身。运行中的目标在最近的 step 边界准入该消息；空闲目标开启新轮次；不驻留的成员在共享树 root 之下冷恢复，而不要求其自身创建者在线。服务从发送方推导持久化的 `{ kind: 'agent-message', form: 'relay', senderSessionId }` 归属，绝不把它当作权限。宿主协议（浏览器 prompt、Teams）通过 `src/internal.ts` 中符号键的内部适配器（`queueHostSubagentPrompt`）把消息排成独立的直接子级轮次，而不是伪装成 Agent 发送方；该路径在投递前准入上传形态的图片，已解析为纯文本的子级模型会在不创建部分用户消息的情况下拒绝图片。要求 `ctx.agents`；冷恢复还要求会话持久化。 |
| `rootOf(caller)` | 解析调用方 subagent 树根部的确切在线 Agent。从未成为 subagent 成员的调用方自身就是 root；成员的 root 只在该确切 root Agent 在线时保持可达。调用方陈旧、或成员的树 root 不在线时以 `UNAUTHORIZED` 拒绝。 |
| `namesOf(agent)` | 报告一个在线成员及其直接创建者的面向模型名称：root 报告 `lead` 且无父级；成员报告其以斜杠分隔的路径——历史目录环节未命名时为其原始会话 id——其创建者的名称按同一规则报告。 |
| `resolveName(caller, name, signal?)` | 把一个面向模型的名称或会话 id 解析为它所寻址的持久化成员 id。`lead` 指调用方的树 root，以斜杠分隔的路径从 root 起沿已提交目录名称逐级解析；未命中任何已提交条目的简单名称退回原始会话 id；未命中的斜杠路径以 `AGENT_NAME_NOT_FOUND` 拒绝。解析不授予权限——`sendMessage()` 会重新校验树成员关系。 |
| `interrupt(targetSessionId, authority)` | 凭人类出示的持久化父级地址 `{ kind: 'user', parentSessionId }`，或确切在线的祖先 Agent `{ kind: 'ancestor', agent }` 进行授权，中断一个在线可继续子级的当前轮次。准入判定同步完成，但取消异步生效：该操作发出 `Agent.cancel(cause, { keepInbox: true })` 后立即返回，不等待目标观察到信号。尚未领取的待处理 inbox 工作、Activation 和已发布的后代均会保留；已经领取到被中断轮次中的工作不会重新入队。目标不存在时视为已接受的空操作；错误的父级地址，或陈旧、指向自身、并非祖先的调用方，会以 `UNAUTHORIZED` 被拒绝。 |
| `drainContinuableDescendants(parents)` | 在由 host 拥有的确切在线父级 Agent 之下关闭准入，只停止这些父级可见的可继续后代；等待已在这些根节点下获准的物化过程完成发布或回滚后，再按子级优先顺序释放所选的各棵树。该截止状态会持续到每个确切父级离开注册表；无关的父级树仍在线，管理器全局准入仍保持开放。 |
| `drainContinuableChildren(parent, childIds)` | 只释放一个确切在线父级的具名驻留可继续直接子级，并递归保持子级优先顺序。它不关闭准入、不影响同级子级，缺失的 id 视为空操作；若驻留子级属于其他父级，则拒绝。这是拆卸操作，因此与 `interrupt()` 不同，它不会保留待处理的 inbox 工作。 |
| `listChildren(parentSessionId, signal?)` | 按 `createdAt`、再按 id 的顺序列出由会话支撑的直接 subagent，包括其 `one-shot`／`continuable` 模式、`running`／`inactive` 活动状态、根据 origin 分类得出的一层 `hasChildren` 提示，以及每个子级的诊断信息，且不会加载或恢复它们。该操作直接读取在线会话存储和可选的会话持久化（没有持久化时只枚举在线子级），并要求已挂载 `sessionProjections` 注册表；不要求 `ctx.agents`、继续执行管理器或任何查询服务。冷 inspection 的接纳最多为 10,000 个候选和 16 MiB 序列化 header；超大列表会在逐项读取开始前以 `SUBAGENT_LIST_CAPACITY_EXCEEDED` 失败。 |
| `listDescendants(rootSessionId, signal?)` | 从同一份在线优先语料按稳定 pre-order 展平根的完整会话树，并为每个 subagent 条目附加持久 `parentId`、相对根的 `depth`，以及以斜杠分隔的目录 `path`——当该成员或 root 之下某个祖先未记录名称、或其创建者目录不可读取时缺省。普通会话与一次性 child 仍作为遍历节点，因此其下的可继续后代仍可发现。身份、diagnostic、依赖与取消约定均沿用 `listChildren()`。 |

浏览器目录、提示和中断请求保留最初授权的协作提供方。提供方撤下会取消等待中的读取和 inbox 接受前的投递；替换后的提供方不能接管旧请求。目录读取会在撤下后扣留数据，控制请求返回 `collaboration-forbidden`，原因为 `gateway-unavailable`。调用方取消仍返回 `gateway/cancelled`。已接受的消息仍由继续执行管理器拥有。

`SubagentStartRequest.label` 是由会话支撑的一次性 child 所使用的可选简短持久化显示标签。面向模型的委派会提供其已有的 `description`；底层调用方无需凭空构造展示元数据。可继续启动始终携带自身的必填标签。`signal` 是必填项，也是一次性 `start` 的规范取消通道。发布前中止会使 `start()` 在回滚后拒绝；发布后中止会取消已返回 run 的剩余轮次工作，但不会隐藏其 id。请求还可以选择模型、要求结构化输出、限制委派深度、或选择子 agent preset。对于可继续启动或 Agent 间消息，调用方信号只负责 inbox 接受前的查找、物化和准入；此后，Activation 由管理器独立拥有，因此调用方取消既不会取消已接受的轮次，也不会 dispose（资源释放）子 agent。

Agent 消息的权限是共享的树成员关系：发送方必须是确切在线的 root Agent 或驻留的可继续成员，目标必须是同一棵树中的另一个成员。成员关系来自驻留 Activation 记录的谱系，或者——对缺席目标而言——重建前经各创建者已提交目录逐级验证的持久化创建祖先链；冷恢复的成员加入在线 root 的驻留，不要求其自身创建者在线。准入会在最终无 await 的 inbox 准入区间再次校验，因此在物化期间被注销的 root 无法授权投递。记录下来的 `source` 只说明谁提供了所投递的消息，不授予任何权限；`resolveName()` 也只是把名称映射为会话 id，同样不授予权限。

同进程请求、描述符、结果和事件 payload 都是可信的类型值，并按不可变约定借用。服务不会克隆或冻结它们；序列化和不可信输入校验属于真实的进程、worker、持久化和模型边界。

<a id="configuration"></a>
## 配置

| 配置键 | 约定 |
|---|---|
| `maxContinuableActivations` | 单个运行时中驻留及正在物化的可继续 Activation 正数安全整数上限；默认 `128`。 |
| `maxContinuableActivationsPerParent` | 同一个直接 parent 会话所拥有的驻留及正在物化的可继续 Activation 正数安全整数上限；默认 `32`。 |
| `maxActiveSubagents` | 共享一个在线 subagent 树 root 的驻留加物化中可继续 Activation 正数安全整数上限；默认 `8`。 |
| `maxDepth` | 提供给未自行配置深度的委派工具的非负安全整数委派深度；默认 `1`。 |

插件以同一 `Config` schema 注册 `subagent` 设置段，并将其 `cordis.yml` 条目作为组合 `base`；user 层中出现的字段覆盖该条目，重置则清除覆盖。`maxDepth` 默认 `1`，在委派工具自身配置省略深度时为其提供深度。显式工具深度（包括 `provider-managed`）优先。深度 `0` 禁止经继承此设置的工具委派；深度 `1` 只允许直接 child。变更在下一次委派尝试时生效。直接调用服务的调用方仍自行提供可选的请求深度。

项目管理者只能通过 Gateway 设置编辑 `maxDepth` 和 `maxActiveSubagents`。其他成员不能写入；持续激活预算继续由部署管理。Web 插件设置卡片提供这两个限制的独立重置和帮助。

物化会在创建或恢复 Agent 前预留两个驻留配额。超过任一上限都会以 `ACTIVATION_CAPACITY_EXCEEDED` 拒绝；回滚或 Activation 最终 dispose 会释放配额，持久化但不活跃的 child 会话不占用配额。

`maxActiveSubagents` 限制一棵 subagent 树内的存活可继续 Activation——与上述驻留配额是独立的轴。配额池以 `rootOf()` 解析出的确切在线树 root 为键：root 开启一个由其准入的所有成员共享的池，而 root 自身永远不是驻留 Activation，因此不占用槽位。新建与冷恢复在重建 Agent 前预留槽位，清理在句柄 dispose 后归还槽位。等待中的成员、待处理 inbox 工作和正在停止的 Activation 仍占用槽位。发往驻留成员的消息复用其槽位。一次性和外部提供方运行不受此限。深度仍是委派工具的独立策略。

每次新建或冷恢复 Activation 前都会采样当前 `maxActiveSubagents` 值。调大后既有树可准入更多 child；调小则驻留 child 继续运行，并在用量低于上限前拒绝新的准入。容量满时，新建或冷恢复以 `ACTIVATION_LIMIT_REACHED` 拒绝（浏览器 prompt 收到 `subagent/delivery-unavailable`）：等待某个 child 结束，或继续使用现有 agent。准入不排队，因为等待后代的 parent 不得等待自身占用的槽位。槽位是进程本地的，不约束累计会话历史或 token 用量。

<a id="capabilities"></a>
## 能力

启动时功能通过 `provider.capabilities` 声明，因为服务必须在创建子 agent 前拒绝不受支持的一次性请求：

- `outputSchema`：强制执行结构化最终结果，一次性与可继续启动均适用；
- `depthLimit`：强制执行 `maxDepth`；
- `agentPreset`：挂载独立选择的子 agent preset；
- `agentOptions`：覆盖受支持的子 agent 模型设置。

每个进程内子 agent 都通过一次 `applyChildComposition(childCtx, parent, composition)` 调用完成组装：要么挂载子 agent 独立选择的 preset，要么加入父级的 agent-preset 组合，然后再应用子 agent 持久化描述符中的覆盖项。加入父级组合正是子 agent 获得能力的途径：所有面向模型的行都位于 agent 平面，完全没有加入任何组合的子 agent 抵达模型时会看到空的工具注册表（见 [`dsh-agent-preset-registry`](../../preset/agent-preset-registry/README.zh.md)）。将父级作为参数是刻意设计：这让“组装子 agent 却不做该加入”在各调用点无法表达，而这正是这一次调用所要杜绝的缺陷。未组装 preset roster 的部署不加入任何组合、也不需要加入；其面向模型的行位于宿主组合中，子 agent 已能通过工具注册表的全局层解析到它们。

`childSessionMeta()` 把所加入的 preset id 记在子 agent 的持久化 header 上，理由与顶层会话记录自己的那一个相同：preset 决定了模型所见的工具 schema 与提示段，因此冷读子 agent 的历史时必须重建那份组装，而不是部署默认值。独立选择的 preset 提供自己的 id；否则该值从父方**活着的** scope 链读取，而不是从父方 header 读取，因为在空白期切换过 preset 的父方运行在更新的那份组装上，而它的 header 仍写着旧的那个。

<a id="child-presets"></a>
## 子级 preset

进程内 spawn 接受独立的 `agentPreset`；fork 与外部后端会拒绝该选项。未做选择时，本地子级加入父级当前的 preset 修订版；显式给出 id 时会挂载当前已挂载的修订版，即使该 id 与父级相同。模型选项通过 [`dsh-tool-subagent`](../tool-subagent/README.zh.md) 配置，persona 与工具在 [preset 组合](../../preset/agent-preset-registry/README.zh.md)中配置。冷恢复会保留历史子级描述符中记录的 persona 与工具限制。

可继续创建对应可选的 `SubagentProvider.prepareContinuable?()` 方法：方法是否存在就是能力检查，因此服务会在没有该方法的提供方上拒绝已配置的可继续启动，而具备该方法的提供方仍可服务普通一次性委派。该方法只返回已分离的 `ContinuableCreateSpec`（`{ seed? }`）。它只是数据，不携带任何能力：不包含 Agent、`AgentHandle`、提示词投递、结果、dispose 或恢复操作。准备完成后，身份预留、组合、Agent 创建、提示词投递、冷恢复、所有权和 dispose 均由继续执行管理器负责。一次性 `SubagentRun` 表示一次可 dispose 的前台委派，只有一个结果，且没有冷恢复操作。服务可以针对不同的同级子 agent 并发调用同一提供方：每次启动或准备都拥有各自的可变状态和取消路径，一项操作的失败、结果或清理不得使另一项操作结算或释放。提供方可以在内部按自身容量排队，但不得改变这项独立性约定。

当提供方声明该能力时，可继续启动也可以携带 `outputSchema`：管理器会附加进程内一次性运行使用的同一套作用域 `structured_output` 捕获（`src/structured.ts` 中的 `attachStructuredRuntime`，与 in-process driver 包共享）。该 schema 限定单次 Activation 的结果约定，因此持久化描述符不含它，冷恢复也不会恢复它。只有当权威工具结果接受了 schema 合法的调用、且子级的 inbox 队列与其拥有的后代均为空时，捕获才会提交；子级输入从捕获暂存到该结果期间保持关闭，调用被拒时重新开放。结束时没有已提交捕获的子级按 `error` 结算，已提交的值以 `Structured result: <JSON>` 随结算通知送达。

<a id="the-durable-descriptor"></a>
## 持久化描述符

该 Service Definition 拥有版本化的 `subagent/descriptor` 会话事件词汇（`src/descriptor.ts`）：`snapshotSubagentDescriptor()` 会在提供方工作之前校验并分离记录，`foldSubagentDescriptor()` 则会在从已加载子 agent 日志中恢复描述符之前，校验当前版本的完整 payload。每次由本地会话支撑的启动都会追加一个带有提供方名称与生命周期 `mode` 的描述符。`one-shot` 描述符可以携带调用方拥有的可选持久化显示 `label`；`continuable` 描述符要求其持久化创建标签，并另外记录已解析的子 agent `agentOptions.provider`／`model`，以及用于从持久化存储恢复的可选 `persona`／`toolFilter`。这些是显式字段，绝不是可通过合并扩展的 `AgentOptions` 对象，因此无关的扩展值不会破坏继续执行。描述符省略 `subagentDepth`（持久化 header 的 `delegationDepth` 是单调下界）和 `outputSchema`（单次 Activation 的结果约定）。该事件只进入日志：不含 `surfaceOp`，不进入模型历史，并由仅追加日志跨压缩（compaction）保留。格式错误的当前版本 payload 属于损坏；本运行时无法对不受支持的版本进行分类。

<a id="restoring-child-composition"></a>
## 恢复子级组合

独立选择的 spawn 会在其第一个自有 `subagent/descriptor` 之前记录 `agent-preset/selected`。冷恢复会排除继承的事件前缀并校验该顺序，然后从既有的 `agentPreset` 投影中读取 preset id。挂载该 id 不要求原 subagent 提供方仍然注册。所选 preset 缺失或损坏会拒绝恢复，而不会回退到父级或部署默认值。

首个自有描述符之前没有该选择记录时，冷恢复优先继承当前在线的实际创建者组合。创建者离线时，可使用匹配的在线根 Agent 组合或已记录的本地 preset。缺少能提供原执行目标的在线组合时，拒绝恢复 SSH 子会话。头部的 preset ID、继承来的选择和描述符之后的选择均不构成独立选择。独立冷恢复使用当前发现的 preset。SSH 子会话的初次委派与冷恢复均要求记录目标上有在线的组合所有者，并且已选择的 preset 在该所有者获授权的 realm 中有活动挂载。

<a id="delegation-depth"></a>
## 委派深度

该 seam 拥有 Service Provider 和 Consumer 共享的深度词汇：`AgentOptions.subagentDepth` 声明、`assertSubagentMaxDepth` 和 `delegationDepthOf(agent)`。持久化的 `SessionHeader.delegationDepth` 具有权威性且单调：运行时选项可以增大委派深度，但绝不能将其降到这个下界以下，因此恢复后的子 agent 不会被重新计为顶层。

`inheritsParentContext` 只用于描述，不能强制执行。它仅说明子 agent 是否能看到父级已完成的对话历史（`fork` 可以；`spawn` 和各进程外一次性提供方不可以），不表示是否继承工具、服务或权限。

<a id="delegated-policy"></a>

<a id="delegated-policy"></a>
## 委派策略

两条进程内委派路径都会通过共享的子 agent 辅助函数，在委派边界固定子 agent 的权限范围。`captureDelegatedPolicyOverrides(parent)` 会为父会话的显式沙箱覆盖项（`sandboxPolicy.overrideOf()`）创建快照，并在审批能力已组合时将子 agent 的审批策略固定为 `'never'`，无论父级自身采用何种策略。这样，被委派的子 agent 只能在继承的沙箱范围内行动，每次审批请求（例如 `sandbox_permissions` 升权）都会被确定性拒绝，而不会等待无人处理的提示（这两个服务都是可选的 `ctx.get` 消费方）。`appendDelegatedPolicyOverrides()` 则在未发布的设置阶段、在任何 fork 种子之后，把每个值写入子 agent 自己的日志。因此，新捕获的策略会覆盖种子中的陈旧状态，而子 agent 的生效策略始终可以仅凭其日志重建。捕获的执行作用域经已挂载的执行权限写入器（`inherit`）落盘，它会在第一条 scoped 事件之前补发 `gateway/scoped-execution` 读者准入；沙箱与审批固定项作为 `source: 'delegation'` 的 `sandbox/mode` / `approval/policy` 事件写入。沙箱的部署默认值绝不复制：未切换的父级不会记录 `sandbox/mode`，其子 agent 会动态跟随部署默认值。可继续启动会在第一次 await 前捕获策略，并且只为全新物化写入这些委派事件；冷恢复只会重放已持久化的委派事件，不会重新捕获父级策略，因此创建之后的父级切换绝不会追溯性地改变持久化子 agent。每个进程内子 agent 还会收到一条作用域内的运行时上下文声明（`subagent:delegation`），告知其权限范围已固定，需要更宽访问的任务应以上报限制收尾，而不是重试。参见[一次性](../../../.agents/notes/implemented/feature/2026-07-25-subagent-policy-inheritance.zh.md)与[可继续](../../../.agents/notes/implemented/feature/2026-08-10-continuable-subagent-policy-inheritance.zh.md)两篇委派策略 Agent Note。

`requiresParentModelControl()` 判断 Context 是否已安装或要求模型授权、资源准入或执行权限。SDK 和 Codex 提供方据此保留父级控制；注册或实际 Agent Context 满足该条件时，`assertExternalModelExecution()` 拒绝不透明外部执行。预留外部进程或轮次不能建立逐请求的策略、容量和用量归属。ACP 和 Claude Code 成员路由使用 `llm/orchestration`；不受支持的受管轮次在模型准入前拒绝执行，容量耗尽时也遵循此规则。缺少必需模型策略仍返回 `MODEL_POLICY_UNAVAILABLE`。受管运行时使用进程内后端、受管 SDK 子运行时或[具有父级模型控制的 Codex](../subagent-codex/README.zh.md#configuration)。Claude Code 和不透明 ACP 仍不受支持，独立外部组合仍可使用。

<a id="one-shot-ownership-and-lifecycle"></a>
## 一次性所有权与生命周期

`provider.start(request): Promise<SubagentRun>` 是所有权转移边界；委派工具也会在其由 Task 支撑的一次性后台路径中使用它。兑现前，提供方拥有设置过程，并且在任何失败路径上都必须取消、回滚并使尚未发布的资源完全停稳。兑现后，run 的所有权转移给调用方；调用方必须在每条路径上调用 `dispose()`。剩余提示词和轮次工作属于 `SubagentRun.result`。

`SubagentRun.result` 兑现为 `{ output, structured?, diagnostic?, stopReason }`。子 agent 级失败会以非 `completed` 原因兑现；只有 seam 无法表示的基础设施故障才可以拒绝。提供方可以为非完成结果附加安全的 `diagnostic`：它会先排除工具输入、文件内容、环境值、凭证与原始协议载荷，并把完整文本限制在 4096 个 UTF-8 字节以内。共享结果类型不定义提供方类别或生命周期阶段：进程外提供方可以从锁定版本产品提供的结构化事实与已观测的进程结果派生固定展示文本，而消费方只负责原样呈现，不解析该文本。该字段不是 assistant 输出；消费方会将它分开呈现，它也不会进入 `subagent/end.lastAssistantMessage`。`dispose()` 是幂等的，会取消剩余工作，并等待结果结算以及子 agent 资源完全停稳。result 的拒绝只通过 `result` 本身报告；只有独立的资源释放失败，才会使 `dispose()` 被拒绝。`output` 与 `subagent/end` 事件的 `lastAssistantMessage` 使用导出的 `AssistantOutputFold`／`finalAssistantOutput` 辅助函数选取子 agent 最后一条非空 assistant 消息；若没有这类消息，则选取其累积的 assistant 文本。子 agent 两种输出均未产生时，`output` 为 `[]`，该事件字段缺省（终态结果约定归 [`SubagentResult`](../../../docs/subsystems/subagent.zh.md#the-terminal-result-subagentresult) 所有）。

本地运行会在 `start()` 兑现前发布普通的子 agent／会话，把该共享会话 id 作为 `SubagentRun.id` 返回，以 `SubagentRun.localAgent` 公开准确的子 agent，把 `request.parent.session.id` 记录到子 agent 的 `parentSession` header，并在其初始轮次内追加已解析的描述符。远程提供方则生成 parent 作用域的生命周期 id，并返回 `localAgent: undefined`；由于没有本地 child 会话，其一次性运行不会进入基于追踪的枚举结果。

一次性清理被拒绝后保留原始持有者。未完成与已成功的释放仍然共用；再次调用可以重试被拒绝的后端拆除或资源完成，不会启动新的子级（[SDK 资源所有权](../../../.agents/notes/implemented/architecture/2026-10-24-sdk-subagent-process-ownership.zh.md)）。 前台调用方在放弃句柄前，通过 `retainFailedCleanup(parent, run)` 移交失败清理。运行时把这份清理保留在确切父级之下；目录发布失败时自动移交。同一父级再次启动时先重试已交回的失败；持续失败时拒绝新分配。并发重试共用一次尝试。收集重试或等待重试期间交回的清理会在提供方派发前再次检查。服务释放也会等待新移交的清理；其空闲释放检查会保留到清理结束。即使 Session id 相同，重新创建的 Agent 也拥有独立归属。

运行时移除后，已接管的失败仍在原父作用域中保留空闲释放否决与恢复注册。替换运行时为该确切父级分配更多工作前，会等待原清理。父作用域退出会重试保留清理，并等待此期间新增的移交，包括来自已退役运行时的操作。已有恢复通过 `subagent/cleanup-retain` 接收原所有者的重试操作；句柄仍归原所有者。正在退出的父级不新增注册。未被接收的迟到移交启动原租约的合并重试；失败继续保留占用。其他父级保持独立。

前台工具通过内部 Host 适配器 `withSubagentForeground()`，把结果收集及失败清理移交保持在原服务的等待范围内。撤下会先等待该 Consumer，再重试已接管的清理。

运行时撤下会拒绝新启动，取消尚未结束的目录准备与提供方启动，并在这些操作结算后才移除空闲释放检查。取消后收到的提供方发布会先释放再拒绝；回滚失败移交给保留清理。run 发布给持有者后，运行时撤下不会改变其调用方取消信号和所有权。

工作目录准备与清理完成后，在后端派发前立即检查调用方取消状态与确切的提供方注册。重新注册同一提供方对象不能授权先前等待的请求。见[准入清理决策](../../../.agents/notes/implemented/bug-fix/2026-11-01-subagent-admission-cleanup.zh.md)。

<a id="continuable-children-and-activations"></a>
## 可继续子 agent 与 Activation

同一参与者使用相同的请求 ID 和内容重试时，即使原实例已释放，浏览器也会收到首次入队的消息 ID。同一 ID 对应不同内容时会被拒绝。Host 返回回执前会核对父子关系，只使用子会话自身的日志。

每个可继续子 agent 都有一个持久化 Session，并且同一时刻至多有一个进程内 **Activation**。Activation 表示重建后的子 agent 的一次驻留时段，不是请求、结果、取消或 Task 的边界。Agent inbox 是唯一的轮次队列，因此驻留归继续执行管理器，所有轮次排序与执行归 agent loop（智能体循环）。任何可继续路径都不会创建 Task 或中间的承载结果的包装层。

管理器根据 Agent 的完全停稳状态和所拥有的子级集合推导三种内部驻留状态，而不维护第二套状态机：running 表示存在正在进行的准入、尚未结束的轮次，或会唤醒 Agent 的 inbox 工作；waiting 表示 Agent 已完全停稳，但仍拥有至少一个尚未 dispose 的子级；settled 表示 Agent 已完全停稳且所有拥有的子级均已 dispose，此时管理器会 dispose `AgentHandle` 并移除 Activation。模型撰写的 `sendMessage()` 经 Steer 可达发送方树中的任何其他成员：运行中的目标在最近的 step 边界准入，空闲目标开启新轮次，不驻留的成员在共享树 root 之下冷恢复出一个新的 Activation。宿主协议 prompt 通过内部适配器保留 Queue 路径（`Agent.followup()`，一个后续 FIFO 轮次）。

管理器预留子 agent 身份、解析持久化描述符，通过私有的 activation-owner 作用域调用 `ctx.agents.create()`（冷恢复时为 `ctx.agents.resume()`），把返回的 `AgentHandle` 安装到 Activation 中，建立任何可继续父级所有权，然后提交提示词。冷恢复绝不通过提供方分发，因为持久化会话已持有初始前缀，折叠后的描述符即是全部重建输入。

### 外部运行时成员

运行时位于 harness 之外的提供方（Claude Agent SDK、Codex app-server、具备续接能力的 ACP agent）也可以承载可继续子级：`prepareContinuable` 标记该能力且只提供 detached 数据，continuation 管理器仍然拥有进程内子 Agent。提供方再注册一条 `LlmAdapter` 路由并声明 `agentRouteDefaults`，使成员的每次模型调用都成为外部耐用会话上的一个轮次，按子级的 Session id 经 `GenerateOptions.sessionId` 寻址。

`@deepseek-ai/dsh-subagent/external` 承载共享成员机制：仅追加的 JSONL 绑定存储（子会话 ↔ 外部会话，含待决提示词与已消费游标）、尾随用户提示词窗口，以及恢复规则——已完结的外部答案直接重放不重发，可证未送达的提示词重发一次，不可证的结果以 `EXTERNAL_TURN_OUTCOME_UNKNOWN` 丢弃而不冒重复投递的风险。

`ExternalBindingStore.selectModel()` 在发布前持久化不可变的 `ExternalModelSelection`：原生认证，或一条已注册的上游提供方／模型。`modelSelection()` 在重载后返回分离的值；冲突、格式错误或晚于绑定的选择会被拒绝。提供方必须拒绝给旧原生绑定赋予新的模型权限。

`resolveChildExecution` 由实际 Agent 的 Session 选择工作区及执行目标；`externalMemberAgent` 拒绝没有活动所有者的模型请求。外部绑定在首次启动前记录规范 cwd 和目标，恢复时拒绝变动。存储损坏或读取失败会阻断执行，不能当成空存储新建成员；没有目标证明的旧绑定仍保留，但不能自动恢复。

空闲会话释放会等待待处理委派与仍被持有的单次运行，包括结果结算后的资源处置。可继续子级的物化与驻留也会阻止释放。删除预留会拒绝新的委派，普通停止与取消仍保持原有行为。

提供方确认轮次身份后，共享驱动器先把它写入待决记录，再接受完成结果。缺少该身份的旧记录不能仅凭提示词文本匹配获得推断出的完成证明。

### 结算投递

当一个驻留 Activation 结算时，管理器会在父级自身的轮次流中告知该子级持久化的直接父级：这个子级已经产出它将产出的全部内容。对于每个已经向调用方返回过 id 的子级，管理器都会无条件投递结算通知，不考虑该子级是否曾向父级发过消息。最需要说明结局的终止情形，包括达到 token 上限、模型失败、取消或拆卸，恰恰是子级根本没有机会选择的那些情形。在第一条消息被接受之前就回滚的物化保持静默，因为那位调用方已被告知该子级未建立。消息会携带该 epoch 的终止原因、它产出过的最终 assistant 内容、已提交结构化值的 `Structured result:` 序列化块、以及存在时的提供方安全诊断，以及持久化来源 `{ kind: 'subagent-settled', form: 'notice', stopReason, senderSessionId: <child-id> }`——与子级自撰的 `subagent-report` 是不同的来源 kind，因此 transcript（文本记录）绝不会把运行时写下的话算到子级头上。

有两条顺序规则让这条投递可靠而非侥幸，它们也正是这件事属于管理器而非外部 `subagent/end` listener 的原因。第一，发送发生在子级所有权释放**之前**，此时父级仍然计入该子级，因此在结构上不可能被判定为已结算。第二，如果父级本身也是驻留 Activation，该消息会采用与子级发给父级的消息相同的唤醒准入记账。这样，从同步发送消息到负责准入该消息的 microtask 运行之间的窗口，不会被误判为完全停稳——`Agent.status` 会把上下文维护折叠成 `idle`，而维护期间的唤醒发送只会预置一次延后唤醒。缺少其中任一条规则，父级都可能在通知仍留在 inbox 时被 dispose，而 `cancel()` 会清空该 inbox，于是通知被静默丢失。

空闲父级会以一个普通的后续轮次收到该通知。繁忙父级则被 steer 到其最近的 step 边界，因此同时结算的多个子级只消耗一个 step，而不是各自一个轮次；采用 steer 而非 inject 还意味着：即便驱动在状态读取与发送之间退出，该消息仍会被认领。如果父级所在的谱系已经开始排空，该通知会通过 inject 投递，且完全不会唤醒父级。对已经完全停稳的父级调用 `Agent.followup()` 会开启新轮次，而 `cancel()` 不会预先阻止之后开启的轮次；因此在拆卸期间唤醒父级，会让宿主即将 dispose 的 Agent 多执行一次模型请求，而且树的每一层各一次，因为每层自己的通知又会唤醒上一层。被 inject 的消息会送达仍在读取自身 inbox 的父级，而无论如何日志都会记录这份记账；但它不会比该父级自身的 dispose 活得更久：`AgentHandle.dispose()` 是一次 `keepInbox: false` 的 cancel，会持久地取消尚未被认领的通知。因此 resume 后的父级没有待处理通知可读：`list_agents` 只告诉它有哪些子级、各自是在线还是仅存于存储；结局本身留在子级自己的 Session 里，一次 `send_message` 会通过 resume 该子级把它取回。已离开注册表的父级不算错误：通知被丢弃，子级自身的 Session 仍是持久记录。投递绝不会阻塞或使拆卸失败——发送被拒只会记录日志，因为为了重试一条通知而保留子级，会把它的整条祖先链永久钉在 `waiting` 上。 headless 宿主会重复执行 `agent.whenIdle()` 与 `waitForChildren(agent)`，直到子代理工作全部结束且父级在子代理检查期间保持 idle、Session 序列不变，使完成通知能够驱动父级的最终作答。

受继续执行管理的父级 Activation 会在子 agent 能够运行之前，把每个子 agent 的会话 id 记录到 `ownedChildren` 集合中，并且只有在每个所拥有的子 agent Activation 完成 `AgentHandle` dispose 之后才会 dispose（子先于父）。拆卸会先自顶向下传播 Agent 取消，再等待缓慢的后代，而 handle 释放仍保持 child-first。顶层及其他非继续执行的 Agent 没有 Activation，处于该等待图之外。最终结算会在 dispose handle 前等待 best-effort 的 `ctx.sessions.flush(child.session)`。监听器拒绝会被记录，但不会使 Activation 失败，因为监听器参与本身不能标识持久化后端；因此恢复时的持久化状态仍可能缺失或陈旧。

本运行时通过 Agent 注册表绑定安装 Workspace 归档监听器。监听器报告任意深度的运行中子代理后代，并以父级原因逐个取消；空闲的中间节点保留血缘关系，独立 fork 不在其中。一个子级取消失败时会报告错误并继续取消同级，即使抛出的值无法渲染。卸载绑定会注销两个监听器。

<a id="parent-owned-catalog"></a>
## 父级持有的目录

同一次列举中，同级子智能体共用一次父级目录查询。即使已有父子关系成环，遍历后代也会排除起始智能体。

子 agent 创建成功后，会把一条 `subagent/catalog` 事实追加到父级 Session。一次性本地创建在提供方返回后记录；可继续创建在初始消息完成 inbox 准入后、返回子级 id 前记录，并把申领的同级名称写入一条 version-3 `continuable` 叶条目。没有本地子会话的外部执行改为记录一条 version-2 `external` 叶条目，携带提供方铸造的 id 与调用方标签，使后代发现能把远端工作与本地子级一并列出；来自同步目录的 version-1 `unknown` 条目同样作为叶被接受。失败会释放子级而不发布补偿性 catalog 事件。一次性 catalog 追加失败会使该 run 被拒绝并保留 catalog 错误；dispose 失败通过受隔离的文本转换单独记录。`subagentCatalog` 投影排除 fork 继承的事实，并通过 Session 观察与客户端快照中的 `projections.values.subagentCatalog` 暴露直接子级列表。无效的自有 catalog 负载（包括不支持的版本）会拒绝投影恢复。其不可变存储与检查点校验使用 [`dsh-chunked-list`](../../util/chunked-list/README.zh.md)。视图按父级 catalog 事件顺序输出，D 条事实耗时 O(D)。排序、持久化成本与备选方案由[父级目录决策](../../../.agents/notes/implemented/architecture/2026-09-01-parent-owned-subagent-catalog.zh.md)记录。

<a id="agent-names"></a>
## Agent 名称

第 3 版目录条目随子级记录保存 `name`。第 0 至 2 版条目可以没有该字段。名称在同级中唯一，由 1–32 个小写字母、数字或连字符组成，以字母开头。`lead` 为根节点保留。`startContinuable()` 在启动流程首个 await 之前同步申领 `spec.name`，因此并发创建的同级不可能共用同一名称；非法名称以 `INVALID_AGENT_NAME` 拒绝，已占用名称以 `DUPLICATE_AGENT_NAME` 拒绝，省略时选择第一个空闲的 `agent-N`。回滚释放申领；目录提交使其持久化。成员的完整面向模型名称是从 root 起的同级名称以斜杠连接的路径——`reviewer/checker`——而位于历史未命名环节或之下的成员则报告其会话 id。会话 id 仍是路由、持久化与鉴权所用的执行身份；名称只是成员相互寻址的方式，因此 `resolveName()` 从在线 root 读取已提交目录，且不授予权限。

<a id="lifecycle-events"></a>
## 生命周期事件

服务会为每次一次性运行以及每个已驻留的可继续 Activation 时段发出一对 `subagent/start`/`subagent/end`，因此可继续子 agent 可用与一次性运行相同的词汇观察，且不会暴露管理器是物化、唤醒还是冷恢复了它们。对于一次性启动，它会在同步的 `subagent/start` 之前附加结果观察器，因此即使子 agent 已经结算，也仍会先产生 `subagent/start`，再产生 `subagent/end`；在驻留前失败的可继续时段不会发出这对生命周期事件中的任何一个。这对事件共享由服务生成的 `runId`；`local` 标志根据提供方返回的确切 `localAgent` 是否存在取得快照（可继续子级恒为 true），因此观察器不会根据可复用的提供方名称或会话名称推断运行身份或本地性。`provider` 字段包含子 agent 初次创建时记录的提供方名称，不表示该提供方当前仍在注册：已接受的一次性 run 可在提供方移除后才结算；冷恢复时段会从描述符读取初始提供方名称，不会调用或注册该提供方。

运行事件受执行委派的父级作用域约束。每个监听器都独立隔离：同步抛出或返回的 promise 被拒绝时，只会记录日志，不会阻塞同级监听器或改变运行。

提供方新增和移除还会发出 `subagent/provider-added` 与 `subagent/provider-removed`。面向模型的工具等消费方使用这些事件，因为 Cordis 可能并发加载同级插件；配置顺序不能证明注册顺序。

可继续子级不会创建 `SubagentRun` 或 Task。继续执行管理器为每个驻留子会话直接拥有一个仅存在于当前进程的 Activation 和一个留存的 `AgentHandle`，使用 Agent inbox 作为唯一 FIFO，并从持久化描述符冷恢复。模型消息由共享的树成员关系授权：发送方必须是确切在线的树 root 或驻留的可继续成员，目标可以是同一棵树中的任何其他成员；结算通知按持久化的 `parentSession` 投递给子级的持久化直接父级，`MessageSource` 记录发送方，但不授予权限。中断权限被刻意设计得比投递权限更宽：人类出示持久化直接 parent 地址，因此即使 parent Agent 离线，在线 child 仍可被停止；Activation 物化时记录的任何确切在线 ancestor 也可以停止其后代，因为停止一个轮次是幂等的，且不投递任何内容。

当 `ctx.sessionProjections` 可用时，服务会注册两个投影单元。`subagentTiming` 会在每个描述符处重置，使 fork 种子中的祖先工作不会计入 child 总量，随后累加 `turn/start` → `turn/end` 活跃时间，并为未结束的轮次保留同一切面的 `active.since` 和 `active.through` 边界；在该轮次保持未结束期间，`active.through` 会跟随最近折叠的事件，从而为 inactive 消费方提供保守的崩溃上界，又不会混入更新的会话元数据。`subagent` 以同样的 last-wins 重置纪律从 `subagent/descriptor` 事件折叠持久化身份——模式与创建标签——因此 fork 种子中的祖先描述符只在 child 自身的描述符覆盖之前有效；畸形或版本无法识别的载荷折叠为可序列化的 `null` 哨兵——与没有描述符的日志不可区分，且能完好通过每个 JSON 推送帧，让消费方以之替换掉手中的陈旧身份而非继续保留该身份——绝不抛错。

<a id="collection-model"></a>
## 收集模型

一次性后台结算会在结果被拒绝后释放子级，并保留结果和资源释放两种失败。无法渲染的异常值使用固定文本，不会跳过释放，也不会导致任务结果被拒绝。

面向模型的工具默认同步收集：先等待子 agent 结果，再 dispose 运行，然后才返回。一次性后台委派会在工具中注册普通 Task，其通用状态、收集和取消工具负责后续交互，并将模型提供的 `description` 持久化为可选显示标签。可继续后台委派会调用 `ctx.subagents.startContinuable()`，返回子级的持久化名称及其会话 id 与消息 id；子 agent 自 inbox 接受起就拥有自己的轮次，因此没有 Task、也没有结果 promise——调用方通过 `send_message` 工具发送后续工作，`interrupt()` 只停止当前轮次而不 dispose 子 agent，而持久化子 agent 会话仍是子 agent 详细输出的来源。只有 `ctx.agents` 可用时，继续执行管理器才会存在，而会话持久化按每项继续执行操作解析。与此独立，`listChildren()` 枚举在线会话存储与可选会话持久化的在线优先合并——持久化缺席时仅枚举在线 child，因为那时冷 child 本就无法恢复——并由已注册的 `subagent` 投影单元供给每个 child 的持久化模式与标签：在线 child 取注册表的水位快照；冷 child 先取可选投影缓存的持久化行，且仅当其 `seq` 门证明该值折叠自 child 自身后缀（fork 种子之后——自有描述符一经追加即不可变）才直接采用，否则经一次有界并发的持久化 inspect 再经注册表折叠，且 inspect 结果必须仍指向枚举时的生命周期（同 id 被重新发布的会话降级为 `corrupt` diagnostic）。缓存读取抛出异常时，不会据此作出分类判断，因为缓存只是派生数据；静默落到该权威重折。分类结果完全以投影折叠为准；列表操作本身不解析描述符。取得身份值即产出 child 行；已定局而折叠未产出身份的候选是 `corrupt` diagnostic，inspect 失败是瞬时的 `unavailable`（下次列表重试），运行中而暂无身份值的候选整行省略（描述符尚未追加的创建窗口）。它不查询继续执行管理器、Agent 注册信息、Activation 或提供方。每个 child 行都会根据合并结果中携带持久化 `origin: 'subagent'` 的 header 派生读取时的 `hasChildren` 提示；它不会读取后代事件日志，展开后仍以描述符支撑的 child 目录为权威依据。UI 等服务消费方可以保留两种模式，并为无标签的一次性 child 选择回退展示；面向模型的 `list_agents` 工具从在线树 root 遍历 `listDescendants()`，只渲染 root 与 `continuable` 条目，并通过在线 Agent 注册表细化 `running`／`inactive` 状态。列表操作会把调用方的取消信号转发到每次持久化读取，在这些 await 前后检查取消，并将每次检测到的中止报告为 `SubagentError` 错误码 `CANCELLED`；投影注册表未挂载则以 `SUBAGENT_CONTROL_PROJECTIONS_UNAVAILABLE` 响亮失败，会话存储缺失则以 `SUBAGENT_CONTROL_SESSION_STORE_UNAVAILABLE` 响亮失败。完整约定见[后台 subagent 任务 Agent Note](../../../.agents/notes/implemented/feature/2026-07-08-background-subagent-tasks.zh.md)、[可继续后台 subagent Agent Note](../../../.agents/notes/implemented/feature/2026-07-21-continuable-background-subagents.zh.md)、[持久化目录 Agent Note](../../../.agents/notes/implemented/feature/2026-07-22-durable-subagent-catalog-and-list-agents.zh.md)、[服务合并 Agent Note](../../../.agents/notes/implemented/simplification/2026-07-26-merge-subagent-control-service.zh.md)、[能力 seam Agent Note](../../../.agents/notes/implemented/feature/2026-06-21-subagent-capability-seam.zh.md)和 `src/types.ts`。

可继续 Activation 会等待 best-effort 的最终会话 flush，但不会把 listener 参与视为持久性确认。一次性运行保留尽力执行的会话检查点，因此已完成的一次性 child 只有在其会话确实进入持久化存储时，才可在 dispose 后继续被发现；如果该检查点缺失，服务不会根据 Task 历史虚构目录条目。

面向成员的控制操作遵循[应用授权要求](../../context/collaboration/README.zh.md#application-authorization)。

<a id="model-experience"></a>
## 模型体验

<a id="settlement-notice"></a>

### 结算通知

#### 模型看到什么

一条用户角色的父级消息，开头是结果本身——`Background subagent <name> finished and will do no further work unless you send it more.`，或子级被停止、耗尽额度、拒绝任务或失败时的对应句子——随后是 `Its closing message:` 与子级最终 assistant 输出中的非空文本块，保留原始内容与顺序。推理与其他非文本块不会进入通知；若没有剩余的非空文本，通知会写明 `It left no closing message.`；若子级最后的动作是发给该父级的消息，通知会写明 `It sent you a message just before finishing, so its closing message is omitted.`。已提交的结构化结果会追加 `Structured result: <JSON>`，提供方诊断另附独立文本块，两者都不依赖 closing text。这条由运行时生成的通知与模型编写的父子消息相互独立；后者使用 `sendMessage()` 与 `AgentMessageSource`。委派 schema 与模型控制工具归消费方包所有。

#### Token 影响

父级请求中，每个已结算的 Activation 一条通知，长度取决于子级的最终文本。如果子级先发送自己的消息再结算，父级请求会同时承担两者。

#### KV Cache 影响

在父级中仅追加：通知位于其可复用请求前缀之后。到达空闲父级会启动一次独立的模型请求，到达繁忙父级则不会。

### 子级委派范围声明

#### 模型看到什么

每个进程内子 agent 的运行时上下文快照都携带下方的 `subagent:delegation` 声明，位于沙箱策略与审批策略语句之后。

##### 委派范围声明

```markdown
You are a delegated subagent: your permission scope was fixed when you were started and cannot be widened from inside this session — operations that require approval are rejected automatically. When the job needs access beyond that scope, do not retry the denied operation; state the limitation in your reply so the delegating agent can handle it.
```

#### Token 影响

每个子 agent 的运行时上下文快照中一条固定声明；父级请求中没有任何新增。

#### KV Cache 影响

子级内部前缀稳定：该声明在子 agent 生命周期内绝不变化，因此只写入第一份运行时上下文快照一次。父级侧不会直接使缓存失效；具名工具消费方共同负责请求前缀的任何变化。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- 设置 `DSH_MANAGED_DATA_MANIFEST` 的受管启动会在写入数据前登记共享的外部成员绑定文件。清单无效时拒绝初始化；保留旧根和部署批准遵循[清单与备份规则](../../util/managed-data/README.zh.md)。
- **ACP 子 agent 仍为一次性，且无法通过追踪枚举**：ACP 运行在 parent 会话语料中没有本地 child 会话。ACP 的 `prepareContinuable` 需要在提供方专用描述符数据中持久化远端会话 id，以及逐子 agent 的继续执行能力声明，因为 ACP 的 `loadSession` 支持按子 agent 协商，而不是通过方法是否存在来确定。远程提供方还需要一份独立的 Activation 所有权约定，具备等效的经认证控制和子先于父的完全停稳保证，才能支持可继续子 agent。
- **模型消息只在同一棵树内流转，并随树 root 消亡**：`sendMessage()` 要求确切在线的树 root 或驻留可继续成员作为发送方，目标必须是同一棵树中的另一个成员。root 本身是合法目标但无法冷恢复：root 离场后，仍存活的成员失去树访问权，其持久化会话仍可被列出。浏览器与 Team 的 prompt 走独立的内部 Queue 适配器；只有 `interrupt()` 接受持久化 parent 地址形式的用户授权，因为停止一个轮次是幂等的且不投递任何内容。
- **只有缺席的成员才能冷恢复**：缺席的成员目标依据其持久化创建祖先链在共享树 root 之下物化，不要求其自身创建者在线；持久化会话保留完整创建谱系，但驻留始终属于在线 root 所在进程。
- **取消收敛期间存在唤醒缺口**：中断信号发出后、活动 driver 进入 idle 前被接受的唤醒型消息会保持排队，直到另一条唤醒发送到达。Issue #1838 负责 agent-loop 的唤醒锁存；普通会话取消也受此影响。
- **驻留仅限进程内**：Activation inbox 与所有权图不会在两个 harness 进程之间协调；对单个持久化存储的并发访问仍然需要持久化邮箱和跨进程租约协议。
- **不回放已接受但未记录的消息**：只有写入子 agent 会话日志的消息才能连同提供该消息的来源一起重建。崩溃可能丢失从未写入日志、已被接受的初始提示词或后续消息；此后一条经授权的消息可以冷恢复该子 agent，但丢失的消息不会自动回放。
- **没有持久化的成员 mailbox**：成员间消息要求确切在线的发送方和在线的树 root，提供的是接受标识，不保证恰好一次投递，也不提供已读回执。
- **生命周期事件只供观察**：影响运行的 `subagent/end` 延续或决策接口仍需等待具体消费方。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
