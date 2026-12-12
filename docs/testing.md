# Testing policy

English | [中文](testing.zh.md)

Testing tiers and evidence requirements. Commands: [AGENTS.md](../AGENTS.md); rationale: linked Agent Notes.

## Tiers

- **Gateway plugin tests** (`pnpm run test:plugins`) run the same source suites as runtime CI. Plugin changes also trigger Gateway integration checks ([details](../.agents/notes/implemented/testing/2026-09-17-required-gateway-plugin-tests.md)).

- **Unit** (`pnpm run test`): Vitest runs package/example `tests/**` and `scripts/**/*.spec.ts` beside their owners. Every registry needs an HMR-safety test: dispose its contributing fiber and assert cleanup. Prioritize edge cases, failures, ordering, races and permanent regressions; see `packages/core/agent-loop/tests/contract-regressions.spec.ts`.
- **Coverage gate** (`pnpm run test:coverage`): The [coverage policy](../scripts/coverage-policy.ts) requires 100% per selected file under `packages/*/*/src`. It excludes named paths, [recorded debt](../scripts/coverage-baseline.ts), and files requiring another platform or missing tools like `pwsh`. Partitioned runs lock the checkout before replacing `coverage/`. Run them sequentially in each checkout.
- **Keyless e2e** (`pnpm run test:e2e:keyless`): keyless Loader/process integration suites (`scripts/keyless-e2e-suites.ts`) run in keyless CI alongside `test:expected` and `built-bin-smoke` ([tier separation](../.agents/notes/implemented/testing/2026-12-06-separate-keyless-e2e-from-provider-proof.md)).
- **Real-API e2e** (`pnpm run test:e2e`): with-key live provider tests (DeepSeek, `EXA_API_KEY`, `PERPLEXITY_API_KEY`, …), self-skipping without keys and excluding keyless suites ([real-API e2e](../.agents/notes/implemented/testing/2026-06-19-real-api-e2e-ci.md)).
- **Snapshot** (`pnpm run test:snapshot`): keyless expected outputs cover transport contracts and presentation; persisted logs pin assembled backend behavior. ACP boots the automation-server example, replays a recorded session, and diffs normalized JSON-RPC plus the re-persisted log ([ACP snapshot Agent Note](../.agents/notes/implemented/testing/2026-06-19-acp-snapshot-tests.md)); headless scenarios boot their explicit example composition through an unexported JSONL test driver; `apps/cli` owns product `dsh --profile headless` acceptance. Use `test:snapshot:record` for transcript changes, `test:snapshot:refresh` for still-valid replays; review every JSONL and expected diff. One ACP scenario (`text-turn`) pins full system-prompt/tool-schema content; other fixtures tokenize it so an edit churns one line ([pinned-header Agent Note](../.agents/notes/archived/testing/2026-07-06-pin-request-header-content-in-one-scenario.md)).
- **Web browser snapshot** (`pnpm run test:web`; the always-present `web verification` PR check): Chromium compares replayed browser output with `apps/web/tests/snapshots/`; CI forces read-only `DSH_SNAPSHOT=replay`, record/refresh stay local, and every golden diff is reviewed ([web e2e lane](../.agents/notes/implemented/testing/2026-07-24-web-gui-browser-e2e-lane.md), [CI gate decision](../.agents/notes/implemented/testing/2026-07-30-web-browser-snapshot-ci-gate.md), [tiering decision](../.agents/notes/implemented/testing/2026-09-11-web-verification-tiering.md)). `scripts/ci-pr-scope.ts` picks a `skip`/`scoped`/`focused`/`full` tier per PR from `scripts/web-test-policy.json`; unclassified paths and unmapped browser packages fall back to `full`. `test:web` [builds first](../.agents/notes/implemented/bug-fix/2026-07-28-themed-scrollbars-and-reserved-gutter.md) for plugin CSS.

Committed Session JSONL uses canonical packed rows. Keyless snapshots discover fixtures by their `session` header. The [temporary migrator](../scripts/migrate-packed-session-fixtures.ts) rewrites older layouts.

`run-gates` retains each child's last 64 KiB of stdout/stderr and counts omitted bytes. `DSH_GATE_VERBOSE=1` streams complete logs.

## How specs execute

Forked workers execute specs concurrently. Coverage uses parallel partitions. Self-hosted runners share a host and volume. Only the process is isolated: ports, predictable paths, external namespaces, and inherited children are not. Own each acquired resource through teardown; a spec that passes only alone is a defect, not an unstable runner. [dsh-ci-test-reliability](../.agents/skills/dsh-ci-test-reliability/SKILL.md) owns the allocation, restoration, synchronization, timeout-budget, platform, and teardown rules; its [flake diagnosis workflow](../.agents/skills/dsh-ci-test-reliability/references/ci-flake-diagnosis.md) classifies probabilistic failures.

Distributed coverage assigns specs before balancing partitions per runner.

## The with-key policy: inference is cheap here

Manual [DeepSeek runs](../.github/workflows/e2e.yml) and required PR proofs need `DEEPSEEK_API_KEY_EXTERNAL`; other automatic runs also need `DSH_REAL_API_E2E_ENABLED=true`. Manual runs never arm schedules. Forks cannot satisfy required proofs.

