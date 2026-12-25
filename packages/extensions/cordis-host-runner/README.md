---
description: "Dynamic package registry, authorized Host execution, and read-only runtime inspection"
kind: "package-reference"
---

# @deepseek-ai/dsh-cordis-host-runner

English | [中文](README.zh.md)

The Host service for programmatically defined dynamic packages: the definition registry, the `node:vm` sandbox and fiber lifecycle for host halves, the invoke handler table, and the run round trip a browser page carries out. Provided as `ctx.dynamicCordisRunner`. Read-only model inspection lives in [`@deepseek-ai/dsh-tool-cordis`](../tool-cordis/README.md); the browser half is loaded by [`@deepseek-ai/dsh-cordis-client-runner`](../cordis-client-runner/README.md).

## Summary

`dsh-cordis-host-runner` exposes runtime inspection and keeps process-local dynamic definitions available to programmatic callers and browser controls. Host halves run in a `node:vm` realm; browser halves use the Client runner and approval UI. Definitions disappear on restart. Agents discover APIs through `tool-cordis` and install persistent bundles through Plugin Manager; no model tool creates dynamic definitions.

## Table of Contents

- [What it does](#what-it-does)
- [Storage stance](#storage-stance)
- [Trust stance](#trust-stance)
- [Config](#config)
- [Export shape](#export-shape)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="what-it-does"></a>
## What it does

Two phases: `define` only records, and everything with an effect hangs off a run.

- `define` / `undefine` own a definition's life. `define` trims and requires the metadata, prechecks each half's syntax by compiling it (running nothing), mints `dyn-<n>`, and records the definition against the session that asked — it has no effect to roll back, so unparseable code is refused before an id exists. `undefine` stops a running definition first, then forgets it. Definition is a programmatic operation; browser controls operate existing definitions. No model tool registers code.
- `run` starts a programmatically defined Package. Host-only activation returns its completed result. A Client Package returns `awaiting-approval` or `starting`; those receipts identify a pending request, not completed browser activation. The Client later answers through `resolveRequestRun`. The supplied signal covers request creation only.
- `runHostHalf` / `getClientCode` are the steps an allowed page walks, host half first, so a host-half failure short-circuits before the browser has moved. `runHostHalf` is idempotent by contract: a running package is bound rather than evaluated again, concurrent page calls for one definition share one attempt and its result, including the same `pluginRunId` and `startedHere`. A page requesting a different package during startup must wait until that attempt finishes. `getClientCode` then hands that one page the browser-half source, refusing a definition that is gone, has no browser half, or is not running. Code never rides an announcement, so this is the only way it reaches a browser. When a page attaches directly to a live run, a Client load failure returns to that page and leaves the shared run status intact.
- `resolveRequestRun` closes the round trip with the answering page's verdict, and broadcasts `@deepseek-ai/cordis/request-run-resolved` so every other page drops the pending affordance. The first answer wins; a later or unknown request id is accepted and ignored. A success naming a revision the registry has moved past is refused rather than applied (`accepted: false`, request still suspended), because the page that answered loaded a dispatch that is no longer live. A failing verdict unwinds the host half only when this same request evaluated it, so a page that cannot load its own half never stops a package the other pages are using.
- `stop` unwinds one live dispatch — handlers dropped, host-half fiber disposed to quiescence, `@deepseek-ai/cordis/dynamic-retract` broadcast — and leaves the definition runnable.
- `inventory` answers the whole registry, unaddressed by session and with each row naming the session that owns it, because the run-control surface is global. Listing is not acting: every acting verb still checks that ownership. Each row also names whether the definition has a browser half, so a run-control surface offers loading it into the current page only when there is a half to load. `snapshot` is its session-scoped host-local counterpart, carrying each live host half's fiber so `cordis_inspect_self` can render provides/waiting/state itself (a fiber cannot cross the wire).
- `reportRenderFailure` records what a page saw a LOADED browser half do wrong at render time. Rendering happens strictly after a load succeeded, so a run has already answered `ok` by then: this report is fire-and-forget, carries no settle authority, and never touches `resolveRequestRun` or any part of the run outcome — **it is not the retired v2 `report`/ack**. The host keeps the last failure per definition across every page (a second page reporting overwrites), and a fresh run, a stop, or an undefine clears it, so the model is never shown a failure from a dispatch that no longer exists. The browser-half face keeps its own "what THIS page is showing now"; the two answer different questions rather than duplicating one. A report for a definition the reporting session does not own is dropped, because the reporting path must never fail a render.
- `invoke` routes one call from a package's browser half to a method its own host half registered with `harness.handle`. The infrastructure only routes — no host-to-browser direction exists.

A refusal from `run` or `stop` names one of `definition-missing`, `host-half-failed`, `client-half-failed`, `rejected`, `cancelled`, or `not-running`; the last three are answers rather than defects — a person declined, the asking turn ended, or there was nothing running to stop.

A definition another session defined reads as absent rather than forbidden, so nothing leaks across sessions. `invoke` and `resolveRequestRun` carry no session at all: a component's call and a page's answer are page-global facts, not one session's.

Six forwarded event families belong to this feature: request start and resolution, package activation and retraction, and inspect query and resolution. This package declares both the official `cordis/*` names and the current `@deepseek-ai/cordis/*` names on its client-safe [`./types`](src/types.ts) subpath; [`@deepseek-ai/dsh-api-remotes`](../../api/remotes/README.md) allowlists both, and the Gateway Client treats each pair as one subscription family. This Host runner emits only the rescoped name, so each state change produces one frame. Payloads remain identical and carry metadata or JSON query data, never dynamic package source.

<a id="storage-stance"></a>
## Storage stance

The registry is process memory and the only source of truth. Historical tool calls retain submitted source and result metadata, but never restore executable definitions, so a restarted process legitimately has no definitions, and a card whose id no longer resolves says exactly that rather than pretending it can run. Nothing here is written to disk, and no definition is restored automatically; a reloaded page holds nothing until someone runs a package again, which is what makes it bind the live host half and re-fetch the browser half.

<a id="trust-stance"></a>
## Trust stance

Managed deployments require `pluginManagementAuthorization` for Host evaluation, actual Plugin activation (including a later dependency reactivation), registered dynamic Tool execution, Host handler invocation, and successful browser settlement. Missing policy fails closed when `executionAuthorityRequired` is set. The runner rechecks after awaited cleanup; authority is not cached on a Package or Run. Session ownership and browser collaboration ACL checks remain independent. Rejection and owner cleanup can still terminate work after execution authority is revoked. Independent local deployments without the managed marker retain local execution.

The vm sandbox isolates globals but is not a security boundary: Node globals are absent or redirect to Cordis services (`ctx.fs`, `ctx.web`, `ctx.bash`, the timer helpers), and a host half receives a façade without framework internals, yet the services it declares reach the live runtime. Treat a dynamic package like bash access — see the [self-referential toolset Agent Note](../../../.agents/notes/implemented/feature/2026-07-08-self-referential-cordis-toolset.md).

<a id="config"></a>
## Config

| Field | Default | Meaning |
|---|---|---|
| `vmTimeoutMs` | `5000` | Milliseconds allowed for host-half evaluation and activation; synchronous vm work and async completion are both bounded |
| `clientInspectTimeoutMs` | `10000` | Maximum wait for a valid Client inspect response; an integer from 1 to 2147483647 milliseconds |

A run request waits for a person, so the round trip has no deadline of its own. Disposal closes admission before retracting definitions, and a definition removed while activation is pending cannot publish a late fiber back into the registry.

The Host waits for in-flight approval replies and panel settlement before releasing the registry. A reply whose authorization completes after admission closed cannot acquire its request.

<a id="client-inspection"></a>
### Client inspection

The Host registers `Service`, `Event`, `Config`, `Builtin` and `Tool` once with `ctx.cordisInspect`. They read the [API catalog](src/api-catalog.ts), the live [Loader configuration](src/inspect-config.ts), the sandbox declarations and the caller’s tools. They cannot invoke the inspected methods. Unloading the runner withdraws these providers.

In a managed project, the Host announces a private identity on each authenticated event stream. Manifests and replies bind that identity to the same member's current request. The inspection tools read the verified executing member's manifests and send queries to that member's live pages with the matching provider. The query ends if its last eligible stream closes. Personal and standalone pages keep their existing timeout behavior.

Client queries accept the first valid page response within `clientInspectTimeoutMs`. A failed page does not prevent another page from answering successfully. If no valid result arrives, the query rejects with the first Client failure or output-validation diagnostic; when no page answers, it asks the caller to open or reconnect the Harness page and retry. Cancellation and registry disposal also end pending queries. Reconnecting a page does not replay a missed request, so retry after the connection is restored. Host queries are unaffected by this timeout. Both platforms validate and deliver the same input. Omission supplies `{}`. Explicit `null` requires a schema that accepts it.

<a id="export-shape"></a>
## Export shape

Service package: default-exports `DynamicCordisRunnerService` (service key `dynamicCordisRunner`), with `./types` carrying the payload shapes the `dynamicCordisRunner` remote namespace and its consumers share. The `define` / `undefine` shapes stay inside the package, because they never cross the wire.

Session-scoped registry controls and inventory filtering follow the [application authorization requirement](../../context/collaboration/README.md#application-authorization).

<a id="model-experience"></a>
## Model Experience

### Run outcomes, refusals, and diagnostics relayed to the owning session

#### What the model sees

This package registers no tool or prompt. Programmatic `run` calls and browser controls can steer the owning session with outcomes and diagnostics; stop and remove gestures inject a user message. Shipped model tools cannot create or update dynamic definitions.

#### Token effect

Conditional and data-dependent: messages arrive only when an event occurs, and each carries a bounded description of what happened; there is no fixed per-request cost.

#### KV Cache effect

None of its own. A host half that registers tools changes the next request's tool view, which invalidates prefix reuse from the first changed schema token; running or stopping a package with no tool registrations is prefix-neutral.

## Known Limitations and Deferred Work

- Client activation requires a connected page and, when requested, user approval. A pending receipt does not prove browser loading or rendering succeeded; `cordis_inspect_self` exposes the recorded diagnostics.
- Dynamic definitions are process-local. Historical source and outcomes remain readable without restoring executable code.
- The VM is not an operating-system isolation boundary. Programmatic and browser execution paths require their own service authorization independently from the retired model tools.
- **`zod` is a runtime dependency of the generated TypeRT faces, not of `src`.** `./typert` and `./remote` resolve to `lib/typert.*.js`, which `tsc` emits unbundled with a bare `import { z } from 'zod'`, so the package must declare it (the `@deepseek-ai/dsh-goal` precedent). `knip.config.ts` adds a workspace-scoped exception only when neither generated JavaScript face exists; a built checkout lets Knip observe the import directly. Nothing in `src` imports zod.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
