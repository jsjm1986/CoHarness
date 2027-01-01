# Agent Note: Holding a changed plugin selection after an uncertain start

Status: implemented

English | [中文](2026-12-28-plugin-start-guard.zh.md)

## Problem

A managed switch may leave a working process and a different selection on disk. If the next start fails, ordinary opens can repeat the failure. Neither an older inventory nor the last successful file write identifies the cause. The administrator needs an explanation even when the affected Host cannot answer.

## Decision

[Gateway loads the protection plugin](../../../../gateway/src/index.ts) independently of the managed Host. [Migration 177](../../../../gateway/deploy/postgres/migrations/177_plugin_start_guard.sql) keeps one bounded record per Runtime assignment. Ordered fingerprints cover managed entry IDs, names, literal switches and bundle order. The record contains no source, raw configuration or error text. Governance rebuild resets this node-local evidence. If node content commits first, startup locks the same generation and matches or records the unapplied revision before writing files.

[Plugin Manager](../../../../packages/boot/plugin-manager/src/index.ts) reports both sides of a toggle inside the file lock. Gateway checks the Runtime generation and matches the operation ID. A failed operation that restored the original selection restores the prior guard. A failed operation that left changes holds the next start. A live Host stays available for inspection and correction. A lost final receipt leaves the edit unresolved. Administrator saves and successful publications use the existing revision check.

[Instance Manager](../../../../gateway/src/instances.ts) checks holds before reserving capacity and claims the exact candidate in the generation update. Both files must represent the prior or proposed selection before projection and the proposed selection at allocation. Process exit before readiness or a readiness timeout holds the candidate when termination is confirmed. A missing outcome after admitted allocation also requires review on failed reconciliation. Waiting, denied admission and manual stops do not consume the attempt. Readiness must be authenticated and published within the deadline before the generation can release its guard. A late acknowledgment or process exit retains the failed selection at quiescence. Saving and then discarding a replacement preserves the checks on the selection still on disk.

[Steward](../../../../plugins/dsh-steward-tools/README.md#diagnostics) reads the current phase and reason. A stopped Runtime with a matching saved selection offers one retry through the existing [administrator save](../../../../gateway/src/plugin-management.ts). The write rechecks authority, files, revision and hold identity. A new revision invalidates stale requests. It leaves stop intent unchanged. A different selection receives its own check.

## Alternatives considered

**Remember failures in process memory.** Restarting Gateway would let another open repeat the failed start.

**Automatically revert the last switch.** A startup failure does not establish a faulty switch. Files may also have changed independently or only one projection write may have completed.

## Consequences

The guard adds no background worker and launches no extra Host. Evidence can establish that a selection changed, without proving that the running service loaded every plugin. File repair still needs administrator review when the selection cannot be read. The [recovery proposal](../../proposed/architecture/2026-12-28-runtime-startup-protection.md) separately covers verified restoration and package changes.
