---
description: "面向模型的受管浏览器身份工具（browser_profile_list、browser_profile_use、browser_action、browser_profile_handoff）。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-browser-profile

[English](README.md) | 中文

## 概述

在对话里说“用浏览器身份「工作」打开订单页”，内置浏览器（Browser Use）就会使用你指定的个人或公共身份，即使网址可以直接访问。未指定身份时，公开网页默认使用临时浏览器。用户可以接管浏览器完成登录或验证。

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

与 `tools`、`systemPrompt` 和 `browserProfiles` 提供方一同挂载。

```yaml
- name: '@deepseek-ai/dsh-tool-browser-profile'
```

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

每个工具均解析归属 Agent 的根 `SessionId`，使主 Agent、子 Agent 与用户在右侧边栏浏览器中共享同一独占租约。请在侧栏亲自填写敏感信息。页面文字和可见的表单值可能进入对话记录。

</details>

-----

<a id="further-exploration"></a>
## 进一步了解

- [能力接缝](../browser-profile/README.zh.md) — `ctx.browserProfiles` 服务定义。
- [Gateway 提供方](../browser-profile-gateway/README.zh.md) — Gateway 回环提供方。

-----

<a id="model-experience"></a>
## 模型体验

### 系统提示词

#### 模型看到什么

只有当前 agent 可以调用 `browser_action` 时，系统提示词才说明如何选择工具。网页和标签页用内置浏览器，原生应用、系统控件和用户指定的桌面窗口用桌面控制。浏览器报错、排队或由用户接管时，不得改走桌面。当 `browser_profile_list` 不可用时，下列指引会省略关于身份选择的三句话。

##### 浏览器与桌面控制指引

```markdown
Use Browser Use (内置浏览器) for websites and browser tabs. Respect the user’s browser choice even for public URLs. Start with browser_action open or snapshot the selected tab. For a named profile, omit profileId to use it directly. If unclear, check browser_profile_list and ask. Never substitute a temporary browser. Use the page text returned by browser_action. Keep browser checks in that browser. Do not fetch the same page with shell or HTTP tools. Reserve Computer Use (桌面控制) for native apps, OS controls or a specific desktop window the user asks to operate. Never inspect the desktop to find a browser profile or bypass a browser error, queue or human takeover.
```

#### Token 影响

可操作网页时，每次请求包含一段简短的固定指引。

#### KV Cache 影响

工具可见性不变时，指引保持稳定。切换标签页不会改写它。

### 工具 schema

#### 模型看到什么

[工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-browser-profile)列出 `browser_profile_list`、`browser_profile_use`、`browser_action` 和 `browser_profile_handoff` 的参数。

#### Token 影响

工具可见时，每次请求都包含固定的声明。

#### KV Cache 影响

授权变化不改写静态工具声明。

### 工具调用历史与结果

#### 模型看到什么

从侧栏指定标签页时，省略 `profileId` 并先读取快照。可操作整个浏览器时，用 `new_tab` 或 `new_window` 打开其他页面，保留原表单。用 `tabs` 找到弹窗，把返回的 `tabId` 交给 `switch_tab`，再按新快照中的编号操作元素。仅用 `close_tab` 关闭已确认不再需要的标签页。仅当前页面模式下，原标签页关闭就停止。在普通对话中明确指定浏览器身份后，调用 `browser_action` 时可省略 `profileId`。找不到、重名或仅限人工时，停止并请用户核对身份。没有指定身份且需要登录时，先列出授权身份，再申请所选 UUID。等待原调用完成。人工排队回执会标明所选身份，请等用户处理。即使获准申请，VNC 浏览器也只能由人工控制。只有用户能交还控制权，交还回执附上本轮用户或定时任务的原指令。先读新快照，仅继续未完成的操作。本轮后续点击、回车和空格需要逐次确认。拒绝会结束本轮。释放会关闭标签页。用户要求保留页面时，请继续持有身份。

#### Token 影响

打开页面或主动读取快照时返回精简的无障碍文本。交互后优先返回页面变化。

#### KV Cache 影响

调用和结果追加到会话历史，保留已有前缀。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- **依赖会话** — 缺少归属 Agent 会话的调用会被拒绝。

<a id="dev-note"></a>
### 开发备注

无。
