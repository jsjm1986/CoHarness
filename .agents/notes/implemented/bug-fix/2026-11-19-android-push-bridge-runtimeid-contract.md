# Agent Note: Android push bridge requires the runtimeId intent extra

Status: implemented

English | [中文](2026-11-19-android-push-bridge-runtimeid-contract.zh.md)

## Problem

`NativePushBridgeTest` failed on the `android / native bridge` CI lane with three distinct signatures — a null `observed` payload from the real-activity path, `expected:<notificationAction> but was:<null>`, and a `NullPointerException` on `listener.payload`. All three traced to the same root: the instrumentation built launch intents carrying `coharness.sessionId` (and `coharness.eventSeq`) but no `coharness.runtimeId`, and `NativePushStatusPlugin.handleNotificationIntent` drops any intent whose runtimeId is null. The lane never runs on pull requests — it is `workflow_dispatch`-only — so the stale tests sat unnoticed until a manual audit surfaced them.

## Decision

The notification carries a raw Session ID and the UUID of its owning Runtime. The receiver validates the UUID and the native bridge consumes the intent once. Tapping an FCM, JPush or UnifiedPush notification opens that Runtime with the Session ID in a document fragment. The authenticated destination consumes the fragment once, checks its Runtime ID, and submits the Session to its ordinary selection recovery. The Host catalog governs visibility. A WebView with browser storage disabled can still open an available Session.

The destination owns the account-scoped selection. The notifying document may belong to another Runtime and has no verified destination scope with which to construct its storage key.

## Alternatives considered

- **Allow a notification without a Runtime ID.** Session IDs can repeat across Runtimes. Every delivery carrier must identify the destination.
- **Update only the tests**: rejected for the blank-runtimeId gap — an empty-string extra is malformed input the plugin should drop rather than forward; the symmetric guard costs one clause.

## Consequences

The bridge lane's three instrumentation tests now prove the real contract end to end instead of an impossible intent shape. A malformed intent carrying a blank runtimeId no longer notifies listeners. The runtimeId format itself stays enforced upstream (receiver UUID check, web UUID check) — the plugin deliberately keeps the lighter non-blank guard rather than duplicating the regex.

## Verification

- `./gradlew :app:assembleDebug :app:assembleDebugAndroidTest :app:lintDebug` — BUILD SUCCESSFUL.
- `android / native bridge` CI lane on this branch (workflow_dispatch `suite=android-audit`) — the three `NativePushBridgeTest` cases pass against the real Capacitor listener.
