# Agent Note: Report observable state and preserve text limits

Status: implemented

English | [中文](2026-12-15-review-state-and-text.zh.md)

## Problem

A repeated selection can leave a model or plan unchanged. A nested result can still be waiting for its enclosing call. A worker can stop while part of a response remains in memory. In each case a message based on the last action alone can misstate what the user can rely on. A separate risk arises when a display limit falls inside a character.

## Decision

Use the confirmed state for feedback. Reselecting a model preserves its explicit reasoning effort. Plan mode reports whether the session already records it as active. The Team mode warning covers either selection until the save is confirmed. A pending structured result remains provisional. The Inspector marks a response interrupted after its headers as incomplete and retains its available bytes. The copy control discards feedback from an earlier selection.

Keep the existing unit for each text limit. A UTF-16 prefix ends before a split surrogate pair, and the SDK keeps only complete UTF-8 characters inside its byte budget. Truncation changes the preview alone. Startup and job diagnostics preserve their original failure even when its text cannot be formatted.

## Alternatives considered

Changing the selection or retrying an operation to match the confirmation would introduce side effects. Counting code points everywhere would change existing limits and could exceed byte budgets.

## Consequences

A preview can end slightly below its limit. Combining sequences can still span the cut. Inspector startup and shutdown deadlines above the timer maximum are rejected during configuration. An interrupted response can have a terminal event and an incomplete body at the same time.
