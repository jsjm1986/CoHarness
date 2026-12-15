# Agent Note: Settings acknowledgments after writer cleanup

Status: implemented

English | [中文](2026-12-13-settings-write-receipts.zh.md)

## Problem

The file lock can report an error after the settings value and its revision have changed.

## Decision

A completed transaction that persisted a document keeps its result. The file provider reports the lock failure separately in its log.

## Alternatives considered

Treating every completed callback as a commit would also accept a failed cleanup during preparation.

## Consequences

Callers avoid repeating a committed edit. A later write still needs to acquire its own lock.
