# Agent Note: macOS launchd and XNU coalition runtime ownership

Status: implemented

English | [中文](2026-12-08-macos-darwin-coalition-runtime-ownership.zh.md)

## Problem

On macOS, local Runtime supervision previously fell back to POSIX process groups (`nativeRange=undefined`), as documented in [local runtime supervision](2026-10-25-local-runtime-supervisor.md). Because any descendant can call `setsid()` to escape its POSIX process group, an empty group never proves quiescence after non-graceful supervisor death. Same-boot recovery therefore retained Runtime capacity behind `LOCAL_RUNTIME_REBOOT_REQUIRED` until a full host reboot. In addition, superseded earlier-boot records accumulated indefinitely inside `local-runtime-supervisors/`.

## Decision

When running on macOS, [LocalLauncher](../../../../gateway/src/launcher.ts) probes an unprivileged per-user `launchd` transient `Background` job (`user/<uid>`) with `AbandonProcessGroup=false` via [local-runtime-darwin.ts](../../../../gateway/src/local-runtime-darwin.ts) and confirms that the kernel assigns a distinct 64-bit XNU resource coalition ID readable through `<libproc.h>` `proc_pidinfo(PROC_PIDCOALITIONINFO)`. The probe runs once per `LocalLauncher` instance.

When the probe succeeds, the reservation commits `nativeRange=darwin-coalition`. The launcher writes an exclusive `0o600` ephemeral plist, bootstraps the nonce-derived label `com.deepseek.dsh.runtime.<nonce-without-hyphens>` into `user/<uid>`, and immediately unlinks the plist file. Runtime credentials never enter the plist: the supervisor reads and unlinks a one-time `0o600` bootstrap token file, fetches its bootstrap payload over a private loopback HTTP server, and adopts the generation's POSIX `flock` lease once the launcher releases it. Before spawning the direct Runtime, the supervisor reads its own kernel coalition ID, confirms it differs from Gateway's coalition ID, and persists immutable `darwinCoalitionId` in the `starting` record.

XNU resource coalition membership is inherited across `fork`, `exec`, `setsid()`, and reparenting to PID 1. [LocalRuntimeControl](../../../../gateway/src/local-runtime-control.ts) observes both the `launchd` service (`launchctl print`, parsed with brace-depth tracking so nested coalition state lines never spoof top-level service state) and complete-UID coalition membership (`proc_listpids(PROC_UID_ONLY)` plus `PROC_PIDCOALITIONINFO`). Any unreadable row fails closed; `ESRCH` rows are checked via `sysctl(KERN_PROC_PID)` and `SZOMB` zombies are skipped only after a second scan confirms they were already dead before the scan began, closing the fork-then-exit race.

Forced recovery boots out the transient `launchd` service and sends `SIGKILL` to every surviving coalition member after re-verifying its 64-bit coalition ID immediately before signaling, without trusting numeric PIDs from disk or requiring a host reboot. Hosts where `launchd` Mach IPC is blocked keep the existing POSIX group-only fallback, where `killOwnedGroup()` now ensures `phase=stopping` before recording `posixGroupStop`. Once per `LocalLauncher` lifetime after resolving the kernel boot UUID, `pruneSupersededPreviousBootRecords` removes earlier-boot records strictly superseded by a higher generation for the same Runtime (unlinking `.json` first under a nonblocking lease), while retaining all current-boot records and every highest-generation record per Runtime.

## Alternatives considered

**Administrator force-retire override.** Relying on human inspection to override `LOCAL_RUNTIME_REBOOT_REQUIRED` weakens fail-closed capacity accounting and still leaves operators performing manual recovery after every non-graceful supervisor exit.

**PPID tree traversal or POSIX process-group signaling.** Double-forked `setsid()` descendants detach from both parent-PID chains and POSIX process groups, and PID reuse risks signaling unrelated processes.

**Privileged LaunchDaemon or custom XPC helper.** Requires root installation and packaging complexity; unprivileged `launchctl bootstrap user/<uid>` with `LimitLoadToSessionType=Background` works in both desktop GUI and headless SSH sessions.

## Consequences

New macOS allocations match Linux `linux-slice` and Windows `windows-job` automatic descendant containment and same-boot recovery with zero operator intervention. Existing group-only records retain their reboot requirement until retired. Five compiled-launcher samples on macOS measure median HTTP readiness of 211.1 ms and median confirmed stop of 101.2 ms (comparable to the prior 224.97 ms POSIX-group baseline), with ~18 ms one-time probe cost and ~0.6 ms coalition scans. [launch-stamp.ts](../../../../gateway/src/launch-stamp.ts) digests `local-runtime-darwin` alongside the other local supervision modules.

## Verification

[local-runtime-darwin.spec.ts](../../../../gateway/tests/local-runtime-darwin.spec.ts) verifies plist XML escaping, depth-aware `launchctl print` parsing, real macOS recovery of a `setsid()` double-forked escaped grandchild after supervisor `SIGKILL` without reboot, concurrent coalition isolation, and caller-coalition self-protection. [local-runtime-owner.spec.ts](../../../../gateway/tests/local-runtime-owner.spec.ts), [local-runtime-native-control.spec.ts](../../../../gateway/tests/local-runtime-native-control.spec.ts), [local-runtime-launcher.spec.ts](../../../../gateway/tests/local-runtime-launcher.spec.ts), and compiled `test:built-local-supervision` verify immutable `darwinCoalitionId`, superseded previous-boot pruning, Gateway `SIGKILL` recovery, and zero leftover `launchd` services.
