---
kind: upgrade-guide
description: "The SSH connection requires a protocol 4 helper for grouped path metadata inspection."
---

# Upgrade the installed helper to SSH protocol 4

English | [中文](guide.zh.md)

## Change

`dsh-ssh` moves from protocol 3 to protocol 4. The SSH filesystem provider checks an authorized path's components and target metadata in one request. A connection to a protocol 3 helper fails during startup even if its installed entry still matches `helperHash`.

## Migration

1. Update the local SSH packages and install the matching [helper archive or script distribution](../../../../packages/ssh/ssh/README.md) on each configured target.
2. Set `helper` to the installed entry and `helperHash` to its lowercase SHA-256 digest. For script installations using an external PTC bootstrap, update the paired `launch.bootstrapPath` and `launch.bootstrapHash` if the bootstrap changes.
3. Open a new SSH-bound Session and preview a file in its Workspace to verify the handshake and metadata request.

For a Windows client, install a protocol 4 helper that negotiates loopback TCP streams and update its digest. An earlier protocol 4 helper can still serve Linux and macOS clients over Unix sockets. Windows clients require key authentication and server permission for loopback TCP forwarding.
