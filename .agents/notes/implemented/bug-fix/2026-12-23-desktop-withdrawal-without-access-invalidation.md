# Agent Note: Desktop withdrawal does not invalidate the account's access

Status: implemented

English | [中文](2026-12-23-desktop-withdrawal-without-access-invalidation.zh.md)

## Problem

Withdrawing a desktop confirmation used to emit an access invalidation for the whole account. Access invalidation aborts every in-flight forwarded operation of the account, and the withdrawal response is itself one of those operations: the notification commits inside the internal endpoint while the answer still has to climb back through the runtime read-after-write chain, so the abort always won the race. Every withdrawal — even one with nothing to withdraw — returned an empty reply within milliseconds and dropped the account's event streams and unrelated in-flight requests in every open tab. The [managed desktop execution note](../architecture/2026-09-23-managed-desktop-execution.md) documented the emission as deliberate, but the application dialog introduced by the [application, queue and operator-preview note](../feature/2026-12-22-desktop-application-queue-and-operator-preview.md) makes withdrawal a routine gesture, so the self-injury became user-visible.

## Decision

`confirmDesktop` in the [Gateway execution identity](../../../../gateway/src/execution-identity.ts) deletes the confirmation row without emitting access invalidation. The enforcement the emission was meant to accelerate never depended on it: `authorizeDesktop` re-reads the confirmation rows with their pinned qualification revisions on every driver operation and on every lease heartbeat, so withdrawal refuses the very next operation regardless, and a later regrant cannot revive the withdrawn consent. The invalidation never reached the runtime's in-flight driver operations either — it aborts only client-facing forwarded connections — so it bought no enforcement and cost the entire account's connectivity. Genuine security revocation is unaffected: disabling a qualification policy or membership still invalidates through the table triggers, which is the traffic the abort behavior exists for.

## Alternatives considered

**Emit the invalidation after the response completes.** The ordering is structural, not a race to tune: the response climbs several network hops after the committing transaction while the notification reaches listeners within milliseconds. Any delay long enough to save the response also delays enforcement past the point where the fresh reads already cover it, keeping pure collateral damage with no benefit.

**A soft invalidation that revalidates without aborting in-flight work.** No desktop consumer needs revalidation beyond what the fresh reads already provide, so extending the shared invalidation subject schema would add surface for a dead end.

## Related decisions

The [managed desktop execution note](../architecture/2026-09-23-managed-desktop-execution.md) continues to own qualification, confirmation binding and lease discipline; this note supersedes only its sentence that withdrawal emits access invalidation. The [cross-Gateway access invalidation note](../architecture/2026-09-22-cross-gateway-access-invalidation.md) owns the invalidation delivery mechanism itself, which security revocation still uses.

## Consequences

The execution-identity PostgreSQL suite pins the behavior from both sides: withdrawal leaves the organization access revision untouched, and authorization refuses immediately after withdrawal without any invalidation propagation. End-to-end verification against a live deployment showed the withdrawal request answering in milliseconds, the agent turn completing with a clean model-visible refusal, zero driver executions, and a concurrently connected event stream surviving the gesture. Administrators revoking a desktop policy still observe in-flight work stopping, because that path invalidates as before.
