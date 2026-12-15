# Agent Note: Visible conversation controls

Status: implemented

English | [中文](2026-12-13-conversation-visible-state.zh.md)

## Problem

Keyboard width steps used an invisible preference. Wheel forwarding ignored units and focus changes could leave all panes collapsed.

## Decision

Use the displayed width for keyboard changes and accessible values. Convert wheel units at the destination and keep the active pane expanded.

## Alternatives considered

Overwriting the stored width whenever a column shrinks would lose the user's wide layout.

## Consequences

Resizing remains reversible. Closing a focused pane reveals the next conversation.
