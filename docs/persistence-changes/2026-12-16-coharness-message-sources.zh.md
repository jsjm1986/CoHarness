---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-16-coharness-message-sources

[English](2026-12-16-coharness-message-sources.md) | 中文

## 概述

在持久化消息来源中记录可选的客户端时区与系统提示来源信息。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-16-coharness-message-sources
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-29-project-question-decisions"
    after: "8237626a05518493618ddc769a37700b7edbe58a697365696e490257a1cd4ffe"
    decision: same-version
  - root: "event:auto-review/request"
    previous: "2026-11-29-project-question-decisions"
    after: "40800383ee2469e2c0fe4922c71f2621726ef18f9272f0d2681cabb65b3ad8c7"
    decision: same-version
  - root: "event:browser-use/stagehand-llm-request"
    previous: "2026-11-29-project-question-decisions"
    after: "ee6676105b3e4ca0332b2154482087e2bfc004feadd9a5508909818cb09be3f5"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-29-project-question-decisions"
    after: "79d284e1d83c36aa17e37b04d707ab04a12d417819f33bd3c3b0421435667b61"
    decision: same-version
  - root: "event:memory/curation-request"
    previous: "2026-11-29-project-question-decisions"
    after: "de6edd58fb7cdedce5f3f41222ff41fac8d851165cdc0caca410261389fc765a"
    decision: same-version
  - root: "event:memory/recall-request"
    previous: "2026-11-29-project-question-decisions"
    after: "7652fa40fdc019e363b9193ddc409b2501e4b3c5a7fc80bf6098cdb2a56c1824"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-29-project-question-decisions"
    after: "2843cf12296ded8f5599ac8ffd1c307a4ff1d0b2f1f110aecbfda4ed50b6fa5c"
    decision: same-version
  - root: "event:system/message"
    previous: "2026-09-30-v7-tool-result"
    after: "ed3b0ee800e0ef9ab6ddd10cb18ac8ea2e866f624e599a5201ff7ddc74780c5d"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-29-project-question-decisions"
    after: "f11a7742adcc66e84b741da382ae8f8efe0e86bae0ea4deb44064735739f359d"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

用户消息来源可携带 clientTimeZone，系统提示来源可携带 sections、reset 和 complete。分段索引引用同一条消息内的内容块。既有 v7 记录可以省略这四个属性。遇到没有 sections 的系统消息，回放按整条提示处理，并保留原有事件顺序。收件箱和内嵌请求记录共用这些消息类型。头部、事件信封、判别字段和存储格式均不变，已提交的各代继续保留。

<a id="verification"></a>
## 验证

系统提示和时间上下文测试覆盖指令更新和时区选择。持久化测试读取上游 v4 JSONL 样本，向 v7 追加并重新打开，确认原始字节不变。SDK 迁移与会话恢复场景通过无密钥回放。

<a id="dev-note"></a>
## 开发备注

无。
