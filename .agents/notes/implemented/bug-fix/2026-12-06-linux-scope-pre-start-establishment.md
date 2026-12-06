# Agent Note: Require post-start scope evidence before treating Linux scopes as exited

Status: implemented

English | [中文](2026-12-06-linux-scope-pre-start-establishment.zh.md)

## Problem

On Linux user-systemd hosts, `SystemdScopeOwner.waitForExit()` in [linux-scope.ts](../../../../packages/subprocess/subprocess-local/src/linux-scope.ts) can poll `systemctl --user show` immediately after `systemd-run --user --scope` spawns (for example when `SshConnection.start()` attaches `child.waitForExit()` upon launch). Two pre-start timing windows caused `rangeActive()` to conclude prematurely that a live scope had exited and release its `ResourceBudget` lease while the child remained running: (1) an absent-unit query (`LoadState=not-found` or missing-unit stderr) started while `establishment === 'pending'`, during which the bootstrap consumed `requestPath`, causing post-query `observeRequestConsumption()` to treat the stale pre-establishment absence as post-establishment exit; and (2) systemd's `StartTransientUnit` loads the transient `.scope` unit in `LoadState=loaded` with `ActiveState=inactive` (`SCOPE_DEAD`) and queues `JOB_START` asynchronously before `scope_start()` transitions it to `ActiveState=active`, so observing `LoadState=loaded` + `ActiveState=inactive` while the direct launcher is still running caused `rangeActive()` to mark the scope established and return `false`.

## Decision

In [linux-scope.ts](../../../../packages/subprocess/subprocess-local/src/linux-scope.ts), snapshot `establishedBeforeQuery` before executing `systemctl --user show`, and route both absent-unit replies (`LoadState=not-found` / missing-unit stderr) and `LoadState=loaded` with `ActiveState=inactive` through `inactiveUnit(establishedBeforeQuery)`. A scope transitions to `established` only when `requestPath` is consumed or `systemctl` observes a started or terminal non-inactive state (`active`, `activating`, `reloading`, `deactivating`, or `failed`). While `establishedBeforeQuery` is false, `inactiveUnit` treats the range as exited only after the direct launcher departs with `requestPath` still unconsumed; otherwise it retains any `killFailure` or keeps polling until the scope starts or the launcher exits.

## Alternatives considered

**Wait for `child.done` before starting `waitForExit()` in `SshConnection`.** Rejected because `SubprocessHandle.waitForExit()` is part of the public subprocess seam and any caller attaching early lifecycle observation (including `SshConnection` and future long-lived transports) relies on `waitForExit()` never reporting exit while the direct process is still starting or running.

**Treat `LoadState=loaded` + `ActiveState=inactive` as terminal whenever `requestPath` still exists.** Rejected because `systemd-run --user --scope` does not invoke the bootstrap (which consumes `requestPath`) until `JOB_START` completes, so `requestPath` always still exists during the `StartTransientUnit` pre-start `SCOPE_DEAD` window.

## Consequences

`SystemdScopeOwner.waitForExit()` cannot release a live managed scope's resource lease during either the pre-creation or `StartTransientUnit` pre-start window, while scopes whose direct launcher dies before bootstrap consumption still settle immediately without hanging.

## Verification

Unit regressions in [linux-scope.spec.ts](../../../../packages/subprocess/subprocess-local/tests/linux-scope.spec.ts) verify in-flight request consumption across `unloaded`, `missing`, and `loaded-inactive` pre-establishment queries, pre-start `loaded-inactive` polling until `active` -> `inactive`, and immediate settlement when the direct launcher departs unconsumed, with 100% per-file V8 coverage on [linux-scope.ts](../../../../packages/subprocess/subprocess-local/src/linux-scope.ts).
