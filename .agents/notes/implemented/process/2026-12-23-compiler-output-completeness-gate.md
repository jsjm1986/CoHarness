# Agent Note: Compiler-output completeness gate

Status: implemented

English | [中文](2026-12-23-compiler-output-completeness-gate.zh.md)

## Problem

Incremental TypeScript builders trust their buildinfo and never verify that previously emitted files still exist on disk. An output removed behind the builder's back — a partial clean, a manual deletion, an interrupted concurrent write — is never re-emitted, because the builder considers the project up to date. The defect is invisible to source-plane gates, which resolve workspace imports through tsconfig `paths` to `src`, and to the release Runtime digest, which faithfully hashes whatever inventory exists: a release staged from such a workspace passes byte-for-byte verification of the same defective inventory and fails only in production module resolution. During the `coharness-20261223-unified-r8` rollout, `packages/attachment/userdoc-local/lib/types/directory-move.js` had silently gone missing in exactly this way — the same defect was present in the two preceding releases — and the `pg:deploy` module chain collapsed only inside the staged release.

## Decision

`assertCompleteCompilerOutputs` in [scripts/build-artifacts.ts](../../../../scripts/build-artifacts.ts) derives the expected output inventory from the project-reference graph alone — `ts.getOutputFileNames` over every parsed project — and fails closed when a declared output is missing or a stale output survives in an output directory, naming the offender paths. `createBuildArtifactManifest` shares the one assertion, and [scripts/build-production.ts](../../../../scripts/build-production.ts) runs it inside `verifyArtifacts`, so both a complete production build and a bare `--verify-only` pass refuse a silently defective workspace regardless of how the build was produced — including hand-serialized low-memory build chains that substitute incremental `tsc -b` for the documented `--force-emit` lane.

## Alternatives considered

**Relying on `--force-emit` in `build:production`.** The documented lane already re-emits every project, but nothing enforces that this lane is the one actually used; memory-constrained hosts serialize the build by hand with incremental compilation. Verification must not trust the build method.

**Repairing instead of failing.** The verify step could trigger re-emission, but a verifier that mutates the tree hides the defect's recurrence rate and extends what must stay a read-only inspection.

## Consequences

Each verify run pays for one project-graph parse, a few seconds beside the digest walk. A workspace whose outputs genuinely diverge must clean and rebuild, which was already the only correct recovery.
