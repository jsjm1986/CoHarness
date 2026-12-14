# Agent Note: Catalog readers and pending updates

Status: implemented

English | [中文](2026-12-13-catalog-observers-and-invalidation.zh.md)

## Problem

Two menus can observe one parent. A Cordis inventory change can also arrive while the previous read is outstanding.

## Decision

Count each open menu once per parent. Coalesce inventory changes during a read into one subsequent read and discard invalidated results.

## Alternatives considered

A set of parent IDs loses independent observers. Sharing a pending promise alone can lose later updates.

## Consequences

The last menu releases its pending refresh. A connection reset clears any queued inventory read and invalidates previous replies.
