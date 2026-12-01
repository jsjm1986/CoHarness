# Agent Note: Required Gateway plugin tests

Status: implemented

English | [中文](2026-09-17-required-gateway-plugin-tests.zh.md)

## Problem

Gateway plugin suites outside the root Vitest include patterns need explicit required CI execution; plugin-only changes also need Gateway integration checks.

## Decision

Root [`test:plugins`](../../../../package.json) and the required CI checks use one list of Vitest configs in [`run-gates`](../../../../scripts/run-gates.ts). The list covers `dsh-directory-guard`, `dsh-model-governance`, and `dsh-steward-tools`. Each config uses root [`tsconfig.base.json`](../../../../tsconfig.base.json) source paths and [`standardDecoratorPlugin`](../../../../vitest.shared.ts). The [scope policy](../../../../scripts/ci-scope-policy.json) selects the Gateway lane for changes under any of those plugin directories.

## Alternatives considered

**Gateway-only execution.** Rejected because the [standalone Gateway lane](../process/2026-09-15-standalone-gateway-lane-source-resolution.md) does not execute the plugin suites.

**Hand-maintained source aliases.** Rejected because root source paths already own workspace resolution; the shared decorator transform supports the reached sources.

## Consequences

Plugin failures block the owning aggregates without depending on built workspace output. The standalone Gateway lane retains its separate integration role.

## Testing

[`run-gates.spec.ts`](../../../../scripts/run-gates.spec.ts), [`ci-workflow.spec.ts`](../../../../scripts/ci-workflow.spec.ts), and [`ci-pr-scope.spec.ts`](../../../../scripts/ci-pr-scope.spec.ts) cover local and CI suite selection, failed child processes, workflow ownership, and plugin-prefix selection. Packaged plugin loading and deployed shutdown require separate verification.
