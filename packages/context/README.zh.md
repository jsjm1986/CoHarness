---
description: "English | 中文"
kind: "package-group"
---

# context/ — 请求上下文扩展

[English](README.md) | 中文

这些插件为模型请求添加上下文，不定义工具。`dsh-agent-spine-demo` 组合包默认包含 `agent-instructions`，可通过组合包配置禁用。

| 包 | 职责 | ctx key |
|---|---|---|
| [`session-reference/`](session-reference/README.zh.md) | 其他会话的有界快照 | `ctx.sessionReferenceResolver` |
| [`file-reference/`](file-reference/README.zh.md) | 文件引用发现 seam 与 `@file` 语法 | `ctx.fileReferences` |
| [`file-reference-local/`](file-reference-local/README.zh.md) | 本地文件系统文件引用提供方 | — |
| [`time-context/`](time-context/README.zh.md) | 当前时间与耗时上下文 | — |
| [`tmux-context/`](tmux-context/README.zh.md) | tmux 位置上下文 | — |
| [`agent-instructions/`](agent-instructions/README.zh.md) | 工作区指令上下文 | — |
| [`userdoc-context/`](userdoc-context/README.zh.md) | 用户上传文档的准入上下文 | `userdoc/attached` |
| [`harness-dev-context/`](harness-dev-context/README.zh.md) | 以运行时上下文给出 harness checkout 与 Web GUI URL，使系统提示词跨进程保持稳定 | — |

会话引用见 [docs/subsystems/session-reference.md](../../docs/subsystems/session-reference.zh.md)；[`agent-instructions` 决策记录](../../.agents/notes/implemented/feature/2026-06-24-workspace-context.zh.md)规定了其按 agent（智能体）/会话隔离与生命周期拆分。

## 概述

上下文插件提供工作区指令、`@file` 补全、有界会话引用、当前时间及智能体的 tmux 位置，不定义工具。`dsh-base` 默认启用 `agent-instructions`，可通过配置补丁禁用。Web 还包含 `session-reference` 和 `file-reference-local`。注入的指令和引用作为用户消息持久化，参与回放和压缩。各包行为见对应的 README。
