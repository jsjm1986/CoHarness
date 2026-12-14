# Agent Note: Enter in the selection popup

Status: implemented

English | [中文](2026-12-13-popup-enter-ownership.zh.md)

## Problem

The popup handled Enter during composition and while its retry button had focus.

## Decision

Use the input method composition state and leave button activation to the browser. The search field keeps its normal selection behavior.

## Alternatives considered

Disabling Enter throughout the popup would remove keyboard selection from search.

## Consequences

Users can finish composing search text and retry failed reads with the keyboard.
