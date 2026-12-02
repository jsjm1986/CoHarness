# Agent Note: Remote request and stream ownership

Status: implemented

English | [中文](2026-12-02-remote-request-and-stream-ownership.zh.md)

## Problem

Managed browser file previews and Typert Remote calls can stay reachable while the plugins that authorize them change. A stream can also hold a grant, a runtime subscription, or a codec namespace after its owner has shut down.

## Decision

A managed file preview names its Session and uses the workspace file reader. Session access, directory policy, and file version are checked before bytes leave the Host. Managed Typert calls require the active Host policy before lookups and again at publication. Each view-only desktop handshake follows both peers through ServerInit before the display filter begins.

A stream owner retains its listeners, timers, and admitted work. Closing stops new requests and cancels or drains the existing work before releasing dependencies. Terminal owners reserve one cleanup operation before signalling revocation, since provider abort listeners can synchronously request the same cleanup. A published GUI process remains independent of the request that launched it.

## Alternatives considered

**Authorize the absolute preview path in Connection.** Connection knows the browser and Runtime, while the workspace reader knows the Session's cwd, SSH realm, and directory policy. Applying a second path rule in Connection would leave those sources of authority out of the decision.

**Keep the RFB filter on the client bytes alone.** Security framing depends on the server's offer and challenge. The two peers also agree on the exact transition to client messages.

**Rely on sibling plugin disposers to start in the right order.** Each sibling begins independently. A consumer can still need its namespace, provider, or storage handle to finish draining.

## Consequences

Independent Hosts retain trusted file previews. Managed clients include Session routing in preview URLs. A stream that loses its owner or exceeds a protocol limit ends and can be reopened under current authorization.
