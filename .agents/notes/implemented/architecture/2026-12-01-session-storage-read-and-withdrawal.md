# Agent Note: Bound Session reads and drain checkpoint writes

Status: implemented

English | [中文](2026-12-01-session-storage-read-and-withdrawal.zh.md)

## Problem

Physical Session logs can expand during decoding. A failed or interrupted read must leave the committed log intact. Projection checkpoints can become unreadable after a unit state change, and shutdown can begin while an accepted checkpoint waits for the log to flush.

## Decision

JSONL bounds physical file reads, total decoded bytes and header decoding. The limit applies during migration verification as well as foreground reads. SQLite bounds each row's payload and source references, and the reverse committed-boundary scan skips rows whose physical type cannot establish a turn end. Both backends report a read limit as `too-large` before recovery modifies the record that exceeded it.

Projection-cache writes join their storage domain's owner drain. A cold read whose cached state cannot be restored folds the authoritative events from the start. A separate table holds checkpoint keys derived from Session IDs that require filename encoding.

## Alternatives considered

**Check only the file size on disk.** Compressed files can decode to a substantially larger representation, and the decoded header has its own budget.

**Truncate a row or frame when it exceeds the read budget.** The configured limit cannot establish that the committed data is corrupt. Refusal preserves the data for a reader with an appropriate budget or for inspection.

## Consequences

Existing JSONL generation names and filename-safe checkpoint keys remain readable. A deployment with larger valid JSONL logs can raise `maxReadBytes`. Checkpoint retirement can wait for the same persistence barrier as an ordinary checkpoint.
