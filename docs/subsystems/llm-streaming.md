# LLM Streaming

English | [中文](llm-streaming.zh.md)

The conversation and streaming types from [`packages/llm`](../../packages/llm/README.md): the `Message`/`ContentBlock` variants every request and durable history share, the fully assembled model request, the raw `StreamChunk` protocol, the adapter contract every adapter must implement, and the shared assembler. The [core packages](core.md) hold and log these values on every turn; this page declares them.

Source: [`packages/llm/llm/src/types.ts`](../../packages/llm/llm/src/types.ts)

## Organization Provider configuration

[`dsh-model-provider-config`](../../packages/llm/model-provider-config) publishes the complete immutable organization Provider snapshot on `ctx.modelProviderConfig`. Adapter Consumers register these `org-*` routes without copying them into editable user settings. A committed replacement emits `model-provider-config/updated` with its monotonic revision.

```ts type-equiv
/** Wire protocols supported by the initial organization Provider Consumer. */
type ManagedModelProviderProtocol = 'openai-completions' | 'openai-responses' | 'anthropic-messages'
```

```ts type-equiv
/** One model exposed by an organization-managed Provider. */
interface ManagedModelProfile {
  /** Model id sent to the Provider. */
  id: string
  /** Display name shown by model selectors. */
  name: string
  /** What the model is called for; absent means `chat`. */
  kind?: ManagedModelKind
  /** Request format of an image model; absent recognizes it from the endpoint and the model name. */
  imageApi?: ManagedModelImageApi
  /** Maximum combined request and response context. */
  contextWindow?: number
  /** Maximum output tokens. */
  maxTokens?: number
  /** Request modalities accepted by this model. */
  input?: ManagedModelModality[]
  /** Selectable reasoning levels and wire values. */
  reasoningEfforts?: false | ManagedModelReasoningEfforts
  /** Reasoning dispatch compatibility switches. */
  compat?: ManagedModelCompat
}
```

```ts type-equiv
/** One organization-managed Provider profile consumed by an LLM adapter. */
interface ManagedModelProviderProfile {
  /** Runtime route id. Organization and project prefixes are deployment-owned. */
  provider: string
  /** Display name shown by Provider selectors. */
  displayName: string
  /** Adapter family that consumes this profile. */
  driver: 'pi-ai'
  /** Owning scope; omitted by older policy files and treated as organization. */
  scope?: ManagedModelProviderScope
  /** Public project id when the Provider belongs to a project. */
  projectId?: number
  /** Wire protocol spoken by every model on the route. */
  protocol: ManagedModelProviderProtocol
  /** Provider endpoint. */
  baseURL: string
  /** Read-only credential reference resolved per request; absent for unauthenticated routes. */
  credentialRef?: string
  /** Additional pi-ai provider fields preserved by the organization projection. */
  profile?: Record<string, unknown>
  /** Provider-level model fallback capacity. */
  defaultContextWindow?: number
  /** Provider-level output fallback capacity. */
  defaultMaxTokens?: number
  /** Provider-level fallback modalities. */
  defaultInput?: ManagedModelModality[]
  /** Provider request headers. */
  headers?: Record<string, string>
  /** Provider reasoning level. */
  reasoning?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  /** Provider reasoning token budgets. */
  thinkingBudgets?: { minimal: number; low: number; medium: number; high: number }
  /** Prompt-cache retention preference. */
  cacheRetention?: 'none' | 'short' | 'long'
  /** Streaming transport preference. */
  transport?: 'sse' | 'websocket' | 'websocket-cached' | 'auto'
  /** Provider request timeout. */
  timeoutMs?: number
  /** WebSocket connection timeout. */
  websocketConnectTimeoutMs?: number
  /** Maximum provider idle interval. */
  streamIdleTimeoutMs?: number
  /** Provider retry policy. */
  retryPolicy?:
    | { mode: 'normal'; maxRetries?: number; retryableCodes?: string[]; backoff?: { initialDelayMs?: number; maxDelayMs?: number; jitterRatio?: number } }
    | { mode: 'always'; backoff?: { initialDelayMs?: number; maxDelayMs?: number; jitterRatio?: number } }
  /** Models registered on the route. */
  models: readonly ManagedModelProfile[]
}
```

```ts type-equiv
/** Complete managed Provider configuration at one monotonic revision. */
interface ModelProviderConfigSnapshot {
  /** Organization-wide configuration revision. */
  revision: number
  /** Enabled Provider profiles available to this runtime. */
  providers: readonly ManagedModelProviderProfile[]
}
```

<a id="content-blocks-and-messages"></a>

## Content blocks and messages

A conversation is `Message`s; a message is an array of typed **content blocks**. The block union derives from `ContentBlockMap`.

Source: [`packages/llm/llm/src/types.ts`](../../packages/llm/llm/src/types.ts)

```ts type-equiv
/**
 * Merge-extensible content blocks keyed by `type`. New core blocks must land
 * with adapter, UI, and compaction support. Tool-change blocks belong to
 * developer messages; `projectToolUpdates` selects what each route receives.
 */
interface ContentBlockMap {
  'text': TextBlock
  'reasoning': ReasoningBlock
  'image': ImageBlock
  'file': FileBlock
  'tool-call': ToolCallBlock
  'tool-addition': ToolAdditionBlock
  'tool-removal': ToolRemovalBlock
}
```

```ts type-equiv
/** Execution-world path that model tools can use to read one normalized attachment. */
interface ImageAttachmentAccess {
  /** Absolute path to immutable normalized bytes; callers must treat it as read-only. */
  readonlyPath: string
}
```

The block interfaces (full fields in source): `TextBlock` (`text`), `ReasoningBlock` (thinking, distinct from visible text), `ImageBlock` (a durable [image attachment](attachment.md)), `ToolCallBlock` (`id: CallId`, `name`, raw-JSON `arguments`), and `ToolResultBlock` (`toolCallId`, nested `content: ContentBlock[]`, `isError?`). `ContentBlock = ContentBlockMap[ContentBlockType]`. A new modality belongs in the merge-extensible map only when its adapter, UI, compaction, and durable replay paths honor it.

Source: [`packages/llm/llm/src/message.ts`](../../packages/llm/llm/src/message.ts)

A `Message` is one identified, immutable role/source/content value. Model-produced assistant messages name the provider and model that produced them and carry optional adapter-private replay data in their source:

```ts type-equiv
/** Provider/model identity and adapter-private replay data for an assistant message. */
interface AssistantProviderMetadata {
  /** Provider route that produced the message. */
  provider: string
  /** Provider model id that produced the message. */
  model: string
  /**
   * Lossless-JSON adapter state needed to replay the provider response.
   * `LlmRuntime` exposes it to a target adapter only when that adapter instance
   * currently owns both this historical provider and the target provider.
   */
  replayState?: unknown
}
```

```ts type-equiv
/** Any persisted conversation message, discriminated by its `role`. */
type Message = MessageRoleMap[keyof MessageRoleMap]
```

Where a message came from is itself a merge-extensible sum type:

```ts type-equiv
/**
 * Where a message (or injected content) came from, in the harness's own
 * vocabulary. Merge-extensible sum type — each producer declares its own
 * `kind` in its own module; there is no shared catch-all `plugin` kind.
 * Model and tool sources answer their role messages; user messages carry any
 * producer's kind, and consumers fall through unknown kinds.
 */
interface MessageSourceMap {
  user: {
    kind: 'user'
    /** Canonical client-reported IANA name or UTC. */
    clientTimeZone?: string
  }
  model: ModelMessageSource
  tool: ToolMessageSource
  'system-prompt': SystemPromptMessageSource
  /** Demo-session fixture producer kind; exists only inside the browser
   * fixture transport (`packages/client/connection/src/client/fixture.ts`)
   * and the seeded-history web fixtures.
   * @persistenceAttribution
   */
  fixture: { kind: 'fixture' }
}
```

Producer identity and presentation form are independent. `kind` answers *who produced this*; the optional `form` answers *what kind of information this is*, and consumers decide how to present it. Several producers may share one form, and one producer may emit more than one form over a session. The values are semantic and grow one at a time; an absent or unrecognized value uses the documented default and is presented as opaque content:

```ts type-equiv
/**
 * The kind of information in producer-supplied context, declared by the
 * producer in the same `MessageSource`.
 *
 * `MessageSource.kind` answers *who produced this*; `form` answers *what kind
 * of thing it is*, and the two axes are deliberately independent — several
 * producers share one form, and one producer may emit more than one form over
 * a session.
 *
 * The vocabulary is SEMANTIC, never visual: a value states that the content is
 * a file's instructions or a catalog of available items, and a consumer decides
 * what that looks like. Colors, icons, ordering, and collapse defaults are the
 * consumer's business and must not enter this union. It grows one value at a
 * time as producers gain the structured fields their form needs; an absent or
 * unknown value is the documented default, presented as opaque content.
 */
type ContextForm =
  /** Instructions read out of workspace files the model is expected to follow. */
  | 'instructions'
  /** A catalog of items available in this session, republished as it changes. */
  | 'catalog'
  /** Current state, where a later snapshot from the same producer supersedes an earlier one. */
  | 'snapshot'
  /** A one-off account of something that just happened; it supersedes nothing. */
  | 'notice'
  /** A message another agent addressed to this one. */
  | 'relay'
  /** Material lifted out of another session's log, possibly reduced on the way in. */
  | 'recall'
```

