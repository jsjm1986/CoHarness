# Agent Note: Touch targets and reading space in Web conversations

Status: implemented

English | [中文](2026-12-21-web-touch-reading-and-controls.zh.md)

## Problem

A card-wide preview button overlaps its file actions. A pointer can hit the wrong action even when each button is large enough. A landscape viewport also leaves less reading space than the scroll container reports when the composer floats over it. Width alone misses both wide touch screens and short windows.

## Decision

The [delivery card](../../../../packages/client/ui-deliverables/src/client/Deliverables.module.css) reserves a separate grid column for actions. The file selector and review actions keep their touch size as the header wraps. Added and deleted line counts use the theme's text colors for success and error.

The [Turn navigator](../../../../packages/client/ui-conversation/src/client/chat/TurnNavigator.tsx) uses the primary pointer to select the same row spacing for rendering, pointer lookup and scrolling the active Turn into view. Each touch button receives taps directly. The rail leaves the width handle clear. The [expanded context](../../../../packages/client/ui-conversation/src/client/chat/ContextInjectionRow.module.css) uses the measured composer overlap to set both its height limit and its bottom scroll margin.

While a model change is pending, the selected row can remain in the sheet with a zero tab index even though the row is disabled. The dialog recomputes both ends of the keyboard cycle on every Tab press, excluding disabled controls and negative tab indices. This keeps focus inside the sheet during the request as well as after it completes.

## Alternatives considered

Increasing only the button boxes leaves adjacent rows overlapping. A fixed bottom margin wastes room once the composer joins normal flow. Extending the stop confirmation timer to cover a viewport sweep also changes the time users have to cancel. The [background job scenario](../../../../apps/web/tests/background-job-list.e2e.ts) waits for the confirmation to expire before starting a separate refusal.

## Consequences

The mouse rail keeps its dense spacing. Touch users may need to scroll a long rail, and narrow gutters omit it. The review toolbar can take an extra line. None of these layout choices change recorded files, Session events or job permissions.
