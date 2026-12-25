# Agent Note: Keep turn time across collaboration and history paging

Status: implemented

English | [中文](2026-12-21-collaborative-turn-time.zh.md)

## Problem

A collaborator joining a long turn may receive a page starting after `turn/start`. [The original display](../feature/2026-08-03-web-turn-run-time.md) then measured time since mount. Two devices could also disagree by their local clock offset even with that event loaded.

## Decision

The [AgentLoop projection](../../../../packages/core/agent-loop/README.md) keeps one latest interval and a running sum of closed intervals. Its client value changes only at turn boundaries. This replaces the mount fallback and gives the latest footer a usable pair even when the start is outside the page. A stop or failure contributes its logged interval. Time spent waiting within a turn counts once, including parallel tools.

The [history reply](../../../../packages/host/apiproxy/README.md) timestamps an open turn after cache lookup. Live starts supply their own time, and re-subscribing to running work refreshes the sample even at the same sequence. [Session scope changes](../../../../packages/client/runtime/README.md) preserve receipt time. The visible clock advances locally, pauses updates in hidden documents and checks for sleep on return. Only an open statistics dialog ticks the total.

## Alternatives considered

**Fetch pages back to the start.** Read and rendering costs grow with the number and size of intervening messages.

**Broadcast the elapsed seconds.** A silent tool call would keep every participant's network and session store active. Ticking only the visible reading avoids this traffic.

## Consequences

The [Web scenario](../../../../apps/web/tests/conversation-elapsed.e2e.ts) uses synthetic paged history and two viewers with different device clocks. A received sample trails the Host by delivery time. A legacy Host can still supply an in-window event, with device clock accuracy. Missing evidence leaves the running indicator visible without a duration.

Projection version 4, including [message positions](2026-12-21-running-history-reentry.md), replaces the previous checkpoint on the ordinary restore path. An older checkpoint may require a full fold to recover the total. The Session event format stays unchanged. No elapsed seconds are persisted.
