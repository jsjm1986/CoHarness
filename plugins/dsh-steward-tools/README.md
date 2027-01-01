# @deepseek-ai/dsh-steward-tools

English | [中文](README.zh.md)

Gateway mounts this plugin only in the resident Steward maintenance space through `HGW_STEWARD_TOOLS_PACKAGE`. It provides read-only Runtime diagnostics and a separate audited PostgreSQL tool.

<a id="diagnostics"></a>

Develop this private plugin inside the checkout. Its npm lock points to the local workspace packages for required Host peers. The deployed Host supplies those services at runtime.

## Read-only diagnostics

Ask “Which space failed to start, and was a plugin involved?” Steward calls `steward_diagnostics` with no arguments, finds affected spaces and explains impact, evidence, uncertainty and the next safe step in the conversation. The operator need not select a Runtime or open Admin.

Ask “Which spaces use the export plugin and which need a restart?” Pass its name or localized title in `plugin`, or `*` for selected or installed bundles. Each page carries counts for this computer. Only current reports supply restart notices. A notice identifies the latest reported change for that space, which can concern a different plugin. This lookup runs on request and never restarts a process.

Gateway returns up to 12 spaces, faults first. It includes examples of current plugin failures and checks the first failed ordinary Runtime’s saved settings against its files. The model can pass `nextOffset` as `offset` or a returned `runtimeId` as `runtime_id` for another comparison. Each call reads at most one profile. Steward itself has a fixed composition.

The last launch milestone belongs to the most recent failed attempt retained by this Gateway. Earlier generations and current resource pressure cannot identify the cause of a later failure. If evidence is missing, report what remains unknown.

The plugin attaches the calling session and its execution scope to `POST /internal/runtime/steward/diagnostics`. Gateway checks the current Steward generation and one verified administrator with computer access and a Steward grant before reading and again before releasing the result. The response omits configuration bodies, package metadata, install paths and exception text. The check never starts a Runtime or invokes the SQL tool.

`protection` describes the next start. A live Host can still serve work while a change awaits review. For a paused start, report the reason, whether files match and what remains unknown. Only an administrator can authorize one retry after reviewing the stopped Runtime’s settings. Diagnostics exclude the retry identifier and file fingerprints. Steward must never change startup protection through SQL.

## Audited SQL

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
- The diagnostic tool cannot grant access, approve plugins, activate releases or restart Runtimes. Each action needs its own authorized operation.

## Tests

`tests/query.spec.ts` covers statement classification. `tests/composition.spec.ts` covers registration, disposal, the complete write approval and actual dry-run tool execution with and without result truncation. The executor contract is covered by Gateway tests beside `steward-query.ts`.

The keyless [steward-query-truncation snapshot](../../snapshots/session/steward-query-truncation/snapshot.yml) loads the source plugin through the shipped headless profile and records the diagnostic summary and truncated plan as model-visible tool results. Replay from the repository root with `DSH_EXAMPLE_MODE=src DSH_SNAPSHOT=replay pnpm exec vitest run --config vitest.snapshot.config.ts snapshots/session/headless.snapshot.ts -t steward-query-truncation`.

With `DSH_EXAMPLE_MODE=lib`, the source plugin resolves the built Gateway statement classifier through the root workspace development dependency.
