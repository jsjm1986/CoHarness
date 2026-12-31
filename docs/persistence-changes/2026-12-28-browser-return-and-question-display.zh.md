---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-28-browser-return-and-question-display

[English](2026-12-28-browser-return-and-question-display.md) | 中文

## 概述

用户交还浏览器后，`browser-return` 标明提醒的来源。项目问题可用 `displayQuestion` 提供翻译后的标题。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-28-browser-return-and-question-display
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-27-scheduled-shared-resources"
    after: "f868766bb7c80d69bf1ee155974a05eb26cda06616a38f5ed42c67257475a19a"
    decision: same-version
  - root: "event:auto-review/request"
    previous: "2026-12-27-scheduled-shared-resources"
    after: "f138df084ddf276e7a2b952ac4455708f4c8438983064a980a491555e08b9924"
    decision: same-version
  - root: "event:browser-use/stagehand-llm-request"
    previous: "2026-12-27-scheduled-shared-resources"
    after: "41ae92aceb8c84e7126016c4473d1f8f79b75fc344eb47e50635bf658dfdfe52"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-27-scheduled-shared-resources"
    after: "082330ccd3ba17a94f0465a4ebb90ed46a180627b26bbeb112333c4867eb8f6f"
    decision: same-version
  - root: "event:memory/curation-request"
    previous: "2026-12-27-scheduled-shared-resources"
    after: "73634074e79fb2a59529cfab02df655892a40da7261914f0c0281b31b38cf985"
    decision: same-version
  - root: "event:memory/recall-request"
    previous: "2026-12-27-scheduled-shared-resources"
    after: "3b0133d67d15a0fdd85dbbeb2a03d40b8faad9964d98781233587fe9fd36d094"
    decision: same-version
  - root: "event:project-question/opened"
    previous: "2026-11-29-project-question-decisions"
    after: "92312993ee782cbecd237a4f1f81407e454aa14b1c87575a5a8abfc23b3cd199"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-27-scheduled-shared-resources"
    after: "ae7558a0419f940576f06fe4dbe39867ac59cadf2b9762fa1e5f94720cc9436a"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-27-scheduled-shared-resources"
    after: "feeb23a6658765d9685d8b42ca38af2b89dbc1a41bc9b67cc8b1715970693e56"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

提醒沿用消息正文和通知摘要，读取方保留未知来源。来源标记不授予权限，不恢复占用，也不触发重放。旧问题保留必填的 `question` 文本。忽略可选的翻译标题不会改变选项标识和答案的处理方式。

<a id="verification"></a>
## 验证

浏览器身份快照回放了接管打断的轮次，记录了一次提醒。类型比较只检测到消息来源标记和一个可选的问题字段。没有译文时，提问框沿用原始标题。

<a id="dev-note"></a>
## 开发备注

无。
