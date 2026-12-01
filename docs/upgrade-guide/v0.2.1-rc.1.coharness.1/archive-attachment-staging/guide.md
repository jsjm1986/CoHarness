---
kind: upgrade-guide
description: Gateway archive cleanup stages retired attachments and verifies their identity before discarding them.
---

# Prepare private archive staging

English | [中文](guide.zh.md)

## Change

Control-plane migration 153 captures the length and SHA-256 for newly queued shared-store attachments. Gateway stages attachments in its state directory before physical cleanup. Existing read paths and archive retention still apply.

Migration 155 quarantines legacy cleanup records missing the original digest or byte length. The record and any remaining file or staged data stay available for operator review. Treat a current file as the original only when independent evidence identifies it.

## Migration

1. Confirm `HGW_STATE_ROOT` belongs to the Gateway account and is private. The `archive-file-staging` directory must share the attachment's rename-capable filesystem. Different mounts and subvolumes may defer physical removal.
2. Preserve staging state when restarting or replacing Gateway. A pending task can own a staged file even when a newer file occupies its previous path. Review the cleanup queue's error and retain both files until the referenced path is reconciled.
