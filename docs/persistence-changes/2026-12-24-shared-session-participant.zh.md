---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-24-shared-session-participant

[English](2026-12-24-shared-session-participant.md) | 中文

## 概述

登记消息来源中的可选 `share` 授权。发送者通过限时会话分享进入对话时，消息来源会携带它。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-24-shared-session-participant
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-17-coharness-optional-message-sources"
    after: "24cb2113f707da166f4f7e88721519cda7df1adb961e5d27fb277579e5ed84a0"
    decision: same-version
  - root: "event:auto-review/request"
    previous: "2026-12-17-coharness-optional-message-sources"
    after: "64373d5d4b6e78a629e26514f479e75390033898fa96a8facccae34e013e580d"
    decision: same-version
  - root: "event:browser-use/stagehand-llm-request"
    previous: "2026-12-17-coharness-optional-message-sources"
    after: "f627d479dde2be5fd843d350a8dd3d9c1ab6045c0d101c575261e06a2ef64517"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-17-coharness-optional-message-sources"
    after: "9a2ac53dcff175b5378450eae996e6a5af9c9d0e0f95058cebbb08e5af4bada2"
    decision: same-version
  - root: "event:memory/curation-request"
    previous: "2026-12-17-coharness-optional-message-sources"
    after: "befa11a74bf193bac87fa7f3cb095eb1e5fb0e4ce9dd5fc5b1c9c2c7e5780d1a"
    decision: same-version
  - root: "event:memory/recall-request"
    previous: "2026-12-17-coharness-optional-message-sources"
    after: "69d79c2c70d1a5715a74e4ce7cf8355986149591cdd9575dae7a0247ea416f20"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-17-coharness-optional-message-sources"
    after: "ace04c9929cd26a942bb1f5bf27588adb762cc3777c2b4dc781b83cb97eb5661"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-17-coharness-optional-message-sources"
    after: "6fd3b8d8bf5553e832adb3ed28e7b2f26898134d3b39c7012efa97285708b10c"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

该授权只用于标识来源，包含分享 id、会话 id、模式、到期时间、受众，以及分享人的名称和 id。鉴权始终使用当前请求中已验证的声明，因此回放已存储的授权不会开放任何权限，存储的到期时间也不会被用于判断。同一格式的旧读取方从原有参与者字段取得发送者的名称、角色和范围，并忽略这个新增属性。新读取方把缺少该属性视为发送者没有使用分享，之前的所有记录都是如此。模型可见的署名行逐项列出字段，不包含该授权。会话头和事件封装保持不变。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/context/collaboration packages/context/collaboration-gateway packages/context/collaboration-context packages/host/apiproxy/tests/api-proxy-session-share.spec.ts：58 个测试通过，覆盖分享权限、只读与可交互的限制，以及署名渲染。没有测试回放包含该授权的已存储日志。

<a id="dev-note"></a>
## 开发备注

无。
