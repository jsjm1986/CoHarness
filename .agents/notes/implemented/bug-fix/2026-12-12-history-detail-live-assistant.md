# Agent Note: Live answers during history detail fills

Status: implemented

English | [中文](2026-12-12-history-detail-live-assistant.zh.md)

## Problem

Replacing both views with durable history removed live chunks and could expose a message still awaiting stream settlement.

## Decision

Bound detail pages to the original window. Merge visible chunks at response time and leave staged messages to the live stream.

## Alternatives considered

Reinitializing the stream from a history page would lose the active attempt and its next chunk index.

## Consequences

Both views retain the answer while older details arrive. The step end retires retained chunks normally.
