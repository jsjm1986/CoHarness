---
description: "Gateway-backed project collaboration provider for DeepSeek Harness"
kind: "package-reference"
---

# @deepseek-ai/dsh-collaboration-gateway

English | [中文](README.zh.md)

Gateway-backed provider for the `dsh-collaboration` Service Definition. It derives the participant from `dsh-gateway-runtime`, delegates project membership and root-conversation ACL decisions to authenticated internal Gateway endpoints, and validates every returned field before publishing it to Consumers.

## Summary

Use `dsh-collaboration-gateway` as the Gateway-backed provider for the `dsh-collaboration` Service Definition. It derives the participant from `dsh-gateway-runtime`, delegates membership and root-conversation ACL decisions to authenticated internal Gateway endpoints, and validates every returned field before publishing to Consumers.

## Table of Contents

- [Runtime contract](#runtime-contract)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="runtime-contract"></a>
## Runtime contract

- `capture()` retains the verified principal handle and fixes its participant identity and permissions for the operation. `expiresAt` reads the current signed deadline: only the [Gateway Runtime event-connection pool](../gateway-runtime/README.md#runtime-contract) may replace that signature. The authority signal combines provider disposal with the retained socket lifetime; HTTP principals keep their fixed deadline.
- Project authorization, readable-session filtering, and interaction claims call `/internal/runtime/collaboration/*` with both the runtime bearer token and the captured principal. The captured abort signal reaches the request and response-body reader, so a cancelled history or stream does not keep decoding an ACL response. Unknown HTTP failures and malformed responses become `gateway-unavailable`.
- A direct input processed after queueing uses `readableSessionIdsForInput()`. Gateway resolves the original author from the exact admitted input and checks current access to the target and references.
- Personal scope treats existing session ids as readable and interaction claims as accepted; project scope always asks the Gateway for the authoritative result. The project batch also carries visibility and project id when available. Invalid metadata fails the request.
- Project root creation requires `rw` membership and runs under the requested visibility. Personal creation passes through without project metadata.
- Disposing the provider aborts its lifetime signal and makes every captured authority fail closed before another request.

<a id="model-experience"></a>
## Model Experience

Indirectly, through dsh-collaboration-context, which owns model-visible participant attribution for the operations this provider authorizes.

#### KV Cache effect

No direct invalidation; the consumer owns any request-prefix changes.

## Known Limitations and Deferred Work

- **Gateway availability is authoritative** — a project operation is denied when the internal authorization request fails or returns invalid JSON; there is no stale local ACL cache.
- **Per-operation authorization traffic** — session actions and visibility filtering may issue loopback requests; batching exists only for readable session ids.
- **No offline project mode** — project runtimes cannot continue collaboration authorization after the Gateway or provider becomes unavailable.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
