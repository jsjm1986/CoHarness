# Agent Note: Close the Android bridge instrumentation proof on real devices

Status: implemented

English | [中文](2026-12-03-android-bridge-instrumentation-proof.zh.md)

## Problem

The Android bridge instrumentation suite could not pass end to end on any target, for reasons stacked across four independent layers. The probe page relied on document-start script injection for `window.Capacitor`, which WebViews shipping before that WebViewX feature never perform — the injected runtime is the only artifact carrying `addListener`/`triggerEvent`, so the page could never receive the retained `notificationAction` event. The receipt-sink tests depended on a live JPush registration id, unreachable in validation builds that have no JPush app key and whose manifest intentionally strips the vendor service. The UnifiedPush end-to-end test constructed its poster thread without ever starting it, so the message under test was never posted. The observer polling in the real-activity test used `InputStream.readAllBytes` (API 33) on older devices, honored the system HTTP proxy even for loopback, and let the first transient tunnel error end the poll immediately.

## Decision

The bridge fixture serves the packaged `native-bridge.js` runtime at `/capacitor.js`, read from the installed `capacitor-android` npm artifact so the fixture can never drift from the runtime the application itself bundles; the probe page registers through the injected runtime when present and falls back to loading the shipped runtime otherwise, which is exactly how the production web application supplies its own runtime. `PushReceiptReporter` gains a registration-id lookup seam mirroring the existing sink seam, so the reporting pipeline is exercised with a deterministic token instead of vendor infrastructure. The poster thread is started and its failure propagated. The polling loop connects with `Proxy.NO_PROXY` (a device-loopback observation must never traverse a proxy), reads the body with API-compatible streaming, pins `connection: close` per poll, and tolerates transient tunnel errors until the deadline.

## Alternatives considered

Upgrading the device WebView or requiring a minimum WebView for validation would narrow the proof to environments that already work and contradicts the suite's purpose of proving the bridge where the application actually runs. Hand-rolling the bridge protocol inside the probe page would invent a second runtime contract instead of reusing the artifact the application ships. Injecting a token through JPush itself is impossible without a vendor-issued app key, and weakening the production empty-token drop for test convenience would hide genuine misconfiguration.

## Consequences

The suite passes ten of ten on a physical Android 12 device with a Chrome 99 WebView behind `adb reverse`, including the end-to-end UnifiedPush distributor round trip. Physical-device runs remain outside the `check-android` emulator guard by deliberate design; on MIUI the per-app background-activity permission (appops operation 10021) must additionally be granted or instrumented activity launches are silently swallowed, and a system-wide HTTP proxy otherwise hijacks even loopback polling. The `capacitor-cordova-android-plugins` module's own androidTest assembly still fails duplicate-class analysis when invoked directly; the repository validation flow builds only the application module's test artifact and is unaffected.

## Verification

[android-bridge-fixture.spec.ts](../../../../scripts/android-bridge-fixture.spec.ts) covers the observation contract, the runtime route, and the probe page fallback. [NativePushBridgeTest](../../../../apps/android-shell/android/app/src/androidTest/java/com/coharness/NativePushBridgeTest.java) executed on the physical device reports `OK (10 tests)`, with the fixture traffic log evidencing the page load, the runtime fetch, and the posted observation for the real-activity scenario.
