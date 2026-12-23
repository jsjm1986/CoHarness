# Agent Note: Session-shares runtime scope routing

Status: implemented

English | [中文](2026-12-23-session-shares-runtime-scope-routing.zh.md)

## Problem

Creating a share from a project-space Web UI session returned 403, and project sessions never rendered the amber shared-row treatment, badge, or sharer warning. Both symptoms share one root: the gateway resolves `/account/api/session-shares*` through `selectedContext()`, which reads the `dshRuntime`/`dshTarget` query parameters and falls back to the caller's personal runtime when they are absent. Two client defects conspired to omit them. The identity fence's `scopeSensitive()` did not list the session-shares paths, so fenced fetches did not await runtime readiness for them; and the shares transport built bare paths with no target parameters at all. Worse, the store layer stripped session ids through `bareShareSessionId()` *before* calling the transport, destroying the runtime-qualified key — the only reliable evidence of which runtime owns the session — before the one layer that constructs the URL could use it.

## Decision

[session-shares-client.ts](../../../../packages/client/ui-collaboration/src/client/session-shares-client.ts) scopes explicitly instead of relying on fence timing: a `scopedPath()` helper parses the original session id with `parseClientSessionKey` and, when the key carries a runtime or project target, applies `addressRuntimeUrl` to attach `dshRuntime`/`dshTarget` to `loadForSession` and `createShare` requests. The store layer passes the original qualified id through to the transport and the transport performs wire bare-id stripping itself, so scope evidence survives to the point of use. The identity fence's `scopeSensitive()` in [identity-fence.ts](../../../../packages/client/connection/src/client/identity-fence.ts) additionally covers `/account/api/session-shares`, `/account/api/session-shares/summary`, and the revoke path, so every shares request — including the summary that drives the amber row treatment — awaits runtime readiness and carries the pinned target regardless of which component initiated it.

Regression coverage in `identity-fence.client.spec.ts` asserts the three newly sensitive paths receive scope parameters, and `session-shares.client.spec.tsx` drives runtime-qualified keys built with the real `clientSessionKey` format (`dsh-session:v2:` prefix) through the store into the transport.

## Alternatives considered

**Relying on the fence alone.** Adding the paths to `scopeSensitive()` makes the lazy `globalThis.fetch` transport pick up pinning eventually, but the fence pins the *page* runtime — a viewer scoped to a project or a cross-runtime session still needs per-request targeting derived from the session key. The fence is necessary (ordering) and insufficient (targeting), so both layers changed.

**Scoping at the call components.** Teaching every share button and summary consumer to pass its space down duplicates resolution logic across the UI and invites drift when a new caller appears; the session id already carries the answer, so resolution belongs at the transport boundary.

## Consequences

The transport now owns two responsibilities — wire-id stripping and scope attachment — that previously leaked into the store; callers must pass qualified ids rather than pre-stripped ones, which the type system cannot enforce because both are strings. The fence addition is additive surface with no behavioral cost for personal-runtime sessions, whose resolved target matches the fallback the gateway already applied.