```ts type-equiv
/** One named contribution to a `snapshot`-form context, in assembly order. */
interface ContextSnapshotSection {
  /** The contributing subsystem's name. */
  readonly name: string
  /** That contribution's model-facing text, exactly as assembled. */
  readonly text: string
}
```

```ts type-equiv
/**
 * Producer-declared {@link ContextForm} and the fields that form requires,
 * mixed into the source types that carry one.
 *
 * Discriminated by `form` so a producer cannot select a form without the
 * fields needed to present it: a `notice` must record its one-line
 * account, a `snapshot` its sections. Omitting `form` stays valid — an
 * undeclared context is the documented default.
 */
type ContextFormed =
  | { readonly form?: never }
  | { readonly form: 'instructions' }
  | { readonly form: 'catalog' }
  | {
    readonly form: 'snapshot'
    /** The named contributions this snapshot assembled, in order. */
    readonly sections: readonly ContextSnapshotSection[]
  }
  | {
    readonly form: 'notice'
    /** One-line account of what happened, shown without expanding the row. */
    readonly summary: string
  }
  | { readonly form: 'relay' }
  | { readonly form: 'recall' }
```

<a id="streamchunk--the-raw-protocol"></a>

## `StreamChunk` — the raw protocol

A streaming response interleaves several typed blocks (text, reasoning, multiple tool calls). `index` ties each delta to its block; `block-end` carries the fully-assembled `ContentBlock` so consumers don't have to re-assemble deltas themselves. It is a **closed** discriminated union — a `switch` over `type` ends with `assertNever`, so adding a variant breaks compilation at every consumer that must handle it.

Adapters may normalize provider-specific reasoning encodings before emitting `StreamChunk`s. The pi-ai adapter's `openai-completions` path recognizes only a first non-whitespace `<thinking>`, `<analysis>`, or `<think>` prefix in ordinary text after a non-empty matching close; native reasoning fields remain native. Unclosed, empty, inline, and code or XML occurrences remain text, and cumulative ordinary content stays authoritative when it differs from streamed deltas. This compatibility heuristic can split one provider text block into Harness reasoning and text blocks, so the adapter omits block-aligned replay metadata for that response; the package-specific rules are in the [`llm-pi-ai` README](../../packages/llm/llm-pi-ai/README.md).

`LlmRuntime` wraps the complete `llm/stream` waterfall with a provider-neutral fail-closed guard. It withholds an undecided leading text prefix and emits `UNSAFE_MODEL_OUTPUT` instead of publishing a tagged or incomplete thinking prefix when an adapter or middleware leaves one unnormalized. The guard runs before session consumers receive chunks, so a provider-specific normalizer can preserve a valid answer while a stale or alternate route cannot leak the raw prefix.

```ts type-equiv
/**
 * Adapter-private lossless-JSON state for replaying a successful response,
 * carried by a terminal `finish` chunk and stored on the assembled assistant
 * message's model source. Both halves stay opaque to the harness; only the
 * split is shared vocabulary, so assembly can keep stored metadata aligned
 * with stored content without reading either half.
 */
interface ReplayEnvelope {
  /** Response-level adapter-private metadata (ids, native stop reason). */
  response: unknown
  /**
   * Per-block adapter-private metadata, one entry per emitted block in
   * first-seen stream order. When assembly drops a block it drops the entry at
   * the same position; entries whose length does not match the emitted block
   * count discard the whole envelope. An adapter whose metadata is independent
   * of block structure omits this field and the envelope passes through
   * assembly unchanged.
   */
  blocks?: readonly unknown[]
}
```

```ts type-equiv
/**
 * Raw streaming protocol emitted by adapters.
 * Block indexes correlate interleaved deltas, and `block-end` carries the
 * assembled block. Adapters emit usage before the terminal finish and nothing
 * afterward; tool arguments remain raw JSON strings. An adapter implementation
 * may throw, but `LlmRuntime.stream()` normalizes that failure to a terminal
 * `error` or `aborted` finish before exposing it to consumers.
 */
type StreamChunk =
  | { type: 'block-start'; index: number; blockType: ContentBlockType }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: ToolCallId; name?: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: ContentBlock }
  | {
    type: 'usage'
    usage: TokenUsage
    /** Non-secret credential-resolution source used for cost attribution. */
    credentialSource?: string
  }
  | {
    type: 'finish'
    reason: FinishReason
    /** Replay metadata for a successful response; see {@link ReplayEnvelope}. */
    replayState?: ReplayEnvelope
  }
```

## `LlmFailure`

Every thrown or in-band final-adapter failure normalizes to one serializable provider-neutral payload. `providerRetryAfterMs` is a validated positive delay requested by the provider, not a retry decision; `ProviderRequestId` is an opaque branded string for diagnostics.

```ts type-equiv
/** Serializable provider or transport failure facts; policy decides whether they are retryable. */
interface LlmFailure {
  /** Human-readable provider or transport failure. */
  readonly message: string
  /** Stable provider-neutral machine-routing code. */
  readonly code: string
  /** HTTP status returned by the provider, when available. */
  readonly status?: number
  /** Provider-requested delay in milliseconds, when valid and available. */
  readonly providerRetryAfterMs?: number
  /** Opaque provider-issued request identifier for diagnostics. */
  readonly requestId?: ProviderRequestId
  /**
   * With code `IMAGE_OFFLOAD_REQUIRED`: how many more of the oldest retained
   * image occurrences the route needs offloaded before the same request fits
   * its exact byte accounting. `dsh-compaction-image-offload` records the
   * selected occurrences in an `image/offload` event and retries the step.
   */
  readonly offloadImages?: number
}
```

## The adapter contract

Every adapter MUST obey these, and every consumer may rely on them:

- **`usage` before `finish`, nothing after `finish`.** Defer both to the provider's end-of-stream marker so a trailing usage-only chunk can't violate the ordering.
- **Tool-call `arguments` stay raw JSON strings end-to-end.** Partial fragments stream via `argumentsDelta`; a provider that hands back parsed objects re-stringifies at `block-end`.
- **Adapter failures become terminal stream events.** The runtime normalizes errors thrown while opening or iterating the adapter stream into a `finish` chunk with `kind: 'error'` or `kind: 'aborted'` and an `LlmFailure`. For a failed attempt the loop records `assistant/attempt` and calls `agent/request-error` with the turn, step, provider, structured failure, retry policy and signal. Without a retry it raises `LlmError` from that failure.
- **One adapter call is one attempt.** When a listener returns `{ kind: 'retry' }`, the loop prepares another request in the same turn and step without another `step/start`. Direct `ctx.llm.stream()` calls still make one attempt.
- **Provider stalls are bounded at the transport.** Both shipping remote adapters expose positive finite `streamIdleTimeoutMs` with a five-minute default. The watchdog arms only while iterator `next()` is outstanding, uses one stable signal for the whole request, maps its own expiry to `TIMEOUT`, and keeps an earlier caller abort as `ABORTED`.
- **Context overflow has one canonical code.** Both DeepSeek adapters classify explicit provider detail through `isContextWindowExceededError()` and surface `CONTEXT_WINDOW_EXCEEDED`, whether the failure arrives as a thrown HTTP `LlmError` or an in-band finish error. Consumers route on the code, never provider text.
- **An empty completion is a retryable error, not a silent success.** Both adapters map a terminal `stop` finish that carried no content blocks to `finish {kind:'error'}` with the canonical `EMPTY_RESPONSE` code, and `dsh-llm-retry` retries it by default; see [empty model responses are retryable](../../.agents/notes/implemented/bug-fix/2026-07-24-empty-model-response-is-retryable.md).
- **Every provider HTTP request carries the app-attribution header.** Adapters send `attributionHeaders()` (below) - the `User-Agent` baseline - and prove it with a wire-level test.
- **Replay state is adapter-owned; its split is shared.** A successful `finish` may carry a `ReplayEnvelope`: opaque response-level metadata plus optional per-block entries aligned with the emitted block sequence. The alignment is the harness's vocabulary — when assembly drops a block it drops the entry at the same position, so stored metadata always describes stored content. The loop stores the pruned envelope with the assembled assistant message. On a later request, `LlmRuntime` passes the state only when the historical provider and target provider are currently registered to the exact same adapter instance. That adapter validates the state and owns any cross-model or cross-provider conversion; other adapters receive the provider-neutral content plus provider/model fields without the private state. Durable content stays authoritative: a stored state the reading adapter cannot use degrades that one message to provider-neutral conversion with a diagnostic instead of failing the request.

## `ResolvedRetryPolicy`

Retry configuration resolves before route registration into an immutable discriminated union. Normal mode carries `mode: 'normal'`, finite `maxRetries`, `retryableCodes`, and required `initialDelayMs`, `maxDelayMs`, and `jitterRatio`; always mode carries `mode: 'always'` and the same required backoff fields without a finite maximum. Omitting a provider policy uses the normal default of five retries. Layered settings may retain normal-only `maxRetries` or `retryableCodes` after switching to always mode; the resolver ignores those inactive fields and captures the pure always policy. `LlmRuntime.providerRetryPolicy(provider)` returns the registered value, and `llmRetryPolicyOf(stream)` returns the value captured from the serving registration after the call selects it, so later route disposal or replacement cannot change an in-flight failure's recovery policy. The [generated config catalog](../config-catalog.md) lists the optional input fields.

## `AppIdentity` — app attribution

