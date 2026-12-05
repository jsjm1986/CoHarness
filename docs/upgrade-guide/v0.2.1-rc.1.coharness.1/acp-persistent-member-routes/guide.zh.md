---
kind: upgrade-guide
description: "命名 ACP 提供方使用独立的持续成员路由和绑定文件。"
---

# 命名 ACP 提供方的持续成员

[English](guide.md) | 中文

## 变更

升级前，配置了 `resume: true` 的 ACP 提供方共用 `acp-member` 路由和 `acp.jsonl` 绑定文件名。升级后，命名提供方各自使用独立的路由和文件。默认 `acp` 提供方保留原路由和文件名。

## 迁移

1. 在 `cordis.yml` 找到 `@deepseek-ai/dsh-subagent-acp` 配置项，其中 `resume: true`，且 `providerName` 不是 `acp`。如果该提供方拥有记录在原路由上的成员，添加 `legacyMemberRoute: true` 并保留原 `stateDir`。原路由只能服务一个提供方。若多个命名提供方共用过同一文件，先通过持久化 ACP 会话记录核实归属，再选择由哪个提供方保留原路由。
2. 重启运行时并向一个已有成员发送后续消息，确认 ACP Agent 恢复的是同一个会话。新增的命名提供方可以直接使用各自的路由和绑定文件。
