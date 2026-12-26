# Android 薄壳

[English](README.md) | 中文

这个目录是加载线上 Web UI 的 CoHarness Capacitor Android 壳。壳不内置任何部署地址：服务器在运行时通过壳内的服务器配置界面选择，一次发布的 APK 即可服务所有自托管部署。

首次启动时壳会要求输入服务器地址，规范化后先探测 `/.well-known/coharness` 再接受——无法返回 CoHarness 身份文档的地址会被就地拒绝。已有活跃服务器后启动器直接进入壳；长按应用图标的 shortcut（「服务器管理」）可以回到服务器列表。移动端同时只保有一台活跃服务器，切换服务器会整体替换 WebView 存储，cookie 和站点数据绝不跨部署串味。

Android 应用 id 是 `com.coharness`。在 Firebase 及各 Android 厂商推送平台注册应用时必须使用这个 id。

## 首次初始化

```sh
cd apps/android-shell
pnpm install
pnpm run build
pnpm run cap:add
pnpm run cap:sync
```

启用 FCM 时，把 Firebase 控制台下载的 `google-services.json` 放到 `android/app/google-services.json`，不要提交服务端 Firebase service-account JSON。然后执行：

```sh
cd android
./gradlew assembleDebug
```

## 后续发布

普通 Web UI 修改只需要发布 Web 资源，不需要重新构建 APK。只有 Android 原生插件、权限、包名、图标或通知处理逻辑变化时才需要重新同步和构建 Android 工程。

自定义 CoHarness 桌面图标和启动画面的源文件保存在 `branding/`。Android 使用配套的自适应前景/背景资源、横竖屏启动画面，并把 `ic_stat_harness` 作为通知栏单色图标。

## 闪退隔离构建

执行 `pnpm run android:diagnostic` 会生成 `android/app/build/outputs/apk/diagnostic/app-diagnostic.apk`。这个使用 Debug 签名的 APK 以 `CoHarness Test` 和应用 id `com.coharness.test` 独立安装，加载同一个线上 Web UI，并移除原生推送插件、组件和权限。它只用于判断启动失败来自 WebView/Web UI 链路还是原生推送链路，因此不会提供通知功能。

Gateway 需要配置 `HGW_FCM_PROJECT_ID` 和 `HGW_FCM_SERVICE_ACCOUNT_FILE` 才会实际向 FCM 发送消息。服务端凭据必须放在 Gateway 主机的权限受限文件中。

## 推送通道

JPush 和 UnifiedPush 注册时使用当前服务器对应的随机设备 ID。切换服务器会更换这个 ID。设备 ID 缺失或不匹配的通知无法打开会话，也不会发送回执。点击通知时，应用再次核对 ID，然后在当前服务器打开会话，并使用该服务器的登录状态发送回执。请先同步部署 Gateway 与 Web 客户端，更新 Android 应用后打开一次以刷新注册。

原生 module 默认启用 JPush（`cn.jiguang.sdk:jpush:6.2.0`）。通过 Gradle 属性或环境变量设置 `JPUSH_APPKEY`；在 JPush 注册的 Android 包名必须是 `com.coharness`。薄壳只在 Android 通知权限获准后初始化 JPush，并在后续启动中记住该授权。Gateway 同时设置 `HGW_JPUSH_APP_KEY` 与 `HGW_JPUSH_MASTER_SECRET` 后才会发送 JPush 通知。只使用 JPush 的构建不需要 `google-services.json`。

可选厂商插件由 `JPUSH_ENABLE_HUAWEI`、`JPUSH_ENABLE_FCM`、`JPUSH_ENABLE_XIAOMI`、`JPUSH_ENABLE_OPPO`、`JPUSH_ENABLE_VIVO`、`JPUSH_ENABLE_MEIZU` 和 `JPUSH_ENABLE_HONOR` 控制。华为构建还需要 `android/app/agconnect-services.json`；FCM 构建需要 `android/app/google-services.json`。FCM 客户端默认使用 `25.1.1`，如果厂商兼容矩阵要求其他版本，可以通过 `FCM_MESSAGING_VERSION` 覆盖。AppKey、Secret、Firebase service-account JSON 和厂商配置文件都必须放在 Git 之外。

## 验证

根目录命令 `pnpm run check:android` 构建普通 debug 与插桩 APK，执行 Android lint 和单元测试，需要 Java 21 与 SDK 36。可选的 `android-audit` 手动 CI 套件通过私有 HTTP 端点执行 `test:android:protocol`，再通过 `check:android:bridge` 在指定模拟器上执行下载的 APK。原生测试保留 `NATIVE_PUSH_ENABLED=true`，验证真实 MainActivity 到 WebView 的事件路径，diagnostic APK 不能提供这类证据。验证 APK 使用私有回环端点，debug 变体仅对回环地址允许明文连接。

Android 是可选消费方。PR、完整审计及默认产品发布要求不包含 Android 原生验证；选检报告将受影响的 Android 规则记录为仅手动验证范围。托管 Web 和 Gateway 协议检查保持各自的正常要求。编译、桥接插桩和真实推送送达仍是不同证明；这个可选套件不验证通过推送服务送达的行为。
