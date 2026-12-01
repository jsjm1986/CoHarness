---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-01-unapplied-compaction-summary

[English](2026-12-01-unapplied-compaction-summary.md) | 中文

## 概述

替换无法发布时，在压缩失败的结束事件中保留已经完成的摘要调用。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-01-unapplied-compaction-summary
baseline: false
changes:
  - root: "event:compaction/end"
    previous: "2026-09-18-coharness"
    after: "af468850378e995191eadffb8fca4aec2bcff6f5ce660494246f14119f2c0ec5"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

审计载荷是 compaction/end 的可选字段。现有 v7 记录依然有效。回放在字段存在时读取它。只有成功摘要事件为替换提供计价。

<a id="verification"></a>
## 验证

手动压缩测试覆盖被拒绝的替换批次及其持久失败记录。回放、Session 发布和完整 headless 压缩场景均通过。

<a id="dev-note"></a>
## 开发备注

无。
