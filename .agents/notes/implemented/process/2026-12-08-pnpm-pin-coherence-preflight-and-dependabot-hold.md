# Agent Note: Enforce pnpm pin coherence in preflight and hold automated Dependabot pnpm bumps

Status: implemented

English | [中文](2026-12-08-pnpm-pin-coherence-preflight-and-dependabot-hold.zh.md)

## Problem

[`scripts/pnpm-runtime-component.spec.ts`](../../../../scripts/pnpm-runtime-component.spec.ts) and [`scripts/primary-runtime/prepare.spec.ts`](../../../../scripts/primary-runtime/prepare.spec.ts) require one synchronized `pnpm` version across four manifest fields (`package.json` `packageManager` and `devDependencies.pnpm`, `native/system/package.json` `packageManager`, and `packages/boot/plugin-manager/package.json` `devDependencies.pnpm`) plus `pnpm-lock.yaml`. Dependabot's npm updater only edits `devDependencies.pnpm` and `pnpm-lock.yaml` and never edits `packageManager` fields. As observed on PR #405 (`11.28.10` to `11.28.11`), every automated `bundled-pnpm` proposal failed deterministically across Linux, Windows, and macOS only after `pr-scope` admitted all 36 expensive CI lanes (~435 runner-minutes), while occupying one of the two weekly npm pull-request slots until manually closed.

## Decision

1. Hold all `pnpm` semver tiers (`version-update:semver-major`, `version-update:semver-minor`, `version-update:semver-patch`) in [`.github/dependabot.yml`](../../../../.github/dependabot.yml) and remove the `bundled-pnpm` group, enforced by [`scripts/dependency-upgrade-policy.spec.ts`](../../../../scripts/dependency-upgrade-policy.spec.ts). Synchronized `pnpm` upgrades are applied explicitly across all four manifests and `pnpm-lock.yaml` (starting with `11.28.10` to `11.28.11`, superseding PR #405).
2. Extend [`scripts/verify-dependency-cohorts.ts`](../../../../scripts/verify-dependency-cohorts.ts) so `pnpm run verify-dependency-cohorts` (executed in `pr-scope` before lane selection and in `pnpm run constraints`) checks all four `pnpm` manifest pins and both lockfile importers alongside Vitest cohort coherence, failing fast in under a minute whenever any partial `pnpm` drift occurs.

## Alternatives considered

- **Keep `bundled-pnpm` active in Dependabot and add a workflow that pushes `packageManager` commits onto bot PRs.** Mutating PR branches from CI requires write tokens or `pull_request_target` privileges, weakening the workflow security posture for a single toolchain pin.
- **Relax `pnpm-runtime-component.spec.ts` so `packageManager` and `devDependencies.pnpm` may diverge.** Divergence splits the CI installer's pnpm version from the bundled runtime payload version shipped inside the Python SDK and tested by `plugin-manager`.
- **Leave `verify-dependency-cohorts.ts` Vitest-only and rely on `pnpm-runtime-component.spec.ts` during full coverage.** A manual partial bump would still pass `pr-scope` and waste hundreds of runner-minutes across full Linux, Windows, and macOS lanes before failing.

## Consequences

Dependabot stops opening doomed `bundled-pnpm` pull requests and preserves its npm PR capacity for actionable dependency updates, while `verify-dependency-cohorts` rejects any partial `pnpm` pin drift before expensive CI lanes start. This decision partially supersedes [the bundled-pnpm component note](2026-10-07-pnpm-is-a-bundled-runtime-component.md) and [controlled dependency upgrades](2026-10-08-controlled-dependency-upgrades.md) on automated minor and patch `pnpm` proposals while keeping the pnpm 12 migration checklist, Vitest grouping, and weekly cadence unchanged.
