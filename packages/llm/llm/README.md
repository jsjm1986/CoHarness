---
description: "The provider-neutral model-call service for users and maintainers streaming requests, registering provider adapters, or resolving model metadata."
kind: "package-reference"
---

# @deepseek-ai/dsh-llm

English | [中文](README.zh.md)

## Summary

Use `@deepseek-ai/dsh-llm` to stream model calls through configured provider adapters, discover models, and resolve model capabilities and call defaults. Callers must keep all model-visible input reconstructable from the session log. Loop-built requests arrive deep-frozen, so extensions and adapters cannot rewrite them. Each stream is one provider attempt: provider-specific translation stays with its adapter, while the optional `@deepseek-ai/dsh-llm-retry` package re-runs failed requests. Streams always end with a terminal result, so callers can handle success, failure, and cancellation consistently.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Host editors read `ctx.llm.modelListing.protocols` and validate a selection with `ctx.llm.modelListing.supports(api)`. Both use the installed discovery implementation. Discovering models still requires a registered provider for the requested namespace.

`listModels` describes models offered by catalog-driven interfaces. Core resolution and streaming can still accept unlisted ids. The GUI requires catalog membership for selection and submission; adapters intended for GUI use must implement `listModels` and advertise their available models. The base implementation returns an empty list and therefore offers no GUI models.

The selected route determines image dimensions, byte limits, and token estimates for each occurrence. Image preparation preserves message order. An offloaded image contributes its placeholder text while its durable reference stays in history.

Adapters doing asynchronous catalog work must observe the `listModels` signal and settle after their cleanup finishes. Unloading an adapter registration cancels its catalog reads and waits for their settlement.

Any composition that calls a model provider — an agent loop, a session-title generator, a compaction summarizer — streams its requests through this service. Mount it together with at least one provider adapter. `streamCloseTimeoutMs` bounds adapter iterator cleanup and defaults to 1,000 ms; provider wire configuration belongs to adapter plugins.

### When to choose it

Choose this package whenever a plugin or composition needs to call a model: it is the only supported path into provider adapters, and it keeps one vocabulary across the loop, the session log, and every consumer. Do not reach for it when you need provider-specific wire behavior (that belongs in an adapter such as `dsh-llm-deepseek` or `dsh-llm-pi-ai`) or retry execution (that belongs in `dsh-llm-retry`).

### Minimal composition

Mount the service and at least one adapter, then select the provider by name in every request:

```yaml
- name: '@deepseek-ai/dsh-llm'
- name: '@deepseek-ai/dsh-llm-deepseek-api-key'
  config:
    apiKeyEnv: DEEPSEEK_API_KEY
```

`BlockAssembler.interrupted()` retains only nonblank text and reasoning together with their matching replay entries. A stream returns token-level chunks and always ends with one terminal `finish` chunk. `BlockAssembler` turns the chunks into content blocks and messages; `AssistantStreamAccumulator` preserves their exact timestamps and token boundaries in a compact representation that the loop embeds in one durable attempt settlement:

```text
for await (const chunk of ctx.llm.stream({
  provider: 'deepseek-official',
  model: 'deepseek-v4-flash',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
})) {
  // chunks: block-start, text-delta, ..., usage, finish
}
```

After a successful mount, `ctx.llm.listProviders()` reports the registered routes in registration order.

`GenerateOptions.messages` accepts durable `Message` values and request-only `RequestUserInput` values. Request-only inputs carry user-role content with no `id` or `source`; Session writes and Agent delivery still require durable messages. Callers keep auxiliary inputs unchanged until the stream settles. A caller that records its exact request, such as session-title generation, must use durable messages.

### What you can do

