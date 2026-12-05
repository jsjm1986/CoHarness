# Agent Note: Steward read lane isolation and statement-bound approvals

Status: implemented

English | [中文](2026-11-07-steward-lane-isolation-approval-binding.zh.md)

## Problem

`StewardQueryService` checked statements out of the shared gateway pool, so a read-classified statement could still damage the deployment: `READ ONLY` blocks writes but not `set_config` (session GUCs persist on the pooled client past COMMIT), `pg_terminate_backend`/`pg_cancel_backend` (signals reach other backends), `pg_advisory_lock` (session-level locks survive COMMIT), file readers, `dblink`, or `pg_sleep`. A successful statement returned a poisoned connection to the pool every other Gateway feature shares. Separately, `verifyApproval` authorized the approval *id* only: nothing bound the grant to the statement the operator previewed, so any code in the same runtime holding the id could spend `allowed-once` on an arbitrary write inside the TTL.

## Decision

Reads and previews use the restricted organization login. Connections are discarded or reset before reuse. Approved writes use the separate execution pool and match the durable Steward tool call, its execution mode and exact SQL. The [Runtime authority decision](2026-12-01-recheck-runtime-authority-at-use.md) records the organization-specific permissions.

## Alternatives considered

**Reset shared clients on checkin.** Scrubbing pooled connections globally would protect every borrower, but the steward channel is the only caller running adversarial SQL; isolating it keeps the shared pool's fast path and shrinks the audit surface.

**Persist the approved statement in a new column.** `conversation_interaction_responses` already records `call_id`, and the session log already stores the exact arguments — reusing durable data removes a parallel payload that could itself be attacked and needs no migration.

## Consequences

Every attempt is journaled. The durable tool call must contain the SQL for which the Runtime requests execution.
