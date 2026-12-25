# Agent Note: Project-runtime plugin roster coverage

Status: implemented

English | [中文](2026-12-23-project-runtime-plugin-roster-coverage.zh.md)

## Problem

Project runtimes on a freshly deployed node never started: desired state `running`, observed `stopped`, permanently. The launch stamp and `plugin-management.ts` both inject `@deepseek-ai/dsh-project-questions-gateway` into every project runtime, but the node-content release roster in `node-content-files.ts` — the whitelist of built-in plugins a node accepts — omitted it, so content validation rejected the runtime before launch. The roster is a hand-maintained mirror of a list that lives in two other places; any future addition to the injection side re-creates the same silent refusal.

## Decision

The roster entry is added, and [node-content-roster-coverage.spec.ts](../../../../gateway/tests/node-content-roster-coverage.spec.ts) closes the mirror mechanically: it derives the plugin set the launch stamp injects into a standard project runtime and asserts every entry is accepted by `NodeProjectFiles.releaseRoster()`, so the next missing mirror fails in CI instead of in production node validation. The spec exercises the real composition path — the launch stamp's own project-runtime assembly — rather than a copied list, because a copied list would re-introduce the mirroring defect it tests against.

## Alternatives considered

**Deriving the roster from the launch stamp at runtime.** One authoritative list would end the mirroring by construction, but the roster is a security whitelist — node content validation must enumerate what it accepts independently of what any launcher happens to request, or a launcher defect becomes a whitelist expansion. The test keeps the lists independent while making divergence fatal.

**A static comment cross-reference.** Comments do not execute; the defect existed precisely because the mirror was maintained by memory.

## Consequences

The spec pays one launch-stamp composition per run, a few seconds inside the gateway suite. Future injected plugins must update the roster deliberately — which is the security posture the roster exists for — but the failure now names the exact missing entry in CI rather than surfacing as an unexplained `observed=stopped` in production.
