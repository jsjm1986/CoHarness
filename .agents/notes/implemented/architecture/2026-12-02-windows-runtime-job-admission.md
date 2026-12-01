# Agent Note: Require a dedicated Job before Windows Runtime startup

Status: implemented

English | [中文](2026-12-02-windows-runtime-job-admission.zh.md)

## Problem

After a Windows supervisor exits, a process list keyed by parent PID cannot establish which generation owns its children or account for grandchildren whose parents have exited. Reclaiming capacity on that evidence risks overlapping Runtime generations. The [original Windows ownership decision](2026-11-12-windows-runtime-job-ownership.md) records the process-identity and native-test rationale.

## Decision

The local reservation binds a private, immutable Job identity before the supervisor starts. The Windows supervisor joins the named kill-on-close Job before publishing its endpoint or launching a child. A failed Job assignment stops startup before Runtime work begins. Explicit Gateway launcher values must select `local` or `systemd` so a misspelled systemd configuration fails at startup.

Recovery reacquires the exact allocation lease and observes the named Job. A missing Job or no remaining members confirms absence. Failed queries and termination attempts retain the generation for retry. Force stop uses the named kernel object.

## Alternatives considered

**Sweep descendants when Job assignment fails.** A parent-PID snapshot cannot recover lost ancestry or hold the observed process objects throughout termination. Acquire the containment proof before launching work.

## Consequences

The Windows service or scheduled task must permit nested Job assignment. Same-boot records that published an endpoint without Job evidence retain their Runtime capacity until a verified reboot. See the [upgrade guide](../../../../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/local-runtime-native-ownership/guide.md).

## Verification

The [controller spec](../../../../gateway/tests/local-runtime-native-control.spec.ts) uses the real journal and an injected Job observer to check retained occupancy on termination failure, retry after confirmed absence and legacy rollover on a distinct boot. The [native spec](../../../../gateway/tests/local-runtime-win32-job.spec.ts) checks reopening and retiring a named Job on Windows.
