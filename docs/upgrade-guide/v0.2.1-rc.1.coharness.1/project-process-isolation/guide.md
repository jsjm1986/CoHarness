---
kind: upgrade-guide
description: Shared-account Linux project Runtimes require the host-installed process and IPC namespace supervisor.
---

# Install the Linux project supervisor

English | [中文](guide.zh.md)

## Change

systemd project and Steward units retain their Unix accounts and run with private PID and IPC namespaces and an independent `/dev/shm` mount. Launch identity includes the host-installed supervisor.

## Migration

1. On each systemd computer, follow the [deployment runbook](../../../../gateway/deploy/README.md#install) to install the static executable from the matching release. Keep the executable and path components root-owned. Set `HGW_SYSTEMD_PROJECT_SUPERVISOR` only for a different visible installation path.
2. Drain all project and Steward units on that computer before activation. Confirm the existing stop receipts and retained generations. Keep the shared project account and filesystem ownership as provisioned.
3. Start projects on the upgraded Gateway. Confirm a new generation, separate IPC and shared memory, project mount visibility and an authenticated shutdown receipt from a rehearsed restart.
