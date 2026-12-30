---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-27-scheduled-shared-resources

[English](2026-12-27-scheduled-shared-resources.md) | 中文

## 概述

定时任务的收件箱消息可携带本次投递所需的资源名。shared-resources 来源标记等待和交接的普通通知。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-27-scheduled-shared-resources
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-24-shared-session-participant"
    after: "7992eac52b86e6c9fecac38c0aafa16855dd91e8e3c847e0b80516636cc16a35"
    decision: same-version
  - root: "event:auto-review/request"
    previous: "2026-12-24-image-generation-request"
    after: "b690029313c6adbdaa70728b7d6ac27fbac95930e82bb1b80d3b073dd16d3e9c"
    decision: same-version
  - root: "event:browser-use/stagehand-llm-request"
    previous: "2026-12-24-image-generation-request"
    after: "079efb44783806d0850b7e22332a10f17b3870fb751f3d7b6471a6a4e913b0d9"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-24-shared-session-participant"
    after: "cfe5b423d1932e0ffd7ff74d9753076541947e647c3eaffd940bcb6e82f16ea9"
    decision: same-version
  - root: "event:memory/curation-request"
    previous: "2026-12-24-image-generation-request"
    after: "469f2b374786d4d5ddc251e78c3a960ac5834e9847318ca8686999edb1185fae"
    decision: same-version
  - root: "event:memory/recall-request"
    previous: "2026-12-24-image-generation-request"
    after: "2887db28dbbf230a8b4136151a75cd0cb9237c2f10bb3ea82a0950b8803262c0"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-24-shared-session-participant"
    after: "9cd5669e22b3e12de6bafe20c5f333a551dfb9a04751c4889528194da6c43ec2"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-24-shared-session-participant"
    after: "4924668007952b747fff27fb0fe77cd850dbbe9261e0cc318e6a649ee2aaf9dd"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

旧版定时消息省略 sharedResources，执行时无需预留资源。可选清单保证恢复收件箱或编辑任务后仍能读到原有名称。通知正文仍写入已有的消息块。回放通知不会取得资源或权限。旧版读取器还原历史时可以显示正文并忽略来源和清单。旧版无法协调待执行的工作，共用设备的任务应交给支持协调的宿主执行。

<a id="verification"></a>
## 验证

调度测试覆盖旧版输入、多个任务申请相同资源的周期批次、投递后编辑及重启后读取已存规则。Web 回放检查两个对话记录的通知，并验证交接前等待方未请求模型。

<a id="dev-note"></a>
## 开发备注

无。
