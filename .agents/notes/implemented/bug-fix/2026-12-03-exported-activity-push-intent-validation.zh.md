# Agent Note：在导出的 Activity 入口校验推送身份

状态：已实现

[English](2026-12-03-exported-activity-push-intent-validation.md) | 中文

## 问题

Android 启动器 Activity 因平台要求必须导出，因此任何已安装应用都可以向它递交 Intent。`NativePushStatusPlugin.handleNotificationIntent` 此前仅以非空检查就把 Intent extras 转发给 Web 层和 UnifiedPush 打开回执上报，而真实推送路径（`CoHarnessPushService`、`CoHarnessPushReceiver`）在构造启动 Intent 前会强制运行时身份为规范小写 UUID。伪造的 Intent 因此可以把畸形或攻击者选择的会话/运行时身份注入 Web 层，并针对已存储的端点令牌上报伪造的打开回执。

## 决策

单一共享谓词 `PushIdValidation.validSessionRuntimeIds` 持有所有推送路径的身份门槛：会话身份去除空白后非空，运行时身份去除空白后为规范小写 UUID。导出的入口点在任何 Web 层事件或回执上报之前应用该谓词，两条真实路径也通过同一谓词校验，取代各自私有的正则副本。

## 已考虑的替代方案

仅在 Web 层内部校验会让原生回执上报路径失去保护，并把同一道门槛拆到两层。对推送负载做密码学签名是更强的抗伪造手段，但它属于网关推送管线而非此 shell，超出闭合校验不对称性的范围。

## 后果

携带畸形身份的 Intent 在入口处被静默丢弃——包括服务器若某天发出非小写运行时 ID 的真实负载；全系统契约是小写，因为真实路径此前就已拒绝其他一切形式。格式良好但由攻击者选择的 UUID 仍能通过格式门槛；残余防护是网关在会话打开侧的授权，本记录不改变这一点。

## 验证

[PushIdValidationTest](../../../../apps/android-shell/android/app/src/test/java/com/coharness/PushIdValidationTest.java) 在宿主机 JVM 上覆盖该谓词。[NativePushBridgeTest](../../../../apps/android-shell/android/app/src/androidTest/java/com/coharness/NativePushBridgeTest.java) 在 Android 运行时上经真实插件入口点验证伪造畸形运行时身份的拒绝与真实身份的接受。
