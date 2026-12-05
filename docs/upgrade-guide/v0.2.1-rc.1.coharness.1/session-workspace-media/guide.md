---
kind: upgrade-guide
description: "Managed Host file previews require the Session ID and a workspace file path."
---

# Managed Host file preview requests

English | [中文](guide.zh.md)

## Change

The managed `GET /api/file` and `HEAD /api/file` routes now require a Session ID. The caller needs read access to that Session, and the requested media file must belong to its workspace. This affects integrations that construct preview URLs for a Gateway-managed Host. The bundled Web client supplies the Session ID.

Remote extensions now register Session routing policies in the Cordis composition that uses them.

## Migration

1. Add the original Session ID as `sessionId` to each preview request. Pass the absolute workspace file path as the existing `path` parameter. Encode both values as URL query parameters.
2. Send the request through the same Runtime connection as the Session. Check that `HEAD` returns the media headers and `GET` loads the preview for a member who can read the Session.
3. For an extension that calls `registerRemoteSessionPolicy`, pass its plugin Context as the first argument. Register the policy in each Host or Client composition that routes the endpoint. Check that unloading the plugin removes its registration.
