---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-28-project-question-choices

[English](2026-12-28-project-question-choices.md) | 中文

## 概述

项目提问可以同时记录原选项和当时提供的候选。每个候选保留原选项文字、授权名称和编号、适用范围及双语说明。即时提问也可以在原名旁单独显示双语说明。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-28-project-question-choices
baseline: false
changes:
  - root: "event:project-question/opened"
    previous: "2026-12-28-browser-return-and-question-display"
    after: "2e7e762f9be362a4dccd6703de3158b8a30f287d07b520a680d04d84b5cb7a7f"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

两个新增字段均可省略。旧问题沿用原有选项及说明，不会自动补绑候选。忽略显示信息的读取器仍可读取完整原题与答复。Gateway 核对原工具参数和答复版本。选择本身不授予权限。执行已采纳的选择前，提供方重新核对原编号、名称、范围和当前权限。

<a id="verification"></a>
## 验证

项目投影测试只接受原题的精确单选，拒绝自由输入、其他问题或不同选项文字。浏览器提供方测试拒绝同名替换。客户端测试确认卡片展示授权名称，提交时保留原选项文字。

<a id="dev-note"></a>
## 开发备注

无。
