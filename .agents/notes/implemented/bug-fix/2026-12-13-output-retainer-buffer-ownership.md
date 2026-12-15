# Agent Note: Retained output owns its bytes

Status: implemented

English | [中文](2026-12-13-output-retainer-buffer-ownership.zh.md)

## Problem

A small typed array can reference a much larger buffer and can change if its producer reuses that buffer.

## Decision

Copy the retained prefix and suffix ranges. Empty retired slots immediately and trim the first live suffix chunk with a view of its owned bytes.

## Alternatives considered

Copying the entire sliding window on every push would make the work per byte grow with the configured budget.

## Consequences

A partial chunk may retain up to one extra suffix window. Input buffers can be reused after push.
