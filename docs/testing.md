# Testing policy

English | [中文](testing.zh.md)

Testing tiers and evidence requirements. Commands: [AGENTS.md](../AGENTS.md); rationale: linked Agent Notes.

## Tiers

- **Gateway plugin tests** (`pnpm run test:plugins`) run the same source suites as runtime CI. Plugin changes also trigger Gateway integration checks ([details](../.agents/notes/implemented/testing/2026-09-17-required-gateway-plugin-tests.md)).

- **Unit** (`pnpm run test`): Vitest runs package/example `tests/**` and `scripts/**/*.spec.ts` beside their owners. Every registry needs an HMR-safety test: dispose its contributing fiber and assert cleanup. Prioritize edge cases, failures, ordering, races and permanent regressions; see `packages/core/agent-loop/tests/contract-regressions.spec.ts`.
- **Coverage gate** (`pnpm run test:coverage`): The [coverage policy](../scripts/coverage-policy.ts) requires 100% per selected file under `packages/*/*/src`. It excludes named paths, [recorded debt](../scripts/coverage-baseline.ts), and files requiring another platform or missing tools like `pwsh`. Partitioned runs lock the checkout before replacing `coverage/`. Run them sequentially in each checkout.
- **Scoped coverage** uses the package list in `DSH_SCOPED_PACKAGES` and the resolved base commit in `DSH_INCREMENTAL_BASE`. [Local preflight](../scripts/pr-preflight.ts) selects package tests across committed, staged, unstaged and untracked paths. The [incremental check](../scripts/incremental-coverage.ts) selects source files only from `base...HEAD`. A test-only or entirely uncommitted change can select tests with zero committed source files to check.
- **Keyless e2e** (`pnpm run test:e2e:keyless`): keyless Loader/process integration suites (`scripts/keyless-e2e-suites.ts`) run in keyless CI alongside `test:expected` and `built-bin-smoke` ([tier separation](../.agents/notes/implemented/testing/2026-12-06-separate-keyless-e2e-from-provider-proof.md)).
- **Real-API e2e** (`pnpm run test:e2e`) exercises [live providers](../.agents/notes/implemented/testing/2026-06-19-real-api-e2e-ci.md) only (DeepSeek, `EXA_API_KEY`, `PERPLEXITY_API_KEY`, …). Missing keys skip local tests. The [CI workflow](../.github/workflows/e2e.yml) requires credentials for eligible jobs. Skips never satisfy required proof.
- **Snapshots** (`pnpm run test:snapshot`) verify transport, presentation and persisted events without keys. [Profile replays](../snapshots/AGENTS.md) launch `dsh` using each Session role's highest committed generation. [ACP](../.agents/notes/implemented/testing/2026-06-19-acp-snapshot-tests.md) replays sessions against the automation server and compares normalized JSON-RPC and the re-persisted log. Headless examples use a private JSONL driver. `apps/cli` verifies `dsh --profile headless`. Use `test:snapshot:record` for changed transcripts and `test:snapshot:refresh` for valid replays. Review all JSONL and expected diffs. [Only ACP’s `text-turn`](../.agents/notes/archived/testing/2026-07-06-pin-request-header-content-in-one-scenario.md) stores full system prompts and tool schemas. Other fixtures use tokens.
- **Web browser snapshot** (`pnpm run test:web`; the always-present `web verification` PR check): Chromium compares replayed browser output with `apps/web/tests/snapshots/`; CI forces read-only `DSH_SNAPSHOT=replay`, record/refresh stay local, and every golden diff is reviewed ([web e2e lane](../.agents/notes/implemented/testing/2026-07-24-web-gui-browser-e2e-lane.md), [CI gate decision](../.agents/notes/implemented/testing/2026-07-30-web-browser-snapshot-ci-gate.md), [tiering decision](../.agents/notes/implemented/testing/2026-09-11-web-verification-tiering.md)). `scripts/ci-pr-scope.ts` picks a `skip`/`scoped`/`focused`/`full` tier per PR from `scripts/web-test-policy.json`; unclassified paths and unmapped browser packages fall back to `full`. `test:web` [builds first](../.agents/notes/implemented/bug-fix/2026-07-28-themed-scrollbars-and-reserved-gutter.md) for plugin CSS.

Committed Session JSONL uses canonical packed rows. Keyless snapshots discover fixtures by their `session` header. The [temporary migrator](../scripts/migrate-packed-session-fixtures.ts) rewrites older layouts.

`run-gates` retains each child's last 64 KiB of stdout/stderr and counts omitted bytes. `DSH_GATE_VERBOSE=1` streams complete logs.

`verify-test-honesty` follows TypeScript project references to check ownership of spec, e2e, snapshot, replay corpus and Admin UI `.test` entries. Host owns recorded-session and website suites. Desktop uses a no-emit project. Imported example `.test.ts` helpers undergo skip checks without requiring standalone ownership. Ownership proves neither compilation nor execution. Unconditional skips require an immediately preceding `test-skip:` reason with a decision or issue reference.

## How specs execute

