# Agent Note: Fit Session statuses in the space between header controls

Status: implemented

English | [中文](2026-12-28-session-header-statuses.zh.md)

## Problem

The same pane can host a Workbench selector, translated view tabs, project sharing controls and optional utilities. Their combined width changes independently of the window. Plugins that each budget their status against the entire pane can obscure the conversation title or a neighboring control.

## Decision

The Session header keeps the status dot and lineage beside the current title. A single chat keeps its view tabs and title on one line. The title uses the Workspace row’s hover scroll. When the controls leave too little room for the title and lineage, the header moves secondary actions into the status menu. The plugins keep their desktop layout. Visible metadata queries the remaining title width. While the desktop menu is closed, metadata is hidden and tools query the same header row they would occupy inline. A narrower measurement could hide a label and keep switching the tools between both positions. The [status slot](../../../../packages/client/ui-conversation/README.md) retains the renderer's list order. Its first entries report live activity and computer identity.

The header measures occupied entries at their natural width. Only overflow reserves space for the counter. Each registration folds as a unit, including plain text and sibling elements. Hidden items stay mounted and leave the focus order. If a resize would fold a focused status, the dropdown opens around it.

The dropdown uses the original list. Inline entries keep their measured positions while folded entries form a scrollable column below the header. Each plugin controls its content, actions and lifetime. The button shows a single cue from the optional state declaration. Its footprint stays constant as states change. Counts for all reported states remain in the accessible label and dropdown.

While open, the list handles unclaimed Escape presses from its header or the page background. The browser targets the page when a focused plugin control disappears or becomes disabled. Nested controls and input methods have priority. Closing with Escape returns focus to the list button without scrolling.

On phones, the view tabs and lineage share one row with the status, action and utility slots. The header measures the whole list before reserving a menu button. It fits entries in order, allowing a small action to stay visible after a wider entry folds. The portal keeps the controls mounted and clears phone folding when it moves them back to the desktop toolbar. A single chat omits the Workbench selector. The [Workbench](../../../../packages/client/ui-workbench/README.md) retains its pane tabs and exit menu while active. The cross-chat plugin places its details above the composer on phones.

## Alternatives considered

**Separate window breakpoints for each plugin.** A new contribution can invalidate every other contributor's estimate.

**A second list in an overflow menu.** Rendering twice duplicates subscriptions and can reset a control when its placement changes.

## Consequences

The renderer and plugin registry need no additional ordering API. The header depends on the renderer's list-item anchors and observes list and state changes. Only folded controls require an extra tap. The visible tab background can stay shallow while the full row accepts taps.
