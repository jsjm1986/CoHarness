# LLM（大语言模型）流式输出

[English](llm-streaming.md) | 中文

[`packages/llm`](../../packages/llm/README.zh.md) 提供对话与流式输出类型：每个请求和持久历史共用的 `Message`/`ContentBlock` 变体、完整组装的模型请求、原始 `StreamChunk` 协议、每个适配器必须实现的适配器约定（adapter contract），以及共享的 assembler。[核心包](core.zh.md)在每个轮次持有并记录这些值；本页声明它们。

源码：[`packages/llm/llm/src/types.ts`](../../packages/llm/llm/src/types.ts)

## 组织 Provider 配置

[`dsh-model-provider-config`](../../packages/llm/model-provider-config) 通过 `ctx.modelProviderConfig` 发布完整且不可变的组织 Provider 快照。适配器 Consumer 注册这些 `org-*` 路由，但不会将其复制到可编辑的用户设置中。提交替换后会发出携带单调递增修订号的 `model-provider-config/updated`。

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

## 内容块与消息

一段对话由 `Message` 组成；一条消息是一个类型化**内容块**的数组。块的联合类型从 `ContentBlockMap` 派生。

源码：[`packages/llm/llm/src/types.ts`](../../packages/llm/llm/src/types.ts)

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

各块接口（完整字段见源码）：`TextBlock`（`text`）、`ReasoningBlock`（thinking，区别于可见文本）、`ImageBlock`（一个持久的[图片附件](attachment.zh.md)）、`ToolCallBlock`（`id: CallId`、`name`、原始 JSON `arguments`），以及 `ToolResultBlock`（`toolCallId`、嵌套 `content: ContentBlock[]`、`isError?`）。`ContentBlock = ContentBlockMap[ContentBlockType]`。仅当适配器、UI、压缩（compaction）和持久回放路径均支持某种新模态时，才将其纳入可合并扩展的 map。

源码：[`packages/llm/llm/src/message.ts`](../../packages/llm/llm/src/message.ts)

`Message` 是一个带标识且不可变的角色／来源／内容值。模型生成的 assistant 消息会在来源中记录生成它的提供方和模型，以及可选的适配器私有回放数据：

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

消息来源本身也是一个可合并扩展的和类型：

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

生产方标识与呈现形式相互独立。`kind` 回答「由谁产生」；可选的 `form` 回答「这是什么类型的信息」，消费方决定如何呈现。多个生产方可以共用一种 `form`，一个生产方在一次会话中也可以发出多种 `form`。这些取值描述语义，并逐个增加；未声明或无法识别的值使用文档规定的默认值，按不透明内容呈现：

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

## `StreamChunk`：原始协议

一个流式响应交错包含多种类型的块（文本、推理（reasoning）、多个工具调用）。`index` 将每个 delta 关联到其所属块；`block-end` 携带完整组装好的 `ContentBlock`，消费方无需自行重新组装 delta。这是一个**封闭的**可辨识联合类型：对 `type` 的 `switch` 以 `assertNever` 结尾，因此新增变体会在每个必须处理它的消费方处触发编译错误。

适配器可以在发出 `StreamChunk` 前规范化提供方特有的思考编码。pi-ai 适配器的 `openai-completions` 路径只识别普通文本中第一个非空白 token 为 `<thinking>`、`<analysis>` 或 `<think>` 且随后出现非空正文和匹配闭合标签的情况；原生 reasoning 字段仍按原生块处理。未闭合、空标签、普通正文中的标签以及代码或 XML 示例都保留为文本；累计的普通内容与流式增量不一致时，仍以完整内容为准。这种兼容性启发式可能把一个提供方文本块拆成 Harness 的 reasoning 与 text 块，因此该响应会省略按块对齐的 replay 元数据；包级规则见 [`llm-pi-ai` README](../../packages/llm/llm-pi-ai/README.zh.md)。

`LlmRuntime` 会用提供方无关的 fail-closed 保护层包裹完整的 `llm/stream` waterfall。它会暂存尚未判定的首段文本；当适配器或 middleware 留下未规范化的标签前缀时，保护层会以 `UNSAFE_MODEL_OUTPUT` 结束，而不会发布带标签或未闭合的思考前缀。保护层在 session 消费方收到分片之前运行，因此提供方专用规范化可以保留有效回答，同时过期或替代路由也无法泄漏原始前缀。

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

<a id="llmfailure"></a>

## `LlmFailure`

