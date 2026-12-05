# Agent Note: Android 推送桥要求 intent 携带 runtimeId

Status: implemented

[English](2026-11-19-android-push-bridge-runtimeid-contract.md) | 中文

## Problem

`NativePushBridgeTest` 在 `android / native bridge` CI lane 上以三种签名失败——真实 Activity 路径返回空 `observed`、`expected:<notificationAction> but was:<null>`、以及 `listener.payload` 上的 `NullPointerException`。三者同根：插桩代码构造的启动 intent 只带 `coharness.sessionId`（和 `coharness.eventSeq`)，没有 `coharness.runtimeId`，而 `NativePushStatusPlugin.handleNotificationIntent` 会丢弃 runtimeId 为 null 的 intent。该 lane 不在 PR 上运行——仅 `workflow_dispatch` 触发——所以陈旧测试一直未被发现，直到一次手动 audit 暴露。

## Decision

通知携带原始 Session ID 和所属 Runtime 的 UUID。接收器校验 UUID，原生桥只消费一次 intent。点击 FCM、JPush 或 UnifiedPush 通知会打开该 Runtime，并在文档 URL 的片段中携带 Session ID。经过认证的目标文档消费该片段，核对 Runtime ID，并将 Session 交给现有的选择恢复流程。Host 目录决定会话是否可见。WebView 禁用浏览器存储时也能打开有权访问的 Session。

目标文档负责保存当前账户的会话选择。收到通知的文档可能属于另一个 Runtime，手上没有经过核验的目标作用域来构造存储键。

## Alternatives considered

- **允许通知省略 Runtime ID。** 不同 Runtime 中可能出现相同的 Session ID，各投递渠道都需要标识目标 Runtime。
- **只改测试**：否决，因空 runtimeId 缺口——空串 extra 属于插件应丢弃而非转发的畸形输入；对称守卫只需一个条件。

## Consequences

桥 lane 的三个插桩测试现在端到端证明真实契约，而非不可能的 intent 形态。携带空 runtimeId 的畸形 intent 不再通知监听器。runtimeId 格式本身仍由上游强制（receiver 的 UUID 检查、web 的 UUID 检查）——插件刻意保留较轻的非空守卫而非复制正则。

## Verification

- `./gradlew :app:assembleDebug :app:assembleDebugAndroidTest :app:lintDebug` —— BUILD SUCCESSFUL。
- 本分支 `android / native bridge` CI lane(`workflow_dispatch suite=android-audit`)——三个 `NativePushBridgeTest` 用例对真实 Capacitor 监听器全部通过。
