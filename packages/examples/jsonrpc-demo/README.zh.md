---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-sdk-jsonrpc-demo

[English](README.md) | 中文

只包含 bin 的应用，启动外部 `cordis.yml`；其 [`jsonrpc`](../../sdk/server/README.zh.md) 入口通过按换行分隔的 stdio 为 SDK 客户端提供服务。配置负责组合主干、后端和服务插件。发布的 `dsh-jsonrpc-agent` bin 从配置项目解析裸插件。`dsh-jsonrpc-agent-pkg` 使用 `lib/packaged-bin.js`：裸插件从其已安装运行时包树解析，相对插件仍以配置目录为基准。Python SDK 使用独立的[基于 profile 的 CLI 运行时](../../../.agents/notes/implemented/architecture/2026-07-10-single-file-executable-sdk-runtime-distribution.zh.md)。

## 概述

使用 `dsh-sdk-jsonrpc-demo` 作为纯 bin 应用：引导外部 `cordis.yml`，经 `jsonrpc` 入口以换行分隔的 stdio 服务 SDK 客户端。配置组合脊骨、后端与服务插件；发布的 `dsh-jsonrpc-agent` bin 从配置项目解析裸插件。

## 目录

- [配置发现](#config-discovery)
- [退出生命周期](#exit-lifecycle)
- [stdout 是协议](#stdout-is-the-protocol)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="config-discovery"></a>
## 配置发现

优先使用继承的 `DSH_CORDIS_CONFIG`，其次使用位置参数 `argv[2]`。App Boot 在加载配置前校验工作区和 Harness home 的 `.env` 层。如果二者都没有指向现有文件，bin 会向 stderr 打印单行用法并以 1 退出；没有工作目录回退或内置回退。[`dsh-app-boot`](../../boot/app-boot/README.zh.md) 会使插件加载失败成为致命错误。此协议不使用 `DSH_SNAPSHOT`。

不含 `dsh-sdk-jsonrpc-server` 的配置仍然有效，只是不提供任何服务；bin 不会指定服务器插件。

<a id="exit-lifecycle"></a>
## 退出生命周期

标准输入结束（EOF）或收到 `SIGTERM` 后，bin 会等待根上下文完成 dispose（资源释放），然后以 0 退出。收到 `SIGINT` 后会完成同样的资源释放，再以 130 退出。若启动期间收到 EOF，bin 会等启动成功后再释放根上下文。启动失败时仍以非零状态码退出。EOF 可能按[分发 Agent Note](../../../.agents/notes/implemented/architecture/2026-07-10-single-file-executable-sdk-runtime-distribution.zh.md) 所述截断正在处理的轮次。`jsonrpc` 插件在退出前发送协议关闭响应。两条关闭路径均幂等，即使发生竞态也安全。

<a id="stdout-is-the-protocol"></a>
## stdout 是协议

stdout 只承载 JSON-RPC 帧。bin 和启动守卫在 stderr 上输出诊断，配置必须省略 stdout logger。

<a id="model-experience"></a>
## 模型体验

经由外部配置的插件树间接产生影响；全部模型上下文由它负责。

#### KV Cache 影响

无直接失效；消费方负责请求前缀的任何变化。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- **bin 无法证明配置提供 JSON-RPC 服务**：不含 `dsh-sdk-jsonrpc-server` 条目的有效配置也能成功启动，但不会提供任何服务。
- **不存在内置或默认配置**：每次启动都必须提供 `DSH_CORDIS_CONFIG` 或位置路径；部署方负责完整的插件树和 stdout 纪律。
- **stdin EOF 会截断正在处理的工作** — 启动完成后，客户端断开会立即触发根上下文释放。需要有序完成的调用方应使用协议级 `shutdown` 请求。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
