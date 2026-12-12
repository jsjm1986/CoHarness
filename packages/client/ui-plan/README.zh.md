---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-plan

[English](README.md) | 中文

Plan mode 状态徽章，纯浏览器 surface 插件。浏览器侧占用会话声明的 `conversation.input.plan` 单实例 seat（位于 access 模式控件右侧）；node 侧是空 apply（roster 行）。plan 行为本身——`/plan` 命令、边界或空闲即时提交的 `plan/mode` 状态、`plan` 投影单元与 policy 段——归 [`@deepseek-ai/dsh-plan-mode`](../../plan/plan-mode/README.zh.md) 所有，由 host roster 独立组合。

plan mode 经 `/plan` 命令路径进入：用户可以从 composer 的 `+` Command 菜单选择 Plan，也可以输入 `/plan`，而本包不渲染未激活态 plan 控件。当 host 计算的 `plan` 投影有效目标为 plan mode 时（`pending ? !active : active`——折叠的 host 值而非客户端乐观态，帧到达即自动纠正），座位渲染 warn 色的 "Plan ×" 状态按钮，该按钮经 `command.execute` 执行 `/plan off`；否则座位保持为空——未组合 plan-mode 的 host（或尚无会话的 Draft）不显示任何内容。plan mode 为有效目标期间，composer 文本框的 placeholder 切换为 plan 任务提示——"describe your task to generate plan"（中文「描述你的任务以生成计划」），经 ui-conversation 的 `conversation` locale 命名空间（`placeholder.plan` / `hint.plan` 键）本地化，并与已认领 `/plan` 命令的提示逐字共用同一份文案（由 composer 从同一投影渲染；owner 提供的 placeholder 优先）。

chip 携带无障碍描述 "Plan mode on, press to turn off"。准入失败（`matched: false`、业务错误、传输故障）以内联错误呈现，chip 保持显示直至投影确认退出。

模型通过稳定的 `exit_plan_mode` 工具退出 plan mode；其 plan 评审走已组合的 Web question 通道。

已提交计划以隐藏的 `submitted-plan` Chat 节点持久化，按退出工具调用标识——原生 `tool/call` id 与 PTC `tool/ptc-dispatch` 的 `subCallId` 一致——因此每个已完成回合的末尾在 `conversation.chat.turnTail` 下按调用渲染一张卡片。卡片把 `dsh-resource://plan/<session>/<callId>`（直属子代理则是 `dsh-resource://plan/subagent/<parent>/<child>/<mode>/<callId>`）打开进可见 Session 的右侧边栏；`plan` 侧栏类型同时认领瞬态 `dsh-resource://plan-review/...` 地址，后者经导航参数携带未提交评审的 Markdown。持久文档经 `Session.readCallHistory` 恢复：解析所属 Session 或子代理，并经同一套 conversation 定义重组该调用的完整回合；`resourceSession` 从地址读出归属，使子代理计划在其父 Session 侧栏下仍通过归属校验。`conversation.plan-review.actions` 在目标侧栏接收文档后才把评审标记为已打开。尚无 Session 挂载或目标侧栏存储尚不可用时，下次挂载或切换 Session 会重试预览。已关闭的评审不会自动重开。手动入口在粗指针设备上保留 44 CSS 像素的触控目标。`sidebar.right.pane.tab` 及其标题座位渲染正文与恢复的标题。只有已挂载的回合卡片订阅会话。预览在会话打开失败、读取取消或历史读取完成后释放会话引用。卸载插件会取消进行中的读取并释放持有的会话引用，即使历史记录提供方尚未响应。迟到的结果无法更新预览。正文和标签标题共享当前连接下同一地址的读取。地址有效但读取失败时，可选择重试。并发重试共用一次请求，成功后缓存结果。

## 概述

计划模式让你在实施前审阅计划。通过 `/plan` 进入，通过编辑器中的状态按钮退出。提交的计划自动在右侧边栏打开供审阅；批准、拒绝或关闭审批后，仍可通过已完成回合末尾的产物卡片查看。重新打开同一计划会聚焦已有标签页，刷新浏览器后会从会话历史恢复正文。

## 目录

- [模型体验](#model-experience)
- [已知局限与延后工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

## 模型体验

间接地，通过 chip 派发的 `/plan off` 命令行：`dsh-plan-mode` 拥有该命令行驱动的模型可见 policy 段、退出工具 schema 与已记录状态。

#### KV Cache 影响

进入或离开 plan mode 会改变活跃的 `plan:policy` 系统提示词段，因此改变请求前缀；chip 本身不添加任何提示词内容。

<a id="known-limitations-and-deferred-work"></a>
## 已知局限与延后工作

- **Plan mode 是引导而非执行沙箱**：需要强制只读规划的部署必须组合独立的沙箱与审批策略。
- **chip 属于默认编辑器**：待处理的整编辑器交互（如 plan 评审）会临时取代 InputBar 及其 chip。
- **无未激活态 plan 控件**——入口使用共享 Command source；有能力但 mode 未激活的会话在工具行不显示 plan 入口。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>

<a id="model-experience"></a>
