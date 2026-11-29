---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-29-project-question-decisions

[English](2026-11-29-project-question-decisions.md) | 中文

## 概述

记录项目业务问题及实际消费采纳答复的轮次。署名的提问答复可以标识已采纳的决定和版本。内部收件箱通知用于唤醒所属会话。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-11-29-project-question-decisions
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-15-agent-teams-v2-and-source-fields"
    after: "b5d13efcc034a31a8aebab712ee016b4d20d999bafd90ffd3c48b94427e34eac"
    decision: same-version
  - root: "event:auto-review/request"
    previous: "2026-11-15-agent-teams-v2-and-source-fields"
    after: "bfc544c9d1cb13de8f51073c2a62f5c5be7e6abb2d85f30a8a64c929a7a41bc6"
    decision: same-version
  - root: "event:browser-use/stagehand-llm-request"
    previous: "2026-11-15-agent-teams-v2-and-source-fields"
    after: "c3b2c073648b07e31af29d4d878106e24de93519914fd95900194998a08fd129"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-15-agent-teams-v2-and-source-fields"
    after: "bc59f1ad81ee085e354c5de619dee919f15d555e34be4f7ff98b5871d379a513"
    decision: same-version
  - root: "event:memory/curation-request"
    previous: "2026-11-15-agent-teams-v2-and-source-fields"
    after: "c19ed7ec9924f41a5300e0b9363e4f2ee2bccc266865719c95a2981523ad5daa"
    decision: same-version
  - root: "event:memory/recall-request"
    previous: "2026-11-15-agent-teams-v2-and-source-fields"
    after: "239fe96cedad697c9398fa92a0fd3d1201f737672b1d456d8bbce9c4c9c8cbf6"
    decision: same-version
  - root: "event:project-question/continuation"
    previous: null
    after: "6066f6f4cbfb88d31a59acf969e97cda5cf5e7a87f3044446a8d1c0102ae4162"
    decision: same-version
  - root: "event:project-question/opened"
    previous: null
    after: "9cef4a7868ad6fe00063044ff3e2916d7abb751b467eebc4bb011e4b89336dad"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-15-agent-teams-v2-and-source-fields"
    after: "ff48abc32fcfd6bd14c3b1f58621af3bc684301b6c8ed78f41a25cbf32555895"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-15-agent-teams-v2-and-source-fields"
    after: "4ad26199c81b4e58641cf09d01f867cf464cbb9d9a055ef39a3097fb5991812b"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

已有记录保持原语义，无需迁移会话代次。内部通知只用于已有必读 project-question/opened 声明的会话。不能识别此声明的客户端按现有必读事件规则拒绝该会话。当前读取端支持省略 projectDecision 的旧答复。由项目所属写入者采纳成员答复。

<a id="verification"></a>
## 验证

gateway-execution/tests/pg-composition.e2e.ts 通过真实 PostgreSQL 和 Loader 在停机答复被撤回并替换后恢复原会话，核验一条带版本的答复、两份执行输入、一次只含最终答案的模型请求，以及一条项目纪要素材。

<a id="dev-note"></a>
## 开发备注

无。
