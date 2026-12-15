# Agent Note: One decision per Forge restoration wait

Status: implemented

English | [中文](2026-12-14-forge-restoration-decision.zh.md)

## Problem

The [Forge panel](../../../../packages/experimental/client-ui-forge/README.md) lets a waiting message resume after restoring its worktree or returning to the project. A second call can reach the same wait after its promise settles but before the waiting task resumes. Only the first decision reaches the worker, leaving the second caller waiting for work that will never start.

## Decision

A restoration wait stops accepting work synchronously when it takes a decision or receives cancellation. Only accepted work gets a completion promise. The controller uses its existing maintenance check for other requests.

## Alternatives considered

**Share the first completion promise.** The requests can name different actions. Completion of one action would incorrectly report success for the other.

## Consequences

An overlapping caller gets `forgePanel/session-busy` while the Agent owns the wait. A failed action reports its own error and opens a new wait if the Agent is still waiting. Callers must retry explicitly.
