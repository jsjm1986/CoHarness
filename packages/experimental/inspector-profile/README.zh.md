---
description: "用于原始 Session 日志与聊天节点检查的可选 Web profile 层。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-inspector-profile

[English](README.md) | 中文

## 概述

**开发者工具**在侧边栏提供会话数据诊断。在独立本地 Runtime 中，底部面板还提供 NodeJS 诊断。这个组合包默认关闭。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在插件管理器的官方分组中启用**开发者工具**，即可为当前 Web profile 选择 `@deepseek-ai/dsh-experimental-inspector-profile`。

从 Sidebar 的新建 tab 菜单或引导页打开**会话数据诊断**。[Session Inspector](../session-inspector/README.zh.md) 提供一个视图，可选择原始数据或对话分组展示形式，初始选中原始数据。

在独立本地 Runtime 中，按 **Ctrl/Cmd+Shift+.** 可展开或收起 **NodeJS 诊断**。启用组合包后，即使面板关闭也会立即记录未脱敏的 Host 请求和响应。由 Gateway 管理的 Runtime 保留会话数据诊断，关闭调试和请求采集。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节 — 点击展开</summary>

[`cordis.patch.yml`](cordis.patch.yml) 在两种启动方式下均启用会话数据诊断。进程继承了 Gateway 凭据通道时，加载器在启动前禁用调试组件。它把两个浏览器包配置为同一个[应用传输组](../../client/modules/README.zh.md#use-this-package)，使其启动响应与共享应用代码分开。每个插件保留其图内位置、行为与生命周期。调试与采集行为见 Inspector [README](../inspector/README.zh.md)。

</details>

-----

<a id="model-experience"></a>
## 模型体验

无，因为本组合包挂载开发者检查插件，不贡献模型上下文。

#### KV Cache 影响

无；本组合包不增加请求内容。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **仅支持 Web** — 检查视图依赖 Web 应用的 Session 服务。
- **内部诊断** — 本地调试允许执行代码。Inspector 还会在启动时和运行期间检查执行权限。详见[安全限制](../inspector/README.zh.md#security)。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

无。

</details>
