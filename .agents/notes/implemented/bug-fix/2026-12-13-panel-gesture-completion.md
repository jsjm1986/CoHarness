# Agent Note: Panel gesture completion

Status: implemented

English | [中文](2026-12-13-panel-gesture-completion.zh.md)

## Problem

Pointer release can repeat a constrained width. Touch cancellation and stale transitions can close a panel.

## Decision

Commit changed positions only. Keep transition listeners and fallback timers within the active phone panel.

## Alternatives considered

Reusing release handling for cancellation would turn interrupted gestures into dismissals.

## Consequences

A click preserves the preferred width. Leaving the phone layout releases pending callbacks.