Forks and coverage partitions run concurrently. Self-hosted runners share hosts and volumes. Own ports, paths, external namespaces and child processes through teardown. Fix specs that pass only alone. Follow [dsh-ci-test-reliability](../.agents/skills/dsh-ci-test-reliability/SKILL.md) for isolation, synchronization, timeouts and cleanup, and its [diagnostic workflow](../.agents/skills/dsh-ci-test-reliability/references/ci-flake-diagnosis.md) for intermittent failures.

Distributed coverage assigns specs before balancing partitions per runner.

## The with-key policy: inference is cheap here

Manual [DeepSeek runs](../.github/workflows/e2e.yml) and required PR proofs need `DEEPSEEK_API_KEY_EXTERNAL`; other automatic runs also need `DSH_REAL_API_E2E_ENABLED=true`. Manual runs never arm schedules. Forks cannot satisfy required proofs.

[Every example](../examples/AGENTS.md) needs keyless and live smokes. Keyless tests verify integration. Only real calls demonstrate model behavior. Cover file writes, multi-turn conversations, tools and mid-stream cancellation without rationing calls. Boot the example, send a prompt and check [external effects](postmortem/0001-acp-default-export-drops-inject.md). Local skips accommodate missing credentials.

## Prefer the real implementation over a mock

Mock only costly or nondeterministic inputs such as models, networks and clocks. Exercise real downstream code. For bridge calls, `makeBridgeHarness({ withBash: true })` pairs a scripted model with the real executor, `dsh-bash-local` and `dsh-tool-bash` to run `echo`.

Recovery tests separate pre/post-chunk failures by step and prove failed chunks derive no message or tool side effect. Cover exhaustion, cancellation, policy composition, persistence, status, wire counts, transport idle timeouts, and shipping Loader composition.

## Verify the world, not the self-report

E2e assertions independently rerun commands or read files; agent output alone proves neither. Untouched files must remain byte-identical. e2e tests own their resources: create the harness in the test, dispose in `afterEach` (even on failure or timeout); shared fixtures live in a plain `tests/harness.ts`, never another `*.e2e.ts` (an imported spec re-registers its `describe`).

## Test the real entry path

- Product-visible plugins require a non-unit REAL-composition test. Hand-built `ctx.plugin(...)` suites are insufficient: boot test-only `cordis.yml` through Loader and app/process, mock only external services or nondeterministic inputs, and assert model-visible request/log, durable state, or user-visible output. Keep opt-ins out of shipped defaults.
- Loader smokes can miss a default export replacing named exports in plugins without `inject`. Assert `expect('default' in mod).toBe(false)` and an `unwrapExports` round trip. Prove the regression fails before reverting.
- "Real entry path" means the published artifact: a package `bin` runs built `lib/bin.js` under plain `node`, exposing failures tsx masks (settle races, module resolution, swallowed load failures). The same applies to non-index runtime entries (the worker-thread sibling `lib/worker.cjs`) and singleton modules shared across bundles (`packages/sdk/server/tests/built-scope-carrier.e2e.ts`). Keep the built-artifact smokes green (`packages/examples/*/tests/built-bin.e2e.ts`, `packages/ptc-runtime/ptc-runtime-node/tests/built-lib.e2e.ts`), and assert a genuinely-missing config exits non-zero.

## Test resolution: source plane only

- Configure vite-tsconfig-paths with `tsconfig.base.json` in every Vitest config. Resolve [workspace imports](development.md#typescript-project-layout) to `src`. Stale `lib/` exports duplicate singletons. Only explicit `lib` subprocesses and artifact smokes consume builds.

## Test subprocess launch modes

- CI and build-having lanes run every example or Cordis-config subprocess from built `lib/` through the shared dual-mode launcher; never hand-write `--import tsx`.
- Protocol and OS fixtures that skip Cordis run erasable `.ts` directly with Node — no tsx or root paths map.
- Only a test whose subject is source-path resolution may select `src`; state that contract in the test.

## When a snapshot test is required

Every non-trivial model-, protocol- or user-visible change requires a new or updated keyless assembled transcript from a runnable example in the same PR. Extend the harness if necessary. Package tests, e2e assertions, mocks and PR explanations cannot substitute. Find owners in the [snapshot configuration](../vitest.snapshot.config.ts). Profile replays use `snapshots/{acp,sdk,session}/`. ACP examples use `examples/<name>/tests/snapshots/` with [`dsh-session-snapshot`](../packages/test-support/session-snapshot/README.md), primarily `examples/acp-agent`. `pwsh-tool-turn` requires real `pwsh` and skips without it. `examples/headless-agent` owns canonical event JSONL and replay fixtures. Terminal journeys use JSONL under `apps/cli/tests/snapshots/`. Test transient presentation locally with the semantic matrix, adding PTY coverage for input, Loader selection or teardown changes. Browser journeys use `apps/web/tests/snapshots/`. Loop, Session lifecycle or `SessionEventMap` changes require both SDK outputs, TypeScript under `examples/jsonrpc-agent/tests/snapshots/` and Python under `scripts/snapshots/python-sdk-single-exe/`. Only the required `python-runtime` CI job runs Python snapshots. Plan all tiers and confirm harness support before adding capabilities, lifecycle variants or transcript surfaces.
