# Agent Note: Workspace Session order during a save

Status: implemented

English | [中文](2026-12-13-workspace-order-preview.zh.md)

## Problem

A failed reorder could leave an unsaved order in the sidebar and in the next view.

## Decision

Keep a pending order per group in the view. Persist a Workspace Session order only after acceptance. On rejection, discard the preview and show a warning.

## Alternatives considered

Writing the order immediately and then rolling it back would expose an unconfirmed order to other views.

## Consequences

The user sees the drop immediately. A pending save does not change the order restored on the next visit. Local groups keep their existing storage policy.
