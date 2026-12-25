---
description: "English | 中文"
kind: "package-group"
---

# bundle/ — profile 插件组合包

[English](README.md) | 中文

Profile 组合包：在 manifest（元数据清单）中声明 `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }` 的 npm 包，因此可作为 patch 层安装进 `dsh --profile` 组合（[profile 约定](../boot/app-boot/README.zh.md#profiles)）。组合包的实体是它的 patch 列表；有些组合包还附带由其 patch 挂载的运行时粘合插件。

Bundle 身份由 manifest 声明决定，而不是由本目录决定。领域包可以携带自己的可选 Profile 层；[Codex 与 Claude Code subagent 包](../subagent/README.zh.md)就是可直接安装的例子。

| 包 | 职责 | ctx key |
|---|---|---|
| [`base/`](base/README.zh.md) | `web`、`headless`、`acp` 和 `sdk` 共用的基础层 | —（仅 patch） |
| [`web-app/`](web-app/README.zh.md) | 浏览器表层：web patch 层 + 运行时粘合插件 | 挂载多条配置行 |
| [`headless/`](headless/README.zh.md) | 直接运行在 base 之上的一次性任务模式，不含 Host 或 Web 层 | 挂载 `headless-runner` |
| [`acp-app/`](acp-app/README.zh.md) | 基于 `base` 的 ACP 标准输入输出应用 | — |
| [`sdk-app/`](sdk-app/README.zh.md) | 基于 `base` 的 SDK 标准输入输出应用 | — |
| [`sdk-preset/`](sdk-preset/README.zh.md) | 基于 `base` 和 `sdk-app` 的 SDK 智能体预设 | — |
| [`sdk-minimal/`](sdk-minimal/README.zh.md) | `sdk-minimal` 的独立配置树 | — |

内置组合包从 dsh 安装目录解析；树外（out-of-tree）组合包通过 `dsh plugin --profile <name> add <package>` 安装进 profile。

## 概述

本组列出 `dsh --profile` 使用的可安装 patch 层。每个包都声明 `dsh.bundle.patch`；启动器会叠放这些 patch 文档来组装具名 profile。`web`、`headless`、`acp` 与 `sdk` profile 以 `dsh-base` 为基础，`sdk-minimal` 则由一个组合包提供完整配置树。领域包也可以在本目录之外声明附加层。
