# Android shell

English | [中文](README.zh.md)

This directory contains the CoHarness Capacitor Android shell that loads the hosted Web UI. No deployment URL is baked in: the server address is chosen at runtime through the shell's server-configuration screen, so one published APK serves every self-hosted deployment.

On first launch the shell asks for a server address, normalizes it, and probes `/.well-known/coharness` before accepting it — an address that does not answer a CoHarness identity document is rejected in place. Once an active server exists the launcher forwards straight into the shell; the server list is reachable again through the app-icon long-press shortcut ("服务器管理"). Mobile keeps one active server at a time, and switching servers replaces the WebView storage wholesale so cookies and site data never cross deployments.

The Android application id is `com.coharness`. Register this exact id with Firebase and any Android vendor push console.

## First setup

```sh
cd apps/android-shell
pnpm install
pnpm run build
pnpm run cap:add
pnpm run cap:sync
```

Place the `google-services.json` downloaded from the Firebase console at `android/app/google-services.json` when FCM is enabled. Do not commit a server-side Firebase service-account JSON file. Then run:

```sh
cd android
./gradlew assembleDebug
```

## Later releases

Ordinary Web UI changes only require publishing the Web assets; they do not require rebuilding the APK. Resync and rebuild the Android project when native Android plugins, permissions, the package name, icons, or notification handling change.

The custom CoHarness launcher and splash artwork is kept in `branding/`. Android uses the matching adaptive foreground/background resources, branded splash variants, and `ic_stat_harness` as the monochrome notification icon.

## Crash-isolation build

Run `pnpm run android:diagnostic` to build `android/app/build/outputs/apk/diagnostic/app-diagnostic.apk`. This debug-signed APK installs alongside the normal application as `CoHarness Test` with application id `com.coharness.test`, loads the same hosted Web UI, and removes native push plugins, components, and permissions. It is only for determining whether a startup failure belongs to the WebView/Web UI path or the native push path; notifications are intentionally unavailable.

The Gateway must set `HGW_FCM_PROJECT_ID` and `HGW_FCM_SERVICE_ACCOUNT_FILE` before it can send FCM messages. Keep the server credential in a permission-restricted file on the Gateway host.

## Push providers

JPush and UnifiedPush registrations carry a random device ID for the active server. Moving to a different server rotates this ID. Notifications without a matching ID cannot open a conversation or post a receipt. The shell checks the ID again on tap, then opens the session on the active server and sends receipts using that server’s login. Deploy the Gateway and Web client together before updating the shell. Open the updated shell once to refresh registration.

JPush is enabled by default in the native module (`cn.jiguang.sdk:jpush:6.2.0`). Set `JPUSH_APPKEY` through a Gradle property or environment variable; the Android package id registered in JPush must be `com.coharness`. The shell initializes JPush only after Android notification permission is granted, then remembers that consent for later launches. The Gateway sends JPush notifications when `HGW_JPUSH_APP_KEY` and `HGW_JPUSH_MASTER_SECRET` are both set. JPush-only builds do not need `google-services.json`.

Optional vendor plugins are controlled by `JPUSH_ENABLE_HUAWEI`, `JPUSH_ENABLE_FCM`, `JPUSH_ENABLE_XIAOMI`, `JPUSH_ENABLE_OPPO`, `JPUSH_ENABLE_VIVO`, `JPUSH_ENABLE_MEIZU`, and `JPUSH_ENABLE_HONOR`. Huawei builds also require `android/app/agconnect-services.json`; FCM builds require `android/app/google-services.json`. The FCM client version defaults to `25.1.1` and can be overridden with `FCM_MESSAGING_VERSION` when a vendor compatibility matrix requires another release. Keep AppKeys, secrets, Firebase service-account JSON, and vendor configuration files outside Git.

## Validation

The root `pnpm run check:android` command builds the ordinary debug and instrumentation APKs, runs Android lint and unit tests, and requires Java 21 plus SDK 36. The optional `android-audit` manual CI suite runs `test:android:protocol` against a private HTTP endpoint and executes the downloaded APKs on a named emulator through `check:android:bridge`. The native tests retain `NATIVE_PUSH_ENABLED=true` and exercise the actual MainActivity-to-WebView event path; diagnostic APKs cannot supply this evidence. Validation APKs use a private loopback endpoint, with cleartext allowed only for loopback in the debug variant.

Android is an optional consumer. Pull requests, the full audit and default product release requirements exclude native Android validation; the selection report retains affected Android rules as manual-only scope. Hosted Web and Gateway protocol checks keep their normal requirements. Compilation, bridge instrumentation and real push delivery remain distinct proofs; this optional suite does not validate delivery through a push service.