每个抛出的失败或最终适配器的带内失败都会规范化为一种可序列化、提供方无关的 payload。`providerRetryAfterMs` 是经校验、由提供方请求的正数延迟，而不是重试决策；`ProviderRequestId` 是用于诊断的不透明品牌字符串。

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

## 适配器约定

每个适配器必须遵守以下规则，每个消费方可以依赖它们：

- **`usage` 在 `finish` 之前，`finish` 之后不再有任何分片。** 将两者都推迟到提供方的流结束标记，这样尾部的 usage-only 分片就不会违反顺序。
- **工具调用的 `arguments` 全程保持原始 JSON 字符串。** 部分片段通过 `argumentsDelta` 流式传输；如果提供方返回的是已解析的对象，适配器在 `block-end` 时重新序列化为字符串。
- **适配器失败通过流的终结事件传递。** 运行时将打开或迭代适配器流时抛出的异常归一为 `finish` 片段，携带 `kind: 'error'` 或 `kind: 'aborted'` 及 `LlmFailure`。循环记录 `assistant/attempt`，向 `agent/request-error` 传递轮次、步骤、提供方、结构化错误、重试策略和信号。未选择重试时，循环根据该错误抛出 `LlmError`。
- **一次适配器调用对应一次尝试。** 监听器返回 `{ kind: 'retry' }` 时，循环在同一轮次的同一步骤中重新准备请求，不会再次写入 `step/start`。直接调用 `ctx.llm.stream()` 仍只尝试一次。
- **提供方停顿在传输层受到时限约束。** 两个已交付的远程适配器都暴露正数且有限的 `streamIdleTimeoutMs`，默认五分钟。watchdog 只在 iterator `next()` 尚未完成时启动，整个请求使用同一个稳定 signal，把自身到期映射为 `TIMEOUT`，并把更早发生的调用方中止保留为 `ABORTED`。
- **上下文溢出只有一个规范 code。** 两个 DeepSeek 适配器都通过 `isContextWindowExceededError()` 对提供方的显式细节分类并暴露 `CONTEXT_WINDOW_EXCEEDED`，无论失败以抛出的 HTTP `LlmError` 还是带内 finish error 到达。消费方按 code 路由，绝不依赖提供方文本。
- **空 completion 是可重试错误，而不是静默的成功结果。** 两个适配器都把没有携带任何内容块的终止性 `stop` 结束映射为携带规范 `EMPTY_RESPONSE` code 的 `finish {kind:'error'}`，`dsh-llm-retry` 默认会重试它；详见[空模型响应可重试](../../.agents/notes/implemented/bug-fix/2026-07-24-empty-model-response-is-retryable.zh.md)。
- **每个提供方 HTTP 请求都携带应用归属头。** 适配器发送 `attributionHeaders()`（见下文）作为 `User-Agent` 基线，并通过协议级测试加以证明。
- **回放状态归适配器所有；其切分是共享词汇。** 成功的 `finish` 可以携带一个 `ReplayEnvelope`：不透明的响应级元数据，加上与发射块序列对齐的可选逐块条目。对齐关系是 harness 的词汇——组装丢弃某个块时，同一位置的条目一并丢弃，因此存储的元数据始终描述存储的内容。循环把裁剪后的数据与组装后的 assistant 消息一起存储。后续请求中，仅当历史提供方与目标提供方当前注册到完全相同的适配器实例时，`LlmRuntime` 才会传递该状态。该适配器负责校验状态并拥有所有跨模型或跨提供方转换；其他适配器只会收到提供方无关的内容以及提供方／模型字段，不会收到私有状态。持久化内容保持权威：读取适配器无法使用的已存状态只会把这一条消息降级为提供方无关转换并带出诊断，而不是让请求失败。

## `ResolvedRetryPolicy`

重试配置会在路由注册前解析为不可变的可辨识联合。normal mode 携带 `mode: 'normal'`、有限的 `maxRetries`、`retryableCodes`，以及必填的 `initialDelayMs`、`maxDelayMs` 与 `jitterRatio`；always mode 携带 `mode: 'always'` 和相同的必填退避字段，但没有有限上限。省略提供方策略时使用重试五次的 normal 默认值。分层 settings 在切换到 always 模式后可能保留仅属于 normal 的 `maxRetries` 或 `retryableCodes`；解析器会忽略这些未启用字段，并捕获纯 always 策略。`LlmRuntime.providerRetryPolicy(provider)` 返回注册值；调用选定实际提供服务的注册后，`llmRetryPolicyOf(stream)` 返回从中捕获的值，因此之后释放或替换路由都无法改变进行中失败的恢复策略。可选配置输入字段由[生成的配置目录](../config-catalog.zh.md)列出。

