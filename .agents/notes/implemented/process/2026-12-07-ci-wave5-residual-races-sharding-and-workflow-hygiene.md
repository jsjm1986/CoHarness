# Agent Note: Eliminate residual CI races, shard Windows coverage and Chromium sweeps, and enforce workflow hygiene

Status: implemented

English | [中文](2026-12-07-ci-wave5-residual-races-sharding-and-workflow-hygiene.zh.md)

## Problem

An end-to-end review after stabilizing `master` surfaced residual test or storage races, two infrastructure fragility points, and several CI scope and workflow gaps:

1. `packages/storage/storage-json/src/atomic.ts` called `rename(tmp, path)` without retrying transient Windows sharing violations (`EPERM`, `EACCES`, `EBUSY`). Under concurrent readers such as `packages/session/session-projection-cache/tests/fixtures.spec.ts` polling `readFile()`, a single failed `rename()` caused `SessionProjectionCache.flushSoft()` to drop the rewrite permanently after `markClean()`, stalling `fixtures.spec.ts` for 12 minutes on Windows.
2. `apps/cli/tests/profiles/web/tests/web-failure-matrix.expected.e2e.ts` wrote `config.url` non-atomically with `writeFileSync()`, allowing `serves(true)` to observe the created file before its bytes were flushed and throw `Missing Web URL`.
3. `packages/experimental/inspector/tests/debugger.e2e.ts` evaluated `globalThis.__inspectorBreakpointResult` immediately after `Debugger.resume` acknowledged, racing the Host main thread unwinding `breakpointProbe(41)` and defining the global property.
4. `apps/web/tests/markdown-inline-code-links.e2e.ts` continued to lose the `Shift+click` popup `page` event under CI CPU contention even on Playwright `1.63.0` (`chromium-1243`), proving the `chromium-1237` assumption incomplete.
5. `gateway/tests/project-model-read-postgres.spec.ts` killed its full Gateway + PostgreSQL `tsx` fixture at 60 s under 282-file runner contention without surfacing child `stdout`, `stderr`, or `signal`; `apps/web/tests/activity-responsive-state.ts` and `project-handoff.e2e.ts` opened Activity search before the sidebar session tree hydrated from the Host; `packages/experimental/speech-to-text-sensevoice/tests/worker.spec.ts` and sister subprocess/filesystem tests used Vitest's default 1 s `vi.waitFor` timeout (or tight 25–100 ms idle timers) while waiting on real child processes under V8 coverage load; `scripts/primary-runtime/prepare.ts` and `scripts/build-exe-for-python-sdk.ts` lacked bounded retries for transient remote connect timeouts (`UND_ERR_CONNECT_TIMEOUT`); and `packages/client/ui-sidebar/src/client/SidebarRoot.tsx` did not ignore `pointerType === 'touch'` when revealing desktop pointer scrollbars.
6. Single-runner `web-snapshot-sweep` took ~117 minutes and single-runner `windows-native` ran 4 concurrent Vitest coverage partitions on a 4-vCPU `windows-2025` VM (~94 minutes, with runner-heartbeat disconnects); native `apps/android-shell/**` edits still ran full Node and Windows lanes; 21 secondary workflow jobs omitted `timeout-minutes`; `build-exe-for-ssh-helper.yml` still pinned `actions/cache@v4`; and `sandbox.yml` and `landlock-run.yml` cancelled `master` push runs unconditionally.

## Decision

1. Add bounded Windows sharing-violation retries (`EPERM`, `EACCES`, `EBUSY`) via `renameOverTarget()` in `packages/storage/storage-json/src/atomic.ts` with deterministic unit coverage in `packages/storage/storage-json/tests/atomic.spec.ts`.
2. Write `config.url` atomically via `.tmp` + `renameSync()` and wait for non-empty content in `web-failure-matrix.expected.e2e.ts`; emit an explicit `resumed-complete` line from `debug-host.ts` and await both `Debugger.resumed` and that line in `debugger.e2e.ts`; wait for link layout stability and restore bounded 3-attempt `Shift+click` popup triggering in `markdown-inline-code-links.e2e.ts`; wait for hydrated sidebar session items in `openActivitySession()` and frame load in `project-handoff.e2e.ts`; replace 1 s subprocess `vi.waitFor` polling in `speech-to-text-sensevoice/tests/worker.spec.ts` with event-driven `worker.subscribe` waits and widen remaining real-subprocess `vi.waitFor` budgets to 10–15 s across `speech-to-text-sensevoice`, `gateway`, `browser-use-runtime`, `browser-use-stagehand-native`, `gateway-execution`, `agent-preset-registry`, and `ssh`; widen `project-model-read-postgres.spec.ts`'s fixture budget to 120 s and report full process diagnostics on failure.
3. Add bounded transient-network retry to `downloadPrimaryRuntimeAsset()` in `scripts/primary-runtime/prepare.ts` and the `@yao-pkg/pkg` invocation in `scripts/build-exe-for-python-sdk.ts`, and ignore `event.pointerType === 'touch'` in `SidebarRoot.tsx`'s scrollbar pointer handlers.
4. Shard `web-snapshot-sweep` across three parallel Chromium runners (`DSH_WEB_SHARD=1/3..3/3` via `scripts/run-web-snapshots.ts` and `web-snapshot-sweep-shards`), and shard `windows-native` coverage across two parallel Windows runners (`windows-native-coverage`, `DSH_COVERAGE_SHARD=1/2..2/2`, 2 partitions per 4-vCPU VM) with mandatory manifest-completeness verification against the authoritative test inventory inside `windows-native` (`DSH_COVERAGE_MERGE_ONLY=1`) before the merged 100% per-file V8 threshold check.
5. Exclude non-manifest `apps/android-shell/**` paths from `nodeLanesUnreachable` in `scripts/ci-pr-scope.ts`, upgrade `build-exe-for-ssh-helper.yml` to `actions/cache@v6.1.0`, set `cancel-in-progress: ${{ github.event_name != 'push' }}` on `sandbox.yml` and `landlock-run.yml`, add explicit `timeout-minutes` to every secondary workflow job, and enforce these workflow invariants in `scripts/ci-workflow.spec.ts`.

## Alternatives considered

Raising single-runner timeouts on `windows-native` or `web-snapshot-sweep` without sharding would keep `master` wall-clock near two hours and leave 4-vCPU hosted Windows VMs vulnerable to agent-heartbeat starvation. Sharding coverage without manifest completeness verification could silently skip files if `.coverage-times.json` caches diverged between shards; checking the exact disjoint union of shard manifests against `vitest list` prevents silent drops.

Treating `apps/android-shell/package.json` as Node-unreachable would skip Node checks when `@capacitor/android` changes even though `scripts/android-bridge-fixture.ts` reads that asset; keeping `DEPENDENCY_PATH` out of the Android shortcut preserves full Node coverage for manifest changes.

## Consequences

The residual races are fixed at their owning storage, synchronization, or timeout layers; `master` web sweeps and Windows native coverage run in parallel shards with verified complete coverage and roughly halved single-runner duration and load; native Android PRs skip unrelated Node and Windows lanes while preserving manifest safety; and every workflow job carries explicit timeout and concurrency bounds guarded by `scripts/ci-workflow.spec.ts`.
