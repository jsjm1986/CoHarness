---
kind: upgrade-guide
description: "Standalone Web document storage now defaults to $DSH_HOME/documents instead of ~/documents."
---

# Upgrade standalone Web document storage root

English | [中文](guide.zh.md)

## Change

The Web bundle [`cordis.patch.yml`](../../../../packages/bundle/web-app/cordis.patch.yml) now sets `uploadRoot: !!js dshHomePath('documents')` on `userdoc-local`. Previously, standalone launches left `uploadRoot` unset, which resolved to `~/documents` and aliased the user's personal `~/Documents` folder on case-insensitive macOS APFS volumes. Because `uploadRoot` is now set explicitly, [`LocalUserDocStore`](../../../../packages/attachment/userdoc-local/src/index.ts) does not auto-migrate files from `~/uploads` or `~/documents`. Managed Gateway launches are unaffected.

## Migration

1. Stop any standalone `dsh web` process before moving files.
2. Copy existing standalone uploaded documents (only the dated subdirectories created by `dsh`, not unrelated personal files in macOS `~/Documents`) into `$DSH_HOME/documents` (default `~/.dsh/documents`).
3. Alternatively, override `userdoc-local.config.uploadRoot` in a local overlay if you want to keep a custom document directory.
4. Start `dsh web` and confirm uploaded documents appear in the Documents panel.