We are DeepSeek — do not ration real-API tests. A no-key test proves plumbing; only a with-key run proves the agent works against a real model. Cover file-writing prompts, multi-turn conversations, tool use, and mid-stream cancellation. Highest-value are **smoke tests** that boot the real example, send one prompt, and check the world — they catch the "green unit tests, broken product" class mocks cannot ([postmortem 0001](postmortem/0001-acp-default-export-drops-inject.md)). Self-skip keeps secretless CI and keyless contributors unblocked; it is not a cost signal. Every example ships keyless and with-key smokes ([examples/AGENTS.md](../examples/AGENTS.md)).

## Prefer the real implementation over a mock

Mock only the expensive or non-deterministic boundary (LLM adapter, network, clock); keep everything downstream real. A hand-rolled stand-in proves the bridge moves bytes, not that the shipping tool behaves as asserted. Bridge tool-call tests use the scripted mock model with the real tool and executor: `makeBridgeHarness({ withBash: true })` plugs in `dsh-bash-local` and `dsh-tool-bash`, then runs `echo`.

Recovery tests separate pre/post-chunk failures by step and prove failed chunks derive no message or tool side effect. Cover exhaustion, cancellation, policy composition, persistence, status, wire counts, transport idle timeouts, and shipping Loader composition.

## Verify the world, not the self-report

E2e assertions independently rerun commands or read files; agent output alone proves neither. Untouched files must remain byte-identical. e2e tests own their resources: create the harness in the test, dispose in `afterEach` (even on failure or timeout); shared fixtures live in a plain `tests/harness.ts`, never another `*.e2e.ts` (an imported spec re-registers its `describe`).

## Test the real entry path

- Product-visible plugins require a non-unit REAL-composition test. Hand-built `ctx.plugin(...)` suites are insufficient: boot test-only `cordis.yml` through Loader and app/process, mock only external services or nondeterministic inputs, and assert model-visible request/log, durable state, or user-visible output. Keep opt-ins out of shipped defaults.
- A guard only guards if the regression actually fails it. For a plugin without `inject` (bundle/composition plugins), a Loader smoke stays green when a default export replaces the required named exports — add an explicit `expect('default' in mod).toBe(false)` plus an `unwrapExports` round-trip assertion, and prove the regression red before reverting.
- "Real entry path" means the published artifact: a package `bin` runs built `lib/bin.js` under plain `node`, exposing failures tsx masks (settle races, module resolution, swallowed load failures). The same applies to non-index runtime entries (the worker-thread sibling `lib/worker.cjs`) and singleton modules shared across bundles (`packages/sdk/server/tests/built-scope-carrier.e2e.ts`). Keep the built-artifact smokes green (`packages/examples/*/tests/built-bin.e2e.ts`, `packages/ptc-runtime/ptc-runtime-node/tests/built-lib.e2e.ts`), and assert a genuinely-missing config exits non-zero.

## Test resolution: source plane only

- Every vitest config points vite-tsconfig-paths at `tsconfig.base.json`; bare workspace imports resolve to `src` ([layout](development.md#typescript-project-layout)), never through package `exports` to built `lib/` — stale artifacts load a second copy of module singletons. Built artifacts are consumed only explicitly: `lib`-mode subprocesses and the built smokes below.

## Test subprocess launch modes

- CI and build-having lanes run every example or Cordis-config subprocess from built `lib/` through the shared dual-mode launcher; never hand-write `--import tsx`.
- Protocol and OS fixtures that skip Cordis run erasable `.ts` directly with Node — no tsx or root paths map.
- Only a test whose subject is source-path resolution may select `src`; state that contract in the test.

## When a snapshot test is required

Every non-trivial model-, protocol-, or human-visible change adds or updates a keyless scenario in the same PR through a runnable example's owning snapshot suite. Package tests, e2e assertions, mock/test-only compositions, and PR rationale do not replace the assembled transcript; extend the harness when needed. ACP automation scenarios use `examples/<name>/tests/snapshots/`, a scenario table over the [`dsh-session-snapshot`](../packages/test-support/session-snapshot/README.md) suite factory (`examples/acp-agent` is primary); `examples/headless-agent` owns the internal canonical-event JSONL snapshots and replay fixtures. The `pwsh-tool-turn` ACP scenario boots real `pwsh` and skips where it is absent. Completed interactive-terminal journeys use JSONL-driven scenarios under `apps/cli/tests/snapshots/`; transient presentation uses the package-local semantic matrix, with a PTY case when input, Loader selection, or terminal teardown changes. Browser-rendered web GUI journeys use `apps/web/tests/snapshots/`. The two SDKs project the agent loop, session lifecycle, and `SessionEventMap` independently, so changing any of those updates both: `examples/jsonrpc-agent/tests/snapshots/` owns the TypeScript client; `scripts/snapshots/python-sdk-single-exe/` owns the Python client, which only the required `python-runtime` CI job runs. New capability seams, lifecycle variants, or transcript surfaces name every coverage tier at plan time and verify the harness can express it before implementation.
