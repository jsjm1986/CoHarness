---
description: "面向模型的受管浏览器身份工具（browser_profile_list、browser_profile_use、browser_profile_handoff）。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-browser-profile

[English](README.md) | 中文

## 概述

本插件基于 `ctx.browserProfiles` 向 `ctx.tools` 注册 `browser_profile_list`、`browser_profile_use` 与 `browser_profile_handoff`。Agent 可发现已授权的个人或组织浏览器身份，与同一根会话中有权限的参与者共用已登录的浏览器，并在遇到登录、2FA 或验证码时交由用户接管。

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

与 `tools` 及 `browserProfiles` 提供方一同挂载：

```yaml
- name: '@deepseek-ai/dsh-tool-browser-profile'
```

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

每个工具均解析归属 Agent 的根 `SessionId`，使主 Agent、子 Agent 与用户在右侧边栏浏览器中共享同一独占租约；工具结果不含 Cookie、密码、代理凭据和带认证信息的连接地址。

</details>

-----

<a id="further-exploration"></a>
## 进一步了解

- [能力接缝](../browser-profile/README.zh.md) — `ctx.browserProfiles` 服务定义。
- [Gateway 提供方](../browser-profile-gateway/README.zh.md) — Gateway 回环提供方。

-----

<a id="model-experience"></a>
## 模型体验

### 工具 schema

#### 模型看到什么

[工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-browser-profile)列出 `browser_profile_list`、`browser_profile_use` 和 `browser_profile_handoff` 的参数。

#### Token 影响

工具可见时，每次请求都包含固定的声明。

#### KV Cache 影响

授权变化不改写静态工具声明。

### 工具调用历史与结果

#### 模型看到什么

`browser_profile_use` 返回所选身份的占用状态、控制方或排队位置。连接令牌留在受信任的浏览器服务中。

#### Token 影响

列表长度随身份数量增加。交接和释放只返回当前操作的结果。

#### KV Cache 影响

调用和结果追加到会话历史，保留已有前缀。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- **依赖会话** — 缺少归属 Agent 会话的调用会被拒绝。

<a id="dev-note"></a>
### 开发备注

无。
