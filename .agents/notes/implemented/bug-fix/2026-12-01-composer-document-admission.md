# Agent Note: Composer documents stay attached during admission

Status: implemented

English | [中文](2026-12-01-composer-document-admission.zh.md)

## Problem

The composer owns newly uploaded files until it sends or discards their draft references. A removal during admission could delete the uploaded file while the outgoing prompt still referenced it.

## Decision

The [session input shell](../../../../packages/client/ui-conversation/src/client/input/facade.ts) publishes the draft IDs reserved by ordinary and attachment-only submissions. The Remove button, the draft action, the document registry, and workspace transfers consult those IDs. A new text submission excludes documents reserved by an attachment-only submission.

## Alternatives considered

Disabling the Remove button alone leaves the draft action and workspace transfer able to change ownership during admission. Freezing the entire composer for an attachment-only send forces the user to wait before editing a new draft.

## Consequences

A rejected send leaves the draft available for retry or removal. A successful send releases the submitted draft metadata and preserves the stored file and newer text.

## Verification

The [composer](../../../../packages/client/ui-conversation/tests/input-bar.client.spec.tsx) and [conversation service](../../../../packages/client/ui-conversation/tests/service-orchestration.client.spec.ts) tests hold text and document-only sends at admission. The [Web upload replay](../../../../apps/web/tests/file-upload-round.e2e.ts) holds the real browser's send request, checks the disabled action, and verifies that the real read tool can still read the uploaded bytes.
