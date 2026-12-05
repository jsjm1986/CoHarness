---
kind: upgrade-guide
description: "Custom Settings providers move resource setup and teardown to lifecycle hooks."
---

# Upgrade custom Settings providers

English | [中文](guide.zh.md)

## Change

`SettingsProvider` owns Cordis publication and drains accepted writes before closing provider resources. Custom subclasses with a `[Service.init]` override must move their resource setup and teardown to the provider hooks.

## Migration

1. Move any setup after `yield* super[Service.init]()` to `protected start(): Promise<void>`. Move its yielded cleanup to `protected close(): Promise<void>`.
2. For shared storage, override `withWriteTransaction(operation)`. Acquire the writer lock, read and publish the latest document, and await `operation()` before releasing the lock. `persist(ns, section)` runs inside this callback.
3. Mount and unload the provider with a dependent plugin. Verify that shared writes preserve independent fields and that an admitted write settles before storage closes. Existing settings files require no data migration.
