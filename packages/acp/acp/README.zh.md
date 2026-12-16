---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-acp

[English](README.md) | 中文

通过 JSON-RPC stdio 提供的仅面向自动化的 [ACP（Agent Client Protocol）](https://agentclientprotocol.com) 服务器。程序化客户端可以创建、列出、恢复、配置和关闭 harness 会话，发送文本／图片提示词，挂载会话级 MCP 服务器，收集已提交的 assistant 文本／图片，按策略响应一次性权限请求并取消工作。仓库中的主要客户端是 [`dsh-subagent-acp`](../../subagent/subagent-acp/README.zh.md)。

此包是传输适配器，而非 UI 集成或能力 seam。它省略编辑器导航、文本记录回放、命令、模式、配置选择器、信息征集、计划、标题和自定义工具展示。交互式渲染与向用户提问属于 Web 宿主和客户端模块。

## 概述

`dsh-acp` 让受信程序通过标准 [ACP](https://agentclientprotocol.com) 自动操作持久 DeepSeek Harness agent：创建或恢复会话、选择模型与推理强度、挂载 MCP 服务器、提交或取消工作、接收语义更新，并独立关闭会话。进程外 subagent、测试运行器与脚本化控制器适合选择它；它刻意不提供 DSH 专用呈现数据与交互式 UI 功能。持久化支持跨进程重启列出、恢复与关闭会话，但不支持删除、fork、transcript（文本记录）回放与附加目录。运行 `pnpm dsh --profile acp` 可启动服务器；仓库客户端使用 `dsh-subagent-acp`。

## 目录

- [插件](#plugin)
- [协议约定](#protocol-contract)
- [生命周期](#lifecycle)
- [运行](#running)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="plugin"></a>
## 插件

`apply(ctx, config)` 构建类型化 ACP `agent()` app，连接 stdin/stdout 并驱动 `ctx.agents`。Stdout 专用于协议帧。

| 配置 | 默认值 | 含义 |
|---|---|---|
| `provider` | 无 | 每个已创建 agent 的初始提供方路由。 |
| `model` | 无 | 每个已创建 agent 的初始模型。 |

两个字段都是可选的，以便由另一个 agent/request 监听器提供目标。可运行的 ACP 组合同时要求两者。

<a id="protocol-contract"></a>

<a id="protocol-contract"></a>
## 协议约定

| 方法 | 行为 |
|---|---|
| `initialize` | 协商受支持的版本，并公布 HTTP MCP 挂载、会话关闭／列出／恢复和模型配置能力。只有挂载持久附件存储，且配置的确切提供方／模型解析后明确支持图片输入时，才公布图片提示词能力；音频与嵌入上下文保持 false。不公布编辑器、终端或文件系统能力。 |
| `authenticate` | 空操作，因为服务器不公布身份验证方法。 |
| `session/new` | 以绝对路径作为主 `cwd` 创建新 agent；`additionalDirectories` 必须为空，同时校验并在会话作用域挂载 stdio 与 HTTP `mcpServers`。 |
| `session/list` | 列出未激活、未处于激活过程且不属于 subagent 的持久主会话。可用绝对 `cwd` 过滤，并使用不透明 cursor 分页，结果按最新创建时间优先。 |
| `session/resume` | 在确认会话未激活、`cwd` 一致且 MCP 声明有效后恢复持久主会话。历史继续保存在持久层，后续提示词可以使用这些历史，但不会向客户端重放更新。 |
| `session/set_config_option` | 为后续轮次修改会话的模型或推理强度选择，并返回完整的当前选项状态。再次选择当前模型时保留已选的推理强度。无效或不可用的选择会作为无效参数拒绝。 |
| `session/close` | 取消并释放一个活动会话，同时保留其持久历史，供后续 `session/resume` 使用。 |
| `session/prompt` | 保留文本与受支持内联图片块的顺序，将资源链接渲染为带方括号的文本引用，并拒绝音频、嵌入资源、格式错误／空输入，或在未公布能力时提交图片。它会先校验完整图片批次并重新检查会话的最新确切路由，再保存任一成员；在用户事件前提交全部图片；每个会话只允许一个正在处理的请求，并等待准入，以及消息入队后的整个 Agent 空闲和有序输出交付全部停稳。正常停稳时报告 `end_turn`。关联轮次达到 token 上限时报告 `max_tokens`。显式 ACP 取消、资源释放或丢弃准入时报告 `cancelled`。 |
| `session/cancel` | 标记并中止正在进行的准入，但不会取消或等待同一 Agent 上无关的既有工作；该提示词进入 Agent inbox 后，才会取消指定的 Agent 并等待自有区间停稳。不发布迟到的用户消息，提示词以 `cancelled` 结算。没有进行中的提示词时会取消自主工作；未知 id 为空操作。 |
| `session/update` | 按顺序将已提交的内容块投影为 `agent_message_chunk` 与 `agent_thought_chunk`。已提交的工具调用和结果产生 `tool_call` 与 `tool_call_update`。工具结果中的某一块转换失败时，桥接层记录错误并跳过该块，仍会报告工具的最终状态。可用的上下文用量产生 `usage_update`。模型目录变化时产生 `config_option_update`。图片在内联交付前会重新读取并校验。 |
| `session/request_permission` | 为携带工具调用 id、由桥接层拥有的批准请求提供一次性允许／拒绝选项。客户端可以自动回答。 |

恢复会话时按 ID 查询会话头。每次列表请求读取当前已保存的会话头，同一页中重复的目录路径只解析一次。

一个连接可以拥有多个会话。桥接层以带品牌的会话 id 作为记录键，并在路由事件或权限请求前检查 agent 是否为同一对象。每个会话都有独立的提示词槽位、工作区、取消路径和资源释放器。

已提交消息输出有意牺牲逐 token 输出的低延迟，以换取干净的自动化结果。未提交的提供方分片和重试尝试无法泄漏部分文本或图片；已提交的推理和工具活动取自与助手消息相同的会话日志。由于附件读取是异步的，每个会话会串行交付内容；已提交图片缺失或损坏时，提示词响应会失败，而不会发出占位符。

<a id="lifecycle"></a>
## 生命周期

若提示词在步骤准入前结束，ACP 只撤回本次归还的消息和待生效模型选择，后续提示词不会重放这次失败的请求。

新建会话时，文件系统服务在创建智能体前将请求中的工作目录解析成进程路径。恢复已有会话时保留目录历史。

入队失败即使没有附带错误值，桥接层也会报告提示未入队，并释放位置供重试。

客户端断开与 Cordis 释放共用同一个记忆化清理流程。桥接层先拒绝新会话和提示词，取消并等待提示词准入、agent 活动和有序输出交付全部停稳，然后只 drain 此连接确切拥有的 Agent 之下的可继续后代，再并行释放这些 handle，并等待全部结果结算后才报告失败。其他共享该上下文的前端会保留其可继续森林和准入。因此，仅 ACP 的插件重载不会遗留 agent。

初始化时，模型能力查询会接收连接的取消信号。关闭会话会取消该会话对模型配置选项的等待。已开始的模型目录读取由注册的模型适配器负责。

ACP 要求每个提示词响应都携带 `stopReason`，但桥接层不声称它表示提示词专属的轮次结果。操作区间从提示词进入 Agent inbox 开始，在准入、整个 Agent 空闲和有序输出交付全部停稳后结束；inbox 接收前无关 Agent 工作的失败不会归因给该提示词。已提交的 assistant 消息会在自有区间内流式输出，Agent 进入空闲状态前发生的 steering（中途引导）或注入工作也可能参与其中。结算优先级依次为显式取消、输出交付失败、区间内 Agent 失败、关联轮次结束。因 token 上限而结束时以 `max_tokens` 结算。关联模型错误会在同一时点拒绝提示词。

<a id="running"></a>
## 运行

`pnpm --dir /path/to/deepseek-harness run demo:acp` 启动仓库的自动化服务器组合。父 harness 可以通过 [`@deepseek-ai/dsh-subagent-acp`](../../subagent/subagent-acp/README.zh.md) spawn 它；其他 ACP 客户端只需上述核心方法。

<a id="model-experience"></a>
## 模型体验

### 提示词内容

#### 模型看到什么

`session/prompt` 会在一条用户消息中保留文本与图片顺序：相邻文本会拼接，资源链接则表示为带方括号的 `[resource_link name=… uri=…]` 引用，模型可以使用自身工具打开它。内联图片 base64 在批量准入后即被丢弃，因此持久消息只包含经过校验的附件引用。协议元数据、客户端能力、权限选择与会话 id 绝不进入模型请求。

#### Token 影响

提示词内容、工具调用／结果和持久图片引用会保留在该会话中直到上下文压缩（context compaction）。并发会话保留独立上下文。

#### KV Cache 影响

只要所选路由与组装后的前缀保持不变，就仅追加。模型变更会使下一个 ACP 轮次改用新路由。

### 权限决策

#### 模型看到什么

不会直接看到任何内容。所属工具通过常规工具结果路径记录其结果：允许、拒绝、取消或不可用。

#### Token 影响

只有所属工具的结果会贡献 token。

#### KV Cache 影响

仅通过所属工具的结果追加。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- **没有 load、删除或 fork 方法**：持久主会话使用标准 `session/list`、`session/resume` 和 `session/close` 控制；ACP 的 `load`、删除和不稳定 fork 操作尚未实现。
- **仅光栅图片和一个 workspace**：图片提示词要求持久存储以及明确声明支持图片输入的确切路由；只接受 PNG、JPEG、WebP 和 GIF。音频、嵌入资源和非空附加目录都会被拒绝；资源链接只会展平为文本引用，不会获取其内容。会话级 MCP 挂载仅限 ACP stdio 与 Streamable HTTP 声明。
- **仅已提交答案**：实时进度、推理、工具活动、计划、标题和用量不会通过协议传输。
- **由连接管理的生命周期**：连接关闭时会释放其所有活动会话；连接保持打开时可使用 `session/close`。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
