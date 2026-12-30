# Agent Note: Preserve remote permission results and select compatible managed desktop tools

Status: implemented

English | [中文](2026-12-28-remote-permissions-and-managed-desktop-startup.zh.md)

## Problem

Changing a node qualification can invalidate the administrator's own forwarded request after the database commits. A cancellation then looks like a rejected grant. Managed Mac startup has two independent failure modes. The optional debugging backend refuses managed execution, and the default Cua Driver socket can exceed Darwin's path limit.

## Decision

The [forwarder](../../../../gateway/src/node-service-proxy.ts) recognizes the same six revisioned permission routes as [Admin](../../../../gateway/src/admin-api.ts). A user-and-node qualification notification allows those POST requests to finish. The owning Gateway validates the administrator, applies the revision check, records the decision and returns the result. Account, node and Runtime restart invalidations still cancel matching requests.

The [Developer Tools bundle](../../../../packages/experimental/inspector-profile/cordis.patch.yml) selects Session inspection for every launch. An inherited Gateway credential channel disables the debugging entry before activation. Inspector retains its independent authority checks.

The [Cua Driver provider](../../../../packages/experimental/computer-use-cua-driver-mcp/src/index.ts) measures the default socket path in UTF-8 bytes. Darwin's 104-byte field needs a terminator. For oversized managed paths, the MCP child gets an owner-only directory keyed by Runtime home. The driver daemon can outlive a client, so discovery, serving and reconnects share that directory.

## Alternatives considered

Retrying a committed grant with its old revision creates a real conflict. Suppressing plugin errors hides unrelated startup failures. One shared driver home could route a request to another Runtime's daemon.

## Consequences

Stale revisions still require a fresh read. Project environment files cannot enable debugging on a managed launch. Explicit driver arguments and the Host environment remain unchanged.
