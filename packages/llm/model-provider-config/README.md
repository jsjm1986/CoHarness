---
description: "Organization-managed model Provider configuration Service Definition for DeepSeek Harness"
kind: "package-reference"
---

# @deepseek-ai/dsh-model-provider-config

English | [中文](README.zh.md)

Service Definition for the enabled organization- and project-managed model Providers available to one runtime. A Provider implementation publishes the complete immutable `ModelProviderConfigSnapshot` on `ctx.modelProviderConfig` and emits `model-provider-config/updated` only after committing a replacement with the reported monotonic revision. Adapter Consumers register these routes without copying them into editable user settings.

Organization route ids use the deployment-reserved `org-*` namespace. Project routes use a deployment-prefixed `project-<id>-<slug>` id and carry their project id. Each profile identifies its adapter driver, wire protocol, endpoint, optional read-only credential reference, and exposed models. A model may be marked for image generation and name its request format. Storage, authorization, credential resolution, and refresh ordering belong to Provider implementations.

## Summary

Use `dsh-model-provider-config` as the Service Definition for organization- and project-managed model Providers. A Provider publishes an immutable route snapshot on `ctx.modelProviderConfig` and emits `model-provider-config/updated` after each committed revision; adapter Consumers register those routes without copying them into user settings.

## Table of Contents

- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through LLM adapter Consumers that expose enabled organization models for selection and execution.

#### KV Cache effect

No direct effect. A Consumer-selected model or Provider change can select an independent model cache namespace.

## Known Limitations and Deferred Work

- **No persistence or transport** — deployments must mount a Provider that owns projection loading, revision ordering, and credential-reference delivery.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
