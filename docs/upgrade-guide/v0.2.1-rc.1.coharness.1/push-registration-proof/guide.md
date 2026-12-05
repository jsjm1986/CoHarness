---
kind: upgrade-guide
description: Android push registrations have per-account limits and require ownership proof to move between accounts.
---

# Android push device registration

English | [中文](guide.zh.md)

## Change

Gateway permits up to `HGW_PUSH_MAX_DEVICES` registrations per account, default 16. A device already registered to an account can renew at capacity. Moving a device token to another account requires the server's previous registration ID.

## Migration

1. Upgrade the Android Web bundle and Gateway together. A custom client retains the last accepted registration ID locally and sends it as `previousRegistrationId` when registering. The Gateway returns 409 when a transfer lacks proof or the target account is full.
2. Remove obsolete devices when a legacy account already exceeds the limit. Existing entries remain removable. Completion notifications use the most recently updated registrations up to the configured delivery limit.
