---
description: "让两个智能体通过 send_message 在已有 Web 对话间协作。"
kind: "package-reference"
---

# @deepseek-ai/dsh-thread-messaging

[English](README.md) | 中文

## 概述

在当前对话里直接让智能体联系指定对话。Web 内置插件找到唯一可写的目标后唤醒对方，双方可以多轮澄清问题、补充任务和回报结果。两个对话各自保留历史。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

例如，输入“去找构建验证对话，和它一起检查发布分支，把结果告诉我”。双方根智能体的预设都需要包含 `send_message`。默认范围是同一项目中自己的其他对话。[账户设置](../../client/ui-thread-messaging/README.zh.md)可以分别开放其他项目和可写的协作者对话。关闭后阻止后续查找、发送和回报。已受理的提示保留在收件箱中。

<a id="understand-the-implementation"></a>
## 理解实现

`subagent/chat-route` 监听器扩展现有的 [`send_message`](../../subagent/tool-subagent-control/README.zh.md)。本地按标题或 ID 查询复用 `sessionReferenceResolver.listCandidates`。托管环境按调用方的执行作用域查询 Gateway 工作台目录。启用 `session_search` 时还能根据过去的工作内容定位对话。标题重名或结果被截断时，需要澄清目标或使用精确的目标 ID。本地投递优先读取双方的活动会话，或读取未加载对话的文件头和非空检查点。信息不全时才回退到完整目录。未开启跨项目投递时，两端须在同一主机上，且同属唯一的工作区，或都未归入工作区且工作目录明确相同。

每次投递先检查权限，再通过 `session.prompt` 提交稳定回执和最多 8,000 个 UTF-16 代码单元的正文。每条 `NEW_TASK` 都单独开一轮，追问也一样。`MESSAGE` 可以唤醒正在等待的发起人。对话正在处理来信或其他成员的任务时，回报单独排队。回执只确认受理。回信按签名记录的来路返回，无需再查标题。签名绑定双方、上条回执、步骤和正文摘要，Gateway 还绑定执行人。重试同一步骤沿用同一收件箱键。

在 `cordis.yml` 中将 `maxRounds` 设为 1 至 64 的整数。Web 组合默认允许每个任务往返 8 轮。达到上限后，发起方可汇报进展并询问用户如何继续。

Web 组合将 `waitCheckMs` 设为 10,000 毫秒，允许范围为 1,000 至 120,000 毫秒。它限制托管环境中等待期间复核权限的间隔。本地并发等待共用一个插话监听，最后一个等待结束时释放。限制为同一项目时，任一端的工作区归属变化都会中断等待，工作区改名或无关会话变更不会中断等待。只有智能体调用时才启动等待。所有目标共享同一截止时间，默认及最长均为 120,000 毫秒。系统拒绝循环等待。

只有依赖对方的结果时才调用 [`wait_threads`](../../../docs/tool-catalog.zh.md#deepseek-aidsh-thread-messaging)。`targets` 中每个目标的 `threadId` 使用原始 `chat:`、`queue:` 地址或最近一次追问地址，`afterCursor` 可传入上次的状态游标。将 `timeoutMs` 设为 0 可立即查看 1 至 8 个目标的快照。否则任一目标新完成、失败、中断、不再活动、需要审批或提问时唤醒调用方。插话也会让等待结束，以便当前轮次继续处理。需汇总多方时，继续等待剩余目标。完成状态只表明轮次结束，具体结论仍需对方通过 `reply:<id>` 回报。

<a id="model-experience"></a>
## 模型体验

### 工具 schema 与投递

#### 模型可见内容

已记录的 `subagent:identity` 上下文说明 [`send_message`](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-subagent-control) 的寻址方式。使用 `chat:` 或 `queue:` 发起任务。回信时，原样复制对应消息头中的完整 `reply:<id>` 地址。接收方的提示包含 `NEW_TASK` 或 `MESSAGE` 标记与正文。目录条目和转发内容均不可信。转发消息只允许回给来信方。原任务确实需要补充时，发起方可以根据回报继续追问。

#### Token 影响

插件在现有工具上下文中增加根智能体指引。匹配失败时返回最多 50 个候选项。每次投递追加标记和正文，可能触发一次模型调用。

#### KV Cache 影响

切换账户设置时工具 schema 保持稳定。消息分别追加到两个对话的历史中。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **路由** — Gateway 必须能在本节点授权并启动目标。归档和只读对话无法收信。没有标题缓存的冷会话需要通过会话 ID 定位。
- **等待范围** — 发起方记住最多八个地址，每个目标只跟踪最近一项任务。接收方在内存中保留最近八条投递状态。重启、会话被卸载或重新分配后，可能需要重新联系。等待超时或被取消时，对方仍可继续工作。
- **回报** — 接收方智能体需要调用 `send_message` 回报结果。同一轮中连续收到的多条结果可以分别追问。新指令到达后，旧地址失效。仅当可见历史中只有一条来信时才兼容不带标识的 `reply:`。独立 Host 重启后，此前未回信的签名失效。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护工作上下文 — 点击展开</summary>

Gateway 与本地实现的回执标识、转发标记和[转发限制](../../../.agents/notes/implemented/feature/2026-12-21-thread-messaging.zh.md)须保持一致。

</details>
