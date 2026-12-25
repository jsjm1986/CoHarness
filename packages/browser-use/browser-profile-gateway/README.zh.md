---
description: "基于节点 Gateway 回环接口的 ctx.browserProfiles 提供方实现。"
kind: "package-reference"
---

# @deepseek-ai/dsh-browser-profile-gateway

[English](README.md) | 中文

## 摘要

本提供方在 Gateway 托管的 Runtime 中实现 `ctx.browserProfiles`，将身份查询、独占租约申请、人机交接与释放转发至节点 Gateway 的已认证回环接口。外部会话分享主体会在本地与 Gateway 双层直接拒绝。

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

在托管 Runtime 配置中与 `gatewayRuntime` 一同挂载：

```yaml
- name: '@deepseek-ai/dsh-browser-profile-gateway'
  config:
    timeoutMs: 30000
```

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

`GatewayBrowserProfiles` 注入 `gatewayRuntime`，在存在交互主体时附带签名头，对携带 `share` 声明的请求直接 fail-closed 拒绝，并在返回品牌类型前校验所有 `/internal/runtime/browser-profiles/*` 响应。

</details>

-----

<a id="further-exploration"></a>
## 进一步了解

- [能力接缝](../browser-profile/README.zh.md) — `ctx.browserProfiles` 服务接口。
- [模型工具](../tool-browser-profile/README.zh.md) — 面向模型的浏览器身份工具。

-----

<a id="model-experience"></a>
## 模型体验

无直接影响；面向模型的工具由 `@deepseek-ai/dsh-tool-browser-profile` 提供。

#### KV 缓存影响

本提供方不增加提示词或工具定义。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延后工作

- **依赖 Gateway** — 未挂载 `gatewayRuntime` 的独立本地 CLI 无法使用本提供方。

<a id="dev-note"></a>
## 开发说明

无。
