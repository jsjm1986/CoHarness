# Agent Note: Time-bounded external session sharing

Status: implemented

English | [中文](2026-12-23-time-bounded-session-sharing.zh.md)

## Problem

Users occasionally need to let an external guest or a colleague outside the current workspace inspect or collaborate inside one specific conversation—from either a personal Runtime or a standard project collaboration space—using the sharer's Runtime authority. Without single-session containment and hard expiry enforcement, granting temporary Runtime access risks leaking unrelated conversations, workspace files, credentials, settings, terminals, or documents, and leaves sharers without a clear visual signal of which conversations remain externally accessible.

## Decision

Migration [gateway/deploy/postgres/migrations/165_session_shares.sql](../../../../gateway/deploy/postgres/migrations/165_session_shares.sql) adds organization-scoped governance (`harness.session_share_policies`), time-bounded single-session grants (`harness.session_shares`, storing only SHA-256 token hashes and optional Argon2id passcodes), and guest cookies (`harness.session_share_guests`), with access-invalidation triggers emitting `shareId` and `sharePolicy` subjects to [gateway/src/access-invalidation.ts](../../../../gateway/src/access-invalidation.ts). [gateway/src/session-shares.ts](../../../../gateway/src/session-shares.ts) enforces policy toggles (`enabled`, `allowGuestLinks`, `allowPersonalShares`, `allowRwShares`), TTL bounds (300 s to 7 d), passcode rate limiting, steward-space exclusion, and fail-closed live validation.

[gateway/src/principal.ts](../../../../gateway/src/principal.ts), [gateway/src/stream-principal-leases.ts](../../../../gateway/src/stream-principal-leases.ts), [gateway/src/proxy.ts](../../../../gateway/src/proxy.ts), [gateway/src/node-service-proxy.ts](../../../../gateway/src/node-service-proxy.ts), [gateway/src/runtime-api.ts](../../../../gateway/src/runtime-api.ts), [gateway/src/server.ts](../../../../gateway/src/server.ts), and [gateway/src/admin-api.ts](../../../../gateway/src/admin-api.ts) enforce defense-in-depth containment across local and remote nodes: `/s/:token` redeems into an HttpOnly `dsh_share_session` cookie (stripping the raw secret from browser history via 302 redirect to `/?dshShare=<id>&...`), `isShareAllowedRuntimeRequest` enforces a fail-closed HTTP/WebSocket route allowlist separated by `ro` and `rw` modes, signed principals carry validated `share` claims capped by `share.expiresAt` with `canManage: false`, live proxied streams schedule hard expiry cutoffs and targeted `shareId`/`sharePolicy` revocation without disconnecting unrelated users, and `/internal/runtime/collaboration/*` restricts readability and interaction claims strictly to the shared root Session and its subagent descendants.

On the Host, [packages/context/gateway-runtime/src/index.ts](../../../../packages/context/gateway-runtime/src/index.ts), [packages/context/collaboration/src/index.ts](../../../../packages/context/collaboration/src/index.ts), [packages/context/collaboration-gateway/src/index.ts](../../../../packages/context/collaboration-gateway/src/index.ts), [packages/context/gateway-execution/src/user-terminal.ts](../../../../packages/context/gateway-execution/src/user-terminal.ts), and [packages/host/apiproxy/src/api-proxy.ts](../../../../packages/host/apiproxy/src/api-proxy.ts) validate `claims.share` on both personal and project Runtimes, filter `sessions.list`, `workspace.list`, and `events.host`/`events.mux` to the single shared session lineage, deny session creation/fork/rename/search/model-switch, workspace mutations, settings, credentials, user-document prompt attachments, terminal, desktop, and non-allowlisted Typert Remote endpoints, and report `canOpenPath: false`.

In the Web UI, [packages/client/connection/src/client/identity-fence.ts](../../../../packages/client/connection/src/client/identity-fence.ts) pins `dshShare` across `/api/*`, `/share/api/*`, WebSockets, and private download/upload URLs while avoiding principal-mismatch reload loops for anonymous guests and named recipients. Actively shared sidebar rows keep the ordinary row styling. [packages/client/ui-collaboration/src/client/](../../../../packages/client/ui-collaboration/src/client/) contributes trailing/hover/menu row indicators, a header trigger, a one-line composer notice with instant revoke, the sharer management dialog, the incoming-shares inbox in `ScopeControl`, and the isolated external view with countdown bar, `ReadOnlyComposer` for `ro` shares, and expiry overlay. [gateway/admin-ui/src/pages/SessionSharesPage.tsx](../../../../gateway/admin-ui/src/pages/SessionSharesPage.tsx) provides organization-wide policy controls and force-revocation.

## Alternatives considered

**Sharing a raw login token or project invitation temporarily.** Temporary project membership exposes every public conversation, document, and workspace mutation inside the project and does not support personal spaces or anonymous guests; dedicated single-session share grants with dual Gateway and Host containment enforce least privilege.

**Keeping the raw redemption token in the browser query string.** Leaving `dshs_...` in the SPA URL leaks the bearer secret into browser history, referer headers, and screenshots; redeeming via `POST /s/:token/redeem` into an HttpOnly cookie (for guests) or authenticated account binding (for named users) and redirecting to `/?dshShare=<uuid>` isolates the secret from client URLs.

**Showing shared state only in the leading sidebar slot.** Because completed-session green dots and running spinners occupy `sidebar.session.row.leading`, a leading icon disappears on active or finished sessions. The mark therefore lives in the trailing slot: a handshake with a label for collaboration, an offering hand with a label for read-only access.

**Tinting the whole shared row with a left accent bar.** Rejected: the bar, tint, icon, and filled badge repeated one fact and made the list visually heavy.

## Consequences

Users can delegate read-only inspection or interactive collaboration on one personal or standard-project conversation for a bounded window while administrators retain organization-wide policy switches, TTL ceilings, audit trails, and instant force-revocation. External recipients remain strictly confined to the shared conversation and its artifacts; steward maintenance spaces remain unshareable.
