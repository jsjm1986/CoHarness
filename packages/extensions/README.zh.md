---
description: "模型只读发现 Cordis API，程序与浏览器使用独立的运行器。"
kind: "package-group"
---

# extensions/ — Cordis API 发现与运行器

[English](README.md) | 中文

模型通过只读工具查询当前 Cordis API。程序和浏览器分别使用独立的运行器。两个浏览器包与 Host 包放在同一分组中，分别编译。参阅[工具集说明](../../.agents/notes/implemented/feature/2026-07-08-self-referential-cordis-toolset.zh.md)。

| 包 | 角色 | ctx 键 |
|---|---|---|
| [`tool-cordis/`](tool-cordis/README.zh.md) | 供模型只读发现 API 的 `cordis_inspect_list`、`cordis_inspect_query` 和 `cordis_inspect_self` | 注册到 `ctx.tools` |
| [`cordis-host-runner/`](cordis-host-runner/README.zh.md) | 定义注册表、host 半的 `node:vm` 沙箱，以及 request-run 往返 | 提供 `ctx.dynamicCordisRunner` |
| [`cordis-client-runner/`](cordis-client-runner/README.zh.md) | 双半包的浏览器半：把定义求值成活的浏览器插件，并应答运行请求 | client 面；提供浏览器侧 `ctx.dynamicCordisRunner` |
| [`ui-cordis/`](ui-cordis/README.zh.md) | 浏览器面：操作全部定义的全局面板，与只读的 define 卡片 | client 面；注册 slot |

[extensions 子系统页](../../docs/subsystems/extensions.zh.md)记录生成的 `ctx.cordisInspect` 与 `ctx.dynamicCordisRunner` 服务 API。

## 概述

extensions 组为 agent 提供只读运行时 API 发现、供程序和浏览器消费者使用的进程内 runner，以及历史生成插件卡片。Creator 模式通过 [Plugin Manager](../boot/plugin-manager/README.zh.md) 安装持久化插件。按需选择检查、Host 执行、Client 执行或浏览器控件子包。
