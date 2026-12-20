# Agent Note: Recover unstarted resource requests without replaying model work

Status: implemented

English | [中文](2026-12-20-resource-admission-recovery.zh.md)

## Problem

A failed exchange can hide a committed reservation. A cancelled model stream can also leave its transport running. Treating both as free capacity risks duplicate work, while permanently stopping a healthy Runtime for a lost cancellation reply blocks unrelated calls. A generic model failure obscures which recovery is safe.

## Decision

[Registration](2026-11-01-resource-registration-retirement.md) consumes a sequence even on scheduler refusal. The locked decision can confirm that no permit exists and distinguish active from unconfirmed work in the same Session lineage. Optional headers preserve strict status messages. A later authorization failure still requires cancellation.

The Runtime retries an unacknowledged cancellation after transport and server failures with the original operation ID and sequence. New admission pauses until cancellation is confirmed and any ambiguous sequence is synchronized. A disputed owner stops admission. A bounded database checkout returns a busy response while late grants remain counted until the pool takes them back.

A managed early stream exit aborts the adapter signal. [Unconfirmed execution](2026-11-01-uncertain-resource-cancellation.md) retains its permit until exact quiescence or a verified generation stop. Diagnostics attach elapsed time to observed transitions only. The administrator reviews one computer, Runtime and generation before restarting it.

## Alternatives considered

**Expire occupation by age or heartbeat.** Neither proves the transport stopped. Releasing it can admit concurrent work beyond the node budget.

**Replay failed turns automatically.** Prior steps may already have executed tools. The client can restore an eligible first-step text draft for review. Only the user sends it.

## Consequences

The [model failure](../architecture/2026-07-29-terminal-llm-stream-failures.md) keeps the existing Session fields. A missing diagnostic leaves a general category. Older uncertain rows have no exact age. An unresolved close can require an administrator to interrupt other work in the affected Runtime.

## Verification

Keyless client snapshots cover recovery actions. PostgreSQL and HTTP tests check lost acknowledgements, consecutive identities, administrator scope, refusal without a redundant cancellation and retention across a subsequent grant. Model tests cover missing, delayed, rejected and nonterminal cleanup.
