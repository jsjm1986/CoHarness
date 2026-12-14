# @deepseek-ai/dsh-steward-tools

English | [中文](README.zh.md)

Tool surface for the reserved **steward** maintenance runtime: one audited SQL channel into the deployment's PostgreSQL database. The Gateway mounts this package only on the steward project's runtime (`HGW_STEWARD_TOOLS_PACKAGE`); every other runtime profile never sees it.

## What it does

- Registers `steward_query`: runs one SQL statement through `POST /internal/runtime/steward/query` on the runtime's own loopback credential (no token material enters the tool surface).
- Read statements (`SELECT`/`WITH`/`VALUES`/`TABLE`/`SHOW`/`EXPLAIN`) execute directly. Anything else first asks the operator through the session approval channel, then carries the granted approval id to the Gateway, which re-verifies it against `conversation_interaction_responses` before executing.
- `dry_run` returns the statement's `EXPLAIN` plan without executing — including for writes, which need no approval because nothing is applied.
- `row_limit` bounds returned read rows and dry-run plan rows. The Gateway's result-size limit can truncate either response earlier; the tool marks truncated plans and read results explicitly.
- Cancelling the tool stops its Gateway request. The Gateway owns the recorded outcome of any statement it has already accepted.
- Some preflight checks return before logging. The Gateway makes a best effort to record reads, dry runs, refusals and errors in `harness.steward_query_log`. Approved writes commit in the same transaction as their journal and audit records. If either record fails, the write rolls back.
- Registers the `steward:policy` system-prompt section so the model knows it runs in the maintenance channel: audited SQL, read-only transactions, in-conversation write approval, journaling.

## Boundary (honest limits)

- The tool and Gateway use the same statement classifier. A data-changing CTE or an outer write command enters the approval lane. Read-only CTEs use the read lane. The Gateway classifies the submitted SQL itself and enforces the transaction mode, exact approval binding, and statement limits.
- The tool cannot create approvals: without a granted in-session approval the write fails closed, and the approval id is bound to the calling session via its `callId`.
- The approval request includes the complete submitted SQL, including comments and the final clause, so review surfaces can show the statement even before their tool details are available.
- The steward runtime cannot change its own plugin composition; `steward_query` is mounted by the deployment patch, not through plugin management.
- Administrative operations outside SQL (release activation, runtime restarts) are not exposed by this package; the operator applies them from the admin surface.

## Tests

`tests/query.spec.ts` covers statement classification. `tests/composition.spec.ts` covers registration, disposal, the complete write approval and actual dry-run tool execution with and without result truncation. The executor contract is covered by Gateway tests beside `steward-query.ts`.

The keyless [steward-query-truncation snapshot](../../snapshots/session/steward-query-truncation/snapshot.yml) loads the source plugin through the shipped headless profile and records the truncated plan as a model-visible tool result. Replay from the repository root with `DSH_EXAMPLE_MODE=src DSH_SNAPSHOT=replay pnpm exec vitest run --config vitest.snapshot.config.ts snapshots/session/headless.snapshot.ts -t steward-query-truncation`.

With `DSH_EXAMPLE_MODE=lib`, the source plugin resolves the built Gateway statement classifier through the root workspace development dependency.
