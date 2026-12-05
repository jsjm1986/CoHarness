# Agent Note: 闭合 Android 桥接插桩在真实设备上的证明

Status: implemented

[English](2026-12-03-android-bridge-instrumentation-proof.md) | 中文

## 问题

Android 桥接插桩套件此前无法在任何目标上端到端通过，原因堆叠在四个相互独立的层面。探针页依赖文档起始脚本注入获得 `window.Capacitor`，而早于该 WebViewX 特性的 WebView 从不执行注入——注入运行时又是唯一携带 `addListener`/`triggerEvent` 的构件，页面因此永远收不到保留的 `notificationAction` 事件。回执汇测试依赖存活的 JPush 注册 id，而没有 JPush 应用密钥、且清单刻意剥离厂商服务的验证构建不可能取得它。UnifiedPush 端到端测试构造了投递线程却从未启动，被测消息从未发出。真实 Activity 测试的观察轮询在旧设备上使用 `InputStream.readAllBytes`（API 33），即使目标是回环地址也遵从系统 HTTP 代理，并且让首个瞬态隧道错误立即终结轮询。

## 决策

桥接 fixture 在 `/capacitor.js` 供应打包的 `native-bridge.js` 运行时，从已安装的 `capacitor-android` npm 构件读取，使 fixture 与应用自身打包的运行时永不漂移；探针页在注入运行时存在时直接注册，否则回退到加载随附运行时——这正是生产 Web 应用自备运行时的一贯方式。`PushReceiptReporter` 增加注册 id 查找缝隙，与既有汇缝隙镜像对称，使上报管线用确定性 token 而非厂商基建接受检验。投递线程改为先启动、其失败向上传播。轮询循环以 `Proxy.NO_PROXY` 连接（设备回环观察绝不应穿越代理），用 API 兼容的流式读取响应体，逐次固定 `connection: close`，并在期限内容忍瞬态隧道错误。

## 备选方案

升级设备 WebView 或为验证设置最低 WebView 版本会把证明缩窄到本来就能工作的环境，违背套件"在应用真实运行处证明桥接"的目的。在探针页手工重做桥接协议等于发明第二份运行时契约，而非复用应用随附的构件。没有厂商签发应用密钥就无法经 JPush 注入 token，而为测试便利削弱生产侧空 token 丢弃会掩盖真实误配置。

## 后果

套件在 adb reverse 之后、Chrome 99 WebView 的 Android 12 物理设备上十项全过，包括 UnifiedPush 分发器端到端往返。物理设备运行按刻意设计仍位于 `check-android` 模拟器守卫之外；在 MIUI 上还须授予逐应用的后台弹出界面权限（appops 操作码 10021），否则插桩的 Activity 启动被静默吞没，而系统级 HTTP 代理否则会劫持即使回环的轮询。`capacitor-cordova-android-plugins` 模块自身的 androidTest 装配在直接调用时仍会因重复类分析失败；仓库验证流程只构建应用模块的测试构件，不受影响。

## 验证

[android-bridge-fixture.spec.ts](../../../../scripts/android-bridge-fixture.spec.ts) 覆盖观察契约、运行时路由与探针页回退。[NativePushBridgeTest](../../../../apps/android-shell/android/app/src/androidTest/java/com/coharness/NativePushBridgeTest.java) 在物理设备上执行报告 `OK (10 tests)`，fixture 流量日志为真实 Activity 场景留存了页面加载、运行时获取与观察回传的证据。
