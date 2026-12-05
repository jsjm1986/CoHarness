# Agent Note: Isolate Linux project Runtime processes within the shared account

Status: implemented

English | [中文](2026-12-01-project-runtime-process-isolation.zh.md)

## Problem

Shared Linux project accounts preserve the permission and ownership of existing workspaces. A mount namespace can hide neighboring workspaces while processes with the same UID still share the host PID namespace. The Runtime has to retain the signed checkpoint on shutdown and the existing systemd restart and generation tracking.

## Decision

systemd starts a statically linked, host-installed supervisor with the existing Runtime UID. Only setup needs `CAP_SYS_ADMIN` and `CAP_SETPCAP`. It creates PID, mount and IPC namespaces, mounts their own `/proc` and `/dev/shm`, and drops all capabilities in both supervisor processes. System V IPC and POSIX shared memory are isolated by separate kernel mechanisms. Namespace PID 1 forwards signals to the Runtime, reaps descendants and waits for the Runtime exit. The host supervisor joins namespace exit and reports the exact child's normal exit or signal to systemd. The inherited systemd credential files, work directory, mounts, and resource limits apply to the Runtime.

The binary and path components are root-owned. The executable contributes to project launch stamps, including Steward. A unit with a reserved shutdown code may report failure while its masked generation has no remaining process range. Gateway checks that state separately from the existing signed durability receipt.

## Alternatives considered

**Assign each project a different Unix account.** Existing ownership, shared group access and imported workspaces require a migration along with the process change.

**Use a generic namespace wrapper as the unit's main process.** On systemd 255 the wrapper did not forward the existing mixed-mode stop to the Runtime in time to publish its checkpoint.

## Consequences

The initial rollout drains old project and Steward units that still share the host PID namespace. Replacing the supervisor requires a new project generation. Personal systemd units retain their existing direct startup and account separation.
