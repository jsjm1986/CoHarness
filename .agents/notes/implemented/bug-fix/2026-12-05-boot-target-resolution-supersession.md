# Agent Note: Boot target resolution must not supersede pre-connection navigation

Status: implemented

English | [中文](2026-12-05-boot-target-resolution-supersession.zh.md)

## Problem

On a multi-computer boot the startup Workspace restoration silently never ran: the page landed on the target computer, showed the "Choose workspace" cold-start hero forever, and the newest historical Session — the whole point of the history-first startup policy — never opened. `schedule-management-states.e2e.ts` exposed it as a DONE-timeout flake that turned near-deterministic under CI load; local triple-parallel stress reproduced it on pre-fix code in roughly five of six runs.

The kill chain, captured with browser-console instrumentation of a stressed reproduction:

1. `workspaces.startInitialSelection()` acquires the pool navigation epoch and waits for the Workspace/Session baselines.
2. Boot-time base-target resolution is progressive: the bootstrap placeholder, the connection layer's resolution, and the handshake description arrive as separate `setBaseRuntimeTarget` declarations whose keys differ (a bare `personal` owner versus `personal:<runtimeId>`).
3. The first declaration was free, but `setBaseRuntimeTarget` self-established on every call, so the second declaration ran the "later changes supersede navigation" arm and called `beginNavigation()` — before the first connection even existed.
4. The epoch supersession aborted the initial-selection machine while it was still waiting; the machine is single-shot by design, so nothing ever re-ran the restoration.

The supersession exists to cancel navigations aimed at a runtime identity that changed underneath them. Before the first connection no Session can open at all, so no navigation can exist that needs the protection — the pre-connection bump protected nothing and only ever killed the waiting startup machine.

## Decision

`baseTargetEstablished` now flips only in `handleConnected` — the first authoritative handshake — instead of inside `setBaseRuntimeTarget` itself. Boot-time progressive declarations collapse into the pre-establishment window and never supersede; a genuine target change after the connection exists still supersedes exactly as before. The semantic is that the base target is provisional until the first authority confirms it.

Independently, `startInitialSelection`'s reconcile now also subscribes to the Session list directly. The re-evaluation trigger previously relied on the Workspace list republishing on Session updates, and the failed-baseline retry guard already compared Session snapshots — dead logic without the subscription.

## Alternatives considered

- **Re-arm the machine after a waiting-phase abort**: rejected because re-arming requires `beginNavigation()`, which itself supersedes whatever navigation is in flight — the machine would kill in-flight user navigations instead of being killed.
- **Dropping the epoch during the waiting phase**: rejected because the held epoch is what makes an explicit user navigation cancel the startup policy cleanly; without it the machine can begin its own navigation on top of a user's in-flight one and yank the user back.
- **Suppressing progressive declarations at their sources**: rejected as boot-architecture surgery with no behavioral gain over defining when supersession arms; the declarations are individually legitimate resolutions.

## Consequences

- `setBaseRuntimeTarget` calls before the first `handleConnected` never abort navigation, regardless of how many progressive resolutions arrive.
- A target change after the first connected handshake supersedes as before; the protection's coverage is unchanged wherever navigations can actually exist.
- `session-pool.client.spec.ts` pins both arms: progressive boot resolutions leave the startup intent un-aborted, a post-connect change aborts it.
- Stress validation: the reproduction that failed in roughly five of six pre-fix runs passed three of three under the same triple-parallel load.

## Verification

- `packages/client/runtime/tests/session-pool.client.spec.ts` — rewritten target-change test pins both arms (red-green: the pre-connection refinement arm fails on pre-fix code).
- Regression: personal-directory, workspaces-service, reference-ownership suites (118 tests) plus session-pool (52 tests) green; package typecheck clean.
- Browser-instrumented reproduction of the original failure captured the abort chain before the fix and its absence after.
