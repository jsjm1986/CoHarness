# Agent Note: Keep new-session presets available across connections

Status: implemented

English | [中文](2026-12-15-new-session-preset-visibility.zh.md)

## Problem

Project settings omitted the coding view preference, so the browser could hide the picker before requesting any presets. In a personal space the main connection could invalidate an outstanding read on another computer. A failed first read left no way to retry from the new session.

## Decision

Expose the effective coding view preference as read-only in projects. A blank session reads presets after its own computer connects. Its next handshake triggers a fresh read. The client still rejects responses from a released session or a replaced connection. A confirmed local policy change also refreshes the picker.

## Alternatives considered

Assuming an unanswered preference was enabled would override the user's choice during startup. Polling every computer would add requests to idle sessions.

## Consequences

A first roster failure offers a retry. A successful empty response or a disabled policy hides the picker. Returning to the tab retries an unanswered settings read without refreshing an accepted Host document. The project cannot change the shared preference.
