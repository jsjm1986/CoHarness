# Agent Note: Task tab cleanup

Status: implemented

English | [中文](2026-12-13-schedule-tab-binding-cleanup.zh.md)

## Problem

A stale window could remove a newer task binding.

## Decision

Compare both the observed page and task with the stored entry before removing it. Preserve other tabs.

## Alternatives considered

Replacing the whole document from the local layout discards changes made in other windows.

## Consequences

Previously stored changes survive cleanup. Simultaneous storage writes remain non-atomic.
