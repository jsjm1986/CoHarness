---
description: "Context plugins add information to model requests. The default selection depends on the profile."
kind: "package-group"
---

# context/ — request-context extensions

English | [中文](README.zh.md)

These plugins add context to model requests without defining tools. The `dsh-agent-spine-demo` bundle includes `agent-instructions` by default and lets the bundle configuration disable it.

| Package | Role | ctx key |
|---|---|---|
| [`session-reference/`](session-reference/README.md) | Bounded snapshots of other sessions | `ctx.sessionReferenceResolver` |
| [`file-reference/`](file-reference/README.md) | File-reference discovery seam and `@file` grammar | `ctx.fileReferences` |
| [`file-reference-local/`](file-reference-local/README.md) | Local-filesystem file-reference provider | — |
| [`time-context/`](time-context/README.md) | Current-time and elapsed-time context | — |
| [`tmux-context/`](tmux-context/README.md) | tmux location context | — |
| [`agent-instructions/`](agent-instructions/README.md) | Workspace-instruction context | — |
| [`userdoc-context/`](userdoc-context/README.md) | Admitted context for user-uploaded documents | `userdoc/attached` |
| [`harness-dev-context/`](harness-dev-context/README.md) | The harness checkout and Web GUI URL as runtime context, keeping the system prompt stable across processes | — |

Session references are documented in [docs/subsystems/session-reference.md](../../docs/subsystems/session-reference.md); the [`agent-instructions` decision record](../../.agents/notes/implemented/feature/2026-06-24-workspace-context.md) owns its per-agent/session isolation and lifecycle split.

## Summary

Context plugins add workspace instructions, `@file` completion, bounded session references, the current time and the agent’s tmux location without defining tools. `dsh-base` enables `agent-instructions` by default. A profile patch can disable it. Web also includes `session-reference` and `file-reference-local`. Injected instructions and references persist as user messages and participate in replay and compaction. Each package README describes its behavior.
