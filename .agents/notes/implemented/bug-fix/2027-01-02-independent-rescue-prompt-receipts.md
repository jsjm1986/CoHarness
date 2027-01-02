# Agent Note: Preserve independent rescue requests across an uncertain delivery

Status: implemented

English | [中文](2027-01-02-independent-rescue-prompt-receipts.zh.md)

## Problem

The independent Host can record a command before its response reaches the browser. A second click can then mint a second request ID while the first turn is still running. Identical commands may also be intentional.

## Decision

The [base personal Session](../../../../packages/client/runtime/src/client/sessions/service.ts) selects [direct receipt handling](../../../../packages/client/runtime/src/client/rescue-admission.ts) for the independent document. The [pending record](../../../../packages/client/runtime/src/client/prompt-recovery.ts) retains an operation ID and an input proof within one tab. The authenticated Host must confirm that proof. Only a deliberate retry can submit the same unresolved operation again.

The [Web client](../../../../packages/client/connection/src/client/web-api-client.ts) echoes the document marker on same-origin prompt and status requests. The [login service](../../../../packages/client/ui-collaboration/src/rescue-login.ts) rejects stale markers before routing. This check grants no authority. The Host echoes a per-attempt ID when it rejects a stale prompt before dispatch. The client can then release a first attempt without losing the draft. The same refusal on a retry cannot establish what happened to the earlier attempt, which shares its durable request ID.

## Alternatives considered

Deduplicating by message text suppresses legitimate repeated commands. Assigning a managed account to independent rescue would require the control plane during an outage.

## Consequences

The tab needs session storage. Reloading the same origin can recover the receipt. An unrelated tab, a different origin or a rotated key cannot safely reconstruct intent. Inspect history before issuing another command there. A recorded input can still end in an interrupted turn.
