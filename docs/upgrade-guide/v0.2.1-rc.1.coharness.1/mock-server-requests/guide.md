---
kind: upgrade-guide
description: "Configure the mock Messages server for large fixtures and delayed listener scenarios."
---

# Mock Messages server request limits

English | [中文](guide.zh.md)

## Change

The test server returns HTTP 413 for a request body larger than 32 MiB by default. It used to accept any size. A standalone sequence starting with `connection_refused` now requires its documented explicit nonzero port. Other standalone runs still default to port 8000.

## Migration

1. For a larger fixture, set `maxRequestBytes` in `startMockLlmServer()` or pass `--max-request-bytes` to the standalone CLI. Size the allowance in UTF-8 bytes for the complete JSON request.
2. For a delayed listener, pass the same nonzero `--port` used by the test client. For concurrently started ordinary servers, pass `--port 0` and use each process's `ready.baseURL`.
