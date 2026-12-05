# Agent Note: Validate push identities at the exported activity entry point

Status: implemented

English | [中文](2026-12-03-exported-activity-push-intent-validation.zh.md)

## Problem

The Android launcher activity is exported by platform necessity, so any installed application can hand it an Intent. `NativePushStatusPlugin.handleNotificationIntent` forwarded Intent extras to the web layer and to UnifiedPush open-receipt reporting with only non-empty checks, while the genuine push paths (`CoHarnessPushService`, `CoHarnessPushReceiver`) enforce a canonical lowercase UUID on the runtime identity before building their launch Intents. A forged Intent could therefore inject malformed or attacker-chosen session/runtime identities into the web layer and report forged open receipts against the stored endpoint token.

## Decision

One shared predicate, `PushIdValidation.validSessionRuntimeIds`, owns the identity bar for every push path: session identity non-empty after trimming, runtime identity a canonical lowercase UUID after trimming. The exported entry point applies it before any web-layer event or receipt report, and the two genuine paths validate through the same predicate instead of their private copies of the regex.

## Alternatives considered

Validating only inside the web layer would leave the native receipt-reporting path unprotected and split one bar across two layers. Cryptographically signing push payloads is the stronger forgery resistance, but it belongs to the gateway push pipeline rather than this shell and is out of scope for closing the validation asymmetry.

## Consequences

Intents carrying malformed identities are dropped silently at the entry point, including genuine payloads should the server ever emit non-lowercase runtime ids — the system-wide contract is lowercase because the genuine paths already rejected everything else. Well-formed but attacker-chosen UUIDs still pass the format bar; residual protection is gateway-side authorization of the sessions a user may open, unchanged by this note.

## Verification

[PushIdValidationTest](../../../../apps/android-shell/android/app/src/test/java/com/coharness/PushIdValidationTest.java) covers the predicate on the host JVM. [NativePushBridgeTest](../../../../apps/android-shell/android/app/src/androidTest/java/com/coharness/NativePushBridgeTest.java) exercises rejection of forged malformed runtime identities and acceptance of genuine ones through the real plugin entry points on an Android runtime.
