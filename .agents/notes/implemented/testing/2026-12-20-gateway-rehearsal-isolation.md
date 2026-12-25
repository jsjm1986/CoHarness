# Agent Note: Gateway startup, recovery and cleanup tests on shared hosts

Status: implemented

English | [中文](2026-12-20-gateway-rehearsal-isolation.zh.md)

## Problem

An isolated database cannot reserve a TCP port. A running Gateway can already own the first Runtime port in the default range. A backup can also restore its rows successfully while the replacement scheduler fails to deliver a message.

## Decision

The [startup](../../../../gateway/tests/runtime-start-shutdown-postgres.spec.ts) and [personal policy](../../../../gateway/tests/runtime-personal-policy-postgres.spec.ts) tests select their own starting port through the [fixture configuration](../../../../gateway/tests/test-config.ts). The OS assigns a loopback port. The listener closes before startup. The two-user fixture leaves room for a second port number.

The [takeover check](../../../../gateway/tests/peer-backup-takeover-dispatch.ts) uses the real scheduler and a local session that is active and idle. The second dispatch must produce no warning or duplicate message. The check reads both persisted message identifiers and the schedule witness before disposal.

The [peer backup tests](../../../../gateway/tests/peer-backup-postgres.spec.ts) enroll a fresh receiver per test. Approval and history checks retain the ordinary 30-second limit. A real capture and an offline restore each have their own deadline. Together with setup and shutdown they can exceed that limit. The source-loss drill therefore uses the same two-minute test limit as the rotation drill. Both require Restic.

The [Windows fixture](../../../../gateway/tests/fixtures/windows-agent-task-arguments.ps1) owns three task names and a directory derived from a fresh identifier. [Cleanup](../../../../gateway/tests/fixtures/windows-agent-task-cleanup.ps1) stops the watchdog first, waits for task actions and their children to exit, then removes the directory. It allows up to 15 seconds for asynchronous release. The parent can repeat cleanup if the fixture announced creation and left its directory behind. The original failure still fails the test.

## Alternatives considered

Another fixed range can collide with a second test job. Stopping existing services would disrupt other users. Checking restored rows alone would miss failed or repeated dispatch after takeover.

Raising the suite timeout would hide slow governance checks. An unconditional sleep cannot establish that a task has stopped or a file handle has closed. Retrying the whole test could hide a failed uninstall.

## Consequences

The fixture releases its port before another process binds it. A competing listener can still win that race. The Runtime checks each assignment at launch. The dispatch check covers an active session only. Archived sessions and busy agents need separate scheduler tests.
