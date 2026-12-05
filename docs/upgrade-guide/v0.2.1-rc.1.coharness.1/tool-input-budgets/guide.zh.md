---
kind: upgrade-guide
description: 文件预检、MCP 响应和 Windows 进程捕获有明确的字节预算。
---

# 文件和工具输入预算

[English](guide.md) | 中文

## 变更

文件编辑、文本移动和整个补丁的预检共用文件系统提供方的 `editMaxBytes` 限额，默认 16 MiB。预检超限返回 `FS_TOO_LARGE`。Streamable HTTP MCP 对解码后的响应和持久 GET 流的单个事件应用 `maxResponseBytes`。Windows ACL 沙箱分别对标准输出和错误流应用 `maxOutputBytes`，任一超限即终止进程 Job。两项默认限额均为 16 MiB。

## 迁移

1. 把大型预检操作拆为多次工具调用，或为已知任务在文件系统提供方配置审核过的 `editMaxBytes`。每次操作需要在限额内完成预检后才能发布改动。
2. 对大的 MCP 结果分页，或在 HTTP 服务器配置项中设置 `maxResponseBytes`。对于产出大量结果的 Windows 命令，将大批输出重定向到授权文件，或在 ACL 沙箱提供方设置 `maxOutputBytes`。
