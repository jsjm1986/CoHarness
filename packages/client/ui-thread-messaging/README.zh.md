---
description: "配置 Web 对话之间的智能体协作权限。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-thread-messaging

[English](README.md) | 中文

## 概述

设置智能体可以联系哪些对话。默认开启，范围是同一项目中自己的其他对话。打开对话时不会发起跨对话通信请求。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在当前对话里直接告诉智能体要找哪个对话协作。在**设置 → 跨对话通信**中可以关闭协作或调整范围。开启**允许跨项目**后，可联系其他项目中自己的对话。双方都开启**允许协作者**后，可联系同一共享项目中有写入权限的协作者对话。两项权限相互独立。

<a id="understand-the-implementation"></a>
## 理解实现

Web 组合注册 `settings.section`，打开该设置页时才读取权限，通过 `threadMessages.request` 仅提交改动的字段及其新值。[宿主插件](../../session/thread-messaging/README.zh.md)负责为发起调用的智能体查找对话和投递消息。

<a id="model-experience"></a>
## 模型体验

无。宿主通信插件负责传递给目标智能体的输入。

#### KV Cache 影响

浏览器不向请求添加 token，也不改变可复用的前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- **保存状态未确认** — 重新加载当前值后再修改设置。关闭协作后，收件箱中已受理的消息仍然保留。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护工作上下文 — 点击展开</summary>

浏览器 Remote 仅提供账户设置的读取和保存操作。

</details>
