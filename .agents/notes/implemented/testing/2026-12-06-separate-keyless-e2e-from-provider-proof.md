# Agent Note: Separate keyless e2e integration suites from credentialed provider-proof runs

Status: implemented

English | [中文](2026-12-06-separate-keyless-e2e-from-provider-proof.zh.md)

## Problem

`vitest.e2e.config.ts` matched every non-web `*.e2e.ts` file across `packages/`, `apps/cli/`, and `examples/`. That single glob had two opposite costs: 25 pure keyless Loader, process, and protocol integration suites (such as `teardown-loader.e2e.ts`, `lease.two-process.e2e.ts`, `cache-loader.e2e.ts`, and `web-agent-shutdown.e2e.ts`) ran only inside the credentialed `provider-proof` job instead of keyless CI, hiding deterministic regressions from keyless local checks and `node-24-consumers`; meanwhile `provider-proof` redundantly re-executed all 56 `*.expected.e2e.ts` files and all 15 `built-bin-smoke` files that `node-24-consumers` had already verified.

## Decision

[Keyless e2e membership](../../../../scripts/keyless-e2e-suites.ts) and [vitest.keyless-e2e.config.ts](../../../../vitest.keyless-e2e.config.ts) now own two keyless Vitest projects: `integration` (the 25 keyless integration suites, invoked by `pnpm run test:e2e:keyless`) and `built-smoke` (the 15 `built-bin-smoke` suites, dropping the stale deleted `source-tool.built.e2e.ts` entry). [run-gates.ts](../../../../scripts/run-gates.ts) runs `keyless-e2e` with `DSH_EXAMPLE_MODE=lib` after `build` in `ci-consumers`, `ci-consumers-scoped`, `ci-primary`, `ci-linux-primary`, and `check-all`, and runs `built-bin-smoke` through `--config vitest.keyless-e2e.config.ts --project built-smoke`. `vitest.e2e.config.ts` excludes `**/*.expected.e2e.ts`, `KEYLESS_INTEGRATION_E2E_SUITES`, and `BUILT_BIN_SMOKE_SUITES`. [e2e-tier-separation.spec.ts](../../../../scripts/e2e-tier-separation.spec.ts) enforces that every `*.expected.e2e.ts` file is owned by `vitest.expected.config.ts` and rejects any newly added pure keyless `*.e2e.ts` file left only in `vitest.e2e.config.ts`.

## Alternatives considered

**Rename all 25 keyless `*.e2e.ts` files to `*.spec.ts`.** Rejected because those suites spawn real Loader and process trees that belong outside the instrumented unit coverage partitions, and renaming 25 paths would churn historical documentation links and tsconfig references unnecessarily.

**Leave all keyless suites inside `vitest.e2e.config.ts` and run `test:e2e` in keyless CI.** Rejected because `test:e2e` mixes live-provider self-skipping files, Chromium inspector tests, and opt-in SSH/PostgreSQL tests that require distinct runner setup.

## Consequences

Keyless contributors and `node-24-consumers` now run all 25 keyless integration suites on every pull request in under 30 seconds without API credentials, while `provider-proof` skips 95 already-verified keyless suites and stays focused on live-provider and opt-in environment suites. Adding a new pure keyless `*.e2e.ts` test requires registering it in `scripts/keyless-e2e-suites.ts`, enforced by unit CI.
