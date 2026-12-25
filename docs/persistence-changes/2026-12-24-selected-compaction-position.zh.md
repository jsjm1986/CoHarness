---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-24-selected-compaction-position

[English](2026-12-24-selected-compaction-position.md) | 中文

## 概述

新增 `compaction/threshold` 事件，记录会话选择的自动压缩位置，并为 `compaction/end` 增加可选的 `outcome`。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-24-selected-compaction-position
baseline: false
changes:
  - root: "event:compaction/end"
    previous: "2026-12-01-unapplied-compaction-summary"
    after: "deecb70a1fd705b6301ee278a2f997fcdd9250208cdf717d6e863d19ce3a759e"
    decision: same-version
  - root: "event:compaction/threshold"
    previous: null
    after: "1acca3cb9a682435e4caccfdecee547a3057393d9fad9a81f301677aa9a87c09"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

`compaction/threshold` 仅写入日志，且必须识别。旧读取方遇到包含它的日志会拒绝读取，不能跳过该事件，也不会以其他位置继续会话。只有选择过位置或应用过个人默认值的会话才包含它。`outcome` 说明后续步骤会重试、已经暂停，还是已被取消。旧读取方会忽略它，仍能释放锁并读取 `error`。新读取方把缺少 `outcome` 的失败视为可以重试，这与写入这些记录时的行为一致。没有 `compaction/threshold` 的日志使用自动位置。会话头和事件封装保持不变。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/compaction packages/client/ui-compaction-threshold packages/client/ui-conversation：1410 个测试通过，覆盖从日志折算选择、延后到轮次结束，以及带有和没有 outcome 的失败尝试。apps/web/tests/compaction-position.e2e.ts 在组装好的应用中记录这些事件。

<a id="dev-note"></a>
## 开发备注

无。