## `AppIdentity`：应用归属

每个适配器都会向提供方发送的静态公开应用标识（[`packages/llm/llm/src/attribution.ts`](../../packages/llm/llm/src/attribution.ts)）。`attributionHeaders(identity?)` 只把它映射到标准 `User-Agent` header；该约定有意不支持 OpenRouter 特有的应用归属 header。默认 `APP_IDENTITY` 从包 manifest（元数据清单）获取版本；每个字段都是公开产品事实——不含 secret、路径、会话 id 或逐用户标识，且任何逐请求信息都不得影响这些值。设计理由见[强制 `User-Agent` 归属](../../.agents/notes/implemented/architecture/2026-06-21-mandatory-app-attribution-headers.zh.md)。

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

<a id="tokenusage"></a>

## `TokenUsage`

逐调用 token 记账。各计数**互不重叠**：`inputTokens` 只包含未缓存输入；缓存输入单独报告，计费输入是三者之和。若提供方把缓存命中折入单一提示词总数（如 DeepSeek 的 `prompt_tokens`），适配器会再将其扣除。`reasoningTokens` 存在时只是信息性细节，已经包含在 `outputTokens` 中；汇总时不得重复相加。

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

<a id="blockassembler"></a>

## `BlockAssembler`

`BlockAssembler`（[`packages/llm/llm/src/assembler.ts`](../../packages/llm/llm/src/assembler.ts)）是唯一的共享实现，负责把 `StreamChunk` 流折叠回 `ContentBlock`、usage、结束原因与回放状态。循环在记录原始分片的同时，把同一批分片送入 assembler，再将组装后的 assistant 内容连同生成它的提供方和模型一起存储。需要组装结果、又不想重新实现 fold 的消费方使用它。

内容与元数据共用同一次保留/丢弃决定：`max-tokens` 结束会丢弃每个工具调用，因为被截断的调用不能安全执行，而同一决定会在每个被丢弃的位置裁剪回放数据的逐块条目。无论组装移除什么，`blocks()` 与 `replayState` 都不可能不一致。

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

## 模型请求

