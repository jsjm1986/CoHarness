# Agent Note: Gateway startup and takeover tests on shared hosts

Status: implemented

English | [中文](2026-12-20-gateway-rehearsal-isolation.zh.md)

## Problem

An isolated database cannot reserve a TCP port. A running Gateway can already own the first Runtime port in the default range. A backup can also restore its rows successfully while the replacement scheduler fails to deliver a message.

## Decision

The [startup](../../../../gateway/tests/runtime-start-shutdown-postgres.spec.ts) and [personal policy](../../../../gateway/tests/runtime-personal-policy-postgres.spec.ts) tests select their own starting port through the [fixture configuration](../../../../gateway/tests/test-config.ts). The OS assigns a loopback port. The listener closes before startup. The two-user fixture leaves room for a second port number.

The [takeover check](../../../../gateway/tests/peer-backup-takeover-dispatch.ts) uses the real scheduler and a local session that is active and idle. The second dispatch must produce no warning or duplicate message. The check reads both persisted message identifiers and the schedule witness before disposal.

## Alternatives considered

Another fixed range can collide with a second test job. Stopping existing services would disrupt other users. Checking restored rows alone would miss failed or repeated dispatch after takeover.

## Consequences

The fixture releases its port before another process binds it. A competing listener can still win that race. The Runtime checks each assignment at launch. The dispatch check covers an active session only. Archived sessions and busy agents need separate scheduler tests.
