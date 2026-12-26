# Agent Note: Readable share links and controls in narrow panels

Status: implemented

English | [中文](2026-12-26-share-link-and-compact-actions.zh.md)

## Problem

The share dialog shows a complete URL only when it creates a grant. A long unbroken URL and a fixed-height copy button competed for space on the same row. The label could wrap beyond the button. In narrow panels, long names and wide tables could also push open, manage, or revoke actions outside their visible section.

## Decision

The [share dialog](../../../../packages/client/ui-collaboration/src/client/SessionShareDialog.tsx) focuses the copy button in the receipt header. The URL occupies a selectable, wrapping block below it. The clipboard receives the original absolute URL. Grant and inbox text wraps beside the action. In the recipient bar, time remaining moves below the access mode and sharer on narrow screens.

The [Admin layout](../../../../gateway/admin-ui/src/index.css) uses the verification host table layout for browser identities, grants, queues, audit events, and share records. When the containing panel is narrow, each record stacks its labeled fields above its actions. The review toolbar can wrap after folding secondary controls into More. A wrapped plugin URL retains one continuous touch target.

## Alternatives considered

**Reserve button width alone.** The one-time URL would still be truncated. A recipient without clipboard access needs to read and select the whole URL.

**Use a horizontal scroll area for each table.** This leaves the final management action out of sight when an administrator opens the list on a phone.

## Consequences

Long entries use more vertical space. The full URL and management actions remain reachable with vertical scrolling, and each action keeps its own hit area. Browser checks measure the label inside the button and overflow inside the section because the page width can remain unchanged while a child is clipped.
