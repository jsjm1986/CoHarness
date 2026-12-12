# Agent Note: Testing runner and Worker entry points inside the host process

Status: implemented

English | [中文](2026-12-12-in-process-runner-and-worker-tests.zh.md)

## Problem

Vitest imports the subprocess runner with `import.meta.main` set to false. A separate Node process exercises direct startup, but its execution does not contribute to the host's V8 coverage. The browser Worker also needs a parent port, and the PTC host needs a child that can coordinate output, cancellation and completion.

## Decision

The [runner entry](../../../../packages/subprocess/subprocess-local/src/bin.ts) passes Node's main-module flag, the process and its existing callback to the internal `startRunnerEntry` function. This keeps selector ownership testable in both launch modes and leaves the [packaged executable](../architecture/2026-09-22-packaged-exe-worker-dispatch.md) free to supply its own selector.

Browser tests use a real message channel with fixture browser operations. PTC tests drive the host through the in-memory child transport, including deadlines and the binding error descriptor. The first oversized log settles the evaluation synchronously. The same settlement check rejects late output from both native streams and RPC, so a second overflow flag would duplicate that state.

## Alternatives considered

**Rely on process smoke tests alone.** They establish that Node can resolve and start a runner but leave the imported callback and selector handling outside the host's coverage.

**Expose a new launcher on the public runner export.** That would commit packaged callers to a second startup interface for a choice Node already makes.

## Consequences

The internal dispatcher adds a function call on module load. Its tests observe selector removal, argument forwarding and failure reporting without invoking platform launchers. The isolated source startup test still checks the real Node entry. Browser installation and native process ownership require separate integration checks.
