---
description: "English | 中文"
kind: "package-group"
---

# todo/：todo／规划能力家族

[English](README.md) | 中文

面向模型的 todo 能力。它是单一**产品**包，因为一个 agent（智能体）会话拥有该列表；不存在可替换的提供方约定。

| 包 | 职责 | ctx 键 |
|---|---|---|
| [`tool-todo/`](tool-todo/README.zh.md) | 存储并公开会话的 todo 列表。 | （注册到 `ctx.tools`） |

子级 README 负责工具、持久化和渲染约定。

事件载荷记录在 [docs/subsystems/session.md](../../docs/subsystems/session.zh.md)。

## 概述

智能体通过 `todo_write` 添加任务、标记进行中的工作并勾选已完成的任务。每次更新都会替换该会话的当前列表。本轮结束后和重新打开会话时仍可看到最后一份列表，下一轮开始时清空。本组提供工具，列表由交互式宿主展示。
