# Agent Note: Bind the first history page to its migration receipt

Status: implemented

English | [中文](2026-12-12-first-page-migration-receipts.zh.md)

## Problem

A first SQLite history page can publish a supported format upgrade while fetching events. Comparing the final revision with only the original revision rejects the page even when there is no other writer.

## Decision

The stored suffix can identify the source and committed successor of its own migration. A cursorless page accepts that pair only when the source matches the initial revision and the successor matches the final observation.

## Alternatives considered

Accepting any revision change could combine events and a cursor from different generations. A blind retry can hide concurrent writes.

## Consequences

A subsequent cursor names the published successor. An unrelated revision change, stale successor or migration during a continuation remains a retryable dependency failure.
