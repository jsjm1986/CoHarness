---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-17-coharness-optional-message-sources

[English](2026-12-17-coharness-optional-message-sources.md) | 中文

## 概述

可选的时间线与恢复插件增加两种消息来源，分别标记优先级通知和继续请求。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-17-coharness-optional-message-sources
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-16-coharness-todo-reminder"
    after: "c5a5d67869389bcccd8f0d8f76f587ed7afcc149cdf098cd58cf91e1c3b5d5b4"
    decision: same-version
  - root: "event:auto-review/request"
    previous: "2026-12-16-coharness-todo-reminder"
    after: "814ba7274bfb802a6dcfb27d8be47a0985d117bdfbd6d13e25d3de2462c86fed"
    decision: same-version
  - root: "event:browser-use/stagehand-llm-request"
    previous: "2026-12-16-coharness-todo-reminder"
    after: "a6bfb34d9a6c99b0502cdc8c755c2cda2dd2d234c71402360fe7a52ff9eb2fff"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-16-coharness-todo-reminder"
    after: "f50f59f479a6cf0ced20b1b02b41674809c1f04a254fc62699d1ff1c665a955f"
    decision: same-version
  - root: "event:memory/curation-request"
    previous: "2026-12-16-coharness-todo-reminder"
    after: "5b98c97492e6844e40a18740d63c2b0bf28c4844e2cd5364d3919d927560b37d"
    decision: same-version
  - root: "event:memory/recall-request"
    previous: "2026-12-16-coharness-todo-reminder"
    after: "a5525ce7531b132b9fb1980dc35028830fabc590b354dedf7f0ee39067c27726"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-16-coharness-todo-reminder"
    after: "1e6b763f2c4f1c832ac9d3b3c8db89bc03ebd9f03f007825038d5280f330b358"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-16-coharness-todo-reminder"
    after: "84f230e05c8b252735d57babc21f612fe8f175ff3d69096cbbbcb40e2c0b7662"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

两种标记仅标识普通消息的产生方。通知或继续请求的完整内容仍在原有内容块中。回放来源标记不会授权、执行任务或触发自动续跑。旧读取方可根据原有角色与正文处理消息，忽略陌生的来源。新读取方仍能读取没有这些标记的历史消息。会话头、事件封装和已提交的文件代际保持原样。

<a id="verification"></a>
## 验证

时间线反馈测试覆盖优先级通知。恢复组合测试检查日志中的继续请求，并验证不安全的场景无法自动重试。Web 侧聊场景在试点启用时读取旧会话。

<a id="dev-note"></a>
## 开发备注

无。
