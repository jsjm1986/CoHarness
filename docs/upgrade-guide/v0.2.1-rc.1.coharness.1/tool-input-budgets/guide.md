---
kind: upgrade-guide
description: File mutation preflight, MCP responses and Windows process capture have explicit byte limits.
---

# File and tool input budgets

English | [中文](guide.zh.md)

## Change

File edit, text move and whole-patch preflight share the filesystem provider's `editMaxBytes` limit (16 MiB by default). An oversize preflight fails with `FS_TOO_LARGE`. Streamable HTTP MCP applies `maxResponseBytes` to decoded responses and individual events on a persistent GET stream. Windows ACL sandbox capture applies `maxOutputBytes` independently to stdout and stderr and stops the process Job when either exceeds the limit. Both limits default to 16 MiB.

## Migration

1. Split large preflight operations into separate tool calls, or set a reviewed `editMaxBytes` on the filesystem provider for known workloads. Each operation must fit the limit before it publishes changes.
2. Page large MCP results or set `maxResponseBytes` on the HTTP server entry. For Windows commands that produce large results, redirect bulk output to an authorized file or set `maxOutputBytes` on the ACL sandbox provider.
