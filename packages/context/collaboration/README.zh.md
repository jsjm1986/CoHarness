---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-collaboration

[English](README.md) | 中文

经认证[项目协作](../../../.agents/notes/implemented/feature/2026-08-15-project-collaborative-conversations.zh.md)的服务定义。消费者捕获一份绑定请求的 authority，而不是从进程全局服务读取可变账户状态。

## 概述

使用 `dsh-collaboration` 作为已认证项目协作的服务定义：消费方获取一份请求级权限——参与者身份与 ACL 决策——而非从进程全局服务读取可变账户状态。

## 目录

- [运行时约定](#runtime-contract)
- [应用授权要求](#application-authorization)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="runtime-contract"></a>
## 运行时约定

- `capture()` 返回当前请求的认证参与者、断言过期时间、提供方生命周期信号、会话授权、批量可读性过滤，以及审批/问答原子抢占能力。
- `claimInteraction()` 可在审批回执丢失后再次确认同一答复。调用者仍须具有当前权限，答复人、Runtime、根对话、审批、工具调用和结果必须与原记录一致。问答仍只能认领一次。
- `authorize()` 将每个后代会话解析到根对话，并返回从根继承的项目、可见性、创建者和 `ro`/`rw` 访问事实。
- `capabilities()` 是每个主体的访问快照：`collaborationCapabilities(participant)` 不访问授权后端、直接从 scope 推导允许的 action 类别——`personal` 给出全部动词，`ro` 只有 `read`，`rw` 有 `read`/`write`/`approve`，`manage` 取决于 scope 自身的授权。会话级规则（如创建者身份）仍由 `authorize()` 判定。
- `withSessionCreation()` 在异步创建操作中携带项目根对话的 `project` 或 `private` 可见性；`currentCreation()` 只在该操作内部暴露它。
- `CollaborationError` 为 RPC 和 HTTP 消费者保留稳定拒绝码。提供方无法确认成员身份、可见性或授权后端时会失败关闭。

<a id="application-authorization"></a>
## 应用授权要求

`collaborationOf(ctx)` 解析提供方；应用策略要求协作但提供方不可用时，抛出 `CollaborationError('gateway-unavailable')`。`isCollaborationRequired(ctx)` 为 ACL 选择和能力提示报告该策略。共享项目 Gateway 运行时在提供方激活前记录要求；构造任一协作提供方后，该要求会在应用根上下文中保留，跨越提供方替换。没有协作要求的独立应用保持所有者语义；仅启用执行授权不意味着必须提供协作服务。

<a id="model-experience"></a>
## 模型体验

经由各消费方间接产生影响；本服务所定义授权操作的参与者归属及其他模型可见行为由消费方负责。

#### KV Cache 影响

无直接失效；消费方负责请求前缀的任何变化。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

- **可见性归根对话所有** — 后代会话不能拥有独立可见性；每次读取、写入、管理和审批决定都经根对话解析。
- **不提供成员变更 API** — 项目成员管理仍由 Gateway/管理端负责，不属于此服务定义。
- **一个生产提供方** — `dsh-collaboration-gateway` 是唯一随产品交付的提供方；替代部署必须实现全部 authority 操作，不能绕过单项检查。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
