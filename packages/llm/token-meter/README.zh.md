---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-token-meter

[English](README.md) | 中文

通过单例 `ctx.tokenMeter` 服务进行具备回放感知能力的 token 测量。它从持久日志为每个会话推进一个隔离 fold，因此压缩（compaction）与其他压力敏感插件可以共享计量，无需依赖 `CompactionEngine`。

## 概述

使用 `ctx.tokenMeter` 估算会话当前的请求与上下文压力，或为单条消息计价。测量会在当前模型路由与执行环境下回放持久会话日志，不进行模型调用。会话投影可用时，消费方可以读取 `tokenUsage`、`contextPressure` 与 `contextBreakdown`；文本和没有图片定价的路由采用近似的固定启发式规则，存在声明时应用视觉 token 定价，挂载 LLM（大语言模型）服务时文件按当前模型可见的句柄文本计价。只有请求 envelope 完全相同时才复用提供方报告的用量；本包不添加模型可见内容，也不在 loop 中做决策。

## 目录

- [配置](#configuration)
- [测量约定](#measurement-contract)
- [会话投影](#session-projections)
- [组合](#composition)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="configuration"></a>
## 配置

估算器没有配置项。它有意使用一项固定启发式规则：每个 token 按四个字符估算，再加上角色、块与请求 envelope 字段的结构开销。任何配置键都会被拒绝；模型容量属于拥有精确提供方／模型路由的适配器，可通过 `ctx.llm.resolveModelInfo().context` 获取。

<a id="measurement-contract"></a>
## 测量约定

`answeredRoute(session)` 读取最近一次完成模型回答时对应的请求头，缺少该请求头时返回 `undefined`。后续请求失败不会替换成功回答的路由。

`ctx.tokenMeter` 直接公开两个操作：

- `measure(session, requestHeader?)` 在同一个已消费日志 revision 上返回请求压力与当前已计价表层。
- `estimateMessage(message)` 使用固定启发式规则为一条消息计价。

`measure()` 会同步一次，并返回一个独立且深度不可变的快照。`totalTokens` 是请求与响应压力，`surfaceTokens` 是按请求时附件表示计价的当前表层总量，等于 `nodes[].tokens` 之和。`requestHeader` 覆盖会改变压力与路由拥有的图片计价；节点集合仍描述当前会话。每次调用都会克隆带位置的节点，因此测量是 O(surface)。

每次测量都通过 `ctx.llm.fileRequestText()` 为每个文件出现位置计价，包括工具结果中的嵌套文件。当前表层与其用量锚点使用相同的执行环境路径映射；路径不可用时采用 LLM 服务的说明性句柄。未挂载该服务时，文件引用保留结构启发式价格。`nodes[].heuristicTokens` 始终保留固定的引用价格，供持久投影和压缩遮蔽计数消费方使用。[文件计价决定](../../../.agents/notes/implemented/bug-fix/2026-09-22-token-meter-file-request-pricing.zh.md) 解释了为何不在日志中缓存路径及其价格。

fold 跟踪完整请求标头快照、步骤边界、表层追加与替换、成功 assistant 消息、提供方用量，以及每条 assistant 消息引用的分片 seq。只有当最新成功调用的规范请求 envelope 与已测量 envelope 匹配，且其总量不低于该调用的完整启发式锚点时，才会复用提供方用量；后续成功会替换较早锚点。否则会对当前 envelope 与表层进行完整估算。表层变更保持相对于匹配锚点的带符号值，包括缩减替换后的负 delta。

用量计量会求和不重叠的输入、cache-read、cache-write 与输出 bucket；不会再次添加推理（reasoning）。每次成功调用都会记录一个 assistant 锚点，包括无内容调用。显式的空 `data.stream` 列表表示已知空提供方流；遗留记录缺少该列表时，fold 会保守地将持久 assistant 输出视为提供方输出。

<a id="session-projections"></a>
## 会话投影

当组合提供 `ctx.sessionProjections` 时，token-meter 会通过一个可选子 fiber 注册三个单元。

`tokenUsage` 携带完整持久日志中的 `uncachedInputTokens`、`outputTokens`、`cacheReadTokens` 和 `cacheWriteTokens`。即使请求随后失败，用量分片仍会计入；当紧凑 settlement 只有嵌入流记录时，会从 `assistant/attempt` 流读取相同用量；同一 attempt 的最终 assistant 消息用量会替换该样本，而不是重复计数。`llm/retry-started` 会关闭替换槽，因此同一步内重试的请求会作为独立计费 attempt 累加。推理仍是输出的一个细分项。只保留单个最新样本，依赖的是会话日志的一条顺序性质：一旦某个更晚的步骤报告了用量，合法日志就绝不会再为更早的 attempt 报告用量。自动重试前，已提交的摘要或工具结果替换也会结束上次用量采样。第 4 版投影会重建旧检查点。

`contextPressure` 携带可选的 `pressureTokens`（提供方报告的最新提示词规模，为未缓存输入加缓存读取与写入之和）、可选的 `projectedTokens`，以及来自最新一条 `request/context` 记录的可选 `contextWindow`。提供方报告用量前两个数字都保持缺失；路由适配器未公布容量时容量也保持缺失。输出不计入其中，因此轮次流式输出期间 `pressureTokens` 保持不动，等到下一个请求报告用量时才前进。

`projectedTokens` 估算下一个请求的提示词规模：在该样本之上，加上自取样以来表层增减部分的固定启发式价格，下界钳制为零。其有界投影通过 `surface-projection.ts` 消费持久追加与遮蔽价格记录，不解析请求时文件路径或图片价格。只有增量部分是估算的，因此这个数字既锚定在提供方读数上，又能在内容落地或压缩遮蔽区间时做出反应。压缩通过直连的 `ctx.llm.stream()` 调用生成摘要，自身不追加任何用量，所以仅凭 `pressureTokens` 会一直报告压缩前的提示词规模，直到再完成一轮为止。占用率展示读取 `projectedTokens`。 未计价的历史修改让估算偏低时，后续有计价的替换会恢复其新节点已知的最低价格。格式错误的用量样本不会替换已测值。

`contextBreakdown` 携带固定启发式的 `systemTokens`、`toolsTokens` 与 `messageTokens`，描述上下文的组成而非提供方计费规模。envelope 数字在每条 `request/header` 上按后者胜重新计价；消息价格遵循持久表层追加与遮蔽计数。附件引用保留结构价格，因此这些数字可以不同于解析当前文件句柄和路由图片价格的 `measure().surfaceTokens`。三个数字均为估算值，合计不必等于 `projectedTokens`；每个 token 按四个字符估算可能低估 CJK 文本和 JSON schema。请把它们当作近似的组成呈现，而不是总量。

浏览器安全的 `deriveTurnTokenUsage()` fold 只聚合已完成轮次中完整且持久记录的模型 attempt。所有必填字段存在时它会保留精确总量和路由归因；生命周期不完整或记账矛盾时返回空值，不显示 disclosure。

三个单元都使用标准的投影基线、实时帧、seq 高者胜值仓和 JSON 检查点路径。卸载 token-meter 会移除这三个键。不带投影 seam 的组合会保留测量服务的既有行为。

### 上下文占用率是刻意为之的近似值

这些占用率字段各自后者胜、彼此独立，**不是**对单个请求的一次原子观测。切换模型时，新容量会与上一路由的样本配对，直到下一个请求报告用量为止；而 `pressureTokens` 描述的是最后一个请求，不是此刻的表层——`projectedTokens` 把该样本沿表层的增减推进到当下，但它的锚点仍然是那个较早的请求。

这是刻意的选择。占用率百分比是面向用户的参考数字，既不是计费记录，也不是门控输入：harness 中没有任何环节依据它做决策，压缩改为直接读取 `measure()`。UI 用测得的压力除以为所选模型单独解析出的容量来计算占用率。

[Agent Note](../../../.agents/notes/implemented/architecture/2026-07-29-projected-token-usage-and-request-context.zh.md) 记录了否决「让这对值保持原子」方案的那次对比。需要同一边界精确数字的消费方应在自己的请求边界调用 `measure()`，而不是读取该投影。

<a id="composition"></a>
## 组合

```yaml
- name: '@deepseek-ai/dsh-token-meter'
- name: '@deepseek-ai/dsh-compaction-basic'
```

两个插件都有可用默认值。meter 保持与模型路由和可选压缩无关。部署会在 LLM 适配器上配置容量，并在 `dsh-compaction-basic` 上配置压缩策略。


<a id="model-experience"></a>
## 模型体验

间接地，通过 `dsh-compaction-basic` 等消费方；服务本身不添加任何提示词、消息、schema、工具或模型调用。

#### KV Cache 影响

不直接失效；任何请求前缀变更都由点名的消费方负责。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- **固定启发式规则是近似值**：没有可复用提供方用量的内容按字符数加结构开销计价，而不是使用精确提供方 tokenizer 或请求 serializer。
- **每次测量都会克隆当前表层**：一致且不可变的快照使读取成为 O(surface)，包括低于阈值的压力检查。
- **提供方用量只能为完全相同的规范 envelope 复用**：提示词、前缀、工具、提供方、模型或调用配置变更都会有意回退到完整启发式估算。
- **保守处理缺少流记录的遗留消息**：没有 `data.stream` 的 assistant 消息无法区分提供方输出与 listener 改写，因此 fold 不会声称已知空流或精确分片流。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
