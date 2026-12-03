---
kind: upgrade-guide
description: "为大型夹具与延迟监听场景配置模拟 Messages 服务。"
---

# 模拟 Messages 服务请求限制

[English](guide.md) | 中文

## 变更

测试服务默认会在单次请求体超过 32 MiB 时返回 HTTP 413，原先可接受任意大小的请求。独立 CLI 的序列以 `connection_refused` 开头时，必须按文档显式传入非零端口。其他独立运行仍默认使用 8000 端口。

## 迁移

1. 对较大的夹具，在 `startMockLlmServer()` 中设置 `maxRequestBytes`，或向独立 CLI 传入 `--max-request-bytes`。按完整 JSON 请求的 UTF-8 字节数设定上限。
2. 对延迟监听，显式传入与测试客户端一致的非零 `--port`。并发启动普通服务时，传入 `--port 0` 并使用每个进程的 `ready.baseURL`。
