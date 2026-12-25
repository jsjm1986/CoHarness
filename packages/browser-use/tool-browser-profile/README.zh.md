---
description: "面向模型的受管浏览器身份工具（browser_profile_list、browser_profile_use、browser_profile_handoff）。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-browser-profile

[English](README.md) | 中文

## 摘要

本插件基于 `ctx.browserProfiles` 向 `ctx.tools` 注册 `browser_profile_list`、`browser_profile_use` 与 `browser_profile_handoff`。Agent 可发现已授权的个人或组织浏览器身份，申请与右侧边栏浏览器共享的受过滤 CDP 端点，并在遇到登录、2FA 或验证码时交由用户接管。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步了解](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)
- [开发说明](#dev-note)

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

每个工具均解析归属 Agent 的根 `SessionId`，使主 Agent、子 Agent 与用户在右侧边栏浏览器中共享同一独占租约；输出不包含 Cookie、密码或代理凭据。

</details>

-----

<a id="further-exploration"></a>
## 进一步了解

- [能力接缝](../browser-profile/README.zh.md) — `ctx.browserProfiles` 服务定义。
- [Gateway 提供方](../browser-profile-gateway/README.zh.md) — Gateway 回环提供方。

-----

<a id="model-experience"></a>
## 模型体验

提供三个工具（`browser_profile_list`、`browser_profile_use`、`browser_profile_handoff`），参数模式精简且返回受控文本。

#### KV 缓存影响

仅在会话开始时注册三条静态工具声明，不注入动态系统提示段。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延后工作

- **依赖会话** — 缺少归属 Agent 会话的调用会被拒绝。

<a id="dev-note"></a>
## 开发说明

无。
