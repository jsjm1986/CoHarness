# Agent Note: Isolate individual digest usage delivery failures

Status: implemented

English | [中文](2026-12-12-project-usage-replay.zh.md)

## Problem

A failed usage delivery at the head of a scheduled batch could prevent every project from reaching digest selection. A one-record batch could repeatedly select that same receipt.

## Decision

Keep failed receipts durable and continue the bounded batch. Each queue remembers the last timestamp and request ID of a full batch containing a failure. The next scan starts after that position and wraps to earlier receipts.

## Alternatives considered

Acknowledging failures would lose evidence. An unbounded drain would defeat the configured sweep budget.

## Consequences

The scheduler reports deferred receipts and continues independent digests. Direct requests still return errors. Journal query failures and changes to the active data generation stop the sweep.
