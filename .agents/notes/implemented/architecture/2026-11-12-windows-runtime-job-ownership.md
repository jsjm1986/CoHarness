# Agent Note: Windows local runtime Job ownership and PID-reuse fencing

Status: implemented

English | [中文](2026-11-12-windows-runtime-job-ownership.zh.md)

## Problem

Windows has no POSIX process groups, so the supervised Runtime tree relied on `taskkill /PID <groupPid> /T /F` fenced only by the kernel boot UUID. A PID reused inside the same boot still names a live process, so stale cleanup could signal an unrelated tree, and a supervisor death of any kind orphaned its Runtime tree.

## Decision

Windows uses a kernel Job Object as the owner of each local Runtime tree. [Dedicated Job admission](2026-12-02-windows-runtime-job-admission.md) defines startup and recovery. Legacy records retain the `groupStartedAt` field when paired with `groupPid`. The journal keeps both fields immutable alongside the allocation credentials.

## Alternatives considered

**Shared suspended-process launcher.** The `packages/subprocess/win32-process` implementation creates suspended children from caller-supplied OS handles. Using it would replace the `stdio[3]` credential pipe owned by Node `spawn`. Joining the Job in the supervisor allows Node-spawned children to inherit the same containment.

**Process creation time alone.** A creation time separates the identities of successive occupants of a PID. It cannot establish whether descendants survived the supervisor.

## Consequences

`scripts/ci-pr-proofs.ts` maps Windows Runtime ownership and node-private file changes to `proof_native_windows`. Native Windows and Wine retain distinct proof scopes.

## Verification

The first native exercise of the legacy creation-time path occurred on a production node and exposed a FILETIME buffer overread. The [native spec lane](../process/2026-11-15-gateway-windows-native-spec-lane.md) records the lesson. The [local ownership spec](../../../../gateway/tests/local-runtime-win32-job.spec.ts) checks legacy witness pairing and reopening a named Job on Windows.
