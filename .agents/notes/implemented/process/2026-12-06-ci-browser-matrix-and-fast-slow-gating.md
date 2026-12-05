# Agent Note: Complete CI Playwright browser matrix, focused Admin UI dependencies, and static-first proof gating

Status: implemented

English | [中文](2026-12-06-ci-browser-matrix-and-fast-slow-gating.zh.md)

## Problem

Three recurring CI infrastructure failures caused red runs unrelated to product regressions or burned expensive runners on doomed commits: (1) `web-verification` installed `chromium webkit` (missing `firefox`) and `full-audit` plus `web-snapshot-sweep` installed only `chromium` while `admin-responsive-pages.e2e.ts` and `gateway-entry-pages.e2e.ts` default to `chromium,webkit,firefox`, and `admin-responsive-pages.e2e.ts` ran all 18 viewports sequentially inside one 180-second `it()` block with a full `/login` navigation and password hash per viewport; (2) `web-verification` installed `gateway/admin-ui` dependencies only when `web_groups` contained `settings`, skipping them when `web_scenarios` selected focused `admin-*.e2e.ts` or `plugin-administration.e2e.ts` runs while `run-gates.ts` omitted `admin-build` for `admin-*.e2e.ts` scenarios absent from `sharedInputs`; and (3) `release-pack`, `vendor-pack`, `native-pack`, `sandbox-proof`, `provider-proof`, and `pi-ai-proof` depended only on `pr-scope`, burning multi-OS runners and live DeepSeek API tokens even when `node-24` static checks failed. Additionally, `runLoaderSmoke` killed hanging processes with immediate `SIGKILL` and omitted launch command and signal details from timeout errors.

## Decision

[CI workflow](../../../../.github/workflows/ci.yml) now installs `chromium webkit firefox` in `web-verification`, `full-audit`, and `web-snapshot-sweep` under a refreshed `playwright-browsers` cache key, keeps all 18 Admin viewports active on `full-audit` and `web-snapshot-sweep` (`DSH_ADMIN_VIEWPORTS` unset) with a 240-minute job budget, and leaves hosted PR narrowing unchanged on `web-verification`. [admin-responsive-pages.e2e.ts](../../../../apps/web/tests/admin-responsive-pages.e2e.ts) now runs each viewport in its own `it()` block, reuses per-browser authenticated `storageState` across isolated per-viewport contexts instead of repeating `/login` 360 times per engine, and sets a 25-second page timeout for loaded 2-vCPU runners. `Install Admin browser dependencies` and [run-gates.ts](../../../../scripts/run-gates.ts) now both trigger for `settings` groups, `admin-*.e2e.ts`, and `plugin-administration.e2e.ts` focused scenarios. The six multi-OS and credentialed proof callers (`release-pack`, `vendor-pack`, `native-pack`, `sandbox-proof`, `provider-proof`, `pi-ai-proof`) now declare `needs: [pr-scope, node-24]`, mirroring `windows-native`, while keeping every required job mandatory in `verify-pr-results.ts`. [runLoaderSmoke](../../../../packages/test-support/loader-smoke/src/index.ts) now terminates timed-out children with `SIGTERM` followed by a 500ms `SIGKILL` fallback and includes the launch command and termination signal in timeout errors. [ci-workflow.spec.ts](../../../../scripts/ci-workflow.spec.ts) pins the browser matrix, Admin dependency condition, unnarrowed sweep viewports, and proof gating.

## Alternatives considered

**Restrict `full-audit` and `web-snapshot-sweep` to Chromium only or narrow `DSH_ADMIN_VIEWPORTS` to four widths.** Rejected because post-merge sweeps are the only CI lane exercising WebKit, Firefox, and all 18 Admin viewport widths without self-hosted or enterprise runner overrides; splitting per-viewport tests and reusing `storageState` eliminates the 180-second timeout without dropping any viewport or browser engine.

**Gate `node-24-coverage` and `node-24-consumers` on `node-24`.** Rejected because healthy PRs run those Linux lanes in parallel with `node-24` on the critical path; gating only the multi-OS packaging, sandbox, and real-API proofs avoids adding latency to green PRs while stopping wasted cross-OS and token-spending runs on red static checks.

## Consequences

Post-merge `master` sweeps and focused Admin UI PRs no longer fail on missing Firefox/WebKit binaries, missing `gateway/admin-ui` dependencies, or 18-viewport stacked 180-second test timeouts while keeping full 3-engine x 18-viewport coverage; failed `node-24` static checks stop burning multi-OS and real-API proof runs while preserving 100% of required acceptance checks for every mergeable PR; and hung Loader smokes report command, signal, and flushed stdio.
