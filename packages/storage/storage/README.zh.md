---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-storage

[English](README.md) | 中文

非会话数据的存储中心（`ctx.storage`）：具名后端注册表加已挂载的数据形式设施。中心自身不执行 IO：后端拥有介质，数据形式拥有语义。[存储家族概述](../README.zh.md)列出了这些包；[领域 KV 存储 Agent Note](../../../.agents/notes/proposed/architecture/2026-07-24-domain-kv-storage-and-workspace.zh.md)记录了设计理由。

## 概述

使用 `dsh-storage` 持久保存类型化应用数据，而不将其加入会话历史。将它与受支持的存储介质和领域配置一同挂载后，调用方即可通过公共 `ctx.storageDomain` API 访问记录。工作区记录、会话伴随数据或其他必须在重启后保留且不应成为会话事件的应用状态适合使用它。它仅供宿主代码使用，对模型没有可见影响；无需此类数据的组合可以省略它。成功写入的数据在进程正常重启后可读取。断电后的恢复能力取决于后端和文件系统。

## 目录

- [结构](#shape)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="shape"></a>
## 结构


- `ctx.storage.backend`：名称 → 后端表。多个后端并排保持挂载（`json`、`sqlite`）；为消费方提供服务的后端由该消费方自身的配置决定（领域层的路由表），绝非中心的全局选择。`register()` 返回的资源释放函数只注销本次注册。即使同一后端以原名重新注册，重复调用旧函数也不会影响新注册。注册重复名称或查找未知名称时都会明确报错。后端提供方移除名称后，先等待已登记的消费方排空，再关闭存储介质。
- `ctx.storage.mount(form, facility)`／`ctx.storage.form(form)`：数据形式挂载。`StorageForms` 可通过合并扩展；领域层合并 `domain`，并通过 `ctx.storage.domain` 访问。每个资源释放函数只解除本次挂载，即使同一设施再次挂载也不受影响。
- 后端拥有一种介质，并公开其支持的数据形状**分面**。当前分面为 `kv`；`src/backend.ts` 负责定义其确切约定。

<a id="model-experience"></a>
## 模型体验

### 后端与形式注册

#### 模型看到什么

无。`ctx.storage` 是宿主侧注册表：枢纽不注册工具、不注入提示词，也不写入会话事件，因此任何请求字段都不会携带本包的数据。

#### Token 影响

每次请求都不会直接增加 token。

#### KV Cache 影响

与实时请求相互独立：枢纽绝不触碰请求前缀，因此无法使提供方缓存复用失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- **`kv` 是唯一的数据形状**：后端目前只有一个分面需要实现。
- **数据形式按需解析**：在领域插件挂载前读取 `ctx.storage.domain` 会抛出 `form-not-mounted`；组装会按相应顺序排列插件（错误配置会明确报错，而不是静默推迟处理）。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
