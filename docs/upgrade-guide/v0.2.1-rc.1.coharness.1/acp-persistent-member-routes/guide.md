---
kind: upgrade-guide
description: "Named ACP Providers use independent persistent-member routes and binding files."
---

# Persistent members of named ACP Providers

English | [中文](guide.zh.md)

## Change

ACP Providers with `resume: true` share the historical `acp-member` route and `acp.jsonl` binding filename in the release you are upgrading from. Named Providers get separate routes and files after the upgrade. The default `acp` Provider keeps the historical route and filename.

## Migration

1. Find the `@deepseek-ai/dsh-subagent-acp` entry in your `cordis.yml` with `resume: true` and a `providerName` other than `acp`. If it owns members recorded on the historical route, set `legacyMemberRoute: true` in that entry and preserve its `stateDir`. The single historical route can serve only one Provider. If several named Providers shared the same file, determine ownership from your durable ACP transcripts before selecting the historical owner.
2. Restart the runtime and send a follow-up to an existing member. Confirm that the ACP agent resumes the same session. New named Providers can use their own routes and binding files without compatibility settings.
