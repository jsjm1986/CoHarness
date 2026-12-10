# Agent Note: Steward terminals use maintenance qualification and retain their Runtime

Status: implemented

English | [中文](2026-12-09-steward-terminal-residency.zh.md)

## Problem

Steward projects deliberately have no ordinary project members. User terminal operations nevertheless required writable membership and a project terminal policy, preventing qualified administrators from closing retained terminals. Ordinary process controls and node drains could also stop the maintenance Runtime used to repair other projects.

## Decision

Steward user terminals require an active administrator, the enabled maintenance qualification on the project's own node, and the user's terminal qualification. Private Sessions remain creator-only. The maintenance policy revision replaces the ordinary project terminal policy revision in creator grants; revocation and regrant cannot revive an earlier grant. Ordinary project authorization remains unchanged.

Manual stop and stop-before-mutation refuse Steward owners before cancelling starts or publishing stop intent. An administrator can explicitly restart an exact ready Steward generation with an incompatible launch stamp. The stop lease checks the reviewed generation and current administrator authority before claiming it. Shutdown drains classify projects from governance data, retain Steward generations and report `state: retained` without claiming a checkpoint or process stop. The [maintenance-space decision](../feature/2026-10-10-steward-maintenance-space.md) governs composition, audited SQL and workspaces. The [administrator qualification](../feature/2026-10-10-steward-admin-layered-admission.md) and [per-node ownership](../architecture/2026-11-07-per-node-steward-projects.md) govern admission.

## Alternatives considered

**Create ordinary Steward membership and project terminal policies.** This contradicts maintenance admission and creates competing sources of authority.

**Allow every administrator unconditionally.** This bypasses explicit maintenance and terminal qualification, revocation and private Session ownership.

**Restart the maintenance Runtime to repair a terminal.** This interrupts unrelated maintenance work and does not correct the authorization predicate.

## Consequences

The existing terminal HTTP integration suite and its recorded transcript cover qualified admission, policy revocation and regrant, role downgrade, private Sessions and node binding. Node drain and PostgreSQL lifecycle tests cover process retention and rejected administrative stops. Live plugin composition remains fixed; this change does not introduce arbitrary hot installation.

Process retention is not an independent rescue service: browser access, model proxying and authorization still depend on Gateway and PostgreSQL. Host reboot, process crash, explicit external service control and security teardown remain outside this availability guarantee. A separately authenticated rescue entrypoint with independent storage and model access requires a separate deployment design. No online Runtime restart is required to edit this source; deploying the changed Gateway remains an operator action.
