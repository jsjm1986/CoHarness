# Agent Note: Boot recovery survives vacuum-fill navigation

Status: implemented

English | [中文](2026-12-05-boot-recovery-navigation-supersession.zh.md)

## Problem

Reloading the web client while a personal remote computer was offline destroyed the in-flight boot recovery: the conversation-intent editor with its Retry affordance appeared, then vanished, and the user landed in the bootstrap Workspace's default conversation instead. The kill chain was ordering-independent — whichever way the two startup flows interleaved, the boot recovery lost:

1. `installPersonalDirectory` captures the pool's current navigation epoch and binds its saved-selection recovery to that signal ([personal-directory.ts](../../../../packages/client/runtime/src/client/personal-directory.ts)).
2. `workspaces.startInitialSelection()` commits its baseline restoration and, finding `snapshot.current === undefined`, fills the vacuum with `sessions.open(sessionId, { activate: false })`.
3. Both `SessionRuntimePool.open` and the per-runtime `SessionController.open` unconditionally called `beginNavigation()`, superseding the epoch — the recovery's `supersede` listener fired, cleared the recovery, and hid the intent editor.
4. If the commit landed first instead, the aborted epoch made the recovery abstain silently: the saved remote conversation never restored at all.

The race was exposed by `personal-navigation-resume.e2e.ts` (offline Retry button never surviving) and by `workbench.e2e.ts` concurrent-activity witnesses flaking under CI load; neither test nor the failing paths were introduced by the change series that exposed them.

## Decision

A vacuum fill is never a navigation intent: when the fallback open runs, either nothing is in flight (the epoch supersession is meaningless) or a recovery is (the supersession is destructive). `open()` therefore accepts `preserveNavigation: true`, which skips the epoch supersession, and both startup fallback sites in `workspaces/service.ts` pass it. User gestures and retained-pane restoration keep the superseding behavior, so a deliberate selection still cancels a boot recovery exactly as before.

No cross-service arbitration is needed: the recovery always survives to completion, and its own eventual `sessions.open(saved)` supersedes the ambient fallback — personal priority emerges from non-destruction rather than from ordering the two flows against each other.

## Alternatives considered

- **Arbitration through a shared boot-restoration claim**: personal-directory publishes a claim the workspaces fallback consults, with release-on-conclusion re-evaluating the vacuum. Rejected: it couples the two services through a new observable for no behavioral gain, its deferral path can strand the user on a blank shell when recovery permanently fails, and ordering between claim publication and commit evaluation reintroduces the race it removes.
- **Distinguishing abort causes at the signal level** (re-arm the recovery when the supersession came from a vacuum fill): rejected because user-navigation aborts and vacuum-fill aborts are indistinguishable at the signal, so the discrimination cannot be expressed there.
- **Skipping the fallback whenever conversation intents are active**: fixes only the personal-first ordering; the commit-first ordering still makes the recovery abstain, and the check itself races intent creation.

## Consequences

- `contract/sessions.ts` and `contract/sessions-port.ts` document the option as reserved for ambient boot restoration; user gestures must not pass it. The only two `{ activate: false }` call sites in the runtime are the startup fallback sites, so the behavior change surface is exactly the boot vacuum fill.
- Test hygiene in the same series: `workbench.e2e.ts` concurrent-activity witnesses wait for the rendered state instead of synchronous counting after a server-side frame poll; `personal-navigation-resume.e2e.ts` clears its console evidence across the reload boundary so captured errors attribute to the correct page lifetime.

## Verification

- Red/green: the new `workspaces-service.client.spec.ts` case ("fills the startup vacuum without superseding the navigation a boot recovery shares") fails with the pre-fix implementation and passes with it; the captured epoch signal stays unaborted across the fallback open.
- Regression: `workspaces-service` 69/69, `personal-directory` + `session-pool` + `conversation-intents` 97/97.
- CI evidence chain: web verification attempts showed the offline-restore witness failing with `intents=0` (intent created then destroyed), not absent — matching the supersede mechanism rather than a missing restore.
