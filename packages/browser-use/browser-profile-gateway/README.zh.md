---
description: "基于节点 Gateway 回环接口的 ctx.browserProfiles 提供方实现。"
kind: "package-reference"
---

# @deepseek-ai/dsh-browser-profile-gateway

[English](README.md) | 中文

## 概述

本提供方在 Gateway 托管的 Runtime 中实现 `ctx.browserProfiles`，将身份查询、独占租约申请、人机交接与释放转发至节点 Gateway 的已认证回环接口。外部会话分享主体会在本地与 Gateway 双层直接拒绝。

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

### 授权结果

#### 模型看到什么

工具只展示 Gateway 允许本次调用使用的身份。后台项目任务需要可验证的执行人和当前项目成员资格。授权不足时，`browser_profile_use` 无法取得租约。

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
