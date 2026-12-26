---
description: "受管浏览器身份能力接缝（ctx.browserProfiles），定义持久化登录身份、独占 FIFO 租约与人机控制权交接契约。"
kind: "package-reference"
---

# @deepseek-ai/dsh-browser-profile

[English](README.md) | 中文

## 概述

本包定义 `ctx.browserProfiles` 能力接缝、品牌标识（`BrowserProfileId`、`BrowserLeaseId`）、错误类型以及独占租约模型。提供方负责浏览器进程托管、明文指纹持久化与 CDP 过滤；消费方基于此接口向模型或界面提供能力。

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

从 `@deepseek-ai/dsh-browser-profile` 导入 `BrowserProfiles`、`BrowserProfileError` 与品牌标识，并挂载如 `@deepseek-ai/dsh-browser-profile-gateway` 等提供方以填充 `ctx.browserProfiles`。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

`BrowserProfiles` 是注册在 `browserProfiles` 键上的抽象 Cordis `Service`，提供 `list`、`acquire`、`handoff`、`release` 与 `cancelQueue` 五项操作，均按根 `SessionId` 绑定独占租约，使同一会话中的人工、主 Agent 与子 Agent 共用租约，而其他会话严格排队。

</details>

-----

<a id="further-exploration"></a>
## 进一步了解

- [Gateway 提供方](../browser-profile-gateway/README.zh.md) — 通过本地回环 Gateway 实现的能力提供方。
- [模型工具](../tool-browser-profile/README.zh.md) — `browser_profile_list`、`browser_profile_use` 与 `browser_profile_handoff`。

-----

<a id="model-experience"></a>
## 模型体验

### 根会话租约

#### 模型看到什么

工具通过 `ctx.browserProfiles` 查询当前会话可以使用的身份、控制方和排队位置。其他根会话只能排队。

#### Token 影响

接口本身不添加提示词。身份列表长度影响工具结果的长度。

#### KV Cache 影响

租约变化仅影响后续工具结果。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- **单节点作用域** — 身份存储在所属计算节点，入口 Gateway 将画面连接转发到该节点。

<a id="dev-note"></a>
### 开发备注

无。
