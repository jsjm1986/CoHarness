---
kind: upgrade-guide
description: Windows Session writers use a file lease, and direct persistence class imports use named exports.
---

# Upgrade Session persistence providers

English | [中文](guide.zh.md)

## Change

On Windows, JSONL writers now open `session.lock` with a file sharing restriction. Earlier writers used a named semaphore and do not participate in that file lease. Sessions keep their existing format.

The default SQLite and Gateway exports mount Cordis plugins. Code that constructs the implementation directly or uses it as an instance type imports the named class.

## Migration

1. On Windows, stop every earlier Session writer using the same JSONL root before starting a new writer there. If you roll back, stop the new writers first. Leave existing Session files and directories in place.
2. For direct class access, use `SqliteSessionPersistence` from `@deepseek-ai/dsh-session-persistence-sqlite` or `GatewaySessionPersistence` from `@deepseek-ai/dsh-session-persistence-gateway`. Use the default export for `ctx.plugin()`.
3. Start the updated Runtime, open an existing Session, and confirm a new event is saved across a restart.