- **Stream one model call** — `ctx.llm.stream(options)` yields raw chunks (token-level deltas) for any registered provider and model; consumers assemble them with `BlockAssembler`.
- **Register provider adapters** — an adapter owns one or more provider routes, and its registration captures that route's retry policy; registering the same route twice fails with `DUPLICATE_ADAPTER`.
- **Expose and activate providers through configuration** — adapters declare configurable-provider routes plus a settings namespace, so configuration surfaces can activate dormant providers and edit connection facts without a restart. `LlmConfigurableProvider.error` reports a configuration diagnostic for repair; unaffected models can remain serviceable.
- **Discover and resolve models** — List the models an adapter advertises, interrogate an endpoint for the models it serves (candidates carry optional `inputModalities`; absence means unknown), and resolve one exact model's context window, output default, reasoning efforts, input modalities, and system prompt update mode: `LlmResolvedModelInfo.systemPromptUpdate` is `'in-history'` when the model reads the latest `system` message at any position as the effective system prompt and absent when only a leading system message is read; `normalizeModelInfo` rejects any other value with `INVALID_MODEL_INFO`.
- **Validate call config** — an explicit or configured reasoning effort is checked against the exact model before any provider I/O, and an adapter-configured output cap is materialized when the request omits one.
- **Read an embedded Assistant stream without expanding it** — `assistantStreamFirstTokenTime` (first token), `assistantStreamHasVisibleContent` (any visible content), and `assistantStreamHasVisibleText` (any visible text) answer their questions from the compact records with early exit; `lastAssistantStreamChunk` scans backward to the last raw chunk of one type, `assistantStreamChunks` and `joinAssistantStreamText` scan the whole stream, and `assembleAssistantStream` feeds a `BlockAssembler` one joined delta per run with the same blocks, usage, and replay state as the per-member expansion. `runFirstTokenTime` and `runFirstVisibleTime` do the early-exit scan for one packed run, and `isTokenDelta`, `isVisibleChunk`, and `chunkHasVisibleText` define the token and visibility rules for a single chunk. `expandAssistantStream` remains the validating path for records read at a durable boundary; it is not memoized, because a retained expansion costs roughly ten times the compact stream for as long as the event lives.

Endpoint discovery follows redirects only within the configured origin, retaining its protocol and deployment headers. Host, scheme or port changes and URL credentials are refused before another request. Same-origin redirects retain the Fetch redirect limit; discarded responses are cancelled. Configure the intended final Provider `baseURL` instead of relying on cross-origin redirects. See the [upgrade guide](../../../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/model-discovery-redirects/guide.md).

### Failures and recovery

Every stream ends in exactly one terminal `finish` chunk: `{ kind: 'error', failure }` on failure, `{ kind: 'aborted', failure }` on cancellation. Failures carry stable codes such as `NO_ADAPTER`, `MISSING_CREDENTIAL`, `AUTH`, `RATE_LIMIT`, and `CONTEXT_WINDOW_EXCEEDED`; consumers route on the code, never on message text. `QUOTA` is provider-neutral exhaustion, while `ACCOUNT_QUOTA` is reserved for a first-party account balance that the current product can replenish. A request naming an unregistered provider fails with `NO_ADAPTER`, and a malformed credential fails with `INVALID_CREDENTIAL` instead of surfacing as an opaque fetch error. This service never re-runs a request: retrying is the job of `dsh-llm-retry` at the agent's failed-step extension point.

Local `ResourceAdmissionError` details select a [specific failure code](src/adapter-failure.ts) for queue limits, prior occupation, pressure, authority, coordinator timeouts, database contention and accounting failures. Without a detail, `unavailable`, `expired` and `refused` keep `RESOURCE_BUDGET_UNAVAILABLE`, `RESOURCE_ADMISSION_EXPIRED` and `RESOURCE_ADMISSION_REFUSED`. Cancellation gives `ABORTED`. Validated failure facts take priority. Foreign SDK reason fields cannot supply admission details. Admission failures add no provider HTTP status or automatic retry.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

System messages may attribute instructions and notices through `source.sections`. An active source names a text block by `contentIndex`. A retirement has no instruction block. Apply updates in order and clear prior sources when `reset` is set. Older whole prompts remain readable.

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design behind the service; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design philosophy

The service is built on one separation: **the logical contract is provider-neutral, adapters own the wire.** It defines the canonical message, content-block, and stream-chunk vocabulary once, and every provider adapter translates only its own wire format into that vocabulary. The registry is the topology owner — adapter routes, configurable-provider entries, and discovery offers all register here and are disposed with their fiber — while an agent-loop request stays a pure function of the session log: loop-built requests arrive deep-frozen, so listeners and adapters read them and never rewrite them.

The text stream preserves complete custom XML element names that share a prefix with a reserved name. The parser waits for the name to finish before classifying the element.

