# Agent Note: Event streams subscribe when opened

Status: implemented

English | [中文](2026-08-17-event-stream-open-subscription.zh.md)

## Problem

The API Proxy originally installed `events.mux` and `events.host` listeners when each method was called. The collaboration ACL integration moved asynchronous visibility initialization into async-generator bodies. Async generators do not execute until their first pull, so an admitted connection could call a stream opener, delay consumption briefly, and lose every Session or Host increment committed during that interval. The mux view test exposed the same timing error when a Session was created, appended, and disposed before iteration began.

A resumed Session can replace hundreds of retained system prompt nodes synchronously when it starts a request series. In the default history window of the 500-turn Chromium fixture, the first live turn queued 512 durable events and 512 `contextBreakdown` projections. The next breakdown frame hit the 1,024-item queue limit with 378,026 bytes buffered and ended the stream.

## Decision

Both event-stream methods remain single-consumer async generators, but the API Proxy starts each generator through one internal `openStream` adapter before returning it. The adapter retains the first pending result for the eventual consumer and delegates `next`, `return`, and `throw` to the same generator. Listener registration and collaboration initialization therefore begin at method invocation, matching the carrier's stream-open lifecycle, while frame delivery remains pull-based.

The two stream implementations use the same adapter. ACL filtering, initialization queues, principal expiry, abort handling, and cleanup stay owned by their existing generators; the adapter changes only when their work begins. A caller that returns the iterator still reaches the generator's cleanup path.

The Client ends the generation on its own abort signal. It withdraws both reads, asks their iterators to return, and ignores their late output. A pending custom iterator cannot hold the replacement handshake.

This timing rule extends the project collaboration decision in [Project collaborative conversations](../feature/2026-08-15-project-collaborative-conversations.md): authorization may delay publication, but it must not create an unobserved interval after the Host has admitted the stream.

Each `contextBreakdown` frame carries a complete display value and its Session sequence. The mux queue keeps the newest unread breakdown for each Session at that frame's publication position. The count and byte limits apply to the frames still waiting, and ordered durable events and control frames use their own queue entries.

## Verification

API Proxy tests cover a mux stream opened before a Session is created and disposed, plus a Host stream that receives a Session addition committed before its first pull. Collaboration tests continue to cover increments committed while the initial ACL batch is pending and stream closure at principal expiry.

The mux projection regression sends 550 system-message replacements and checks every durable sequence, the latest breakdown for each of two Sessions, and the preserved publication order. A separate test checks that 1,025 unread durable events still close the mux with a terminal error.

## Alternatives considered

**Require every caller to pull before performing work.** Rejected because the public opener already represents stream admission, and carrier scheduling must not become part of event-delivery correctness.

**Move every listener and snapshot operation outside the generators.** Rejected because that would duplicate setup and error handling across both streams. Starting the existing generators preserves one lifecycle owner and the established cleanup paths.

**Increase the queue limit.** The number of projected changes can grow with the restored history. A higher limit would retain more full snapshots whose values have already been superseded.

## Consequences

Calling `events.mux` or `events.host` immediately begins subscription and authorization work. Both streams buffer changes within the item and byte limits until consumers pull. Mux consumers receive the latest unread breakdown for each Session and receive durable events in publication order.
