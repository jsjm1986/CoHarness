# Agent Note: Collaboration permissions and asynchronous updates

Status: implemented

English | [中文](2026-12-26-collaboration-and-async-updates.zh.md)

## Problem

A project member can see that a conversation is shared without having permission to manage it. Grant counts, account identity and policy can change while a dialog or stream is open. A late operation can also affect the wrong file, server or plugin activation. Repeating an image submission after a successful HTTP response can start another paid job.

## Decision

The [Gateway](../../../../gateway/src/session-shares.ts) checks creation, per-grant revocation and whole-session revocation separately. A batch locks the active grants in its query, verifies every owner and revokes guest credentials in the same transaction. An unauthorized grant aborts the batch. The operation returns its actual count. A subsequent read includes grants created after the selection. Policy changes serialize on the organization, and stale full forms receive HTTP 409. [Migration 167](../../../../gateway/deploy/postgres/migrations/167_session_share_policy_insert.sql) publishes the first policy insertion to other gateways.

The [share client](../../../../packages/client/ui-collaboration/src/client/session-shares-client.ts) discards stale account state, rereads summaries when the earliest grant expires and pauses guest interaction on transient errors. Explicit expiration ends revalidation. Unknown Session events arriving during a directory read trigger a follow-up read. Folder creation belongs to the originating save dialog and parent folder. Location search follows cursors past inaccessible pages. An expanded desktop preview retries transient failures while someone is watching.

[Cordis](../../../../vendor/cordis/src/fiber.ts) publishes a configuration after its update completes. A delayed delegate checks its activation and revision before restarting. The [image client](../../../../packages/image/image-generation/src/request.ts) reads bounded successful responses before considering another endpoint. Only HTTP 404, HTTP 405 or an identifiable HTTP 200 HTML landing page permits another POST.

The desktop shell configures the native save dialog during download admission and reads the final path on completion. The Android shell associates a registration with the selected server. The [push receiver](../../../../apps/android-shell/android/app/src/main/java/com/coharness/CoHarnessPushReceiver.java) routes a matching delivery to the internal activity. A receipt uses the matching origin and its login cookie.

## Alternatives considered

Paging through grants from the browser lets an interrupted operation revoke a subset. Computing remaining permissions from the last expiration loses the distinction between short writable grants and longer read-only grants. A fixed receipt URL cannot identify the server that registered a phone.

## Consequences

Deploy the migration before relying on cross-Gateway invalidation. Updated Android clients need a fresh registration with a Gateway that echoes the device identifier. Unbound notifications cannot select a conversation or submit a receipt. The [managed messaging scenario](../../../../gateway/tests/fixtures/project-thread-messages.mjs) owns a disposable database because project execution history is immutable. It verifies both conversations through their authenticated history endpoints while a loopback model supplies deterministic tool calls.
