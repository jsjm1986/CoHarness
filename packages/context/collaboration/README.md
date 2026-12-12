---
description: "Project collaboration Service Definition for DeepSeek Harness"
kind: "package-reference"
---

# @deepseek-ai/dsh-collaboration

English | [中文](README.zh.md)

Service Definition for authenticated [project collaboration](../../../.agents/notes/implemented/feature/2026-08-15-project-collaborative-conversations.md). Consumers capture one request-bound authority instead of reading mutable account state from a process-global service.

## Summary

Use `dsh-collaboration` as the Service Definition for authenticated project collaboration: Consumers capture one request-bound authority — participant identity and ACL decisions — instead of reading mutable account state from a process-global service.

## Table of Contents

- [Runtime contract](#runtime-contract)
- [Application authorization](#application-authorization)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="runtime-contract"></a>
## Runtime contract

- `capture()` returns the authenticated participant, assertion expiry, provider lifetime signal, session authorization, batch readability filtering, and atomic approval/question claiming for the current request.
- `claimInteraction()` can acknowledge the same approval again after a lost reply. The current caller must still be authorized and match the original responder, Runtime, root conversation, approval, tool call and outcome. Question claims remain single-use.
- `authorize()` resolves every descendant through its root conversation and returns the root-inherited project, visibility, creator, and `ro`/`rw` access facts.
- `capabilities()` is the per-principal access snapshot: `collaborationCapabilities(participant)` derives the scope-permitted action classes without contacting the backend — `personal` yields all verbs, `ro` yields `read`, `rw` yields `read`/`write`/`approve`, and `manage` rides the scope's own grant. Session-level rules such as creator status still apply through `authorize()`.
- `withSessionCreation()` carries a project root conversation's `project` or `private` visibility through the asynchronous create operation; `currentCreation()` exposes it only inside that operation.
- `CollaborationError` preserves stable denial codes for RPC and HTTP Consumers. Providers fail closed when membership, visibility, or their authorization backend cannot be established.

<a id="application-authorization"></a>
## Application authorization

`collaborationOf(ctx)` resolves the provider and throws `CollaborationError('gateway-unavailable')` when application policy requires one but it is unavailable. `isCollaborationRequired(ctx)` reports that policy for ACL selection and capability hints. A shared-project Gateway runtime records the requirement before provider activation, and constructing any collaboration provider retains it on the application root across provider replacement. An independent application that has no collaboration requirement keeps owner semantics; execution authorization alone does not require a collaboration provider.

<a id="model-experience"></a>
## Model Experience

Indirectly, through consumers that own participant attribution and other model-visible behavior for the authorization operations this service defines.

#### KV Cache effect

No direct invalidation; the consumer owns any request-prefix changes.

## Known Limitations and Deferred Work

- **Root-owned visibility** — descendants cannot carry independent visibility; every read, write, manage, and approval decision resolves through the root conversation.
- **No membership mutation API** — project membership remains a Gateway/admin responsibility, outside this Service Definition.
- **One production provider** — `dsh-collaboration-gateway` is the only shipped provider; alternate deployments must implement all authority operations rather than bypass individual checks.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
