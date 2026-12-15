# Agent Note: Folder and file pagination

Status: implemented

English | [中文](2026-12-13-directory-page-limits.zh.md)

## Problem

Direct child folders could consume an entire response regardless of page size.

## Decision

Page matching folders and files in one sequence and count them separately. Consumers that enumerate files alone request file pages.

## Alternatives considered

Separate cursors would require clients to reconcile two page positions.

## Consequences

Folder-only pages remain navigable. Older responses can omit the folder count.
