# Agent Note: Review summary availability

Status: implemented

English | [中文](2026-12-13-review-summary-read-state.zh.md)

## Problem

Users could lose file links when comparison was hidden and had no retry after a temporary summary read failure.

## Decision

Share the comparison setting between turn components. Represent read errors separately from unavailable summaries.

## Alternatives considered

Reloading the workspace to retry a single read loses the active selection.

## Consequences

The selected review can retry its own read. Explicit deliverables retain priority.
