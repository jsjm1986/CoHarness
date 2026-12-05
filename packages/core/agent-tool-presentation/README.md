---
description: "Agent-plane presentation selector: composes one agent's tools as PTC or native"
kind: "package-reference"
---

# dsh-agent-tool-presentation

English | [中文](README.zh.md)

Compatibility row for selecting the executor of an [agent preset](../../preset/agent-preset-registry/README.md). New presets mount the [native executor](../tool-executor-native/README.md) or [PTC executor](../tool-executor-ptc/README.md) directly.

## Summary

Use `dsh-agent-tool-presentation` in an [agent preset](../../preset/agent-preset-registry/README.md) to fix whether models see every native tool schema or only `run_code` with a generated SDK. Each preset can choose independently, so native and PTC agents can share one process without sharing tool catalogs. Selecting `ptc` requires a compatible PTC runtime; a deployment without one rejects the preset at mount time before its first prompt. The `mode` field is required when this package is present, while omitting the package keeps the deployment default.

## Table of Contents

- [Why a row rather than a registry](#why-a-row-rather-than-a-registry)
- [What it does](#what-it-does)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="why-a-row-rather-than-a-registry"></a>
## Why a row rather than a registry

The tool registry cannot move into a preset. Its consumers are all host-plane — [`dsh-agent-loop`](../agent-loop/README.md) reads its scheduler, [`dsh-apiproxy`](../../host/apiproxy/README.md) reads its presenters to render tool cards, and every tool plugin registers into it — and a service only moves down when all of its consumers move with it.

A preset selects an executor for its standing scope. This row mounts the configured executor plugin in that scope, so Agents joining the preset use its tool catalog. Presets without a scoped executor inherit the deployment executor.

<a id="what-it-does"></a>
## What it does

`native` applies immediately. A PTC mode instead waits for `ctx.ptcRuntime`, which is a host-plane service ([`dsh-ptc-runtime-node`](../../ptc-runtime/ptc-runtime-node/README.md)): a preset selecting PTC mode against a deployment composing no runtime then holds this row pending, and `dsh-agent-preset-registry` refuses the mount naming this id. The alternative — applying optimistically — moves the failure to the session's first request, where the operator can act on neither the preset nor the composition.

`mode` is required rather than defaulted, because a preset without this row already gets the deployment default; an omitted value would mean the row was composed for nothing.

One agent declares one presentation. A second declaration in the same composition is refused rather than merged: two answers to "which form does the model see" is a contradiction, not an override.

<a id="model-experience"></a>
## Model Experience

Indirectly, through the tool presentation it selects in `dsh-tools` — the row only chooses between the two projections `dsh-tools` owns and registers no prompt, schema, or result of its own.

#### KV Cache effect

No direct invalidation; the presentation is fixed when the agent is composed, so its request prefix is stable for the session's life.

## Known Limitations and Deferred Work

- **The runtime stays host-plane.** PTC tool code uses the language and generated SDK of the runtime installed by the deployment.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
