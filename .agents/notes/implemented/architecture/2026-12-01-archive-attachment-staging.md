# Agent Note: Stage archive attachments before physical cleanup

Status: implemented

English | [中文](2026-12-01-archive-attachment-staging.zh.md)

## Problem

An archive purge leaves attachment cleanup to its owning Gateway. Another process can update the attachment name while the cleanup worker verifies it.

## Decision

Gateway owns the attachment cleanup queue and a private staging directory under its node state. The archive purge transaction records the attachment path, length and SHA-256 where the stored metadata identifies one byte version. Conflicting versions keep all distinct digest and length pairs in a quarantined queue entry for that archive and path. A conflicting path also revokes an existing cleanup lease. Predecessor tasks without the original digest and length are quarantined with their remaining data. A published project also requires the current workspace and stored byte version.

Governance rebuilding inventories classify the byte evidence as node-owned because a replacement governance database cannot confirm the originating file. Existing rebuilding points keep the inventory bound to their source schema.

The filesystem receipt binds an organization, computer, storage schema and cleanup task to its source and sampled file version. Its private placeholder keeps an unexpected directory from moving during a leaf operation. A move retains the parent identities and permits replacement only at the private placeholder. Gateway verifies the staged object and bytes and checks the database references again before discarding those bytes. Restoration uses an exclusive rename. If the original name is occupied, the staged object is kept and the queue reports the refusal.

## Alternatives considered

**Recheck the public path immediately before removal.** The recheck still leaves a gap between verification and removal.

**Use the first stable read as the missing evidence.** The bytes at the path may belong to a newer attachment by then.

## Consequences

The staged name and receipt survive process exit. Before discarding bytes, Gateway commits a filesystem receipt that allows a retry to recognize a completed discard after a lost database response. Database acknowledgement allows removal of the empty receipt. If a database commit succeeds without acknowledgement and the row is absent on retry, the small receipt can remain in private state. Staged bytes with a pending cleanup or conflict remain tracked for investigation. A source on a different mount or subvolume is deferred when the system cannot perform the move atomically. An unresolved quarantined task still counts toward the unverified attachment inventory when publishing a shared project on its owning node.

## Evidence

Regression tests exercise the shared and node-local PostgreSQL queues with interrupted commits, committed responses lost to the worker, and reuse of the original path. The native fixture exits a worker after its file move and checks that a fresh worker discards the retired payload while preserving the later attachment.
