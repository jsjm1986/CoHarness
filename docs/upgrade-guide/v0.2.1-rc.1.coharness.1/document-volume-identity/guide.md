---
kind: upgrade-guide
description: "Managed document SQLite schema 4 and native filesystem UUIDs require matching Gateway and native packages."
---

# Preserve managed document identity across remounts

English | [中文](guide.zh.md)

## Change

Gateway-managed document metadata uses SQLite schema 4 and private domain marker version 2. Writable opening migrates schemas 2 and 3; immutable backup verification remains read-only. macOS stores descriptor-derived filesystem UUIDs alongside original directory inodes. An unchanged volume and directory permit device-number normalization without replacing document incarnations, creators, trash actions, pending changes or delivery cursors. Copies and changed volumes require verified restore. Hosts without persistent UUIDs retain strict device/inode checks.

Older stores can acquire persistent volume evidence on writable open after a device-number change. Automatic recovery requires the original domain identifier, matching recorded directory and database inodes, and current descriptor-derived UUIDs. An existing recorded UUID must still agree. Maintenance write admission also applies to marker upgrades and remount normalization. Earlier workers cannot read schema 4. Session JSONL format and public document references are unchanged.

Gateway scopes also retain their registered private object-store location when ancestor permissions change. The protected inventory must identify exactly one public, metadata and files path per scope; missing or conflicting locations cannot reopen an existing store. Pending first installation carries `preparing: true` in the existing scope binding; use matching Gateway code until its creator or recovery installer completes.

## Migration

1. Stop Gateway document writers and runtimes. Preserve each current scope's public documents, private metadata, retained files and incomplete uploads together. Keep verified backups immutable, and preserve retired scopes independently.
2. Upgrade Gateway, `@deepseek-ai/dsh-userdoc-local`, and matching `@deepseek-ai/node-addon-system` JavaScript and native payloads together. The native operation requires version 0.1.4 or later; preserve the platform and libc selection. Start the Gateway only after the matching files are present.
3. For a legacy device-number refusal, keep writers stopped. If every storage location supplies a persistent filesystem UUID, an authorized offline operator may call `recoverDocumentIdentityMount(locations, { databasePath, entries })` for the current active scope. `databasePath` must name the original metadata member in an independently verified pre-remount deployment backup; `entries` must retain that snapshot's original absolute membership, object witnesses, sizes, modification times and SHA-256 digests. Every currently recoverable version must still match. The recovery preserves later purge history and partial uploads. Missing UUIDs or evidence, or changed current versions, require a complete compatible restore; never rewrite device numbers manually, downgrade SQLite or remove private markers.
4. After successful recovery, start a fresh managed runtime. Confirm document incarnations and creators, retained trash and owned partial-upload progress survive restart. A different account must still be unable to resume another account's upload. On interruption, keep the scope unavailable and retry with the same independent evidence. See the [provider's recovery rules](../../../../packages/attachment/userdoc-local/README.md).
5. Preserve `document-identity-roots.jsonl` and `document-identities/.scope-bindings/` with the document backup. For a location refusal, keep that scope unavailable while an authorized operator compares the original registered paths and physical identities with independent evidence. Repair only a proven registration error or perform verified restore; never adopt an empty substitute or rewrite the stored inode.
