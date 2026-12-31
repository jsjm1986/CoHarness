---
description: "Shell plugin: three-column AppFrame with drag handles, ctx.layout viewing-state service (navigation + panels)"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-layout

English | [中文](README.zh.md)

The shell owns one three-column AppFrame, resize geometry, and narrow-screen drawers. The three column slots in the `root` scope are `sidebar`, `main`, and `rightbar`. When no global panel is selected, the keyed `main` slot displays its default entry, `conversation`. The frame also hosts the floating layer and mobile header actions. The four-session Workbench remains the sole center conversation container; [ui-sidebar-right](../ui-sidebar-right/README.md) owns auxiliary tabs, splits, and visibility, while the frame consumes its presentation reports and allocates space. Column widths and resize strips take their final positions immediately, so restoring a panel does not reflow conversation text through intermediate widths. The theme presenter owns color scheme, alias tokens, font sizes, font lists, and document metadata.

The frame publishes `data-viewport` and `--dsw-viewport-height` for narrow panes and on-screen keyboards. Every width mode caps its height at the visible viewport while respecting its parent’s height, so a landscape keyboard also reduces medium and wider layouts. Medium mode keeps the navigation rail and overlays the auxiliary panel; compact mode uses a left drawer and fullscreen auxiliary panel. Fullscreen panels use the measured frame width and remove the normal panel inset, including in embedded frames. Scrim and Escape dismissal delegate to the tab owner instead of maintaining another visibility state. Selecting a global panel dismisses the compact drawer, including reselecting the current panel. Closing the navigation drawer restores focus to its topbar control. A closed compact drawer remains mounted but inert, including descendants that explicitly set visibility; opening, resizing out of compact mode and unmounting release only the frame’s inert hold. Frame widths are transient; the sidebar owns Session-tab restoration.

`shell.mobile.header.context` renders tab-wide identity beside the compact header title and above the center when the sidebar is a collapsed rail, including before a Session is selected. Session actions remain in `shell.mobile.header.actions` and require a selected Session. Global panels provide their localized title through `shell.mobile.header.title`, keyed by their main-panel id; the compact header reads the retained Session title only while the Conversation is selected.

The sidebar keeps its component owner across viewport modes, preserving open Settings portals and unsaved form state when the device rotates across the compact breakpoint. A sidebar drag uses the releasing pointer’s final position. Cancellation, loss of pointer capture and unmount discard any queued frame. A click without horizontal movement preserves the preferred width.

In the three-column desktop layout, an open auxiliary panel reserves space beside the composer even before the selected Session's first message.

The compact drawer observes touches beginning within the frame's leftmost 24 pixels without placing an invisible hit surface over content. Touch starts and stationary taps retain their native behavior. Opening gestures begin on content outside interactive controls, so movement during a tap on an edge control still allows its click. The first move towards the drawer's destination reserves the gesture when horizontal displacement exceeds vertical displacement; visible movement starts only beyond 12 pixels. An initial vertical or opposite-direction move remains with the content, as does non-edge horizontal scrolling. Cancelling a gesture restores its starting state; changing viewport mode or unmounting removes listeners and pending transition cleanup.

The `/client` exports are the plugin body (`apply`/`inject`), `LayoutController`, and the owner-share interfaces, including `MobileHeaderActionOwnerProps`. AppFrame, the panel store, and the concession solver remain package-internal.

`layout.openDetails(sessionId, target)` delegates a tool call to the sole auxiliary-panel owner; `target.callId` fixes the call independently of chat selection. `layout.focusRightbar(sessionId)` changes only the auxiliary target, preserving the center pane selection. Leaving that Session after it is selected releases the frame target; the sidebar then shows the newly selected conversation's retained tabs. The panel reports visibility, track reservation, and fullscreen presentation to the frame; collapsing it does not end a Host Session.

The compact header reserves touch targets for registered actions and up to half of the title area for the computer name. The title uses the remaining width.

## Summary

This package provides the Web GUI's three-column AppFrame, edge-column widths, and `ctx.layout` presentation control. The right column concedes space before the center; its occupant renders fullscreen while the frame retains the wide-screen track underneath. The theme presenter owns color scheme, alias tokens, font sizes, font lists, and document metadata. Layout state resets on reload.

## Table of Contents

- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="model-experience"></a>
## Model Experience

None, as the layout shell manages browser viewing state; nothing here reaches a model request.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

- **Panel widths are transient** — reload restores their defaults; the sidebar restores account-scoped Session tabs, visibility, and splits.
- **Insufficient space collapses the auxiliary panel** — the frame reports available room and the tab owner applies the collapse; a width preference does not imply visibility.
- **No scroll anchoring during squeeze reflow** — layout changes may move the reader's viewport.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>

The `shell.mobile.header.context` owner supplies `compact`: true in the phone header and false beside a collapsed desktop sidebar. Contributions use it to avoid repeating identity already present in a Session header.
