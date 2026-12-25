---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-16-coharness-plugin-reference

[English](2026-12-16-coharness-plugin-reference.md) | 中文

## 概述

用户在消息中引用插件时，可在原消息之后追加一条来源为 plugin-reference 的上下文消息。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-16-coharness-plugin-reference
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-16-coharness-message-sources"
    after: "f1bd8853ebc4168cbbed75b9c6b277ef5a8b98c54ea6edc12f38783b2c2b7d31"
    decision: same-version
  - root: "event:auto-review/request"
    previous: "2026-12-16-coharness-message-sources"
    after: "0dbfbbdc3a07d8f74c4223d8869a429d415fe311296bf5564ae10c0b69e2a951"
    decision: same-version
  - root: "event:browser-use/stagehand-llm-request"
    previous: "2026-12-16-coharness-message-sources"
    after: "f890e5ecd351b64e19bfc70c26e5af7daaad0d69c9f452534923351c5b3e042e"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-16-coharness-message-sources"
    after: "2ec003289c6fcaa17ceb9b8a23902acbe16b34b561cf5e3957932c90820f0bff"
    decision: same-version
  - root: "event:memory/curation-request"
    previous: "2026-12-16-coharness-message-sources"
    after: "7f91cf39daf6febfea07b258737030503001ea82dc9f837e160393e66093a343"
    decision: same-version
  - root: "event:memory/recall-request"
    previous: "2026-12-16-coharness-message-sources"
    after: "1a4fe48b1b5f35e19f788a5925019b3dd19332526b385ac33675494a2daae047"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-16-coharness-message-sources"
    after: "1ef0509556bc69469a70d62398a8f987e8465bf9b4099ba7f93833d1dd0cc8eb"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-16-coharness-message-sources"
    after: "801b8e595bef364e1feadb6e31d8834f83ae10a430554ef67d5cb10e88cfe06f"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

开放的 MessageSourceMap 新增一种来源。原始用户文本、消息角色与文本块保持原编码，读取方可以只使用角色与内容，无需解析插件标签。上下文在请求模型前写入日志，恢复已保存的轮次时不重复查询。JSONL 信封和 SQLite 结构保持不变。

<a id="verification"></a>
## 验证

plugin-reference 无密钥场景回放了用户提及未安装插件的原文和追加的上下文。插件管理测试覆盖清单读取失败、取消与多次引用。

<a id="dev-note"></a>
## 开发备注

无。
