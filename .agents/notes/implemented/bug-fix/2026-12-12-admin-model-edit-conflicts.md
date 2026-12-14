# Agent Note: Detecting stale model edits

Status: implemented

English | [中文](2026-12-12-admin-model-edit-conflicts.zh.md)

## Problem

A second administrator could replace the first administrator’s price or access change by saving a different field.

## Decision

Compare the original model row inside the same transaction that updates the catalog, roles and price history. Reject changed rows before writing.

## Alternatives considered

A provider revision would also reject an edit after changes to unrelated models.

## Consequences

Admin keeps the draft on conflict. Existing unconditional API writes remain supported.