Each `LlmRuntime` records the exact requests its loops assemble. The loop records the exact frozen object with `ctx.llm.markAgentLoopRequest(request)`; `ctx.llm.isAgentLoopRequest(request)` recognizes it only in that live service. Copies, foreign-service objects and requests retained after service withdrawal are unmarked. Marking through a retired service throws `MODEL_REQUEST_ORIGIN_UNAVAILABLE`. Global LLM waterfall listeners use their emitting `this: LlmRuntime` receiver to check the marker, including isolated providers. This marker distinguishes loop work from auxiliary calls; it grants no execution or billing authority. See the [ownership decision](../../../.agents/notes/implemented/bug-fix/2026-11-02-scoped-model-request-origin.md).

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | The `LlmRuntime` service: adapter registry, configurable-provider directory, model discovery, call preparation, and the streaming boundary |
| [`src/operations.ts`](src/operations.ts) | Typed native-operation parameters, requests, results and adapter factories |
| [`src/operation-call.ts`](src/operation-call.ts) | Once-only native execution and usage through ordinary model middleware |
| [`src/model-policy.ts`](src/model-policy.ts) | Policy ownership and route enforcement across asynchronous waits |
| [`src/resource-owner.ts`](src/resource-owner.ts) | Model admission ownership across preparation, queue and credential waits |
| [`src/types.ts`](src/types.ts) | The `StreamChunk` protocol, content-block map, finish reasons, and shared vocabulary |
| [`src/message.ts`](src/message.ts) | Immutable message constructors shared by delivery, history, and requests |
| [`src/assembler.ts`](src/assembler.ts) | `BlockAssembler`: incremental chunk-to-block assembly |
| [`src/assistant-stream.ts`](src/assistant-stream.ts) | Compact timed Assistant stream accumulation, strict validation, exact expansion, and record-level readers |
| [`src/call-config.ts`](src/call-config.ts) | Call-config validation, adapter-default materialization, and request freezing |
| [`src/retry-policy.ts`](src/retry-policy.ts) | Provider-owned retry policy resolution (normal and always modes) |
| [`src/error.ts`](src/error.ts) | `HarnessError`/`LlmError` taxonomy and provider-neutral failure codes |
| [`src/content.ts`](src/content.ts) | Shared file and image helpers: content walks, file projection, image offload accounting, and offloaded-image projection |
| [`src/api-key.ts`](src/api-key.ts) | Credential format check shared by every adapter |
| [`src/adapter-failure.ts`](src/adapter-failure.ts) | Failure normalization into terminal finish chunks |
| [`src/discovery.ts`](src/discovery.ts) | Provider-neutral HTTP model discovery for OpenAI-compatible, Anthropic Messages, and Gemini endpoints |
| [`src/text-thinking-guard.ts`](src/text-thinking-guard.ts) | Fail-closed guard that withholds tagged reasoning serialized in an ordinary text block |
| [`src/never.ts`](src/never.ts) | `assertNever` exhaustiveness helper for closed core unions |

### Main flow

Actual model adapter dispatch awaits a model permit; replay or middleware that supplies its own stream consumes none. The `llm/pre-dispatch` waterfall rechecks current authorization after admission, before calling the pinned adapter generation. `resourceOrigin` selects execution, interactive, or infrastructure ownership and is removed before adapter delivery. Cancellation combines caller and lease signals.

A physical model stream retains its resource provider and managed requirement before middleware starts. Preparation, admission and final request dispatch require the same live provider; withdrawal, replacement or a newly required missing provider returns `RESOURCE_BUDGET_UNAVAILABLE` without sending the request. An acquired permit returns to its original provider. Retry with a new stream after restoring admission. Orchestration turns reserve no model capacity; their nested model requests capture their own current provider.

The original model permit remains occupied when adapter iterator cleanup exceeds `streamCloseTimeoutMs` or the adapter reports pending transport cleanup. A reported timeout keeps its normal failure code and returns before that transport settles. The runtime releases the permit once the same iterator and all reported transport cleanup confirm shutdown. Missing, rejected, or nonterminal acknowledgements retain uncertain occupation. A confirmed stream awaits lease release, and permit providers may acknowledge after taking ownership of the delivery through their own teardown. The runtime aborts the managed adapter signal before closing an unfinished iterator. For a permit with an operation ID, `model-resource-cleanup` records the unconfirmed stage and any later confirmation, rejection or nonterminal return. Transport diagnostics exclude request contents.

`LlmAdapter.callKind` defaults to `model`. Registration captures `orchestration` for an adapter whose turn drives separately governed model requests. Its outer call uses `llm/orchestration`, retains required policy-owner checks and prepared generation, and consumes no model permit, route authorization or model-metering middleware. Each nested request must use an ordinary or delegated model operation with its own authorization, permit and actual usage. Native operation factories reject orchestration routes; mutable middleware cannot reroute a call across execution kinds.

`prepareOperation()` prepares a native model operation declared in `LlmOperationMap` and implemented by the captured `PreparedAdapterCall.operations` factory. Its frozen `request` contains the exact secret-free input that the Consumer records before `run()`. Execution uses `llm/stream`, model admission and `llm/pre-dispatch`; middleware receives `GenerateOptions.operation` with empty conversation messages. The operation reports actual cumulative usage before its terminal outcome, including usage available before a failure. Middleware completion without an executed result rejects instead of inventing a result. Config mismatch, request substitution and reuse fail with `INVALID_PREPARED_CALL`; a generation without the factory fails with `MODEL_OPERATION_UNSUPPORTED`.

