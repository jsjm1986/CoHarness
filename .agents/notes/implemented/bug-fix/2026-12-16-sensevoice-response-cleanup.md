# Agent Note: Preserve transcript errors when releasing a response reader

Status: implemented

English | [中文](2026-12-16-sensevoice-response-cleanup.zh.md)

## Problem

When the transcript exceeds the byte limit, cancelling the remaining response can fail. A rejected cancellation in the cleanup block replaces the original error and prevents the reader from releasing its lock.

## Decision

Cancel only when the reader stops early because the response exceeds the byte limit. Preserve the size error if cancellation rejects. Release the lock in a separate `finally` block on completion, read failure and early termination.

## Alternatives considered

Releasing the lock alone would leave an oversized response free to keep producing data. Cancelling after a read failure adds a second failure path for an already errored stream.

## Consequences

Callers can distinguish an oversized response from a failed read. The byte limit, transcript format and worker lifecycle stay unchanged.