The static public application identity every adapter sends to providers ([`packages/llm/llm/src/attribution.ts`](../../packages/llm/llm/src/attribution.ts)). `attributionHeaders(identity?)` maps it to the standard `User-Agent` header only; OpenRouter-specific app attribution headers are intentionally not supported by this contract. The default `APP_IDENTITY` sources its version from the package manifest; every field is a public product fact - no secrets, paths, session ids, or per-user identifiers, and nothing per-request may influence the values. Rationale: [Mandatory `User-Agent` attribution](../../.agents/notes/implemented/architecture/2026-06-21-mandatory-app-attribution-headers.md).

```ts type-equiv
/**
 * Request price of one ordered image occurrence under one exact model route's
 * request projection. The adapter estimates the visual tokens for a retained
 * image from provider rules or a heuristic and supplies the model-visible
 * text sent with or instead of it (request-preview handle, offload placeholder,
 * or text-only substitution). The caller adds its own estimate for this text
 * to the estimated visual tokens.
 */
interface LlmImageRequestPrice {
  /** Estimated visual tokens for a retained image, or 0 when only text represents this occurrence. */
  visualTokens: number
  /** Model-visible text sent for this occurrence, to be priced by the caller's text estimator. */
  text: string
}
```

```ts type-equiv
/**
 * Provider-side request-image pricing for one exact model route. Implemented
 * by adapters whose provider charges visual tokens; consumers (the token
 * meter) resolve it synchronously per measurement, so implementations must not
 * perform I/O.
 */
interface LlmImageRequestPricing {
  /**
   * Price every image occurrence of one request projection.
   * @param images - surface image blocks in request order, one entry per occurrence; an `offloaded` block
   *   is priced as its placeholder text.
   * @returns one price per occurrence, aligned by index with `images`.
   */
  priceImages(images: readonly ImageBlock[]): readonly LlmImageRequestPrice[]
}
```

```ts type-equiv
/**
 * Static public application identity sent to LLM providers.
 *
 * Every field is a public product fact, safe on every request: no secrets,
 * local paths, session ids, prompt text, or per-user identifiers belong here,
 * and nothing per-request may influence the values.
 */
interface AppIdentity {
  /** `User-Agent` product token (lowercase, hyphenated). */
  product: string
  /** Product version; sourced from package metadata, never hand-copied. */
  version: string
  /** Repository home URL of the app, used as the `User-Agent` comment. */
  url: string
  /** RFC 9110 product token appended after the comment, such as `dsh-profile/web`. */
  suffix?: string | undefined
}
```

## `TokenUsage`