`prepareDelegatedOperation()` uses the same prepared adapter, per-request resources and authorization through `llm/delegated-stream`. Consumers record and checkpoint its exact request before execution. The `native-stream` operation carries a secret-free protocol/body and a backpressured event writer; the adapter owns endpoint selection, authentication, bounded parsing and actual usage. Conversation replay does not consume these requests. Native operations resolve asynchronous credentials before invoking the observer’s once-only `dispatch()`, which rechecks live authorization immediately before provider I/O.

Ordinary adapter streams and prepared streams receive a `dispatchRequest` callback. Adapters invoke it after asynchronous credentials, attachments and request extensions are ready; provider retries invoke it again. The callback retains the model policy and rechecks authorization before starting each request. Direct adapter calls without this callback do not use runtime authorization.

A prepared stream accepts an optional `PreparedLlmCallGuard` as its second argument. Its asynchronous `authorize(signal?)` checks consumer eligibility after admission and before each provider request, with effective caller and resource-lease cancellation. Its synchronous `assertCurrent()` checks the retained owner after authorization settles, immediately before adapter entry and each request, including retries. These callbacks stay outside `GenerateOptions` and provider input.

Model streams capture their policy provider before middleware runs and retain it across model preparation and resource admission. A withdrawn or replaced owner fails with `MODEL_POLICY_UNAVAILABLE`; managed runtimes also refuse absent policy providers. The retained policy's route decision is enforced after asynchronous dispatch guards. `llm/authorize` runs every authorization owner serially before dispatch, even when a `llm/pre-dispatch` waterfall listener stops delegation. Policy identity compares the underlying Cordis provider while preserving the captured tracing context. `llm/delegated-stream` meters external child streams under parent execution ownership without consuming the parent's conversation replay cursor.

The `llm/model-attempt-timing` event reports one metadata-only sample per model attempt at its first visible text or when it closes without text. The sample covers adapter preparation, resource admission, execution authorization, and any adapter dispatch authorization. The final interval includes the provider, network, and adapter decoding.

A request is validated against its exact model's capability — context window, output default, reasoning efforts, input modalities, and `systemPromptUpdate` mode — and any adapter-configured defaults are materialized. The runtime preserves freezing for already-frozen input; hand-built callers own input immutability. `prepareCall()` binds those facts, detached context, and retry policy to the exact adapter generation that performs terminal dispatch, so HMR or dynamic settings cannot combine one generation's image capability with another generation's endpoint. An image-capable adapter projects durable references into route-specific request versions; `resolveImageAttachmentAccess()` separately maps an attachment provider's optional host object into the current tool execution world without changing the request image or its `variantId`. A text-only route receives deterministic per-image placeholders, including tool-role result images, without rewriting append-only session history. Durable `FileBlock` references never reach any adapter: request assembly replaces each one, including tool-role result occurrences, with deterministic handle text naming the file and its saved read-only path, resolved through the mounted attachment and filesystem providers. `ctx.llm.fileRequestText(ref)` exposes that exact synchronous projection to request measurement. An image occurrence derived with `offloaded: true` reaches every route as placeholder text through `projectOffloadedImages()`. An image-capable route whose retained occurrences exceed its `LlmImageRequestBudget` at their exact bytes fails with `IMAGE_OFFLOAD_REQUIRED` naming the additional oldest occurrences (`requiredImageOffload()`), never with an unlogged projection; `dsh-compaction-image-offload` logs the selected occurrences in one `image/offload` event and retries. Adapters that charge visual tokens declare per-route `imageRequestPricing`, which `ctx.llm.imageRequestPricing(provider, model)` resolves synchronously for the token meter. Dispatch goes through the `llm/stream` waterfall — wrapped by a provider-neutral fail-closed guard that withholds a tagged or incomplete `<thinking>`/`<analysis>`/`<think>` prefix in an ordinary text block and reports `UNSAFE_MODEL_OUTPUT` before buffered text reaches a consumer — then chunks return as token-level deltas and every adapter outcome reaches the consumer as one terminal `finish` chunk.

File detection reads current content, including tool-role result content, on every request without caching message identities or freeze state. The [file-scan decision](../../../.agents/notes/implemented/simplification/2026-09-07-file-content-scan.md) records the measured traversal cost.

### Invariants

