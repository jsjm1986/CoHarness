# Agent Note: Baseline audit defect remediation across CI, Gateway, persistence, runtimes, vendor, and UI

Status: implemented

English | [中文](2026-12-06-baseline-audit-remediation.zh.md)

## Problem

A code-level audit of the repository identified twenty-eight reproducible defects spanning CI result aggregation, Gateway lifecycle and PostgreSQL queries, JSONL session persistence, ApiProxy streaming and file watching, subprocess admission and Windows PID inspection, Python SDK queue shutdown, vendored Cordis and Loader teardown, client deliverables lifecycle, experimental plugin teardown and worktree reclamation, benchmark alias resolution, and compiler-face documentation. Each defect allowed silent failure, leaked resources, mismatched authorization or teardown state, or false CI results under concurrent load, non-ASCII checkout paths, or abnormal shutdown.

## Decision

Each confirmed defect is fixed at its owning module with targeted regression tests:

- **CI result verification (`scripts/verify-pr-results.ts`)**: `node-24-bench` is required whenever the benchmark scope runs, and admin-only pull requests without Web snapshot changes accept `skipped` on the focused Web snapshot job.
- **Gateway and PostgreSQL (`gateway/src/`)**: migration advisory locks release unconditionally when `SELECT pg_try_advisory_lock` throws or rejects before returning; `AccessInvalidator` resets `cancelling` inside the async IIFE `finally` block so synchronous rejection does not leave cancellation wedged; `ConversationRepository.readHistoryIndex` avoids division by zero via `GREATEST(1, $3::bigint - 1)::numeric` and deterministic `generate_series` sampling; push notification dispatch queries project-scoped content placements sequentially per `PoolClient` and routes project placements accurately; `launch-stamp` validates `project_id` ownership and `instances` stops running instances on disable; `deployment-data` verifies tunnel key ownership without requiring a user record; and `admin-api` rejects malformed non-empty JSON bodies while preserving empty-body `{}` normalization.
- **Session persistence and ApiProxy (`packages/session/session-persistence-jsonl/src/storage.ts`, `packages/host/apiproxy/src/`)**: `backend.flush()` awaits in-flight handle close drains and surfaces close failures after `SessionHandleClosedError`; ApiProxy handles cold blank responses, applies SSE backpressure, reports order-independent transport errors cleanly, and tears down workspace file watchers without wedging `activeDrain` when a drain settles synchronously.
- **Subprocess and Python SDK (`packages/subprocess/`, `python/sdk/src/deepseek_harness/client.py`)**: `subprocess` forwards `windowsConsole` through admission and spec resolution; `subprocess-local` validates Windows process start times against recycled PIDs and reports failed output-spill closes; and the Python SDK client relays terminal exceptions across bounded (`maxsize=1`) queues so every concurrent waiter thread wakes on runtime failure or close.
- **Vendored Cordis, Loader, and Include (`vendor/cordis/src/fiber.ts`, `vendor/loader/src/config/{entry,tree}.ts`, `vendor/include/src/index.ts`, [vendor/README.md](../../../../vendor/README.md))**: fiber updates guard mid-load transitions, entry teardown handles mid-import removals, nested subtree removals preserve target identifiers, and include writes respect patched targets.
- **Client UI, experimental plugins, benchmarks, and docs (`packages/client/ui-deliverables/`, `packages/experimental/{claude-code-mods,worktree}/`, `benchmarks/tsdown.config.ts`, [docs/development.md](../../../../docs/development.md), [AGENTS.md](../../../../AGENTS.md))**: deliverables detaches per-session `hostDescription` subscriptions on plugin unload, ignores `resetHost()` after disposal, and sequences overlapping `loadApplications` reads per key; `claude-code-mods` clears failed `storeDomain` opens and detaches its unload effect cleanly; `WorktreeReclamation` reclaims every owned checkout created by an archived Session in reverse creation order with per-checkout failure isolation; `benchmarks/tsdown.config.ts` resolves the client-runtime shim with `fileURLToPath` so non-ASCII and Windows paths resolve reliably; and developer docs reflect split Host/Client compiler-face packages accurately.

## Alternatives considered

- **Deferring `inbox.claim` until after `tools.resolve` and `systemPrompt.assemble` in `agent-loop`**: rejected because synchronous claim on waking `followup` and `steer` inputs is intentional and pinned by `packages/core/agent-loop/tests/cancel.spec.ts`, `packages/core/agent-loop/tests/loop.spec.ts`, and [docs/architecture.md](../../../../docs/architecture.md). Moving it breaks `cancel({ keepInbox: true })` and idle steering semantics.
- **Altering other audited behaviors verified as intentional**: keeping `worktree` status checks blind to `.gitignore`d build artifacts, keeping `plan-resource` fetch-once caching, keeping `request-scope` single-binding behavior, keeping `admin-api` empty-body `{}` handling, keeping `agent-loop` announce-before-setup ordering, keeping `session` subagent prompt layering, keeping `ui-model-selection` `selectModel` behavior, and keeping the shrink-only `coverage-policy` baseline roster avoids regressions against documented behavior.
- **Forward-order worktree reclamation**: rejected because sequential `worktrees.create()` calls nest later checkouts inside earlier worktrees; deleting a parent before its nested child leaves the child orphaned or makes the parent appear dirty. Reclaiming newest-first removes nested checkouts cleanly before their parent.
- **Pushing `N` copies of a terminal exception into a bounded Python queue**: rejected because a queue with `maxsize=1` cannot buffer multiple sentinel copies simultaneously; relaying the exception from each waking waiter wakes an arbitrary number of blocked threads without blocking the shutdown path.

## Consequences

- Every confirmed defect now has a deterministic unit or integration regression test and passes static typecheck, lint, documentation, and scoped coverage checks.
- Three retired `as unknown` entries were pruned from `scripts/no-unknown-casts.baseline.json`, and no new `as unknown` assertions remain.
- `vendor/README.md` records the vendored Cordis, Loader, and Include modifications as local modification item 30 so future upstream syncs preserve or retire them explicitly.
- Re-evaluating the nine intentionally preserved behaviors in future audits can reference this record instead of re-testing or reverting tested behavior.

## Verification

- Repository static checks: `pnpm exec tsc -b tsconfig.host.json`, `pnpm exec tsc -b tsconfig.client.json`, `pnpm run lint:contracts-ready`, `pnpm run test:docs`, `pnpm run verify-export-jsdoc`, `pnpm run verify-vendored-links`, `pnpm run verify-no-unknown-casts`, `pnpm run verify-third-party-notices`, `pnpm run constraints`, `pnpm run verify-coverage-exclusions`, `pnpm run verify-test-honesty`, and `npm run typecheck --prefix gateway`.
- Targeted regression suites covering CI scripts, Gateway and PostgreSQL repositories, JSONL persistence, ApiProxy, Subprocess, vendored Cordis and Loader composition, client deliverables, experimental `claude-code-mods` and `worktree`, and Python SDK (`uv run ruff check` and `uv run pytest`).
- Scoped per-file 100% coverage check via `scripts/incremental-coverage.ts` across all changed measured package sources.
- Real entrypoint checks: running `scripts/verify-pr-results.ts` against valid and invalid result payloads and resolving the `benchmarks/tsdown.config.ts` shim alias inside a non-ASCII checkout path.
