# Agent Note: Task edits during catalog refresh

Status: implemented

English | [中文](2026-12-13-schedule-text-refresh.zh.md)

## Problem

A local name draft could take the revision of a concurrent rename.

## Decision

Preserve the initial value of each edited text field. When both copies diverge, require an explicit choice before saving.

## Alternatives considered

Rejecting every catalog refresh would also block edits to unrelated fields.

## Consequences

Users can keep the draft or restore the saved values. The Host still compares the entire record.
