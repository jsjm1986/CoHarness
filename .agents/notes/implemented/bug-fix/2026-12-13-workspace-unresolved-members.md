# Agent Note: Workspace membership during directory lookup failures

Status: implemented

English | [中文](2026-12-13-workspace-unresolved-members.zh.md)

## Problem

A directory lookup failure temporarily hides a Session. Renaming its Workspace could then remove it from the recorded order.

## Decision

Keep unresolved directory lookups separate from known invalid members during writes. The read view still requires a matching directory.

## Alternatives considered

Blocking a rename until every directory can be checked would also block unrelated changes.

## Consequences

Members reappear in their previous position after a successful match. A confirmed mismatch can still be pruned.
