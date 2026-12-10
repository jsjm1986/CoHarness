# Agent Note: Durable boot identity for local Runtime reboot recovery

Status: implemented

English | [中文](2026-12-09-local-runtime-boot-id-recovery.zh.md)

## Problem

A ready local Runtime generation was retired only through its node-local owner record under `local-runtime-supervisors`. That record was the only copy of the kernel boot UUID the generation started under. When the record disappeared, the Gateway returned `503 INSTANCE_UNAVAILABLE` indefinitely, including after host reboots. Restarting the host could not recover the Runtime. One trigger was `pruneSupersededPreviousBootRecords`. It compared only generation numbers. After a database restore, a stale earlier-boot record with a higher generation caused it to delete the live lower-generation record. Separately, macOS hosts with `darwin-coalition` ownership returned no `exited` promise, so a crashed Runtime stayed `ready` in the database until the next liveness probe.

## Decision

[Migration 156](../../../../gateway/deploy/postgres/migrations/156_instance_boot_id.sql) adds `harness.instances.boot_id`. SQLite schema 12 adds `instances.boot_id`. [InstanceManager](../../../../gateway/src/instances.ts) reads the host boot UUID through `Launcher.kernelBootId` before claiming a generation. `beginStart` stores it in the same statement, and `markStopped` clears it. Survivor attachment passes `bootIdOf` to [LocalRuntimeControl](../../../../gateway/src/local-runtime-control.ts). When the owner record is missing, `isAlive` and `terminate` treat the generation as retired only if the recorded boot UUID is valid and differs from the current boot. They write the cancellation fence first and contact no endpoint. A missing record on the same boot, an absent or malformed boot UUID, and a replaced lock inode still fail closed.

[pruneSupersededPreviousBootRecords](../../../../gateway/src/local-runtime-owner.ts) removes an earlier-boot record only when its phase is `stopped`. It keeps the highest-generation record and the most recently modified record for each Runtime. On macOS, [watchLocalOwnerExit](../../../../gateway/src/launcher.ts) follows tracked launchd-owned processes, including successors attached after a Gateway restart. A phase change or missing record requests termination confirmation. A process scan interrupted by unrelated process exits is retried within the existing stop deadline.

## Alternatives considered

**Use `started_at` against the host boot time.** Wall-clock values move with NTP and manual changes, so they cannot prove that processes stopped.

**Recreate the owner record from the database.** The record binds the lock inode and capability token, which the database does not hold. A reconstructed record would claim evidence that does not exist.

**Prune by modification time only.** A restore can rewrite timestamps. Keeping both the highest generation and the newest record is conservative under either ordering.

## Consequences

Generations started before this change have no `boot_id` and keep the previous fail-closed behavior until their next start. `boot_id` is marked `ephemeral` in the governance rebuild inventory, so a rebuild never restores it. Each `darwin-coalition` Runtime adds one owner-record read every 250 ms.

## Verification

[local-runtime-reboot.spec.ts](../../../../gateway/tests/local-runtime-reboot.spec.ts) covers retirement of a missing record across boots, and fail-closed handling for the same boot, an unknown boot, and a replaced inode. [local-runtime-owner.spec.ts](../../../../gateway/tests/local-runtime-owner.spec.ts) covers retention of unretired records, restored lower-generation records, and newest records. [instances.spec.ts](../../../../gateway/tests/instances.spec.ts) checks through a real `LocalLauncher` that a replacement Gateway refuses a lost record on the same boot and restarts the Runtime after the recorded boot changes. The same file's crashed-runtime cases cover eager failure publication on macOS.