- **Model-visible ⟺ logged** — callers must keep every provider request's model-visible input reconstructable from the session log; loop-built requests arrive deep-frozen and cannot be rewritten.
- **Replay state travels only within one adapter** — assistant replay state rides along only when the same adapter instance owns the historical and target routes; otherwise it is dropped before dispatch.
- **Prepared calls are one-shot** — a prepared call can be dispatched exactly once, and its call-config fields must match the prepared config.
- **Image projection follows the captured route** — durable `ImageBlock` references become route-specific request versions only for image-capable models; text-only models receive stable placeholders.
- **File projection is unconditional** — no provider receives file bytes; every route gets one deterministic handle line per `FileBlock`, and the model reads the saved copy with its file tools on demand.
- **Protocol ordering** — `usage` precedes `finish`, tool arguments stay raw JSON strings, and nothing follows the terminal `finish`.
- **Registry mutations are atomic** — route and directory registration validates the whole candidate set before anything moves, so a refused change leaves the previous state serving.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the shared types to the concrete adapters, the retry executor, and the measurement service.

- [LLM streaming subsystem](../../../docs/subsystems/llm-streaming.md) — the message and block types, compact Assistant stream records, the `StreamChunk` protocol, and the adapter contract.
- [llm-deepseek adapter](../llm-deepseek/README.md) — the direct DeepSeek Messages implementation.
- [llm-pi-ai adapter](../llm-pi-ai/README.md) — the pi-ai-backed multi-provider implementation.
- [llm-retry](../llm-retry/README.md) — the retry executor that re-runs failed model requests.
- [Token meter](../token-meter/README.md) — replay-aware request and context pressure measurement.
- [Twin LLM adapters](../../../.agents/notes/implemented/architecture/2026-06-13-twin-llm-adapters.md) — why the DeepSeek route ships two structurally different adapters.
- [Terminal LLM stream failures](../../../.agents/notes/implemented/architecture/2026-07-29-terminal-llm-stream-failures.md) — the service boundary between model-request outcomes and plugin failures.

-----

<a id="model-experience"></a>
## Model Experience

None, as the LLM service adds no content; adapters choose when to add the shared image descriptors and per-image placeholders exported by this package.

#### KV Cache effect

Reasoning-effort materialization preserves the assembled request prefix. Image identity and request-preview text are deterministic, while an optional execution-world path is resolved for each request; a changed path or an offload decision can prevent reuse from that image.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define where this service stops and other packages or future work begin. They are current package constraints, not a task backlog.

- **No retry execution, caching, or rate limiting ships in this service** — provider registration stores the retry policy, but a stream remains a single provider attempt; `@deepseek-ai/dsh-llm-retry` executes the policy at durable agent-step boundaries.
- **`GenerateOptions` sampling is `temperature`/`maxTokens`/`stop` only** — no `tool_choice`, `top_p`, or penalty fields; the vocabulary grows when a producer lands ([dropped inert knobs](../../../.agents/notes/archived/simplification/2026-07-04-drop-inert-request-knobs.md)).
- **Variants normally require a producer** — `prefill`, per-tool `strict`, block `cache` hints, and the `agent` message-source variant have no producer ([Agent Note](../../../.agents/notes/archived/simplification/2026-07-04-prune-producerless-vocabulary-variants.md)).
- **`BlockAssembler` handles core block kinds only** — a plugin-added block type whose stream is never closed by `block-end` makes `blocks()` throw.
- **`GenerateOptions.sessionId` is a locally-declared brand** — importing dsh-session's `SessionId` would create a dependency cycle.
- **Tool updates require session history** — `GenerateOptions.tools` contains active definitions. `toolHistory` supplies the initial declarations and historically resolved additions from `Session.toolHistory()`. At adapter dispatch, `projectToolUpdates` constructs deferred declarations and retains removed definitions for `in-history`; `addition-only` omits removed definitions and removal messages. Unsupported routes receive active tools without developer messages or `deferLoading`. Missing history or a request prefix omitting recorded updates falls back to current declarations without developer messages. Explicitly deferred baseline tools remain deferred until their first retained addition block; declaring a deferred tool does not activate it.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is non-authoritative working context: open questions and undecided directions. Shipped behavior and accepted rationale live in the sections above, the package code, and the linked Agent Notes.

#### Open items

- `GenerateOptions.sessionId` is a locally-declared brand because importing dsh-session's `SessionId` would create a dependency cycle; a future ids-owning package could dissolve the workaround.
- Reasoning-effort identifiers are adapter-owned opaque strings resolved only against each adapter's advertised set; a shared cross-adapter effort vocabulary is not decided.
- The `llm/adapters-updated` event is payload-free by design; consumers re-read the registries instead of receiving the new topology in the event.

</details>
