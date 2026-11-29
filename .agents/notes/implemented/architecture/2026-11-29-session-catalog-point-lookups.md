# Agent Note: Single-Session catalog snapshots

Status: implemented

English | [中文](2026-11-29-session-catalog-point-lookups.zh.md)

## Problem

Opening a stored Session and checking a new Session ID both need one catalog entry. Fetching a Runtime’s entire catalog makes their cost depend on unrelated Sessions. Stored SQLite drafts can add event decoding for every other draft.

## Decision

A durable `stat(id)` observes one complete catalog entry in the authenticated storage scope. PostgreSQL reads the header, source revision, and content facts from one row. For a root Session, descendants can advance its content facts. Reconstructing those fields from the root’s event log could disagree with the catalog. SQLite keeps the draft marker separately and folds the selected draft’s validated event prefix in the same transaction as its revision. A local pending creation takes precedence until materialization or release.

The Gateway metadata response carries a snapshot version and an explicit content field. An older Runtime can still read the header and revision. Only a valid older response containing exactly the requested header and a revision triggers the older Gateway’s catalog lookup. That lookup supplies the whole entry at its own revision, including an intervening deletion. Cancellation, access errors, unknown versions, and invalid fields return directly to the caller.

## Alternatives considered

**Reading only a header and a revision** would discard provider-owned content facts. Reading them in a later query would allow an intervening append to associate a new count with an older revision.

**Keeping a process-local directory cache** would need invalidation after another writer appends, repairs, migrates, or deletes a Session. The existing storage indexes locate an entry directly.

## Consequences

With 4,096 synthetic Sessions, the catalog fallback returned 781,237 bytes for either a hit or a miss. The point operation returned 210 bytes for a hit and 34 for a miss. For one Session it returned 207 bytes on a hit, eight more than the catalog envelope. SQLite with 24 stored drafts of seven events each previously decoded 168 rows for both requests. The point lookup decodes seven for the selected draft and zero for the miss. The provider tests check equal content facts across append and reopen and verify that only a valid old Gateway response lists the catalog.

See the [persistence service](../../../../packages/session/session-persistence/README.md), [Gateway provider](../../../../packages/session/session-persistence-gateway/README.md), and [SQLite provider](../../../../packages/session/session-persistence-sqlite/README.md).
