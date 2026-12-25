---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-16-coharness-todo-reminder

[English](2026-12-16-coharness-todo-reminder.md) | 中文

## 概述

启用待办提醒后，若有未完成任务，可在获准执行的模型步骤前追加来源为 todo-reminder 的上下文快照。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-16-coharness-todo-reminder
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-16-coharness-plugin-reference"
    after: "1855799dc07bd6b6cc322713e0b5a4a76d49044e547026ab338ed2975fa797b0"
    decision: same-version
  - root: "event:auto-review/request"
    previous: "2026-12-16-coharness-plugin-reference"
    after: "24be4570ffbf9899b0f9b15c127b40e9536d4497df596aadc4ce1b7c84e2b5fa"
    decision: same-version
  - root: "event:browser-use/stagehand-llm-request"
    previous: "2026-12-16-coharness-plugin-reference"
    after: "2ea524e7f5df6b473759e451fe0ee5cf436dd62c1faadb51ae49297d71be421a"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-16-coharness-plugin-reference"
    after: "6bf61ac22bed568fda2bbaa57807e978fe759ffd94dffbdbb5d98d70372b028a"
    decision: same-version
  - root: "event:memory/curation-request"
    previous: "2026-12-16-coharness-plugin-reference"
    after: "157821d9a694ce7d704541ff577d13cb7399d45cd6e0b09d64da4d97e481b1b0"
    decision: same-version
  - root: "event:memory/recall-request"
    previous: "2026-12-16-coharness-plugin-reference"
    after: "3c8cc193dae0bf5bd392f931d629f65e093187387839e5ca2db7ff7391474932"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-16-coharness-plugin-reference"
    after: "e0592e4b485253bd553bf1db8e34899460219bc479cca2a8ae091748e954db40"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-16-coharness-plugin-reference"
    after: "6a4330ff5a6b38fee75624f844073a956d694d8ce62b3e34bf977496d5d04d9b"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

开放的 MessageSourceMap 增加一种来源，消息角色、文本块与事件信封保持原编码。旧记录无需补字段，读取方可按角色和内容回放，无需识别提醒标签。恢复会话时沿用已保存的快照。提醒默认关闭，JSONL 代际与 SQLite 结构保持不变。

<a id="verification"></a>
## 验证

无密钥提醒场景回放日志中的原文。工具测试覆盖未配置策略、任务完成、提醒间隔和上次提醒后的计数起点。

<a id="dev-note"></a>
## 开发备注

无。
