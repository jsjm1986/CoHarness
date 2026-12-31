---
description: "基于节点 Gateway 回环接口的 ctx.browserProfiles 提供方实现。"
kind: "package-reference"
---

# @deepseek-ai/dsh-browser-profile-gateway

[English](README.md) | 中文

## 概述

本提供方在 Gateway 托管的 Runtime 中实现 `ctx.browserProfiles`，将身份查询、独占租约申请、页面操作、人机交接与释放转发至节点 Gateway 的已认证回环接口。外部会话分享主体会在本地与 Gateway 双层直接拒绝。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步了解](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在托管 Runtime 配置中与 `gatewayRuntime` 一同挂载：

```yaml
- name: '@deepseek-ai/dsh-browser-profile-gateway'
  config:
    timeoutMs: 30000
    waitIntervalMs: 3000
```

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

`GatewayBrowserProfiles` 注入 `gatewayRuntime`，在存在交互主体时附带签名头，对携带 `share` 声明的请求直接 fail-closed 拒绝，并在返回品牌类型前校验所有 `/internal/runtime/browser-profiles/*` 响应。

普通对话和定时任务可以在指令中点名，例如“用浏览器身份「工作」打开订单页”。首次调用浏览器工具时，提供方在当前 Runtime 的授权列表中按全名匹配，忽略大小写和多余空格。明确指定个人或公共身份时只查该类别。匹配到唯一可自动操作的身份后，本轮按编号执行。直接打开网页也会先取得占用或排队。找不到、重名、仅限人工或工具指定其他身份时，操作会停止。侧栏指令保留所选浏览器和页面范围。文字点名与侧栏选择冲突时停止操作。

提问列出至少两个匹配身份时，Host 将授权原名与占用状态分开展示。先核对完整原名。括号或短横线后的状态说明只用于生成选项，不能确认身份。即时提问的选择仅适用于本次指令，项目提问的选择仅适用于已采纳答复对应的轮次。执行前均会重新核对名称、原编号、范围和智能体权限。自由输入、取消、名称重复或与侧栏选择冲突时均无法确认身份。

会话记录里的请求编号保存本轮侧栏指令的操作范围、浏览器和起始标签页。提供方保留原租约，跟随 Gateway 返回的目标。仅当前页面和旧版选页指令固定使用原标签页。Gateway 每次操作前重新校验。工具等待期间，`waitIntervalMs` 控制检查原排队记录或租约的间隔，`timeoutMs` 限制每次请求的耗时。仅用名称指定身份且当前对话尚未持有时，提供方取得智能体租约后才会发送页面操作。侧栏选择保留原租约。整个浏览器任务从所选标签页开始，可以主动切换标签页。仅当前页面任务始终使用所选标签页。Gateway 在操作页面前核对控制权并拒绝已失效的选择。中止时仅撤销首次回执明确为本次新建的排队记录。旧网关缺少此信息时，请在侧栏核对。只有用户能交还控制权。

交还后，本轮须先通过原租约的 `snapshot` 或 `switch_tab` 读取页面。读取页面的智能体进入下一步后，才能更改页面或再次请求接管。这会拦住读取前已生成的点击。`tabs` 只列出标签页。

本轮余下的点击、回车和空格操作逐次通过 `userQuestions` 请求人工确认。许可只适用于当前调用和读取过的页面。拒绝、缺少确认服务或等待期间目标改变时，操作不会发往 Gateway。

</details>

-----

<a id="further-exploration"></a>
## 进一步了解

- [能力接缝](../browser-profile/README.zh.md) — `ctx.browserProfiles` 服务接口。
- [模型工具](../tool-browser-profile/README.zh.md) — 面向模型的浏览器身份工具。

-----

<a id="model-experience"></a>
## 模型体验

### 授权结果

#### 模型看到什么

工具只展示 Gateway 允许本次调用使用的身份。后台项目任务需要可验证的执行人和当前项目成员资格。授权不足时，`browser_profile_use` 无法取得租约。Gateway 在每次 `browser_action` 前重新检查授权与控制权，向提供方返回页面文字、变化或含标签页编号、窗口编号、主机名和标题的列表。驱动和连接地址留在 Gateway。

#### Token 影响

提供方不添加提示词，授权结果决定返回的身份数量。

#### KV Cache 影响

授权检查不改写请求前缀。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- **依赖 Gateway** — 未挂载 `gatewayRuntime` 的独立本地 CLI 无法使用本提供方。

<a id="dev-note"></a>
### 开发备注

无。
