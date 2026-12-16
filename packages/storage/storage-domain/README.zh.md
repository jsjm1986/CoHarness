---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-storage-domain

[English](README.md) | 中文

DeepSeek Harness 存储中心的领域数据形式：在所有已配置的后端注册后，公开可注入的 `ctx.storageDomain` 服务及对应的 `ctx.storage.domain` 投影。一个领域通过 `defineDomain`（zod 记录 schema、从 `z.infer`-派生的类型）声明一次，通过 `DomainFacility.open` 打开，并由具有最终决定权的内存状态提供服务：读取同步执行；写入在每个领域各自的一条链上串行化，先在已路由后端达到持久状态，再更新内存并发出 `domain/changed`。打开领域的消费方负责管理句柄的生命周期，并通过 `Domain.close()` 释放它（幂等；通常作为其自身的 `ctx.effect` 资源释放函数）；插件卸载时，该设施会关闭仍处于打开状态的领域。 所有者可在 `open` 时提供排空回调。设施或消费方关闭 domain 时，先由该回调停止接收工作并等待仍需存储的工作，再关闭存储单元。

除名称、版本和表 schema 外，规范还可声明存储 `layout`（默认 `single`，或已路由后端支持时的 `per-record`）、`compatibleVersions` 集合（列出当前 schema 仍可接受的旧存储版本），以及 `invalidRecords` 策略——默认为响亮失败，`backup-and-skip` 则经后端的 `backupRecord` 把 schema 校验失败的记录移存到一边，并在缺失该记录的情况下继续打开。

设计原理、打开语义和存储／领域分层见 [Agent Note](../../../.agents/notes/proposed/architecture/2026-07-24-domain-kv-storage-and-workspace.zh.md)。

## 概述

使用本包声明经过 schema 校验的键值领域，并通过 `ctx.storageDomain` 在已配置的存储后端上打开它们。读取同步返回经过校验的内存状态；每次写入在完成前都已达到持久状态，并按顺序发出 `domain/changed`。产品包使用领域句柄，而不直接访问存储后端。这些宿主侧状态不会添加工具、提示词或会话事件，因此模型与 agent loop（智能体循环）无法看到它们。

## 目录

- [配置](#configuration)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="configuration"></a>
## 配置

| key | 含义 |
| --- | --- |
| `backend` | 每个领域的默认后端名称（必填；不存在普遍适用的存储介质）。 |
| `routes` | 逐领域覆盖：领域名称 → 后端名称。 |

设施关闭时会释放仍在打开过程中的单元。释放失败时，打开调用方和关闭调用方都能收到错误。

重复调用 `close()` 会返回同一个 Promise，在所有者的排空回调中也一样。回调期间仍可写入，回调必须自行完成，不能等待这个关闭 Promise。警告会列出能够格式化的各个监听器错误。写入提交后，即使 `domain/changed` 监听器抛错，或格式化、输出告警失败，写入仍然成功。

<a id="model-experience"></a>
## 模型体验

### 持久领域状态

#### 模型看到什么

无。本包不注册工具、不注入提示词，也不追加会话事件；它在 `ctx.storageDomain` 后面存储非会话数据，只发出进程内 `domain/changed` 事件。只有消费方通过自身有文档说明的接口渲染该事件时，它才会到达模型。

#### Token 影响

为零：本包的文本不会进入任何模型请求。

#### KV Cache 影响

相互独立：领域读写绝不触碰请求前缀，因此这里没有任何内容能使提供方缓存复用失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- **变更只在单进程内可见**：`domain/changed` 是进程内事件；在 Agent Note 暂缓的跨进程修订模式落地前，第二个主机进程或重新连接的 GUI 无法观察变更。
- **没有跨表事务、二级索引或多段键**：每次写入只触碰一条记录；这些扩展的触发点和返工点列在 Agent Note 的暂缓工作清单中。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
