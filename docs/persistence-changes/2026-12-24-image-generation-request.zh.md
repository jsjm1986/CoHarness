---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-24-image-generation-request

[English](2026-12-24-image-generation-request.md) | 中文

## 概述

新增 `image/generation-request` 事件，在发送之前记录一次图片请求。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-24-image-generation-request
baseline: false
changes:
  - root: "event:auto-review/request"
    previous: "2026-12-24-shared-session-participant"
    after: "5798a016b48104aaea52aa5e546a34a8cc1c8f267516dc84e2f899502e85a305"
    decision: same-version
  - root: "event:browser-use/stagehand-llm-request"
    previous: "2026-12-24-shared-session-participant"
    after: "ba19d0de8b5454063b7970b84d8b36216e04383f5246396be79e89db33fbb866"
    decision: same-version
  - root: "event:image/generation-request"
    previous: null
    after: "547cb90fa6166a0b6e9c603def54154ed9e3443debeba426048fbcb0bca5200d"
    decision: same-version
  - root: "event:memory/curation-request"
    previous: "2026-12-24-shared-session-participant"
    after: "095586368ef2a984fa84948b7a8db415f3b9da2251833e5896d8e9766c81bc29"
    decision: same-version
  - root: "event:memory/recall-request"
    previous: "2026-12-24-shared-session-participant"
    after: "eb5bce836b092836a159fbe3c145292f8739be98a392cd33074feb25aa31dc24"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

该事件是新增的，并且读取时必需：不认识它的版本会拒绝含有它的会话，不含它的会话在任何版本中都可读取。它保存接口格式、接口地址、请求字段以及对已存储图片的引用，不含密钥和图片数据。不同接口格式的字段不同，因此读取方不能假定 `body` 内有统一结构。会话头和事件信封保持不变。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/image packages/llm/llm-pi-ai/tests/image-operation.spec.ts：测试通过真实会话记录该事件，并检查请求中不含密钥和图片数据。

<a id="dev-note"></a>
## 开发备注

无。
