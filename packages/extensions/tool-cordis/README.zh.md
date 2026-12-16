---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-cordis

[English](README.md) | 中文

## 概述

只读发现 Host 和 Client API，以及已有的会话所属 Cordis Package。创造模式将这些工具与[插件管理器](../../boot/plugin-manager/README.zh.md)组合使用，由插件管理器的安装流程负责持久化 Profile 变更。

## 目录

- [使用方式](#usage)
- [实现](#implementation)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="usage"></a>
## 使用方式

将工具集与提供检查注册表的 [Cordis Host 运行器](../cordis-host-runner/README.zh.md)一同加载。调用 `cordis_inspect` 时，传入 `{}` 列出提供者，或传入 `{"query":{"platform":"host","provider":"Tool","method":"listTools"}}` 查看当前 Agent 可见的工具。方法需要参数时，将 `input` 放在 `query` 内。`cordis_inspect_self` 读取已有 Plugin 摘要、版本指针或指定 Package 的源码与诊断。显式 `@pluginId` 引用为当前会话所属定义补充只读上下文。Host 的 `Config` 提供者分页列出运行中 Loader 的条目目录（`offset`、`limit` 上限 100，可选精确插件 `name`；`total` 与 `nextOffset` 约束遍历），每个条目给出 Loader id、patch 可寻址 id 与 Config 状态（`schema`、`absent`、`unsupported`、group 与 include 载体为 `tree`、已禁用或未导入或已释放条目为 `inactive`），并在 profile 包查询可解析 `packageDir` 时，把单个条目的原生 Config 投影为一份自包含的 JSON Schema 文档。查询具体包时，`runtime.state` 表示选中版本的状态，`plugin.state` 表示插件整体状态。

工具集不能定义、激活、停止或移除动态 Plugin。这些退役工具名称会被工具执行器拒绝。历史定义卡片和生命周期卡片仍可读取；读取日志不会重新创建运行时副作用。持久化修改使用已安装的 `cordis-plugin-development` 技能及插件管理器的授权路径。[退役决策](../../../.agents/notes/implemented/simplification/2026-09-22-retire-dynamic-cordis-model-tools.zh.md)说明安全与兼容范围。

<a id="implementation"></a>
## 实现

[Host 运行器](../cordis-host-runner/README.zh.md#client-inspection) 在自身生命周期内持有提供者。各工具插件仅持有工具、提示词和引用监听器。已有配置即使同时加载 `@deepseek-ai/dsh-tool-cordis/host`，也只注册一套提供者。历史 `cordis_inspect_list` 和 `cordis_inspect_query` 卡片仍可查看。

检查直接读取其提供者，不维护独立运行时投影。工具集没有配置；查询传输及保留的动态定义由 Host 运行器负责。

<a id="model-experience"></a>
## 模型体验

### 运行时检查

#### 模型看到什么

[两个只读工具 schema](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-cordis)、[检查指引](src/prompt.ts)及确切查询结果。只有显式指定 Plugin 和 Package 才返回 Package 源码。API 声明描述可用接口，不授予执行权限。查询结果包含带 Config 状态的实时条目目录，或单个条目投影出的 Config JSON Schema。`cordis_inspect_self` 接受插件 ID 和显式的 `@pluginId` 引用。

#### Token 影响

插件可见时，schema 和指引进入请求。结果追加到历史；定向查询避免引入无关声明。

#### KV Cache 影响

未变化的 schema 和指引保持前缀稳定。结果追加到历史，其他插件的变化可能改变后续工具 schema。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- Client 查询需要页面响应，并采用 Host runner 的[有界等待与重试策略](../cordis-host-runner/README.zh.md#client-inspection)。检查不能调用服务方法、配置插件或执行生成代码。
- `Config.listConfigs` 只遍历 profile 的 Loader 树。Agent preset 的 `plugins` 列表挂载在独立的 preset 树中，所以只出现在 preset 声明里的插件不会被列出，除非 profile 树也挂载了它。
- 会话所属动态引用仅存在于当前进程，重启后可能不可用。检查不会恢复定义或执行日志中的代码。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