一次模型调用是一个完全组装好的 `GenerateOptions`。适配器以原始 [`StreamChunk`](#streamchunk--the-raw-protocol) 流作答；消费方用 [`BlockAssembler`](#blockassembler) 组装它。

源码：[`packages/llm/llm/src/types.ts`](../../packages/llm/llm/src/types.ts)

提供方与模型发现使用小型、提供方无关的描述符。模型目录仅供参考：路由仍以已注册提供方为键，适配器也可以接受未列出的模型 id。

部署策略可以授权精确的 `(provider, model)` 路由。消费方在展示目录、选择模型和执行调用时使用同一个决策；如果没有挂载策略服务，部署就没有模型授权过滤器。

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

注册适配器会返回一个句柄：既是释放器，也带有原子的路由替换——路由集合由用户配置决定的插件正需要它。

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

适配器插件还会通过 `registerConfigurableProviders()` 声明哪些路由*可以*运行，并指明每条路由的用户设置分节，使配置界面能在任何路由注册之前就呈现休眠的提供方。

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

`ctx.llm.listModels()` 每次只返回一种用途的模型，调用方不指定时返回 `chat`，因此生图模型不会出现在对话模型选择器中。用生图模型发起对话请求会以 `MODEL_KIND_UNSUPPORTED` 失败。另一种用途见[图片生成](image-generation.zh.md)。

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

对正确性敏感的元数据与参考目录分开解析，并归服务该确切路由的适配器所有。上下文容量、适配器调用默认值和推理选项共用同一个确切模型结果，消费方因而无需重复执行权威模型解析。

```ts type-equiv
/** Provider-owned context capacity for one exact provider/model route. */
interface LlmModelContext {
  /** Maximum combined request and response context in tokens. */
  contextWindow: number
}
```

推理强度是另一项针对确切路由的能力。核心为标识符添加品牌类型，但不枚举其值；有序集合、展示名称和可选的部署默认值均由各适配器持有。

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

模型响应为何停止由可合并扩展的原因表示。提供方终态失败携带流式约定的 [`LlmFailure`](#llmfailure)：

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

`FinishReason = FinishReasonMap[keyof FinishReasonMap]`。`TokenUsage`（逐调用计量，含不相交的缓存字段）详见[下文](#tokenusage)。

`GenerateOptions.tools` 携带 `ToolSchema`——工具的 JSON Schema 描述，发送给模型。它声明在 dsh-llm（而非 dsh-tools）中，正是因为它是循环每一步组装请求的一部分：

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

面向模型的 `ToolSchema` 是协议类型；产出它的已注册 `ToolDefinition`（schema + `execute`）在 [tools.md](tools.zh.md) 中。

界面正在起草的提供方既没有路由也没有 catalog，因此询问被单独描述：请求携带用户正在编辑的草稿，回复是界面可以采纳的候选，而不是它必须服务的 catalog。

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

对于 `openai-completions` 与 `openai-responses`，端点发现把 `baseURL` 当作前缀：先请求该前缀，只有列表响应为 404、405 或明确的 `text/html` 时才尝试一次末尾 `/v1` 切换项。可选的进程内缓存可以把成功前缀共享给流式请求；它不会持久化，也不会写回设置。Anthropic 消息请求会规范化末尾的 `/v1`，并始终精确追加 `/v1/messages`。

### 请求信封：`LlmCallConfig` 与记录的 header

循环从已记录状态构建每个请求。`EpochHeader` 记录调用配置，标记由适配器默认值提供的字段，并通过完整的 `request/header` 快照记录权威返回工具顺序（由 `toolOrder` 配置；未配置时按字典序）；渲染后的系统提示词是派生历史中的 `system/message` surface 事件。结合派生历史，请求便可由会话日志重建。见 [session.md](session.zh.md#the-request-header-event-requestheader) 与[可重建性 Agent Note](../../.agents/notes/implemented/architecture/2026-07-05-reconstructable-requests.zh.md)。

`agent/request` 接收冻结的调用配置种子，并可返回替代值以切换提供方、模型、推理强度或采样参数。waterfall（瀑布式事件）开始前，循环会移除标记为适配器默认值的值，使确切模型准备过程填入所选路由的当前值；未带标记的显式设置仍保留在提议中。waterfall 结束后，准备过程会在轮次信号控制下拒绝显式指定但不受支持的推理强度 ID（不自动调整），并记录生效配置以及由适配器默认值提供的字段。准备完成的调用直至分派完成始终持有同一项适配器注册。到达 `llm/stream` 的请求会被深度冻结，因此变更会抛异常；请求还携带进程本地循环标识，使观察者不会把单独记录的冻结辅助调用误认成对话请求。

在协议中，循环构建的请求将渲染后的提示词组装作为首条 system 角色消息，随后是其余派生历史。已记录的请求快照会以最新的 `user/message`（轮次首步）或上一步的工具结果（后续步骤）结尾。开发不变式针对每个循环构建的请求精确重算此等式。

FIXME(call-config-shape)：重新审视其余哪些字段出于缓存目的确实属于 epoch 层级（`model` 和模型持有的推理强度已明确属于；采样标量目前出于谨慎保留在此）。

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

## 原生模型操作

`LlmOperationMap` 是初始为空、可合并扩展的词汇。每个 `LlmOperationDefinition<Parameters, Request, Result>` 提供操作输入、精确无密钥请求和返回结果。`LlmOperationParameters<Name>`、`LlmOperationRequest<Name>` 与 `LlmOperationResult<Name>` 选取对应类型；`LlmOperationInput` 是向模型中间件暴露的名称与请求关联联合类型。

`PreparedAdapterCall.operations` 包含可选的 `LlmOperationFactories`。每个工厂接收参数与已解析模型配置，返回 `PreparedAdapterOperation<Name>`。预备阶段不执行提供方 I/O 或凭据查询，其 `request` 必须匹配后续协议输入。`run(options, observer)` 拥有执行与传输清理；`LlmOperationObserver.usage()` 报告实际累计计数及凭据来源，包括后续失败前已取得的计数。最后一次报告为准，缺失用量保持缺失。

`LlmDeferCleanup` 接收一个在适配器传输结束后兑现的 Promise。传输在报告超时或取消后仍继续时，普通适配器在迭代器结束前调用 `deferCleanup` 回调，原生操作在 `run()` 结束前调用 `LlmOperationObserver.deferCleanup`。结束确认尚未兑现、缺失或被拒绝时，许可继续占用。可选来源标识 `provider-stream` 或 `response-body`，供清理诊断使用。所有已报告的 Promise 都兑现后才能释放许可。

`LlmRuntime.prepareOperation()` 与 `prepareCall()` 一样捕获适配器代次和模型元数据。返回的 `PreparedLlmOperation<Name>` 暴露冻结元数据、分离并冻结的 `request`，以及代替 `stream()` 的一次性 `run()`。Consumer 在调用 `run()` 前将请求记录到其 Session 事件中。执行以空对话消息和 `GenerateOptions.operation` 经过普通中间件、checkpoint、策略和模型准入。拒绝或取消的操作会失败；未得到实际操作结果时，中间件不能合成成功。不支持的操作以 `MODEL_OPERATION_UNSUPPORTED` 失败。[原生 Messages 搜索](../../packages/web/web-search-deepseek/README.zh.md) 是其中一个 Consumer。

模型流在异步中间件前捕获策略所有者。跨等待时拒绝缺少必需策略、所有者撤下或替换，再在最终异步防护后执行其路由决定。`modelAccessRequired` 保留在 Gateway runtime 的根生命周期内，防止撤下提供方后恢复独立执行。

## Pi-ai 请求标头

`PiAiRequestHeaderContext` 携带预备调用的 provider、model、已解析的模型 `baseURL`，以及可选的 Session id 与辅助用途。它不可变，不含消息或凭据字段，并与一份请求自有的 `Headers` 对象一起进入同步的 `llm-pi-ai/request-headers` waterfall。[适配器的请求标头文档](../../packages/llm/llm-pi-ai/README.zh.md#request-headers)定义了贡献归属、归因优先级与失败行为。该扩展点专属于 pi-ai 推理请求。

## 服务与提供方约定

`PreparedLlmCall.stream(options, guard?)` 将可选的 Consumer 授权与模型输入分开。`PreparedLlmCallGuard.authorize(signal?)` 在资源准入之后、每次提供方请求之前重新检查异步资格，并接收调用者与资源额度的合并取消信号。`assertCurrent()` 在所有授权等待结束后、进入适配器或实际 I/O 之前，同步拒绝已变化的所有者。检查拒绝遵循常规适配器失败报告，并释放已结束使用的额度。

`LlmAdapter` 是提供方约定：创建子类、实现 `stream()`，再用 `ctx.llm.registerAdapter(providers, adapter)` 注册一个适配器实例。`GenerateOptions.provider` 选择已注册适配器；`GenerateOptions.model` 会传给该适配器，无需在生命周期启动时注册。重复提供方路由会原子失败。可选的 `providerRetryPolicy()` 会按路由捕获并填入 normal 默认值，`providerInfo()` 与异步 `listModels()` 方法则为 `LlmRuntime.listProviders()` / `listModels()` 提供分离的 selector 元数据。该目录仅供参考，不是请求白名单：适配器仍是权威，并可接受未列出的模型 id。单次异步 `resolveModel()` 查询返回确切模型身份，以及可选的对正确性敏感的上下文容量、适配器配置的 `defaultMaxTokens`、由模型持有的有序推理强度 ID 和可选的部署默认值；字段缺失表示元数据不可用或保留提供方持有的行为，而不表示目录成员关系无效。解析器会接收可选的取消信号，并且必须在信号中止后迅速完成结算。`LlmRuntime.resolveModelInfo()` 会校验聚合结果并返回分离值。在最终适配器边界，`resolveCallConfig()` 仅在 `maxTokens` 缺失时填入输出默认值，并校验和填入推理强度，因此直接调用也无法绕过任何一项已配置行为；直接分派会在等待解析前捕获一项适配器注册。agent loop 则使用 `prepareCall()`，使模型解析、请求头持久记录和分派全程使用同一项注册，保留来自同一次查询的分离上下文元数据，并报告适配器填入的配置字段。适配器查找发生在 `llm/stream` waterfall 的终端 continuation，因此 listener 可以在查找前短路调用，或路由一个可变的一次性请求。AgentLoop 在外层 waterfall 返回流句柄时观察到一次请求尝试；这个有限边界不能证明惰性终端适配器已构造完成或开始提供方 I/O。`block-start` / `block-end` 的 `index` 关联与 assembler 共同意味着适配器只需 emit 格式正确的分片——块重组不是每个适配器各自的问题。`ctx.llm.stream()` 与 `llm/stream` waterfall 在一个轮次中的位置见 [architecture.md](../architecture.zh.md#turn-flow)。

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

`ContentBlockType`（`index` 关联块携带的键集）派生自上文 [`ContentBlockMap`](#content-blocks-and-messages)。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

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

Types: [FileAttachmentRef](attachment.zh.md) · [ImageAttachmentRef](attachment.zh.md) · [ImageRequestTarget](attachment.zh.md)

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
