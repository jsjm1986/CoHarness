---
kind: upgrade-guide
description: Project Client inspection binds manifests and replies to the authenticated event stream.
---

# Reconnect project inspection clients

English | [中文](guide.zh.md)

## Change

Project inspection reads live Client manifests for the verified executing member. Each event stream receives its own `@deepseek-ai/cordis/inspect-connection` announcement.

## Migration

1. Upgrade the managed Host and Client together and reload project pages.
2. An independent Client waits for the announcement and passes its `connectionId` to `syncInspectManifest` and `resolveInspectQuery`. Discard it at disconnect and publish again with the next announcement.
