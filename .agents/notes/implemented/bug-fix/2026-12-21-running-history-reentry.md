# Agent Note: Recover recent questions and steps when returning to a running turn

Status: implemented

English | [中文](2026-12-21-running-history-reentry.zh.md)

## Problem

The [retained history window](2026-08-24-live-conversation-history-retention.md) can start inside a tool call. Neither a message count nor a byte target guarantees an opening question. An incomplete turn could hide all its steps behind a control rendered only after completion. A tool anchor also made navigation treat the missing opening as loaded.

## Decision

[AgentLoop](../../../../packages/core/agent-loop/README.md) keeps only the positions needed for the open and previous turns alongside [turn timing](2026-12-21-collaborative-turn-time.md). The [Host](../../../../packages/host/apiproxy/README.md) extracts bounded text from the same authorized snapshot used for the tail. The physical page cut decides whether to include it. A preview never creates a message, an editable action or a model input. Since including an opening can remove three excerpts, a larger page can cost fewer bytes. The encoder checks that transition before searching each range. A cold read can include synthetic interruption events only for the stored revision it read.

[Chat](../../../../packages/client/ui-conversation/README.md) retains verified excerpts for the matching turn through completion. A new turn or loss of access invalidates them. Actual messages replace them by sequence. Whole-turn folding requires a completed turn with a control. Groups follow the selected detail mode and their expanded state controls actual visibility.

The [runtime](../../../../packages/client/runtime/README.md) stops the [bounded automatic walk](2026-09-03-bounded-live-window-and-incremental-reconnect.md) when it reaches recent turn starts and publishes the first continuous page promptly. Reader requests can continue from partial progress. The navigation target is the start sequence, even if a later tool is already visible. A verified in-memory tail can keep the automatic prefix on return. A live gap takes priority. The client reuses contiguous pages during repair and extends the last navigation marker only across uninterrupted tool progress. An explicit loss of access clears both the visible and reusable history. The [Sidebar Browser](../../../../packages/client/ui-sidebar-browser/README.md) also subscribes to identity changes when the runtime briefly creates a store to prune a departing Session. Retiring these subscriptions with the store keeps future identity updates independent of the number of earlier switches.

Losing access to an open child session also invalidates its visible history and cached tail. The Host can report that the child disappeared or no longer belongs to its parent. Only a refusal for the current window can withdraw that history. A late reply for an earlier window or a temporary read failure leaves the current transcript intact.

A cold read ending at a stored turn end can replace an outdated checkpoint after the complete log and page agree on revision and cursor. Synthetic closers remain in memory. An explicit denial on a root or parent-addressed child also clears the queue and projection values and blocks delayed history frames until the next open.

## Alternatives considered

**Request enough pages to cover any turn.** Tool output can grow without a fixed bound. This also charges short conversations for older messages already outside the reader’s view.

**Use the navigation index as the transcript.** Sampling may omit an adjacent turn. Waiting for the index would also put a separate read on the first display path.

## Consequences

The [Web scenario](../../../../apps/web/tests/conversation-elapsed.e2e.ts) checks a physical byte cut, paused loading, return and manual recovery. A long turn can still need repeated clicks. A response containing an indivisible group can exceed a byte threshold. Unsupported content and older Hosts can leave previews absent. The manual control remains available. The Session event format is unchanged.
