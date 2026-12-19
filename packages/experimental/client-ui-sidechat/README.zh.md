---
description: "从最近完成的轮次创建独立的侧边对话，在右侧栏继续。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-client-ui-sidechat

[English](README.md) | 中文

## 概述

在 Web 配置中加入[可选补丁](cordis.patch.yml)。在符合条件的会话中使用 `/side`、标题栏菜单或 Ctrl/Cmd+Alt+S。Linux 浏览器默认不绑定快捷键。标题栏菜单支持重命名、复制 ID 和归档空闲侧聊，归档前需确认，归档后可以撤销。

侧聊输入框沿用公共样式中的半像素中性边框。

## 目录

- [使用本包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
  - [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

Host 通过 `session.fork` 校验权限，清除继承的待办状态，并在子会话中记录一条可忽略标记。会话面板会显示运行、待处理、完成和失败状态。两个会话各自保留草稿，工作区文件仍然共享。在侧聊回复上使用**引用到主对话**，只会在主会话草稿末尾加入回复的可见文字，仍需手动发送。默认只读是给模型的提示，工具权限仍由 Host 控制。主会话或侧聊转为只读、两边的项目或运行环境不再一致时，引用按钮会消失。写入草稿前会再次检查权限。

-----

<a id="understand-the-implementation"></a>
## 了解实现

移除补丁会关闭新建入口和扩展视图。v7 文件头保持不变。普通后代会话保留历史，不继承侧聊策略。

-----

<a id="model-experience"></a>
## 模型体验

### 侧边对话策略系统提示词

#### 模型看到什么

[`src/policy.ts`](src/policy.ts) 注册 `sidechat:policy`，仅在 `sideConversation` 投影标记当前子会话 时返回提示文本。侧边对话运行首轮时，`dsh-system-prompt` 将该分段作为 `system/message` 增量消息接纳一次（在不支持对话中途系统消息的路线上渲染为 `<system-reminder>`）；当普通主对话从已接纳 `sidechat:policy` 的历史分支出来时，`dsh-system-prompt` 输出下方的自然语言撤回说明（若后续又从该主对话再次开启侧边对话，则抑制通用替换前缀），卸载插件则输出解除默认只读约束的停用说明（`todo/write`、`goal/change` 与 `plugin:client-ui-sidechat/forked` 始终位于模型请求之外，非活动的 `plan/mode` 仅在来源处于 plan mode 时由 `plan-mode` 的状态段读取）。

##### 生效中的 `sidechat:policy` 分段

```markdown
This is a side conversation forked from the main conversation at the point above.
Messages and tool calls here do not appear in the main conversation, though workspace edits affect the shared files.
Answer the user's side question directly using read-only inspection by default; do not modify files or run mutating commands unless the user explicitly asks.
```

##### 非侧边分支上的撤回说明

```markdown
The earlier side-conversation read-only default no longer applies; handle requests under this session's normal permissions and instructions.
```

##### 插件卸载时的停用说明

```markdown
The earlier side-conversation read-only default no longer applies; handle requests under this session's normal permissions and instructions.
```

#### Token 影响

在普通对话中以及侧边对话运行首轮之前均为零 token；一旦接纳，该增量消息保留在侧边对话历史中，后续每次派生普通子会话 或卸载插件只追加一条简短的撤回或停用说明。

#### KV Cache 影响

仅追加；`sidechat:policy` 的首次接纳、普通分支上的撤回以及插件卸载时的停用都在继承的可复用请求前缀之后追加系统增量消息，不改写已有指令前缀（退出来源活动的 plan mode 同样只在该轮追加 `plan-mode` 的状态更新）。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

- **分支位置** — 仅支持已完成的轮次，请先完成第一轮。侧聊和子智能体不能创建嵌套侧聊。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护说明</summary>

无。

</details>
