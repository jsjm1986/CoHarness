# Agent Note: Enforce exact workspace override coherence in preflight and hold overridden packages in Dependabot

Status: implemented

English | [中文](2026-12-08-workspace-override-coherence-and-dependabot-hold.zh.md)

## Problem

[`pnpm-workspace.yaml`](../../../../pnpm-workspace.yaml) pins unconditional exact `overrides` entries such as `zod: '4.4.3'` (because 4.5+ changed the `~standard` schema typing consumed by `mcp-client`), `js-yaml: '5.5.0'`, and `micromark-util-types: '2.0.3'`. Dependabot's npm updater does not read or edit `pnpm-workspace.yaml` `overrides`. As observed on PR #412 (`zod` `4.4.3` to `4.6.7`), Dependabot rewrote 74 workspace `package.json` manifests to `^4.6.7` while `overrides.zod: '4.4.3'` held `pnpm-lock.yaml` at `4.4.3`; `pnpm install --frozen-lockfile` still installed `4.4.3`, `pr-scope` admitted all 36 CI lanes (~435 runner-minutes), and `release-pack` (`verify-npm-install-layout.ts`) then failed deterministically with `ETARGET: No matching version found for zod@^4.6.7` alongside `subagent-claude-code.spec.ts`. Separately, PR #411 exposed two Windows coverage issues: a default 1 s `vi.waitFor` timeout in JSONL migration tests under V8 coverage I/O, and `windows-native` downloading `windows-coverage-shard-*-${{ github.run_attempt }}`, which omitted shards that already succeeded on attempt 1 during `gh run rerun --failed` and failed with `ENOENT` on the missing shard manifest.

## Decision

1. Hold every directly declared package pinned by an unconditional exact semver override in `pnpm-workspace.yaml` (currently `zod`, `js-yaml`, and `micromark-util-types`) across all three semver tiers (`version-update:semver-major`, `version-update:semver-minor`, `version-update:semver-patch`) in [`.github/dependabot.yml`](../../../../.github/dependabot.yml), and enforce this rule dynamically in [`scripts/dependency-upgrade-policy.spec.ts`](../../../../scripts/dependency-upgrade-policy.spec.ts) from `pnpm-workspace.yaml` and `pnpm-lock.yaml` so any future exact override requires an explicit Dependabot hold.
2. Extend [`scripts/verify-dependency-cohorts.ts`](../../../../scripts/verify-dependency-cohorts.ts) (`pnpm run verify-dependency-cohorts`, executed in `pr-scope` before lane selection and in `pnpm run constraints`) to verify that every workspace manifest range for an unconditionally exact-overridden package is satisfied by the override version and matches its lockfile resolution, rejecting manifest-vs-override split-brain in under a minute.
3. Widen default 1 s `vi.waitFor` timeouts to 10 s in [`packages/session/session-persistence-jsonl/tests/migration-lifecycle.spec.ts`](../../../../packages/session/session-persistence-jsonl/tests/migration-lifecycle.spec.ts) and [`migration-verifier.spec.ts`](../../../../packages/session/session-persistence-jsonl/tests/migration-verifier.spec.ts) so Windows V8 coverage disk I/O does not spuriously fail worker-admission checks.
4. Update `windows-native` in [`.github/workflows/ci.yml`](../../../../.github/workflows/ci.yml) to download `pattern: windows-coverage-shard-*` with `merge-multiple: false`, teach [`scripts/coverage-partitions.ts`](../../../../scripts/coverage-partitions.ts) (`resolveCoverageArtifactRoots`) to pick the highest numeric run attempt per shard index while verifying unique per-partition manifest and blob ownership, and enforce the download configuration in [`scripts/ci-workflow.spec.ts`](../../../../scripts/ci-workflow.spec.ts).

## Alternatives considered

- **Accept Dependabot's `zod` PR by editing `subagent-claude-code.spec.ts` alone.** Without migrating `mcp-client` off the `4.4.3` `~standard` typing and removing `overrides.zod`, `pnpm-lock.yaml` stays on `4.4.3` and `verify-npm-install-layout` fails with `ETARGET`.
- **Hardcode a static list of held packages in `dependency-upgrade-policy.spec.ts`.** A static list silently goes stale whenever a maintainer adds a new unconditional exact override in `pnpm-workspace.yaml`; deriving the required holds directly from `pnpm-workspace.yaml` and `pnpm-lock.yaml` closes the gap permanently.
- **Drop `${{ github.run_attempt }}` from Windows shard artifact names with `overwrite: true`.** Overwriting artifacts destroys per-attempt diagnostic history; keeping attempt-scoped uploads and resolving the highest numeric attempt per shard in `coverage-partitions.ts` handles normal runs, `--failed` shard or merge reruns, and full reruns cleanly.

## Consequences

Dependabot no longer opens doomed PRs for exact-overridden workspace dependencies, `pr-scope` rejects any manifest range incompatible with an exact workspace override before launching expensive CI lanes, upgrading an overridden package such as `zod` happens explicitly together with removing or updating its `pnpm-workspace.yaml` override, and `gh run rerun --failed` on Windows coverage shards or `windows-native` reuses earlier passing shards without mixing stale attempts. This decision extends [controlled dependency upgrades](2026-10-08-controlled-dependency-upgrades.md) alongside [the pnpm pin-coherence preflight note](2026-12-08-pnpm-pin-coherence-preflight-and-dependabot-hold.md).
