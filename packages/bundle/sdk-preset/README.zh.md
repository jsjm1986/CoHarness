---
description: "在 SDK 中沿用 Web 的智能体预设，按会话选择工具与指令。"
kind: "package-bundle"
---

# `@deepseek-ai/dsh-sdk-preset`

[English](README.md) | 中文

## 概述

运行 `dsh --profile sdk-preset`，即可按 SDK 会话选择工具与指令。该 profile 将 [SDK 服务端](../sdk-app/README.zh.md)与[智能体预设注册表](../../preset/agent-preset-registry/README.zh.md)组合使用。新会话记录所选预设。即使默认值变了，恢复会话也会沿用已保存的选择。

## 目录

- [使用本包](#use-this-package)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在 TypeScript 中指定 `profile: "sdk-preset"`，在 Python 中指定 `profile="sdk-preset"`。启动器使用与 Web 相同的预设目录，默认选择 `standard`。通过 profile 补丁可为新会话选择其他已安装的预设。

```yaml
- id: agent-preset-registry
  config:
    default: minimal
```

最近一条 `agent-preset/selected` 事件优先于会话头。两处均无记录时使用当前默认值。未知预设会阻止创建或恢复会话。恢复时可通过单独的 `permissionMode` 选项控制沙箱与审批。

[配置补丁](cordis.patch.yml)在宿主中保留持久化、MCP 连接、记忆与文档访问。由 Gateway 启动时使用托管文档服务。本地启动时，文档存入 `DSH_HOME/documents`。

`standard` 和 `ptc` 预设分别注册文档工具。加载 `office` 技能后，三项操作从下一步开始可用。此配置停用 SDK 根级注册。

-----

<a id="model-experience"></a>
## 模型体验

### 会话工具

#### 模型看到的内容

`standard` 预设提供 `read` 和 `write` 等文件工具。`minimal` 提供持久 shell，`ptc` 提供 `run_code`，`cordis` 增加运行时检查工具。

#### Token 影响

仅当前预设的工具说明和指令会进入该会话。

#### KV Cache 影响

修改预设指令或工具 schema 可能使缓存的请求前缀失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

- **已保存的预设需要保持可用。** 将会话迁移到其他宿主时，请保留该预设与其依赖的插件。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
