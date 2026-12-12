# Agent Note: Preserve workflow child failures through cleanup

Status: implemented

English | [中文](2026-12-12-workflow-child-failures.zh.md)

## Problem

A provider can reject a child result and then fail to release the same child. An ordinary disposal exception replaces the result error during unwinding. Both workflow combinators convert ordinary exceptions to per-item `null`, so a run can report success while the provider still owns a resource.

## Decision

The guest reports a failed child result with `AGENT_RESULT`. If cleanup fails too, the result diagnostic stays first and the error retains both causes. A cleanup failure after a resolved result raises `AGENT_DISPOSE`. Both errors propagate through `parallel()` and `pipeline()`. The host retains the failed disposal for retry, and cancellation keeps its own terminal outcome.

## Alternatives considered

Treating all stage exceptions as fatal would also stop unrelated items for ordinary script errors. Discarding a cleanup exception would leave callers unaware of a failed release.

## Consequences

The child outcome still describes its work. A completed child can belong to a failed workflow when the host cannot confirm cleanup. The caller can distinguish the two faults even when a later disposal attempt succeeds.
