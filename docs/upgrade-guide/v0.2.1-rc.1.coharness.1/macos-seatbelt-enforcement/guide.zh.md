---
kind: upgrade-guide
description: macOS Seatbelt 提供方在受限模式下报告部分文件写入强制执行。
---

# macOS Seatbelt 强制执行

[English](guide.md) | 中文

## 变更

受 Seatbelt 约束的命令报告 `sandbox.enforcement: 'partial'`。该 profile 约束命令及其子进程的文件写入。外部服务拥有自己的文件权限。

## 迁移

1. 检查 macOS 上使用强制执行字段的调用方。展示部分强制执行状态，或在调用方要求完整隔离时拒绝该结果。
2. 用现有受限任务核对文件写入行为和强制执行报告。
