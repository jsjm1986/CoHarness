---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-collaboration-gateway

[English](README.md) | 中文

`dsh-collaboration` 服务定义的 Gateway 提供方。它从 `dsh-gateway-runtime` 派生参与者，将项目成员身份和根对话 ACL 决策委托给经认证的 Gateway 内部端点，并在向消费者发布前验证每个返回字段。

## 概述

使用 `dsh-collaboration-gateway` 作为 `dsh-collaboration` 服务定义的 Gateway 后端提供方。它从 `dsh-gateway-runtime` 派生参与者，把成员关系与根会话 ACL 决策委托给已认证的 Gateway 内部端点，并在向消费方发布前校验每个返回字段。

## 目录

- [运行时约定](#runtime-contract)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="runtime-contract"></a>
## 运行时约定

- `capture()` 保留已验证的 principal 句柄，并固定该操作的参与者身份和权限。`expiresAt` 读取当前签名期限：只有 [Gateway Runtime 事件连接池](../gateway-runtime/README.zh.md#runtime-contract) 可以替换该签名。authority 的取消信号合并提供方销毁与保留 socket 的生命周期；HTTP principal 仍使用固定期限。
- 项目授权、可读会话过滤和交互抢占调用 `/internal/runtime/collaboration/*`，同时携带运行时 bearer token 与捕获的 principal。捕获的取消信号会传到请求和响应 body reader，因此历史或流被取消后不会继续解码 ACL 响应。未知 HTTP 失败和格式错误的响应都会成为 `gateway-unavailable`。
- 排队后处理的直接输入使用 `readableSessionIdsForInput()`。Gateway 从准入记录确认原作者，并核验其当前的目标与引用会话访问权限。
- 个人 scope 将已有会话 id 视为可读并接受交互抢占；项目 scope 始终向 Gateway 请求权威结果。项目批量响应在可用时同时携带可见性与项目 id。元数据无效时请求失败。
- 创建项目根对话要求 `rw` 成员身份，并在请求的可见性下运行。个人创建直接通过，不附加项目元数据。
- 卸载提供方会中止其生命周期信号，并使每份已捕获 authority 在再次请求前失败关闭。

<a id="model-experience"></a>
## 模型体验

经由 dsh-collaboration-context 间接产生影响；本提供方所授权操作的模型可见参与者归属由该消费方负责。

#### KV Cache 影响

无直接失效；消费方负责请求前缀的任何变化。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

- **Gateway 可用性具有权威性** — 内部授权请求失败或返回无效 JSON 时，项目操作会被拒绝；不存在陈旧的本地 ACL 缓存。
- **按操作产生授权流量** — 会话操作和可见性过滤可能发出 loopback 请求；只有可读会话 id 支持批处理。
- **没有离线项目模式** — Gateway 或提供方不可用后，项目运行时无法继续执行协作授权。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