Per-call token accounting. Counts are **disjoint**: `inputTokens` is uncached input only; cached input is reported separately, and billed input is the sum of the three. Adapters whose providers fold cache hits into a single prompt total (DeepSeek's `prompt_tokens`) subtract them back out. `reasoningTokens`, when present, is informational detail already included in `outputTokens`; totals must not add it again.

```ts type-equiv
/**
 * Token accounting for one model call (cache fields are optional).
 *
 * Counts are DISJOINT: `inputTokens` is uncached input only; cached input is
 * reported separately as `cacheReadTokens`/`cacheWriteTokens` (billed input =
 * sum of the three). Adapters whose providers fold cache hits into a total
 * prompt count (DeepSeek's `prompt_tokens`) subtract them out.
 */
interface TokenUsage {
  inputTokens: number
  outputTokens: number
  /**
   * Exact full-call total including aggregate prompt and output tokens.
   *
   * Adapters preserve a provider total or derive it from authoritative
   * aggregate prompt/output counters; they omit it when unavailable or
   * inconsistent.
   */
  totalTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}
```

## `BlockAssembler`

`BlockAssembler` ([`packages/llm/llm/src/assembler.ts`](../../packages/llm/llm/src/assembler.ts)) is the single shared implementation that folds a `StreamChunk` stream back into `ContentBlock`s, usage, finish reason, and replay state. The loop logs the raw chunks while feeding the same chunks through an assembler, then stores the assembled assistant content with the provider and model that produced it. A consumer that needs the assembled result without re-implementing the fold uses this.

One keep/drop decision covers content and metadata together: a `max-tokens` finish drops every tool call because a truncated call is unsafe to execute, and the same decision prunes the replay envelope's per-block entry at each dropped position. `blocks()` and `replayState` therefore cannot disagree, whatever assembly removes.

```ts public-api
/**
 * Incrementally assembles raw {@link StreamChunk}s into complete
 * {@link ContentBlock}s and a final assistant {@link Message}.
 *
 * The agent loop feeds it while logging raw chunks for replay fidelity, then
 * reads `blocks()` / `message()` / `usage` / `finish` once the stream ends,
 * or `interruptedBlocks()` when cancellation cut the stream short.
 *
 * Tolerant of delta-only protocols (no block-start/end); deltas arriving for
 * an index already closed by `block-end` are ignored (malformed stream) so a
 * misbehaving adapter cannot grow memory or corrupt a completed block.
 */
declare class BlockAssembler {
  /**
     * Feed one chunk into the assembly state.
     * @param chunk - the next raw chunk, in stream order.
     */
  push(chunk: StreamChunk): void;
  /**
     * Assemble all blocks seen so far, in stream order.
     * @returns one block per seen index, except that max-token truncation drops
     *   tool calls that cannot be executed safely; an open block assembles from
     *   its accumulated deltas (an unknown block type never closed by `block-end` throws).
     */
  blocks(): ContentBlock[];
  /**
     * Assemble the prefix an interrupted stream can safely finalize: closed and
     * open text/reasoning blocks with non-whitespace content, in stream order.
     * Tool calls are omitted because interruption precedes dispatch; retaining
     * one would require a fabricated result. Open unknown blocks are also omitted.
     * @returns the kept blocks; empty when nothing streamed before the interruption.
     */
  interruptedBlocks(): ContentBlock[];
  /**
     * Assemble the interrupted content with the corresponding replay metadata.
     * @returns Visible text and reasoning with only their own adapter entries in stream order.
     */
  interrupted(): { blocks: ContentBlock[]; replay: ReplayEnvelope | undefined };
  /** Usage from the `usage` chunk; undefined until one arrives. */
  get usage(): TokenUsage | undefined;
  /** Finish reason from the `finish` chunk; `{kind: 'stop'}` when the stream ended without one. */
  get finish(): FinishReason;
  /**
     * Replay metadata from the terminal finish chunk, if any, with per-block
     * entries pruned in step with {@link blocks}. Undefined when the envelope's
     * entries do not align with the emitted blocks.
     */
  get replayState(): ReplayEnvelope | undefined;
  /**
     * The assembled assistant message.
     * @param source - provider/model attribution (without the `kind` tag) for the assembled message.
     * @returns a frozen assistant-role message over `blocks()` (same open-block assembly rules).
     */
  message(source: Omit<ModelMessageSource, 'kind'>): AssistantMessage;
}
```

<a id="the-model-request-and-result"></a>

## The model request

One model call is a fully-assembled `GenerateOptions`. The adapter answers with a raw [`StreamChunk`](#streamchunk--the-raw-protocol) stream; the consumer assembles it with [`BlockAssembler`](#blockassembler).

Source: [`packages/llm/llm/src/types.ts`](../../packages/llm/llm/src/types.ts)

Provider and model discovery uses small provider-neutral descriptors. A model catalog is advisory: routing still keys on a registered provider, and an adapter may accept unlisted model ids.

Deployment policy can authorize an exact `(provider, model)` route. Consumers use the same decision when presenting catalogs, selecting a model, and executing a call; if no policy service is mounted, the deployment has no model authorization filter.

```ts type-equiv
/** Exact provider/model route presented to the policy. */
interface ModelAccessTarget {
  provider: string
  model: string
}
```

```ts type-equiv
/** Route authorization can require the adapter to prove personal credential ownership before dispatch. */
type ModelAccessDecision =
  | { allowed: true; requiresPersonalCredential?: true }
  | { allowed: false; reason: string }
```

Registering an adapter returns a handle: the disposer, plus the atomic route replacement a plugin whose route set is user-configurable needs.

```ts type-equiv
/**
 * What {@link LlmRuntime.registerAdapter} returns: the disposer, plus an
 * atomic route replacement for the same adapter instance.
 */
interface AdapterRegistrationHandle {
  /** Release every route this registration currently holds. */
  (): void
  /**
   * Replace this registration's routes with `providers`, keeping the same
   * adapter instance. The candidate set is validated in full first — a
   * conflict with another adapter, an invalid name, or bad provider metadata
   * throws and leaves the current routes untouched — and the swap itself is
   * one synchronous section, so no request can observe a gap. An empty array
   * is legal here (a settings section that emptied holds zero routes while
   * staying registered), unlike an empty initial registration.
   *
   * Throws `LlmError` with code `REGISTRATION_DISPOSED` once the registration
   * has been released: its routes are gone and its disposer has already run,
   * so anything registered afterwards would have no owner left to release it.
   * @param providers - the complete next route set for this registration.
   */
  replace(providers: string[]): void
}
```

```ts type-equiv
/** Display metadata for one registered provider route. */
interface LlmProviderInfo {
  /** Provider route key used by {@link GenerateOptions.provider}. */
  id: string
  /** Human-readable provider name for selectors and diagnostics. */
  name: string
}
```

Adapter plugins additionally declare which routes *could* run through `registerConfigurableProviders()`, addressing each one's user-settings section, so configuration surfaces can offer dormant providers before any route registers.

```ts type-equiv
/**
 * One provider route an adapter plugin can activate through configuration,
 * whether or not the route is currently registered. Configuration surfaces
 * merge this directory with `listProviders()` to offer every configurable
 * provider alongside its live/dormant state.
 */
interface LlmConfigurableProvider {
  /** Provider route key this entry activates when configured. */
  provider: string
  /** Human-readable provider name for configuration surfaces. */
  displayName: string
  /** User-settings namespace whose section configures this provider. */
  settingsNs: string
  /**
   * Path from that namespace's section root to this provider's profile
   * object; empty when the whole section is the profile.
   */
  settingsPath: readonly string[]
  /**
   * Whether the owning adapter knows this route only because configuration
   * declared it — a gateway or self-hosted server it ships nothing about.
   * Absent means the adapter draws no such distinction; false means it does
   * and this route is one of its own. Only the adapter can answer: a stored
   * profile is how a user-added route AND a corrected shipped one both look
   * from outside.
   */
  declared?: boolean
  /** Configuration diagnostic for repair; unaffected models may remain serviceable. */
  error?: string
  /**
   * Route endpoint the adapter uses when the profile sets no `baseURL`; the
   * adapter may still send an individual model to that model's own endpoint.
   * Absent when the route has no fixed endpoint.
   */
  defaultBaseURL?: string
  /** Environment variables used to construct a provider endpoint; absent when none are reported. */
  baseURLEnv?: readonly string[]
  /** Authentication the adapter performs when the profile names no credential reference; absent when it reports none. */
  nativeAuth?: LlmNativeAuth
  /** Optional ownership label supplied by a scoped configuration provider. */
  management?: 'personal' | 'organization' | 'project' | 'external'
  /** Public project id when this route belongs to a project. */
  projectId?: number
}
```

```ts type-equiv
/**
 * What a model is called for. A `chat` model answers conversation requests; an
 * `image-generation` model answers only the `image-generation` operation.
 */
type LlmModelKind = 'chat' | 'image-generation'
```

`ctx.llm.listModels()` returns one kind, `chat` unless the caller asks for another, so an image model never reaches a conversation selector. A conversation request for one fails with `MODEL_KIND_UNSUPPORTED`. [Image generation](image-generation.md) describes the other kind.

```ts type-equiv
/** One adapter-discovered model; catalog membership is advisory, not request validation. */
interface LlmModelInfo {
  /** Provider route that owns this model entry. */
  provider: string
  /** Model id passed to {@link GenerateOptions.model}. */
  id: string
  /** Human-readable model name for selectors. */
  name: string
  /** Optional user-facing distinction from otherwise similar models. */
  description?: string
  /** What the model is called for; absent means `chat`. */
  kind?: LlmModelKind
  /** Accepted request modalities; absent means unknown, while an explicit omission is negative capability. */
  inputModalities?: readonly ModelModality[]
  /** Declared mid-conversation system prompt handling; absent means only a leading system message is read. */
  systemPromptUpdate?: SystemPromptUpdate
}
```

Correctness-sensitive metadata is resolved separately from the advisory catalog and is owned by the adapter serving the exact route. Context capacity, adapter call defaults, and reasoning choices share one exact-model result so consumers do not repeat authoritative model resolution.

```ts type-equiv
/** Provider-owned context capacity for one exact provider/model route. */
interface LlmModelContext {
  /** Maximum combined request and response context in tokens. */
  contextWindow: number
}
```

Reasoning effort is another exact-route capability. The core brands identifiers but does not enumerate their values; each adapter owns the ordered set, display names, and optional deployment default.

```ts type-equiv
/** Adapter-owned identifier for one model's selectable reasoning effort. */
type ReasoningEffortId = Branded<'ReasoningEffortId'>
```

```ts type-equiv
/** Display metadata for one adapter-owned reasoning effort. */
interface LlmReasoningEffortInfo {
  /** Opaque stable value accepted by {@link GenerateOptions.reasoningEffort}. */
  id: ReasoningEffortId
  /** Human-readable effort name for selectors and diagnostics. */
  name: string
  /** Optional user-facing distinction from otherwise similar efforts. */
  description?: string
}
```

```ts type-equiv
/** Selectable reasoning efforts for one exact provider/model route. */
interface LlmModelReasoningInfo {
  /** Supported efforts in adapter-preferred display order. */
  efforts: readonly LlmReasoningEffortInfo[]
  /**
   * Adapter-configured default materialized into requests when callers omit
   * an effort. Absence preserves the provider's own default.
   */
  defaultEffort?: ReasoningEffortId
}
```

```ts type-equiv
/** Exact-route model metadata resolved by its owning adapter. */
interface LlmResolvedModelInfo extends LlmModelInfo {
  /** Provider-owned context capacity when known. */
  context?: LlmModelContext
  /** Adapter-configured per-request output cap materialized when callers omit one. */
  defaultMaxTokens?: number
  /** Whether the adapter lowers each request's output cap to the room its input leaves; absent means the cap is sent unchanged. */
  outputFitsContext?: true
  /** Adapter-owned selectable reasoning levels when exposed. */
  reasoning?: LlmModelReasoningInfo
  /** Declared mid-conversation system prompt handling; absent means only a leading system message is read. */
  systemPromptUpdate?: SystemPromptUpdate
  /** Declared mid-conversation tool declaration handling; absent means every request declares the complete tool list. */
  toolUpdate?: ToolUpdate
}
```

```ts type-equiv
/** A single model request, fully assembled. */
interface GenerateOptions {
  /** Registered provider route selecting the adapter instance. */
  provider: string
  model: string
  /** Adapter-owned reasoning effort selected for this exact model. */
  reasoningEffort?: ReasoningEffortId
  /**
   * Ordered conversation messages, exactly as the provider sees them. A
   * loop-built request passes the derived history (dsh-agent-loop), whose
   * leading system-role message carries the system prompt; a hand-built
   * one-shot may include identity-free user inputs.
   */
  messages: RequestMessage[]
  /** Exact adapter-owned operation input; only a prepared operation may dispatch it, and `messages` is then empty. */
  operation?: LlmOperationInput
  /**
   * System prompt text for one-shot callers; adapters map it to the provider's
   * system slot ahead of `messages`. Loop-built requests leave it undefined.
   */
  system?: string
  /** Tool schemas (adapters map to the provider's `tools` field). */
  tools?: ToolSchema[]
  /** Session-folded tool history used for route projection; omission sends complete declarations without tool updates. */
  toolHistory?: ToolHistory
  temperature?: number
  maxTokens?: number
  /**
   * Stop sequences: generation halts as soon as the model produces any one of
   * these strings (adapters map to the provider's stop field, e.g. OpenAI
   * `stop`). The stop string itself is not included in the output.
   */
  stop?: string[]
  signal?: AbortSignal
  /**
   * Session identity stamped by the loop for request routing. Replay uses it
   * to separate cursors; adapters may map it to model-hidden transport metadata.
   */
  sessionId?: Branded<'SessionId'>
  /** Resource ownership for execution, live interactive work, or Runtime maintenance; never sent to the adapter. */
  resourceOrigin?: ResourceOriginIntent
  /**
   * Provider-neutral classification for an auxiliary model call. Adapters may
   * map the purpose to model-hidden transport metadata or purpose-specific
   * generation policy. Ordinary conversation requests leave it unset.
   */
  purpose?: 'compaction' | 'session-title' | 'auto-review' | 'memory' | 'session-handoff' | 'web-search' | 'image-generation' | 'translation' | 'timeline-report'
}
```

Why a model response stopped is a merge-extensible reason. Terminal provider failures carry the streaming contract's [`LlmFailure`](#llmfailure):

```ts type-equiv
/**
 * Why a model response stopped.
 * Merge-extensible so adapters can surface provider-specific reasons.
 */
interface FinishReasonMap {
  'stop': { kind: 'stop' }
  'tool-calls': { kind: 'tool-calls' }
  'max-tokens': { kind: 'max-tokens' }
  'aborted': { kind: 'aborted'; failure: LlmFailure }
  'error': { kind: 'error'; failure: LlmFailure }
}
```

`FinishReason = FinishReasonMap[keyof FinishReasonMap]`. `TokenUsage` (per-call accounting with disjoint cache fields) is detailed [below](#tokenusage).

`GenerateOptions.tools` carries `ToolSchema` — the JSON-schema description of a tool, as sent to the model. It is declared in dsh-llm (not dsh-tools) precisely because it is part of the request the loop assembles every step:

```ts type-equiv
/**
 * JSON-schema description of a tool, as sent to the model.
 *
 * Declared here (not in dsh-tools) because it is part of {@link GenerateOptions};
 * dsh-tools' ToolDefinition and dsh-system-prompt's PromptAssembly both import
 * it from this package.
 */
interface ToolSchema {
  /**
   * Requests deferred loading of the tool definition into model context,
   * independently of whether a tool-addition block records the tool.
   * Uses Anthropic's defer_loading terminology.
   */
  deferLoading?: true
  name: string
  description: string
  /** JSON Schema object for the arguments. */
  parameters: Record<string, unknown>
}
```

The model-facing `ToolSchema` is the wire type; the registered `ToolDefinition` that produces it (schema + `execute`) is on [tools.md](tools.md).

A provider a surface is still drafting has no route and no catalog, so interrogation is described separately: the request carries the draft the user is editing, and the reply is candidates a surface may adopt rather than a catalog it must serve.

```ts type-equiv
/**
 * One interrogation of a provider endpoint that configuration has not stored
 * yet. Configuration surfaces send the draft a user is still editing, so the
 * request carries the endpoint and credential directly instead of naming a
 * route: a provider being added has no route to name.
 */
interface LlmModelDiscoveryRequest {
  /**
   * Route the draft is editing, when it edits an existing one. A route whose
   * adapter already knows its models answers from that knowledge instead of
   * asking the endpoint — the adapter's own registry is the better answer, and
   * it costs no network call.
   */
  provider?: string
  /**
   * Endpoint to interrogate. Optional because a route the adapter already
   * describes needs none; a route it does not must supply one.
   */
  baseURL?: string
  /** Wire protocol the endpoint speaks, when the draft names one. */
  api?: string
  /** Credential for this interrogation alone; the harness never stores it. */
  apiKey?: string
}
```

```ts type-equiv
/**
 * One model an endpoint reports about itself. Every field but the id is
 * optional because most provider listings disclose an id and nothing else;
 * a surface adopting one of these still owes the capacities its adapter needs.
 */
interface LlmDiscoveredModel {
  /** Model id the endpoint accepts. */
  id: string
  /** What the model is called for, as disclosed or as its name shows; absent means nothing identifies it as other than a chat model. */
  kind?: LlmModelKind
  /** Human-readable name when the endpoint supplies one. */
  name?: string
  /** Maximum combined request and response context, when disclosed. */
  contextWindow?: number
  /** Maximum output tokens, when disclosed. */
  maxTokens?: number
  /** Accepted input types when disclosed by the catalog or endpoint; absent means unknown. */
  inputModalities?: readonly ModelModality[]
  /** Whether the model reasons, when disclosed; `true` without {@link reasoningEfforts} means no selectable level is known. */
  reasoning?: boolean
  /** Selectable reasoning levels when disclosed, each mapped to the value the endpoint accepts. Never includes `off`. */
  reasoningEfforts?: Readonly<Record<string, string>>
}
```

For `openai-completions` and `openai-responses`, endpoint discovery treats `baseURL` as a prefix and tries that prefix before one trailing `/v1` toggle when the listing answers 404, 405, or explicit `text/html`. An optional process-local cache can share the successful prefix with streaming requests; it is not persisted or written back to settings. Anthropic message requests normalize a trailing `/v1` and always append exactly `/v1/messages`.

### The request envelope: `LlmCallConfig` and the logged header

The loop builds each request from logged state. `EpochHeader` records call config, marks the fields supplied by adapter defaults, and records the authoritative returned tool order (configured by `toolOrder`, or lexicographic when unset) through full `request/header` snapshots; the rendered system prompt is a `system/message` surface event inside derived history. Together with derived history, this makes the request reconstructable from the session log. See [session.md](session.md#the-request-header-event-requestheader) and the [reconstructability Agent Note](../../.agents/notes/implemented/architecture/2026-07-05-reconstructable-requests.md).

`agent/request` receives a frozen call-config seed and may return a replacement to switch provider, model, reasoning effort, or sampling. Before the waterfall, the loop removes values marked as adapter defaults so exact-model preparation materializes the selected route's current values; unmarked explicit settings remain in the proposal. After the waterfall, preparation rejects unsupported explicit effort ids without clamping and logs the effective config plus the fields supplied by adapter defaults under the turn signal. The prepared call keeps one adapter registration through dispatch. Requests reaching `llm/stream` are deep-frozen, so mutation throws, and carry a process-local loop identity so observers do not confuse separately logged frozen auxiliary calls with conversation requests.

On the wire, a loop-built request reads the rendered prompt assembly as a leading system-role message followed by the rest of the derived history. The logged request snapshot ends with the newest `user/message` on a turn's first step and the previous step's tool results on later steps. The dev invariant recomputes exactly this equation against every loop-built request.

FIXME(call-config-shape): revisit which remaining fields are genuinely epoch-level for cache purposes (`model` and the model-owned reasoning effort are explicit; the sampling scalars sit here out of caution).

```ts type-equiv
/**
 * Provider, model, reasoning effort, and sampling scalars of one conversation's
 * requests. Every field maps 1:1 onto the same-named `GenerateOptions` field;
 * the loop builds requests from the logged header rather than accepting these
 * per call.
 */
interface LlmCallConfig {
  provider: string
  model: string
  reasoningEffort?: ReasoningEffortId
  temperature?: number
  maxTokens?: number
  stop?: string[]
}
```

```ts type-equiv
/**
 * Effective config fields supplied by exact-model adapter resolution rather
 * than by the caller's request proposal.
 */
interface LlmCallConfigAdapterDefaults {
  reasoningEffort?: true
  maxTokens?: true
}
```

## Native model operations

`LlmOperationMap` is an initially empty, merge-extensible vocabulary. Each `LlmOperationDefinition<Parameters, Request, Result>` supplies the operation's input, exact secret-free request and returned result. `LlmOperationParameters<Name>`, `LlmOperationRequest<Name>` and `LlmOperationResult<Name>` select those types; `LlmOperationInput` is the correlated name/request union exposed to model middleware.

`PreparedAdapterCall.operations` contains optional `LlmOperationFactories`. Each factory receives parameters and the resolved model config and returns a `PreparedAdapterOperation<Name>`. Preparation performs no provider I/O or credential lookup. Its `request` must match the later wire input. `run(options, observer)` owns execution and transport cleanup; `LlmOperationObserver.usage()` reports actual cumulative counts and their credential source, including counts obtained before a later failure. The last report wins, and absent usage remains absent.

`LlmDeferCleanup` accepts a promise that resolves after the adapter's transport stops. When the transport outlives a reported timeout or cancellation, an ordinary adapter invokes its `deferCleanup` callback before settling the iterator. A native operation invokes `LlmOperationObserver.deferCleanup` before settling `run()`. A pending, absent, or rejected shutdown acknowledgement leaves the permit occupied while closure is unconfirmed. The optional source identifies `provider-stream` or `response-body` cleanup for diagnostics. Every reported promise must resolve before the permit can be released.

`LlmRuntime.prepareOperation()` captures the same adapter generation and model metadata as `prepareCall()`. Its `PreparedLlmOperation<Name>` exposes frozen metadata, a detached frozen `request` and once-only `run()` instead of `stream()`. The Consumer records the request in its Session event before calling `run()`. Execution supplies empty conversation messages and `GenerateOptions.operation` through ordinary middleware, checkpoints, policy and model admission. A denied or cancelled operation fails; middleware cannot synthesize success without the actual operation result. Unsupported operations fail with `MODEL_OPERATION_UNSUPPORTED`. [Native Messages search](../../packages/web/web-search-deepseek/README.md) is one Consumer.

Model streams capture their policy owner before asynchronous middleware. They refuse missing required policy, owner withdrawal or replacement across waits, then enforce that owner's route decision after final asynchronous guards. `modelAccessRequired` remains on a Gateway runtime's root lifetime, preventing provider withdrawal from restoring independent execution.

## Pi-ai request headers

`PiAiRequestHeaderContext` contains the prepared call's provider, model, resolved model `baseURL`, and optional Session id and auxiliary purpose. It is immutable, contains no messages or authentication fields, and accompanies a request-owned `Headers` object in the synchronous `llm-pi-ai/request-headers` waterfall. The [adapter's request-header documentation](../../packages/llm/llm-pi-ai/README.md#request-headers) defines contribution ownership, attribution precedence, and failure behavior. This extension point is specific to pi-ai inference requests.

## Service and provider contracts

`PreparedLlmCall.stream(options, guard?)` keeps optional consumer authorization separate from model input. `PreparedLlmCallGuard.authorize(signal?)` rechecks asynchronous eligibility after resource admission and before every provider request, with effective caller and resource-lease cancellation. `assertCurrent()` synchronously refuses a changed owner after all authorization awaits, before adapter entry or physical I/O. Guard rejection follows ordinary adapter failure reporting and releases quiescent permits.

`LlmAdapter` is the provider contract: subclass, implement `stream()`, and register one adapter instance with `ctx.llm.registerAdapter(providers, adapter)`. `GenerateOptions.provider` selects the registered adapter; `GenerateOptions.model` is passed to that adapter and need not be registered at lifecycle start. Duplicate provider routes fail atomically. Optional `providerRetryPolicy()` is captured per route with normal defaults, while `providerInfo()` and asynchronous `listModels()` feed `LlmRuntime.listProviders()` / `listModels()` with detached selector metadata. That catalog is advisory rather than a request whitelist: the adapter remains authoritative and may accept unlisted model ids. One asynchronous `resolveModel()` query returns exact model identity plus optional correctness-sensitive context capacity, an adapter-configured `defaultMaxTokens`, and ordered model-owned reasoning ids with an optional deployment default; absent fields mean unavailable metadata or provider-owned behavior, not invalid catalog membership. The resolver receives optional cancellation and must settle promptly after abort. `LlmRuntime.resolveModelInfo()` validates and detaches the aggregate. At the final adapter boundary, `resolveCallConfig()` materializes the output default only when `maxTokens` is absent and validates and materializes reasoning, so direct calls cannot bypass either configured behavior; direct dispatch captures one registration before awaiting that resolution. The agent loop instead uses `prepareCall()` to keep the same registration across model resolution, durable header logging, and dispatch, retain detached context metadata from that exact lookup, and report which config fields the adapter defaulted. Adapter lookup happens at the terminal continuation of the `llm/stream` waterfall, so a listener may short-circuit the call or route a mutable one-shot request before lookup. AgentLoop observes a request attempt once the outer waterfall returns a stream handle; that limited boundary does not prove a lazy terminal adapter was constructed or began provider I/O. The `block-start` / `block-end` `index` correlation and the assembler together mean an adapter only has to emit well-formed chunks — block reassembly is not each adapter's problem. [architecture.md](../architecture.md#turn-flow) shows where `ctx.llm.stream()` and the `llm/stream` waterfall sit in one turn.

```ts type-equiv
/** Consumer-owned authorization retained by one prepared stream, outside model input. */
interface PreparedLlmCallGuard {
  /**
   * Recheck asynchronous eligibility after admission and before each provider request.
   * @param signal - effective caller and resource-lease cancellation, when supplied.
   * @returns settlement of the consumer's live eligibility check; rejection refuses dispatch.
   */
  authorize(signal?: AbortSignal): Promise<void>
  /** Refuse a changed owner synchronously after all asynchronous authorization has settled. */
  assertCurrent(): void
}
```

```ts type-equiv
/** One model call whose config and adapter registration were resolved together. */
interface PreparedLlmCall {
  /** Detached, deep-frozen config with any adapter-owned default materialized. */
  readonly config: LlmCallConfig
  /** Immutable retry policy captured with the adapter registration. */
  readonly retryPolicy: ResolvedRetryPolicy
  /** Detached context metadata resolved with the registration-bound call. */
  readonly context?: LlmModelContext
  /** Exact model modalities captured with the adapter dispatch generation. */
  readonly inputModalities?: readonly ModelModality[]
  /** Exact model system-prompt update capability captured at preparation. */
  readonly systemPromptUpdate?: SystemPromptUpdate
  /** Exact model tool update mode captured with the adapter dispatch generation. */
  readonly toolUpdate?: ToolUpdate
  /** Config fields materialized by the captured adapter rather than proposed by the caller. */
  readonly adapterDefaults: LlmCallConfigAdapterDefaults
  /**
   * Dispatch this call once through the registration captured during
   * preparation. The request's call-config fields must match {@link config};
   * reuse or mismatch fails with `INVALID_PREPARED_CALL`.
   * @param options - fully assembled request carrying the prepared config.
   * @param guard - optional consumer authorization, checked after admission and immediately before provider I/O.
   * @returns the chunk stream, including the `llm/stream` waterfall.
   */
  stream(options: GenerateOptions, guard?: PreparedLlmCallGuard): AsyncIterable<StreamChunk>
}
```

```ts type-equiv
/** Model inference or an orchestration that owns separate nested model requests. */
type LlmCallKind = 'model' | 'orchestration'
```

```ts public-api
/**
 * Provider-wire adapter for the harness message and stream vocabulary. Register implementations
 * with `ctx.llm.registerAdapter(providers, adapter)`. Every provider HTTP request must include
 * `attributionHeaders()`; prove the headers are added in the wire request or library header hook. The direct-fetch
 * DeepSeek and library-backed pi-ai adapters meet this contract through different internals.
 */
declare abstract class LlmAdapter {
  /** Registration-owned execution role, model by default; orchestrations govern each nested model request separately. */
  readonly callKind: LlmCallKind;
  /** Whether every provider dispatch supplies the source of its resolved credential. */
  readonly reportsDispatchCredential: boolean;
  /**
     * Describe one provider route owned by this adapter.
     * @param provider - a route passed to `registerAdapter()` for this instance.
     * @returns detached display metadata whose id must equal `provider`.
     */
  providerInfo(provider: string): LlmProviderInfo;
  /**
     * Return the provider-owned retry policy captured with this route.
     * @param _provider - a route passed to `registerAdapter()` for this instance.
     * @returns a resolved policy, or `undefined` to use the normal defaults.
     */
  providerRetryPolicy(_provider: string): ResolvedRetryPolicy | undefined;
  /**
     * Resolve synchronous provider pricing for request images on one exact
     * route. Adapters that do not declare a provider formula return `undefined`.
     * @param _provider - registered provider route.
     * @param _model - exact model id.
     * @returns route-owned pricing, or `undefined` for neutral heuristic pricing.
     */
  imageRequestPricing(_provider: string, _model: string): import('./types.ts').LlmImageRequestPricing | undefined;
  /**
     * Resolve the maximum image dimensions and byte budgets this adapter uses for the model.
     * The default preserves normalized images; adapters that resize must override it.
     * @param _provider - registered provider route.
     * @param _model - exact model id.
     * @param image - normalized image whose request projection is being resolved.
     * @returns the target used by request serialization; encoded images can be smaller to satisfy the hard byte limit.
     */
  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef): ImageRequestTarget;
  /**
     * List models this adapter can currently advertise for one owned provider.
     * Core routing accepts unlisted model ids; catalog-driven entry points such
     * as the GUI may require membership. Adapters used there must advertise
     * their available models; the base empty catalog offers no GUI selection.
     * @param _provider - one provider route owned by this adapter.
     * @param _signal - optional cancellation; asynchronous adapters observe it
     * and settle only after their cleanup finishes.
     * @param _kind - kind the caller will keep; an adapter may return other
     * kinds, which {@link LlmRuntime.listModels} leaves out.
     * @returns discoverable models in adapter-preferred order.
     */
  listModels(_provider: string, _signal?: AbortSignal, _kind?: LlmModelKind): Promise<readonly LlmModelInfo[]>;
  /**
     * Resolve all metadata available for one exact model. This query is
     * independent of the advisory catalog and does not validate request routing.
     * @param provider - one provider route owned by this adapter.
     * @param model - exact model id passed to {@link GenerateOptions.model}.
     * @param _signal - cancellation for this exact-model lookup; asynchronous
     *   implementations must settle promptly after it aborts.
     * @returns provider/model identity plus any context, call-default, and reasoning metadata.
     */
  resolveModel(
      provider: string,
      model: string,
      _signal?: AbortSignal,
    ): Promise<LlmResolvedModelInfo>;
  /**
     * Bind exact model metadata and the eventual request dispatch to one adapter generation.
     * Dynamic adapters override this so settings changes between preparation and
     * dispatch cannot combine one generation's capabilities with another's endpoint.
     * @param provider - registered provider route.
     * @param model - exact model id.
     * @param signal - cancellation for model resolution.
     * @returns model metadata and a one-generation stream entry point.
     */
  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall>;
  /**
     * Stream one model call as raw chunks. The only required method.
     * Iterator completion or rejection includes owned transport cleanup except
     * for outstanding work reported through `deferCleanup` before settling.
     * Early `return()` confirms iterator cleanup only with `done: true`.
     * @param options - the fully-assembled request; implementations must honor `options.signal`.
     * @param dispatchRequest - when present, must wrap each provider request after
     * asynchronous preparation; absent uses direct adapter execution without runtime policy.
     * @param deferCleanup - report owned transport cleanup that outlives the iterator.
     * @returns the chunk stream, obeying the adapter contract documented on `StreamChunk`.
     */
  abstract stream(
      options: GenerateOptions, dispatchRequest?: LlmOperationDispatch, deferCleanup?: LlmDeferCleanup,
    ): AsyncIterable<StreamChunk>;
}
```

`ContentBlockType` (the key set the `index`-correlated blocks carry) derives from [`ContentBlockMap`](#content-blocks-and-messages) above.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxdeepseekllmapiextensions--deepseekllmapiextensionregistry"></a>

### `ctx.deepseekLlmApiExtensions` — `DeepSeekLlmApiExtensionRegistry`

Registry of independently owned top-level fields for official DeepSeek requests.

```ts cordis-catalog
/**
 * Register the sole provider of one top-level request field. Registration is effect-scoped.
 * @param field - declaration-merged field owned by the provider.
 * @param provider - request-time field preparation and optional acceptance behavior.
 * @returns disposer that releases the field.
 */
register<K extends keyof DeepSeekLlmApiExtensionMap>( field: K, provider: DeepSeekLlmApiExtensionProvider<DeepSeekLlmApiExtensionMap[K]>, ): () => Promise<void>

/**
 * Prepare every currently registered field from one immutable base request.
 * A provider whose preparation throws, or whose value cannot be cloned, is omitted
 * from this request; the first such failure per field is logged. Only cancellation rejects. Field values are cloned
 * and frozen; providers retain no mutable alias to the outgoing request.
 * @param request - exact serialized request facts before extension fields.
 * @returns detached fields and their idempotent joint acceptance transaction.
 */
async prepare(request: DeepSeekLlmApiExtensionRequest): Promise<PreparedDeepSeekLlmApiExtensions>
```

Source: [`packages/llm/deepseek-llm-api-extensions/src/index.ts`](../../packages/llm/deepseek-llm-api-extensions/src/index.ts)

<a id="ctxllm--llmruntime"></a>

### `ctx.llm` — `LlmRuntime`

The abstract `llm` service: an adapter registry plus a streaming model-call API, interceptable via the `llm/stream` waterfall.

```ts cordis-catalog
/**
 * Mark one exact, possibly frozen request as assembled by this service's AgentLoop.
 * @param request - loop-owned request envelope before dispatch through this service.
 * @returns the same request object; copies and other service instances do not inherit the marker.
 * @throws LlmError when the owning service has been withdrawn.
 */
markAgentLoopRequest<T extends GenerateOptions>(request: T): T

/**
 * Check whether this live service recorded the exact request as AgentLoop input.
 * @param request - envelope observed at the service-bound LLM waterfall.
 * @returns false for foreign, copied or unmarked objects and after service withdrawal.
 */
isAgentLoopRequest(request: GenerateOptions): boolean

/**
 * Register an adapter for the given provider routes. Throws `LlmError` with code
 * `DUPLICATE_ADAPTER` if any provider already has an adapter (all-or-nothing).
 * Disposed with the fiber.
 * @param providers - every provider route this adapter should serve.
 * @param adapter - the adapter that streams calls for those providers.
 * @returns the disposer, carrying {@link AdapterRegistrationHandle.replace}.
 */
registerAdapter(providers: string[], adapter: LlmAdapter): AdapterRegistrationHandle

/**
 * Describe provider routes with a registered adapter.
 * @returns detached provider metadata in registration order.
 */
@Remote listProviders(): LlmProviderInfo[]

/**
 * Declare provider routes an adapter plugin can activate through
 * configuration. Registration is all-or-nothing: an empty list, invalid
 * entry, or a provider already declared by any registration throws
 * `LlmError` without registering the rest. Disposed with the fiber.
 * @param entries - every configurable provider this plugin owns.
 * @returns a handle that withdraws all of them, and can atomically replace them.
 */
registerConfigurableProviders(entries: readonly LlmConfigurableProvider[]): DirectoryRegistrationHandle

/**
 * List every declared configurable provider, registered or dormant.
 * @returns detached directory entries in declaration order.
 */
@Remote listConfigurableProviders(): LlmConfigurableProvider[]

/**
 * Offer to interrogate provider endpoints on behalf of the settings
 * namespace this plugin owns. The namespace is the key because that is what
 * a configuration surface already holds from the configurable-provider
 * directory, and because a provider being *added* has no route to name yet.
 * Disposed with the fiber.
 * @param settingsNs - the namespace whose profiles this discovery serves.
 * @param discover - interrogates one endpoint; must honor `signal`.
 * @returns the disposer that withdraws the offer.
 */
registerModelDiscovery( settingsNs: string, discover: (request: LlmModelDiscoveryRequest, signal?: AbortSignal) => Promise<readonly LlmDiscoveredModel[]>, ): () => void

/**
 * Interrogate one provider endpoint for the models it advertises. The
 * request describes a draft, not a stored route, so nothing here reads or
 * writes settings or credentials — the caller owns both, and the reply is
 * candidate metadata a surface may offer for adoption.
 * @param settingsNs - namespace whose registered discovery serves this draft.
 * @param request - the endpoint, protocol, and one-shot credential to use.
 * @param signal - caller cancellation.
 * @returns the advertised models, deduplicated in endpoint order.
 */
async discoverModels( settingsNs: string, request: LlmModelDiscoveryRequest, signal?: AbortSignal, ): Promise<LlmDiscoveredModel[]>

/**
 * Remote adapter for one draft provider interrogation.
 * @param settingsNs - namespace whose registered discovery serves this draft.
 * @param request - endpoint, protocol, and one-shot credential to use.
 * @param signal - caller cancellation supplied by the Remote carrier.
 * @returns advertised models in endpoint order.
 * @throws RemoteError with `llm/model-discovery-rejected` when discovery refuses or fails.
 */
@Remote('discoverModels') async remoteDiscoverModels( settingsNs: string, request: LlmModelDiscoveryRequest, signal: AbortSignal, ): Promise<LlmDiscoveredModel[]>

/**
 * Resolve the retry policy captured when one provider route was registered.
 * @param provider - registered provider route to inspect.
 * @returns the provider-owned policy, with normal defaults already resolved.
 */
providerRetryPolicy(provider: string): ResolvedRetryPolicy

/**
 * Resolve provider-side request-image pricing for a route. Unknown routes
 * degrade to neutral pricing so historical sessions remain measurable after
 * a provider is unloaded.
 * @param provider - provider route named by a request header.
 * @param model - exact model id named by that header.
 * @returns route-owned pricing, or `undefined` when unavailable.
 */
imageRequestPricing(provider: string, model: string): import('./types.ts').LlmImageRequestPricing | undefined

/**
 * Resolve the image projection for an exact registered model route.
 * @param provider - registered provider route.
 * @param model - exact model id.
 * @param image - normalized image reference.
 * @returns maximum dimensions and byte budgets used by the request serializer; readImageRequest returns the actual encoded dimensions.
 */
imageRequestTarget(provider: string, model: string, image: ImageAttachmentRef): ImageRequestTarget

/**
 * Resolve the exact text one durable file occurrence contributes to every
 * provider request in the current execution environment.
 * @param ref - durable verbatim file reference from model history.
 * @returns the same deterministic handle text used at adapter dispatch.
 */
fileRequestText(ref: FileAttachmentRef): string

/**
 * Discover models advertised by one registered provider. Catalog membership
 * does not constrain core routing. Catalog-driven entry points may restrict
 * selection and submission to the advertised models.
 * @param provider - registered provider route to inspect.
 * @param signal - optional cancellation for this catalog read.
 * @param kind - what the listed models are called for; conversation models by default.
 * @returns detached model metadata in adapter-preferred order.
 */
async listModels(provider: string, signal?: AbortSignal, kind: LlmModelKind = 'chat'): Promise<LlmModelInfo[]>

/**
 * Resolve and validate all metadata from the adapter that owns one exact
 * route. The result is detached from adapter-owned objects; catalog
 * membership remains advisory and does not control request routing.
 * @param provider - registered provider route to inspect.
 * @param model - exact model id passed to the adapter.
 * @param signal - optional cancellation for adapter-owned asynchronous lookup.
 * @returns exact model identity plus available context and reasoning metadata.
 */
async resolveModelInfo( provider: string, model: string, signal?: AbortSignal, ): Promise<LlmResolvedModelInfo>

/**
 * Validate a conversation call config against its exact model capability and
 * materialize adapter-configured defaults. Unsupported explicit efforts
 * reject before provider I/O; no clamping or aliasing is performed. This
 * standalone query does not bind a later dispatch; use {@link prepareCall}
 * when logging and streaming must share one adapter registration.
 * @param config - provider/model route and optional request controls.
 * @param signal - optional cancellation for adapter-owned capability lookup.
 * @returns a detached config only when a default must be materialized.
 */
async resolveCallConfig(config: LlmCallConfig, signal?: AbortSignal): Promise<LlmCallConfig>

/**
 * Resolve one call under its current adapter registration. The returned
 * one-shot handle keeps that registration across header logging and dispatch,
 * so HMR cannot combine one adapter's capability result with another adapter.
 * @param config - provider/model route and optional request controls.
 * @param signal - optional cancellation for adapter-owned capability lookup.
 * @returns a prepared config and its registration-bound stream entry point.
 */
async prepareCall(config: LlmCallConfig, signal?: AbortSignal): Promise<PreparedLlmCall>

/**
 * Prepare an adapter-owned operation through the same model generation as ordinary calls.
 * @param config - provider/model route and explicit request controls.
 * @param name - operation contributed through the model-operation vocabulary.
 * @param parameters - operation inputs, unchanged until preparation completes.
 * @param signal - cancellation for model resolution.
 * @returns a frozen secret-free request and once-only governed execution.
 * @throws LlmError when the captured generation does not implement the operation.
 */
async prepareOperation<Name extends keyof LlmOperationMap>( config: LlmCallConfig, name: Name, parameters: LlmOperationParameters<Name>, signal?: AbortSignal, ): Promise<PreparedLlmOperation<Name>>

/**
 * Prepare a child runtime's native request without advancing conversation replay.
 * The Consumer records and checkpoints the returned request before execution.
 * @param config - registered provider/model and explicit request controls.
 * @param name - operation supported by the captured adapter generation.
 * @param parameters - secret-free input and transport observers.
 * @param signal - cancellation for model resolution.
 * @returns once-only execution through delegated metering, resources and authorization.
 */
async prepareDelegatedOperation<Name extends keyof LlmOperationMap>( config: LlmCallConfig, name: Name, parameters: LlmOperationParameters<Name>, signal?: AbortSignal, ): Promise<PreparedLlmOperation<Name>>

/**
 * Stream one model call as raw chunks (token-level deltas). Replay state is
 * retained only when the same adapter instance owns its historical provider
 * and the target provider. Final adapter selection remains fixed through
 * asynchronous exact-model resolution and dispatch. Adapter selection,
 * dispatch, and iteration failures become terminal `error` or `aborted`
 * finish chunks; middleware, nested-call, cleanup, and consumer failures
 * remain thrown.
 * Physical model calls retain their resource provider before middleware;
 * provider withdrawal or replacement refuses dispatch and returns any grant.
 * @param options - the full request; `options.provider` selects the adapter.
 * @returns the chunk stream wrapped by model or orchestration listeners for the captured registration.
 */
stream(options: GenerateOptions): AsyncIterable<StreamChunk>
```

Types: [FileAttachmentRef](attachment.md) · [ImageAttachmentRef](attachment.md) · [ImageRequestTarget](attachment.md)

Source: [`packages/llm/llm/src/index.ts`](../../packages/llm/llm/src/index.ts)

<a id="ctxmodelaccess--modelaccessservice"></a>

### `ctx.modelAccess` — `ModelAccessService`

Runtime face published as `ctx.modelAccess`. Implementations may be plain objects.

```ts cordis-catalog
/**
 * Decide whether one exact route is authorized.
 * @param target - provider and provider-owned model id.
 * @returns the authorization decision and a display-safe denial reason.
 */
decide(target: ModelAccessTarget): ModelAccessDecision
```

Source: [`packages/llm/model-access/src/index.ts`](../../packages/llm/model-access/src/index.ts)

<a id="ctxmodelproviderconfig--modelproviderconfig-abstract-seam"></a>

### `ctx.modelProviderConfig` — `ModelProviderConfig` (abstract seam)

Managed Provider configuration published as `ctx.modelProviderConfig`.

```ts cordis-catalog
/**
 * Read the current immutable configuration.
 * @returns the complete enabled Provider set and its revision.
 */
abstract snapshot(): ModelProviderConfigSnapshot
```

Source: [`packages/llm/model-provider-config/src/index.ts`](../../packages/llm/model-provider-config/src/index.ts)

<a id="ctxpiaiproviders--piaiproviders"></a>

### `ctx.piAiProviders` — `PiAiProviders`

Service through which provider rows add their routes to the pi-ai adapter.

```ts cordis-catalog
/**
 * Register one provider route for the calling plugin; the registration is withdrawn with that plugin.
 * @param provider - route key.
 * @param profile - the route's profile. Catalog defects are kept as diagnostics on the route; any other
 * invalid field throws.
 * @returns the registration handle.
 */
register(provider: string, profile: PiAiProviderProfile): PiAiProviderRegistration
```

Source: [`packages/llm/llm-pi-ai/src/registry.ts`](../../packages/llm/llm-pi-ai/src/registry.ts)

<a id="llm-events"></a>

### `llm/*` events

<a id="llmadapters-updated--emit"></a>

#### `llm/adapters-updated` — emit

The provider topology changed: an adapter registered or unregistered routes, or the configurable-provider directory gained or lost entries. This payload-free registry notification fires at each commit point (including registration disposal); consumers re-read `listProviders()`, `listModels()`, or `listConfigurableProviders()` for the new state. Observer failures are contained and cannot veto the registry mutation.

```ts cordis-catalog
/**
 * The provider topology changed: an adapter registered or unregistered
 * routes, or the configurable-provider directory gained or lost entries.
 * This payload-free registry notification fires at each commit point
 * (including registration disposal); consumers re-read `listProviders()`,
 * `listModels()`, or `listConfigurableProviders()` for the new state.
 * Observer failures are contained and cannot veto the registry mutation.
 * @mode emit
 */
'llm/adapters-updated'(): void
```

Source: [`packages/llm/llm/src/types.ts`](../../packages/llm/llm/src/types.ts)

<a id="llmauthorize--serial"></a>

#### `llm/authorize` — serial

Authorize a resolved model request after delegating dispatch guards. Every listener must finish before adapter I/O; listeners cannot skip other authorization owners.

```ts cordis-catalog
/**
 * Authorize a resolved model request after delegating dispatch guards.
 * Every listener must finish before adapter I/O; listeners cannot skip other authorization owners.
 * @param options - exact model input and effective resource cancellation.
 * @mode serial
 */
'llm/authorize'(this: LlmRuntime, options: GenerateOptions): Promise<void>
```

Source: [`packages/llm/llm/src/index.ts`](../../packages/llm/llm/src/index.ts)

<a id="llmdelegated-stream--waterfall"></a>

#### `llm/delegated-stream` — waterfall

Meter a child runtime's model stream under the initiating parent's authority. The child owns its logged input and adapter; listeners must delegate to run that adapter.

```ts cordis-catalog
/**
 * Meter a child runtime's model stream under the initiating parent's authority.
 * The child owns its logged input and adapter; listeners must delegate to run that adapter.
 * @param options - child model input with parent-owned execution metadata.
 * @param next - child stream, including its own durable checkpoint and cleanup.
 * @mode waterfall
 */
'llm/delegated-stream'(this: LlmRuntime, options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk>
```

Source: [`packages/llm/llm/src/index.ts`](../../packages/llm/llm/src/index.ts)

<a id="llmmodel-attempt-timing--emit"></a>

#### `llm/model-attempt-timing` — emit

Observe one physical model attempt through its first visible text or closure.

```ts cordis-catalog
/**
 * Observe one physical model attempt through its first visible text or closure.
 * @param sample - wall-clock start, outcome, counts and elapsed times in milliseconds.
 * @mode emit
 */
'llm/model-attempt-timing'(sample: ModelAttemptTiming): void
```

Source: [`packages/llm/llm/src/index.ts`](../../packages/llm/llm/src/index.ts)

<a id="llmorchestration--waterfall"></a>

#### `llm/orchestration` — waterfall

Drive a registered orchestration without treating its outer turn as inference. Every nested model request uses its own governed model stream.

```ts cordis-catalog
/**
 * Drive a registered orchestration without treating its outer turn as inference.
 * Every nested model request uses its own governed model stream.
 * @param options - logged orchestration input and initiating Session.
 * @param next - orchestration output and owned cleanup.
 * @mode waterfall
 */
'llm/orchestration'(this: LlmRuntime, options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk>
```

Source: [`packages/llm/llm/src/index.ts`](../../packages/llm/llm/src/index.ts)

<a id="llmpre-dispatch--waterfall"></a>

#### `llm/pre-dispatch` — waterfall

Guard the resolved request after resource admission and before adapter dispatch. Listeners retain the caller's execution context and must call `next()` to delegate.

```ts cordis-catalog
/**
 * Guard the resolved request after resource admission and before adapter dispatch.
 * Listeners retain the caller's execution context and must call `next()` to delegate.
 * @param options - complete request, including model-hidden resource ownership and cancellation.
 * @param next - remaining dispatch guards; guards must not rewrite model-visible input.
 * @mode waterfall
 */
'llm/pre-dispatch'(this: LlmRuntime, options: GenerateOptions, next: () => Promise<void>): Promise<void>
```

Source: [`packages/llm/llm/src/index.ts`](../../packages/llm/llm/src/index.ts)

<a id="llmstream--waterfall"></a>

#### `llm/stream` — waterfall

Waterfall around physical streaming model calls (retry, replay, routing). Bound to the LlmRuntime; call `next()` to reach the resolved adapter's stream, or yield your own chunks to short-circuit.

```ts cordis-catalog
/**
 * Waterfall around physical streaming model calls (retry, replay, routing).
 * Bound to the {@link LlmRuntime}; call `next()` to reach the resolved
 * adapter's stream, or yield your own chunks to short-circuit.
 * @param options - the full request. A LOOP-built request carries the
 *   owning service's {@link LlmRuntime.markAgentLoopRequest} identity and arrives deep-frozen
 *   (mutation throws): its content is a pure function of the session log (the
 *   reconstructability Agent Note), so listeners read it, never rewrite it.
 *   Hand-built calls do not carry that marker; callers own their request
 *   inputs and must keep them unchanged until the stream settles.
 * @mode waterfall
 */
'llm/stream'(this: LlmRuntime, options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk>
```

Source: [`packages/llm/llm/src/index.ts`](../../packages/llm/llm/src/index.ts)

<a id="llm-pi-ai-events"></a>

### `llm-pi-ai/*` events

<a id="llm-pi-airequest-headers--waterfall"></a>

#### `llm-pi-ai/request-headers` — waterfall

Prepare headers for one pi-ai inference call, excluding model discovery. Listeners run synchronously and must call next(); they may edit only the request-owned headers and must not retain them. Throws fail the call with REQUEST_HEADERS before inference I/O. Harness attribution wins afterward. Non-TypeError messages are user-visible and must exclude secrets. TypeError details and non-Error values are replaced with safe guidance.

```ts cordis-catalog
/**
 * Prepare headers for one pi-ai inference call, excluding model discovery.
 * Listeners run synchronously and must call next(); they may edit only the
 * request-owned headers and must not retain them. Throws fail the call with
 * REQUEST_HEADERS before inference I/O. Harness attribution wins afterward.
 * Non-TypeError messages are user-visible and must exclude secrets. TypeError
 * details and non-Error values are replaced with safe guidance.
 * @mode waterfall
 * @param request - immutable routing metadata from the exact prepared call.
 * @param headers - fresh profile headers, shared only within this dispatch.
 * @param next - continue header preparation through the remaining listeners.
 * @returns headers passed to pi-ai after Harness attribution is applied.
 */
'llm-pi-ai/request-headers'(request: PiAiRequestHeaderContext, headers: Headers, next: () => Headers): Headers
```

Source: [`packages/llm/llm-pi-ai/src/index.ts`](../../packages/llm/llm-pi-ai/src/index.ts)

<a id="model-provider-config-events"></a>

### `model-provider-config/*` events

<a id="model-provider-configupdated--emit"></a>

#### `model-provider-config/updated` — emit

Committed replacement of the organization Provider snapshot.

```ts cordis-catalog
/**
 * Committed replacement of the organization Provider snapshot.
 * @param revision - revision now returned by {@link ModelProviderConfig.snapshot}.
 * @mode emit
 */
'model-provider-config/updated'(revision: number): void
```

Source: [`packages/llm/model-provider-config/src/index.ts`](../../packages/llm/model-provider-config/src/index.ts)
<!-- END GENERATED cordis-surface -->
