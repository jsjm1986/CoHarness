# Agent Note: SubprocessHandle exposes the spawned pid directly

Status: implemented

English | [中文](2026-12-04-subprocess-handle-pid.zh.md)

## Problem

The subprocess capability exposed no way to learn a spawned process id. Consumers that needed the pid — for example to verify that native termination targets the owning command — invented a stdout handshake: the child wrote `process.pid` into the pipe and the parent raced process exit against pipe data. On Windows that handshake is unsound in both directions: the spawn event is not an execution handshake (nodejs/node#37782), and pipe bytes are a best-effort channel the hosted-runner load can delay past any readiness deadline even while the child stays alive. A consumer-facing capability must not depend on a channel whose delivery the platform does not guarantee.

## Decision

`SubprocessHandle` publishes `readonly pid: number | undefined` as a required member, mirroring Node's `ChildProcess.pid`. The local provider forwards the spawned child pid through the managed-process launch binding; the SSH provider reports `undefined` because a remote process id carries no meaning in the local process space, and the honesty of `undefined` is preferable to a number a caller could mistake for a signalable local pid. Tests assert readiness through the handle property instead of a pipe round-trip.

## Alternatives considered

- **Keep the stdout handshake with longer deadlines.** Rejected: the pipe channel itself is the unguaranteed dependency; scaling a deadline does not create a guarantee, and the child-written pid can arrive after the parent already needed it.
- **Optional member (`pid?: number`).** Rejected: repository convention makes capability members required with an `undefined` union so implementers consciously decide rather than silently omit, matching the existing `control` member.
- **Expose the pid only on the local provider's concrete type.** Rejected: every consumer would then narrow or cast at the typed boundary, and the test that motivated the change consumes the capability interface itself.

## Consequences

Every `SubprocessHandle` implementation and test literal names its pid stance explicitly. Consumers gain a synchronous, allocation-free readiness fact that does not depend on stdio wiring. Windows-native termination tests no longer carry a pipe-delivery race, removing a class of hosted-runner-only failures whose retry cost was entire CI lanes.

## Verification

`packages/subprocess/subprocess-local/tests/native-control-deadlines.spec.ts` reads `handle.pid` directly and passes locally; the full `tsconfig.host.json` typecheck covers every implementer and test literal across the workspace.
