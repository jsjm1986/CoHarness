# Agent Note: Retain the active conversation history window

Status: implemented

English | [中文](2026-08-24-live-conversation-history-retention.zh.md)

## Problem

The browser uses a bounded history tail to reduce the cost of re-entering a long conversation. A live gap repair reused the tail installer, and an active session therefore lost already-rendered rows and exposed the `Load earlier` control while the model was still producing output. The optimization changed the visible transcript instead of only reducing work at a later re-entry.

## Decision

A staged session opens a conversation tail. When a running turn needs more context, a cancellable background read prepends earlier pages without delaying the model or the live stream. The [bounded live window](2026-09-03-bounded-live-window-and-incremental-reconnect.md) limits automatic reads. The browser keeps every continuous page on failure.

Leaving the staged session clears only the browser event window and invalidates its in-flight history work. Queue state, pending interactions, projections, running status, and the Session object remain resident. Re-entry reuses a verified recent tail when available. Switching between Chat and Trajectory tabs does not leave the stage.

Gap repair merges the recovered tail, omitted spans, and buffered live events by sequence into the existing window. A continuous merge keeps the loaded prefix. A disjoint tail can replace the window after a bounded join fails. History mutations share one serialized operation so automatic expansion, manual paging, detail fill, and gap repair cannot publish competing windows.

The browser publishes `historyWindowMode` as `tail`, `expanding` or `live`. [Chat during a run](2026-12-21-running-history-reentry.md) allows manual paging from a partial tail. Trajectory offers its paging control when idle.

## Alternatives considered

**Only hide the older-page control while running.** This would conceal the missing prefix without restoring it, leaving the active transcript incomplete and making the control reappear after the turn.

**Expand the history synchronously before sending the prompt.** Waiting for every older page would delay model admission on the public path and make history latency part of the turn's critical path.

**Keep the old `installWindow()` behavior for gap repair.** A recovery tail is a suffix probe, not a new stage entry. Replacing the window discards reader state and recreates the reported defect.

**Keep complete windows across every session switch.** This avoids re-reads but defeats the intended re-entry cost bound and retains unbounded browser memory across navigation.

## Consequences

The active transcript remains readable while output streams, including when a mux gap requires recovery. Background history work uses the conversation tier, yields between pages, and is aborted when the stage changes, so it does not add a request per chunk or block the model. A temporary history failure leaves a usable current window and a manual recovery path.

Session persistence and model context remain independent of the browser window.

Browser checks cover streaming, reading position and returning to a running session.
