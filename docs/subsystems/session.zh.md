# 会话

[English](session.md) | 中文

[dsh-session](../../packages/core/session) 的内存事件溯源模型。`Session` 是一份由类型化 `SessionEvent` 组成的**仅追加日志**，是 agent（智能体）完整交互历史的唯一真源。LLM（大语言模型）消息历史从日志*派生*而来，从不单独存储；回放即从同一组事件重新派生。日志如何实现**持久化**（持久化 seam、后端、崩溃恢复）是兄弟文档 [persistence.md](persistence.zh.md) 的关注点。

源码：[`packages/core/session/src/types.ts`](../../packages/core/session/src/types.ts)

## `SessionEventMap`：事件词汇

仅追加的事件类型。可通过声明合并扩展：插件通过 declaration merging 声明额外的事件类型。例如[压缩（compaction） seam](compaction.zh.md) 添加了 `compaction/start` / `compaction/summary` / `compaction/end`，`@deepseek-ai/dsh-hook-protocol` 为钩子桥接添加了仅记录日志的 `hook/invoked` / `hook/result` 记录。与 `compaction/*` 一样，这些都不是 `SurfaceEventType`（没有 `surfaceOp`）。生成的[持久化日志事件目录](../persistence-catalog.zh.md)列举了所有成员（核心与合并扩展的），包含其 payload、surface 标记与声明位置。

```ts type-equiv
/** A user-role specialization of the shared message representation. */
interface UserMessage extends MessageBase {
  readonly role: 'user'
}
```

```ts type-equiv
/**
 * The merge-extensible, append-only source of truth for an agent interaction.
 * Message history is derived from this log. Every event is lossless JSON and
 * sequence numbers stay contiguous, including raw chunks, so persistence can
 * store the canonical log verbatim.
 */
interface SessionEventMap {
  /**
   * Opens turn `turn` before the loop claims queued input or runs pre-step.
   * Rejection, empty input, cancellation, or failure may close it with no
   * step; otherwise the following identified `user/message` event or batch
   * records the messages entering the step.
   */
  'turn/start': { turn: number }
  /**
   * Closes turn `turn` with the {@link TurnEndReason} that ended it. A turn
   * with no entered step has no `step/start` or `step/end`. The loop does not await a
   * flush at turn boundaries: `dsh-session-checkpoint-policy` owns the
   * per-request durability checkpoint, and consumers that read storage after
   * `whenIdle()` flush themselves. Success commits the turn; rejection is
   * reported live and does not prevent later work.
   */
  'turn/end': { turn: number; reason: TurnEndReason }
  /** Opens step `step` of turn `turn` — one model call plus the tool executions it requested. */
  'step/start': { turn: number; step: number }
  /** Closes step `step` of turn `turn`. */
  'step/end': { turn: number; step: number }
  /**
   * A user-role message on the model-visible surface: a direct human prompt
   * (the queued message claimed for this turn), a synthetic `agent.inject()`
   * context (file-change notices, subdir AGENTS.md, skill content, cron
   * notifications, …), or an entered goal continuation round. All three
   * project their `content` verbatim; `source` tells them apart.
   */
  'user/message': UserMessage
  /** An incremental agent session change admitted at the named turn and step. */
  'developer/message': {
    turn: number
    step: number
    message: DeveloperMessage
    /** Earlier request/header defining every tool addition; required exactly when additions are present. */
    headerSeq?: SessionSeq
  }
  /**
   * The rendered system prompt on the model-visible surface. The loop appends
   * the first one as surface node 0 before the step's first `user/message`.
   * A prepared in-history route can append nonempty changes in a continuing
   * series. An incapable route or new series normalizes text to the first system
   * node. Normalization empties nonempty later nodes, then rewrites the head if
   * needed, through logged per-node replacements. An empty rendering always
   * clears all active system nodes, leaving no older instructions model-visible.
   * Empty later nodes are dormant and project to no message; an empty head with
   * no active later node records "no system prompt". Restored nonempty text follows
   * the same route and series rule; empty nodes never restore older text.
   */

  'system/message': { turn: number; step: number; message: SystemMessage }
  /**
   * Assembled assistant message for one step (derived history uses this).
   * Carries the step's `usage` when the adapter reported token accounting, so
   * the model output and its accounting travel together (there is no separate
   * usage record). `usage` is absent when the adapter reported none. A turn
   * cancelled mid-stream finalizes its delivered text/reasoning prefix as this
   * event with `interrupted: true`; undispatched tool calls are absent. The
   * marker distinguishes that prefix without re-deriving interruption from turn
   * boundaries. An aborted turn with no such event streamed no visible content.
   */
  'assistant/message': {
    turn: number
    step: number
    message: AssistantMessage
    /** Exact timed model stream, compacted without joining delta boundaries. */
    stream: AssistantStreamRecord[]
    usage?: TokenUsage
    interrupted?: true
  }
  /** Compact lossless stream retained with an assistant settlement for replay and diagnostics. */
  'assistant/attempt': { turn: number; step: number; stream: AssistantStreamRecord[] }
  /**
   * The model requested one tool invocation: `name` with the raw `arguments`
   * JSON string exactly as the model produced it (unparsed). `callId` pairs the
   * call with its `tool/result`.
   */
  'tool/call': { turn: number; step: number; callId: ToolCallId; name: string; arguments: string }
  /**
   * A completed tool call's model-facing result, optional internal failure
   * identity and user-facing reason, and optional tool-private `meta`
   * presentation payload. The reason remains outside the model-facing message.
   * `meta` is
   * opaque to the core (the producing tool owns its shape and reads it back in
   * `presentResult`) but MUST be JSON-serializable: `Session.append`
   * runtime-validates all event data with `isJsonValue`, so a non-serializable
   * `meta` is rejected at the source, and the durable log reproduces the
   * identical card on replay. Absent
   * unless the tool attaches one (e.g. `dsh-tool-fs` carries its result-time
   * contextual diff here).
   */
  'tool/result': {
    turn: number
    step: number
    message: ToolResultMessage
    /**
     * Optional failure identity and raw user-facing reason, outside model content;
     * allowed only when the message has `isError: true`.
     */
    error?: { name: string; code: string; reason?: string }
    meta?: JsonValue
  }
  /** Whole-list snapshot; latest write wins on replay. Log-only UI state; never derived history. */
  'todo/write': { todos: TodoItem[] }
  /**
   * Full header for the next request, appended inside its step before dispatch.
   * It is log-only; the latest snapshot reconstructs the request header.
   */
  'request/header': {
    header: EpochHeader
    reason: RequestHeaderReason
    /** This request begins a distinct model-message series, independently of the header reason. */
    startsSeries?: true
  }
  /**
   * Route metadata for the next request, logged only when the route or capacity
   * changes. It does not participate in request reconstruction or header equality.
   */
  'request/context': RequestContext
  /**
   * Separates inherited or restored history from later lifecycle-owned work.
   * This log-only marker need not be at {@link Session.firstLiveSeq}: a fork
   * seed can already contain its tagged marker and child-owned synthetic
   * closers before construction.

   *
   * A fresh fork child owns one `{ inherited: true }` marker at its exact
   * inherited-prefix cut, even when that prefix ends in an ancestor marker.
   * `buildForkSeed` appends that marker before any synthetic closers; the
   * `Session` constructor supplies it when given only the inherited prefix.
   * The last tagged marker is the current Session's cut; untagged markers
   * keep ordinary restore and replay lifecycle boundaries.

   *
   * Only the `Session` constructor and `buildForkSeed` may create this marker.
   * Session append does not reject other writers, so a plugin appending one
   * would silently classify every live bracket before it as seed history.
   *
   * An owner of a standalone open/close bracket (`compaction/start` …
   * `compaction/end`) reads it because seed history and live work are otherwise
   * byte-identical: an unmatched opening marker before this event belongs to
   * an ended lifecycle, whatever ended it. NOT a liveness signal about other
   * writers — a concurrently live session holds its own boundary elsewhere,
   * so tolerating concurrent writers needs a signal beyond the log.
   */
  'session/end-seed': { inherited?: true }
  /**
   * One recorded human remark about this session. Log-only and independent
   * of its trigger; it never enters model context or derived history.
   */
  'feedback/record': FeedbackRecord
  /** Explicit message feedback accepted by the sidecar CAS operation. */
  'feedback/message-put': { sessionId: SessionId; item: MessageFeedbackItem }
  /** Explicit message feedback removed by the sidecar CAS operation. */
  'feedback/message-delete': { sessionId: SessionId; messageId: string; version: string }
}
```

<a id="the-request-header-event-requestheader"></a>

<a id="todoitem--one-todo-list-entry"></a>

### `TodoItem`——一条待办事项

`todo/write` 事件整列表快照的单元。刻意保持精简——一行 `content` 与三态 `status`（无 id、优先级或 `activeForm`）：每次写入都整体替换列表，因此条目无需稳定身份。见 [todo_write Agent Note](../../.agents/notes/implemented/feature/2026-06-29-todo-write-tool.zh.md)。

```ts type-equiv
/**
 * One entry in an agent's todo list — the unit of the `todo/write`
 * {@link SessionEventMap} event's whole-list snapshot.
 *
 * Deliberately minimal: a human-readable `content` line and a three-state
 * `status`. No id, priority, or `activeForm` — the list is replaced wholesale
 * on every write (last-write-wins), so entries need no stable identity. The
 * three statuses describe the complete portable lifecycle needed by model and
 * UI consumers.
 */
interface TodoItem {
  /** What this task is — a short imperative line shown in the UI. */
  content: string
  /** Lifecycle state. `in_progress` marks a task being worked now; parallel work may mark several. */
  status: 'pending' | 'in_progress' | 'completed'
}
```

### 反馈事件负载

`feedback/*` 事件是仅日志的耐久记录：无 `surfaceOp`，对派生历史无影响。这些声明使已携带它们的日志保持可读，显式同意的遥测授权可识别它们。

```ts type-equiv
/** One of the fixed feedback categories; the ids are durable log vocabulary. */
type FeedbackCategory =
  | 'task-result'
  | 'instruction-following'
  | 'product-interaction'
  | 'service-stability'
  | 'resource-cost'
  | 'security-privacy-permission'
  | 'other'
```

```ts type-equiv
/**
 * One recorded human remark about a Session. Both members are optional: a
 * submission with neither still records that the human asked for the
 * Session to be reviewed, which is what authorizes log delivery.
 */
interface FeedbackRecord {
  /** Free-text remark with surrounding whitespace removed; never empty when present. */
  readonly text?: string
  /** Category the human filed the remark under. */
  readonly category?: FeedbackCategory
}
```

```ts type-equiv
/** Opaque compare-and-set token for one exact feedback item revision. */
type MessageFeedbackVersion = Branded<'MessageFeedbackVersion'>
```

```ts type-equiv
/** The human's overall judgment of one assistant message. */
type MessageFeedbackRating = 'positive' | 'negative'
```

```ts type-equiv
/** One current feedback value and its opaque mutation token. */
interface MessageFeedbackItem {
  /** Stable identity of the assistant message inside the owning Session. */
  readonly messageId: MessageId
  /** Overall positive or negative judgment. */
  readonly rating: MessageFeedbackRating
  /** Optional explanation, preserved verbatim after validation. */
  readonly note?: string
  /** Optional category chosen by the author of the feedback. */
  readonly category?: FeedbackCategory
  /** Equality-only token replaced by every material create or update. */
  readonly version: MessageFeedbackVersion
  /** Host-assigned creation time in Unix epoch milliseconds. */
  readonly createdAt: number
  /** Host-assigned time of the most recent material update. */
  readonly updatedAt: number
}
```

### 请求头事件：`request/header`

请求信封（即 `EpochHeader`：调用配置 + 适配器所提供默认值的标记 + 已组装的工具 schema）会作为会话状态写入日志，因此每个对话请求都是日志的纯函数（见可重建性 Agent Note）。渲染后的系统提示词则属于派生历史：一个 `system/message` surface 事件，与其他 surface 节点一样计价和回放。带有 reason `'initial'` 或 `'resume'` 的完整 `request/header` 快照记录每个 agent loop 实例的边界；之后请求发生变化时，系统会以 reason `'change'` 记录另一份完整快照。`foldRequestHeader(events)` 通过选择最新快照重建请求头。该事件不是 `SurfaceEventType`，不产生 LLM 消息。

```ts type-equiv
/**
 * Logged request state outside derived history: call config and tools. The
 * system prompt is derived history — a `system/message` surface event. The
 * latest full `request/header` snapshot reconstructs the header; canonical
 * empty optional fields are absent.
 */
interface EpochHeader {
  /** The conversation's call configuration (provider, model, reasoning effort, and sampling scalars). */
  config: LlmCallConfig
  /** Effective config fields materialized from the exact adapter rather than proposed by a caller. */
  adapterDefaults?: LlmCallConfigAdapterDefaults
  /** Assembled tool schemas; absent for a tool-less request. */
  tools?: ToolSchema[]
  /** Retired request text; system prompts belong to system/message events.
   * @persistenceReserved
   */
  system?: never
}
```

### 路由容量事件：`request/context`

请求所解析路由的上下文元数据是独立的日志状态，在同一 step 内随 `request/header` 追加，且仅在 provider、model 或容量相较上一条记录有变化时写入。它保持在 `EpochHeader` 之外，因为该类型是由 `headerEquals` 逐字段比较的重建约定：容量描述的是路由而非请求输入，折叠进去会让容量变化注册为请求信封 `change`，并把适配器元数据拖进循环的重建不变量。与 `request/header` 一样，它不是 `SurfaceEventType`，不产生 LLM 消息。`session.requestContext()` 增量折叠最新记录。适配器未通告容量的路由按 `contextWindow` 缺失记录，因此新记录会清除旧路由的容量。

```ts type-equiv
/** Registration-bound metadata for one resolved model route. */
interface RequestContext {
  /** Registered provider route the metadata belongs to. */
  provider: string
  /** Provider-owned model id the metadata belongs to. */
  model: string
  /** Maximum combined request and response context in tokens, when advertised. */
  contextWindow?: number
  /** Model capability used for mid-conversation system prompt updates. */
  systemPromptUpdate?: SystemPromptUpdate
}
```

## `SessionEvent<T>`：一条日志条目

基于 `type` 的真正可辨识联合（而非独立的 `type`/`data` 联合），因此 `switch (event.type)` 能直接收窄 `event.data`，无需类型断言。`seq` 是日志中的单调递增位置（`seq = log.length`）；`time` 为 epoch 毫秒。

```ts type-equiv
/** Sequence number of one existing event in a Session log. */
type SessionSeq = BrandedNumber<'SessionSeq'>
```

```ts type-equiv
/** A Session log gap, prefix length, or read offset, which may equal the event count. */
type SessionLogOffset = BrandedNumber<'SessionLogOffset'>
```

```ts type-equiv
/** Inclusive Session event watermark, or `-1` before any event exists. */
type SessionSeqCursor = SessionSeq | -1
```

```ts type-equiv
/** One existing Session event position, or explicit absence. */
type OptionalSessionSeq = SessionSeq | null
```

`SessionSeq(value)` 与 `SessionLogOffset(value)` 只接纳非负安全整数，并拒绝负零。它们仅添加编译期品牌，不改变序列化后的数值；算术会返回普通 `number`，调用方必须按结果的预期角色通过对应构造器重新接纳。

```ts type-equiv
/**
 * One immutable entry in the session log.
 *
 * A proper discriminated union over `type` (not independent `type`/`data`
 * unions), so `switch (event.type)` narrows `event.data` without casts.
 *
 * The {@link sourceEventSeqs} and {@link surfaceOp} fields are conditional:
 * they only exist on {@link SurfaceEventType} variants (`system/message`, `user/message`,
 * `assistant/message`, `tool/result`).
 * Non-surface events (boundary markers, chunks, usage, errors) never carry
 * surface metadata — the compiler enforces this at `Session.append()`
 * call sites.
 */
type SessionEvent<T extends SessionEventType = SessionEventType> = {
  [K in SessionEventType]: {
    type: K
    /** Monotonic sequence number within the session. */
    seq: SessionSeq
    /** Unix epoch milliseconds. */
    time: number
    data: SessionEventMap[K]
    /**
     * Marks an event a reader may safely skip when it does not recognize
     * `type`. Absent means required: a reader meeting an unrecognized type
     * without this marker MUST refuse to reconstruct the session instead of
     * silently dropping the event, because an unrecognized required event may
     * change how the rest of the log is interpreted. A writer sets `true` only
     * on purely informational records whose loss cannot affect reconstruction;
     * defaulting to required means a forgotten marker over-refuses (an
     * inconvenience) rather than silently resuming a gutted session.
     */
    ignorable?: true
  } & (K extends SurfaceEventType ? SurfaceIntent<K> : {
    surfaceOp?: never
    sourceEventSeqs?: never
  })
}[T]
```

`SessionEventType = keyof SessionEventMap`。由于 `SessionEventMap` 可通过合并扩展，对 `SessionEvent` 的 switch 语句禁止使用 `assertNever`：插件添加的变体是合法的未知值；处理已知 case 后在 `default` 中放行。

`assistant/message` 把提供方流嵌入 `data.stream`，不能携带 `sourceEventSeqs`；其他 surface 事件只要包含该字段，其列表就必须非空。

<a id="surface-types"></a>

## Surface 类型

四种产生消息的类型（`SurfaceEventType`：`system/message`、`user/message`、`assistant/message`、`tool/result`）携带 surface 元数据，用来声明它们如何加入有序的派生 surface。`system/message` 在 surface 节点 0 持有渲染后的系统提示词；覆盖它的替换必须是一个恰好作用于该节点的 `system/message`。见 [session surface Agent Note](../../.agents/notes/implemented/architecture/2026-06-18-session-surface.zh.md)。

### `SurfaceEventType`：事件类型中产生消息的子集

```ts type-equiv
/**
 * The subset of {@link SessionEventType} values whose events produce LLM
 * messages and are eligible to appear on the ordered surface. Only these
 * event types may carry {@link SurfaceOp} and {@link SessionEvent.sourceEventSeqs}.
 */
type SurfaceEventType =
  | 'system/message'
  | 'developer/message'
  | 'user/message'
  | 'assistant/message'
  | 'tool/result'
```

`'append'` 是常规的尾部追加路径。`replace` 会遮蔽从 `startSeq` 到 `endSeq`（含两端）的 surface 条目（两者都必须是有效的 surface seq；`startSeq === endSeq` 时仅替换单个条目），并在原位置插入新事件。当节点 0 持有 `system/message` 时，覆盖它的区间必须是一个恰好只替换该节点的 `system/message`。

### `SurfaceOp`——事件进入 surface 的方式

```ts type-equiv
/**
 * How a session event entered the ordered surface. Only valid on
 * {@link SurfaceEventType} events.
 *
 * - `'append'`: added to the tail — normal path for user/assistant/tool
 *   messages.
 * - `{ op: 'replace', startSeq, endSeq }`: replaces surface nodes from `startSeq`
 *   (inclusive) through `endSeq` (inclusive) with this node. Both must exist as
 *   surface nodes in the current surface. `startSeq === endSeq` replaces a single
 *   node. The node's {@link SessionEvent.sourceEventSeqs} must include every
 *   shadowed surface node. Used by compaction; any surface-replacing producer
 *   may use it. When node 0 holds a `system/message`, a range covering it must
 *   be a `system/message` over exactly that node.
 *
 * Readers also accept the pre-rename `start`/`end` keys on committed log
 * entries and normalize them to `startSeq`/`endSeq`; writers always emit the
 * canonical keys.
 */
type SurfaceOp =
  | 'append'
  | { op: 'replace'; startSeq: SessionSeq; endSeq: SessionSeq }
```

`'append'` 是常规的尾部追加路径。`replace` 遮蔽从 `startSeq` 到 `endSeq`（含两端）的 surface 条目（两者都必须是有效的 surface seq；`startSeq === endSeq` 替换单条），并在原位插入新事件。

### `SurfaceIntent`：`session.append()` 的参数

```ts type-equiv
/**
 * Surface placement and cited source-event seqs for {@link Session.append}. Required on
 * message-producing events and forbidden on log-only events.
 */
type SurfaceIntent<T extends SurfaceEventType = SurfaceEventType> = {
  surfaceOp: SurfaceOp
} & (T extends 'assistant/message' ? {
  /** Assistant messages embed their provider stream instead of citing source events. */
  sourceEventSeqs?: never
} : {
  /** Complete non-empty set of known earlier source-event seqs. */
  sourceEventSeqs?: SessionSeq[]
})
```

对 `SurfaceEventType` 事件必填：每个产生消息的事件都必须声明它如何加入 surface（派生模型历史的唯一来源）。面向人类的 transcript（文本记录）是另一个投影，读取的是日志中追加来源的事件，因为 surface 会有意遮蔽替换所概括的范围（见 [dsh-session](../../packages/core/session/README.zh.md) 的 `isAppendSurfaceEvent`）。非 surface 类型在编译期拒绝此参数。

<a id="append-resource-admission"></a>
### 追加资源准入

`SessionAppendAdmission` 同步接收已挂接的 `Session` 及其冻结的 `SessionEvent` 候选事件，并返回回滚函数或 `undefined`。`ctx.sessions.registerAppendAdmission()` 通过调用方 fiber 拥有该注册。提交前，后续拒绝或校验失败会逆序调用成功预留的回滚函数；提交后，对应的 `session/event` 消费方负责结算。独立构造不调用这些回调。[Session 包](../../packages/core/session/README.zh.md#append-admission)记录注册与重入规则。

<a id="plugin-owned-message-projections"></a>
### 插件拥有的消息投影

修改内容的插件用 `@messageProjection` 标记事件声明，并通过 `ctx.sessions.registerMessageProjection()` 注册纯处理器。Session 在提交前通过处理器校验完整决策，应用其不可变消息更新，并推进 `contentGeneration`。缺少处理器时拒绝操作，包括恢复和独立折叠，卸载已经使用的处理器后也会拒绝读取缓存。独立读取器将处理器显式传给 `foldSurface(events, projections)`，并通过 `deriveEventMessage()` 应用 `projectedMessages`。当前格式目录为离线读取器装配第一方处理器。[图片省略插件](compaction.zh.md#image-offload)拥有图片专用的事件及解释逻辑。

```ts type-equiv
/** Readonly history immediately before a message-projection event. */
interface SessionMessageProjectionContext {
  /** Current message-producing event sequences in model-visible order. */
  nodes: readonly SessionSeq[]
  /** Contiguous event window; entries at or beyond the candidate seq are not committed inputs. */
  events: readonly SessionEvent[]
  /** Absolute sequence of the window's first event. */
  baseSeq: SessionLogOffset
  /** Previously projected messages keyed by their original event sequences. */
  messages: ReadonlyMap<SessionSeq, Message>
}
```

```ts type-equiv
/** Pure interpretation of one plugin-owned event that changes existing message content. */
interface SessionMessageProjection<T extends SessionEventType = SessionEventType> {
  /** Event interpreted by this definition; declare it with `@messageProjection` in SessionEventMap. */
  type: T
  /**
   * Validate the complete durable decision before returning any updates. Preserve
   * message identities and publish immutable copies without mutating the input.
   * @param event - candidate event, not yet applied to the supplied history.
   * @param context - history preceding this decision.
   * @returns changed current messages keyed by their original sequences.
   * @throws when the durable decision cannot be applied to this history.
   */
  project(event: SessionEvent<T>, context: SessionMessageProjectionContext): ReadonlyMap<SessionSeq, Message>
}
```

### `SessionSurface`：实时只读 surface 投影

`Session.surface` 返回会话稳定的 `SessionSurface` 视图。同一个增量管理器在提交前校验追加候选事件，并根据已提交事件推进该投影；调用方可以观察成员关系和替换代次，但不能调用校验。

`SurfaceManager(log, baseSeq?)` 也可以折叠一个连续的已加载窗口，其第一个事件的绝对序号为 `baseSeq`。每个事件在该绝对序号空间中仍保持连续；如果替换跨过窗口头部，由于其声明的范围并不存在，该替换会失败。

```ts type-equiv
/** Readonly live projection of the message-producing session events. */
interface SessionSurface {
  /** Current surface event sequences in model-visible order. */
  readonly nodes: readonly SessionSeq[]
  /** Monotonic count of committed positional replacements. */
  readonly replaceGeneration: number
  /** Monotonic count of committed replacements and plugin-owned message changes. */
  readonly contentGeneration: number
}
```

### `SurfaceFoldReplacement` 与 `SurfaceFoldResult`：完整的 surface 回放

`foldSurface(events)` 返回一份独立的当前事件 seq 列表，以及每个声明的替换范围实际遮蔽的 seq。实时管理器复用同一套状态转换，但不保留替换历史。每提交一次替换，其 `replaceGeneration` 就递增一次，使增量消费方能够区分纯尾部增长与重写。

```ts type-equiv
/** One replacement operation observed while folding a session surface. */
interface SurfaceFoldReplacement {
  /** Seq of the event that replaced the prior surface range. */
  seq: SessionSeq
  /** Declared inclusive start seq of the replaced surface range. */
  start: SessionSeq
  /** Declared inclusive end seq of the replaced surface range. */
  end: SessionSeq
  /** Actual surface entries removed by the operation, in surface order. */
  shadowedSeqs: SessionSeq[]
}
```

```ts type-equiv
/** Complete result of replaying the surface operations in a session log. */
interface SurfaceFoldResult {
  /** Current surface event sequences in model-visible order. */
  nodes: SessionSeq[]
  /** Replacement operations in event order. */
  replacements: SurfaceFoldReplacement[]
  /** Immutable projected messages, keyed by their original event sequences. */
  projectedMessages: ReadonlyMap<SessionSeq, Message>
}
```

## `Session` 公共 API

去除方法体的声明与源码中的普通类保持同步，覆盖其脱离态工厂、状态访问器、append 方法和历史投影。存储操作仍由生成的 [`ctx.sessions` 小节](#ctxsessions--sessionstore)记录。

```ts public-api
/**
 * An event-sourced session: an append-only log of {@link SessionEvent}s.
 *
 * Plain class (not a Service) — create live instances via
 * `ctx.sessions.create()` and detached instances via {@link create}.
 * Seeding with an existing event log replays/forks a session.
 * @typert object
 */
declare class Session {
  /** An exclusive storage commit currently owns the next sequence. Input transports await its release before accepting another write. */
  get writeBarrier(): Promise<void> | undefined;
  /** The ordered surface over this session's event log. */
  get surface(): SessionSurface;
  /**
     * Detached, deep-frozen creation metadata (format version, cwd, lineage,
     * and whether fork history exists). Supplied by the store via `ctx.sessions.create()`. When a
     * `Session` is created without a store-owned header, a minimal header is
     * synthesized (stamped with the current {@link SESSION_FORMAT_VERSION}) so
     * `session.header` is always present. Kept out of the event log — it is a
     * storage concern, not replayable conversation state.
     */
  readonly header: SessionHeader;
  /** Number of leading events inherited from this Session's fork parent. */
  readonly inheritedEventCount: SessionLogOffset;
  /** The session identity, derived from its durable header's single copy. */
  get id(): SessionId;
  /**
     * The constructor seed length (0 without one), before any marker appended
     * during construction. Seed events never publish on `session/event`; a
     * marker appended before the store attaches occupies this seq without
     * publishing either, so consumers that replay the log as a publication
     * substitute (telemetry adoption) start here. Otherwise this seq is
     * available for the next append.
     *
     * This in-process offset is not persisted. A fork seed can already contain
     * the child's inherited marker and synthetic closers, so its child-owned
     * history starts at {@link inheritedEventCount}, before this offset. A
     * resumed Session's seed contains its full stored log, while its inherited
     * count keeps the durable fork cut. Consumers needing complete canonical
     * history start at seq 0.
     */
  readonly firstLiveSeq: SessionLogOffset;
  /**
     * First event produced for this object lifecycle. A new fork includes its
     * child-owned seed marker and closers; a restored Session starts after its
     * complete stored prefix. This in-process capture offset is not persisted.
     */
  readonly firstLifecycleSeq: SessionLogOffset;
  /**
     * Create a detached session by validating and snapshotting borrowed seed
     * events and storage metadata.
     * @param id - session identity.
     * @param seed - optional borrowed replay or fork events.
     * @param header - optional borrowed storage metadata.
     * @param inheritedEventCount - exact fork-inherited prefix length for a seeded header.
     * @param projections - pure interpreters for plugin-owned message changes.
     * @returns a detached session.
     * @throws when a seed event requires a missing message interpreter or fails validation.
     */
  static create(
      id: SessionId,
      seed?: readonly SessionEvent[],
      header?: SessionHeader,
      inheritedEventCount?: SessionLogOffset,
      projections?: readonly SessionMessageProjection[],
    ): Session;
  /**
     * Restore a detached session by taking ownership of fresh persistence values.
     * The storage format, event envelopes, sequence continuity, surface transitions,
     * and header fields are validated before the restored objects are frozen.
     * @param id - restored session identity.
     * @param seed - fresh detached events whose ownership is transferred.
     * @param header - fresh detached metadata whose ownership is transferred.
     * @param inheritedEventCount - exact fork-inherited prefix length decoded from storage.
     * @param eventState - aliasing state carried from the operation that produced the seed.
     * @param projections - pure interpreters for plugin-owned message changes.
     * @returns a restored detached session.
     * @throws when a seed event requires a missing message interpreter or fails validation.
     */
  static fromRestore(
      id: SessionId,
      seed: readonly SessionEvent[],
      header: SessionHeader,
      inheritedEventCount: SessionLogOffset,
      eventState: SessionSeedEventState,
      projections?: readonly SessionMessageProjection[],
    ): Session;
  /**
     * Prepare a session without entering its owner's store.
     * @param data - checked creation or restoration inputs from the Session data service.
     * @param projections - message projections active for this Session, omitted for detached replay.
     * @returns an unpublished Session with its own append-only log.
     */
  static fromData(data: SessionData, projections?: readonly SessionMessageProjection[]): Session;
  /**
     * Share the log with readers without granting mutation or lifecycle ownership.
     * @returns a stable, read-only view of this Session.
     */
  readonlyView(): ReadonlySessionData;
  /**
     * Pin a read-only observation. Subsequent commits cannot change its length,
     * projected state, fork boundary or visible history.
     * @param length - number of observed events, defaulting to the current length.
     * @param persistedEventCount - stored prefix before in-memory repairs, omitted on live reads.
     * @returns read access to that immutable cut.
     */
  snapshotData(length: SessionLogOffset = this.seq, persistedEventCount?: SessionLogOffset): ReadonlySessionData;
  /**
     * An immutable snapshot of the whole append-only event log — the same cached
     * array {@link snapshotEvents} returns for the full range, so reading it costs
     * nothing beyond the first materialization after each append.
     *
     * CoHarness compatibility surface: upstream dsh removed this getter in favor of
     * the on-demand readers; CoHarness keeps it so out-of-tree plugins that read
     * `session.events` stay source-compatible. New code uses {@link snapshotEvents},
     * {@link eventAt}, and {@link seq} instead.
     * @deprecated use `snapshotEvents()`, `eventAt(seq)`, or `seq`.
     */
  get events(): readonly SessionEvent[];
  /**
     * Return the immutable event stored at one exact sequence number.
     * @deprecated Existing logic may remain unmigrated for now, but new calls are prohibited.
     * See the [Agent Note](../../../../.agents/notes/implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md).
     * @param seq - event sequence number.
     * @returns the accepted event, or undefined when the log does not contain it.
     */
  eventAt(seq: SessionSeq): SessionEvent | undefined;
  /**
     * Materialize an immutable snapshot of a half-open event sequence range.
     * A full current snapshot is reused until the next append; every previously
     * returned snapshot remains stable after later appends.
     * @deprecated Existing logic may remain unmigrated for now, but new calls are prohibited.
     * See the [Agent Note](../../../../.agents/notes/implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md).
     * @param fromSeq - non-negative inclusive sequence number; defaults to the log start.
     * @param toSeqExclusive - non-negative exclusive sequence number; defaults to the current end.
     * @returns a frozen array of the selected deeply frozen events.
     */
  snapshotEvents(
      fromSeq: SessionLogOffset = SessionLogOffset(0),
      toSeqExclusive: SessionLogOffset = this.seq,
    ): readonly SessionEvent[];
  /**
     * Return this Session's events after its fork-inherited prefix.
     * @deprecated Existing logic may remain unmigrated for now, but new calls are prohibited.
     * See the [Agent Note](../../../../.agents/notes/implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md).
     * @returns a fresh array containing child-owned events in log order.
     */
  ownEvents(): readonly SessionEvent[];
  /**
     * Whether one existing event position is outside the fork-inherited prefix.
     * @param seq - event position in this Session.
     * @returns true when the event belongs to this Session rather than its parent.
     */
  isOwnSeq(seq: SessionSeq): boolean;
  /** The next event's sequence number — always the log length (the `seq = log.length` contiguity contract). */
  get seq(): SessionLogOffset;
  /** Current event while synchronously notifying a batch's observers. */
  get currentBatchPublication(): SessionEvent | undefined;
  /**
     * Append consecutive events together after validating every candidate and dispatch.
     * Observers read the complete committed log and final message surface.
     * Listener registration changes during publication take effect on the next append.
     * Persistence listeners retain their own durability rules.
     * @param inputs - event payloads and surface intents in commit order. An empty array records no events.
     * @returns immutable committed events in the same order.
     * @throws if the Session cannot accept writes, including an empty append, or any candidate or synchronous dispatch validation fails.
     */
  append(inputs: readonly SessionEventInput[]): readonly SessionEvent[];
  /**
     * Append one typed event to the log and synchronously notify observers via
     * the store-owned, module-private publication hooks. The hot path never blocks
     * on I/O — persistence plugins buffer asynchronously. Once the event enters
     * the log, the append is committed: observer failures are logged and
     * contained per listener, so they do not change the return value or prevent
     * later listeners from observing the same accepted event.
     *
     * @param type - The event type (key of {@link SessionEventMap}).
     * @param data - The event payload; must be JSON-serializable.
     * @param opts - Surface metadata: `surfaceOp` controls how the event enters
     *   the ordered surface; `sourceEventSeqs` lists the seq numbers of earlier
     *   events this one derives from. REQUIRED for
     *   {@link SurfaceEventType} events (every message-producing event must
     *   declare how it joins the surface, the sole source of derived model
     *   history) and
     *   rejected by the compiler for non-surface types like `turn/start` or
     *   `assistant/attempt`. Assistant messages embed their exact provider
     *   stream and cannot cite top-level source events.
     * @returns the logged event — its assigned `seq`/`time` plus the SNAPSHOT of
     *   `data` that entered the log, so reading `event.data` back sees the logged
     *   value, never the caller's still-mutable input.
     * @throws if `data` or surface metadata is not losslessly JSON-serializable
     *   (BigInt, function, symbol, undefined, negative zero, non-finite number,
     *   circular reference, sparse array, or an exotic object such as
     *   Map/Set/Date/class instance), or when the candidate violates the
     *   canonical surface contract (marker shape and eligibility, unique
     *   earlier source-event references, positional replacement validity, and complete
     *   shadowed-node coverage). One recursive pass reads, validates, and
     *   copies each nested value once, so a stateful getter cannot supply one value
     *   to validation and another to storage. The event log is the durable source
     *   of truth, so a bad event fails at the append site rather than later during
     *   a backend flush. A synchronous internal dispatch validation failure or an
     *   append reentered while this acceptance/publication boundary is open also
     *   rejects before the log changes. Attached-store resource admissions reserve
     *   before surface and dispatch validation; refusal rolls back earlier
     *   reservations without publishing the candidate.
     */
  append<T extends SessionEventType>(
      type: T,
      data: SessionEventMap[T],
      ...opts: T extends SurfaceEventType ? [opts: SurfaceIntent<T>] : []
    ): SessionEvent<T>;
  append(
      type: SessionEventType | readonly SessionEventInput[],
      data?: SessionEventMap[SessionEventType],
      ...opts: [opts?: SurfaceIntent]
    ): SessionEvent | readonly SessionEvent[];
  /**
     * Publish a new event only after the owning writer confirms these exact bytes.
     * A rejected transaction publishes nothing and releases synchronous append admissions.
     * @param input - typed event payload and optional surface operation.
     * @param write - exclusive writer that confirms or rejects this immutable candidate.
     * @returns the confirmed event with the writer's sequence and time.
     */
  async appendConfirmed(input: SessionEventInput, write: (event: SessionEvent) => Promise<void>): Promise<SessionEvent>;
  /**
     * The {@link EpochHeader} in force after the log's last header event — the
     * header the NEXT request will be compared against — or undefined before
     * the first `request/header` snapshot. The live, incrementally-maintained
     * form of `foldRequestHeader(session.snapshotEvents())`: each header event is folded
     * once, when first seen, so a per-step read costs O(new events).
     * @returns the folded header, or undefined when no header event exists yet.
     */
  requestHeader(): EpochHeader | undefined;
  /**
     * Return the latest resolved route metadata, or `undefined` before the first
     * `request/context` event. Each event is folded once.
     * @returns the latest immutable route metadata.
     */
  requestContext(): RequestContext | undefined;
  /**
     * Fold unseen committed events into capability-independent tool history.
     * Initial access reconstructs inherited history; later reads consume only new events.
     * @returns an immutable snapshot for LLM request projection, including historical addition definitions.
     */
  toolHistory(): ToolHistory;
  /**
     * Derive the LLM message history by walking the ordered sequences of
     * message-producing events maintained by `surfaceOp` markers. The
     * surface is the single source of derived history: every message-producing
     * append records its `surfaceOp`, so a raw event with no marker (a chunk, a
     * turn boundary) is correctly absent, and a compaction `replace` deletes the
     * shadowed nodes from the derivation. The projection rules are
     * {@link deriveEventMessage}, with logged message projections applied
     * without changing node membership or message identity.
     *
     * CACHED: pure tail growth costs O(new nodes); a replacement or message projection
     * ({@link SessionSurface.contentGeneration}) rebuilds. The returned array is
     * a fresh snapshot per call (later appends never grow an array a caller
     * already holds); the `Message` objects in it are SHARED and **deep-frozen**.
     * Unchanged content reuses frozen event data; projected blocks are frozen
     * derived copies. Consumers cannot mutate the log through either form.
     * @returns a fresh array of the shared, frozen derived history.
     */
  deriveMessages(): Message[];
  /**
     * Project one event with all committed message projections applied.
     * The original durable event remains unchanged.
     * @param event - the event to project.
     * @returns the derived message, or null when the event produces none.
     */
  deriveEventMessage(event: SessionEvent): Message | null;
}
```

## 派生历史：`deriveMessages()` 与 `deriveEventMessage()`

`Session.deriveMessages()` 将事件日志投影为模型看到的 `Message[]`。它是缓存的（每个 surface 节点在首次出现时投影一次；surface 重写触发重建）且冻结的（每次调用返回一个新数组，引用共享的深冻结消息，因此通过投影修改已记录的历史在类型上不可表达）。`deriveEventMessage(event)` 是折叠所应用的逐节点纯函数，公开暴露以便外部重建器和开发不变式检查能以完全相同的规则投影日志前缀，不会与缓存产生分歧。投影规则：

- `user/message` → 一条携带确切 `content` 的 user 消息；可选 envelope 仅作为日志中的展示元数据保留。
- `assistant/message` → 一条 assistant 消息，包含生成它的提供方和模型，以及可选的适配器私有回放状态。原始 `assistant/chunk` 事件属于回放/UI 数据，在派生时会被**跳过**（组装后的消息才是权威）。**内容为空的** `assistant/message` 也会跳过：因 max-tokens 而截断且无内容的步骤仍会记录一条 `assistant/message` 来保存用量、提供方和模型，但无内容的 assistant 轮次不得进入提供方 transcript（文本记录）。
- `tool/result` → 一条携带 `tool-result` 块的 user 消息。
- `user/message`（注入上下文，即非 `user` 来源）→ 按时间顺序在相应位置生成一条 user-role 消息，并原样承载其 `content`；其类型化 source 标明生产方，并携带所有生产方专用数据。

其余所有事件（`turn/*`、`step/*`、插件所属的 `llm/retry`）均为结构信息，不会投影为消息。token 记账读取每个步骤的 `assistant/chunk { type: 'usage' }` 记录；如果没有用量分片，则将 `assistant/message.usage` 作为已提交步骤的后备。失败的模型请求尝试没有 assistant 消息，因此其用量分片是持久化的记账记录。由于这一尚未发布的格式有意不提供兼容性承诺，seed/load 校验会拒绝没有提供方／模型的请求头和 assistant 消息，而不会猜测历史数据应走的提供方路由。

## 活跃会话 fork API

`ctx.sessions.create(id, { seed, meta })` 是底层的回放/fork 原语。对于普通的活跃会话 fork，`SessionStore` 暴露一个策略 API：

- `fork(source, boundary?, childSessionId?)` 接受一个活跃的 `Session` 对象或活跃的 `SessionId`，选取到 `SessionSeq` boundary（含）为止的源事件（默认为当前最后一个事件），要求所选前缀结束时没有开放轮次，然后创建一个活跃的子会话，包含深克隆的 seed event、`parentSession`、`isSeeded: true`、精确 `inheritedEventCount` 及继承的 `cwd`。

显式 `boundary` 允许调用者从任意稳定的轮次间位置 fork，包括之前的 `turn/end` 或更晚的独立纯日志事件，即使源会话有更新的事件或正在进行的轮次。API 拒绝结束于开放轮次内的前缀，而不是静默截断。`dsh-subagent-fork-in-process` 保留其已完成前缀截断逻辑，因为工具调用时的委托通常在父轮次仍然打开时启动；普通的会话分支应显式指定请求的 boundary。

<a id="why-a-turn-ended-turnendreasonmap"></a>

## 轮次的结束原因：`TurnEndReasonMap`

`turn/start` 没有 trigger 字段。已进入的 `user/message` 批次记录进入每个步骤的内容，`llm/retry` 记录请求恢复，idle 注入则保持待处理，直到唤醒交付抵达后续 pre-step。实时轮次会保留停止驱动器的类型化 [`AgentCancelCause`](core.zh.md#the-agent-handle)；只有在导入受支持的粗粒度取消记录且记录未保存调用方时，持久化才使用额外的 `{ kind: 'legacy' }` 原因。

```ts type-equiv
/** Durable cancellation cause, including imports whose original coarse record carried no cause. */
type TurnEndCancelCause = AgentCancelCause | { readonly kind: 'legacy' }
```

```ts type-equiv
/**
 * Why a turn ended. Merge-extensible sum type.
 */
interface TurnEndReasonMap {
  completed: { kind: 'completed' }
  /** A cancellation request interrupted the live turn. */
  aborted: { kind: 'aborted'; reason: TurnEndCancelCause }

  blocked: { kind: 'blocked' }
  /**
   * The turn failed. `error` is always a structured failure: the `LlmError`
   * facts verbatim, or `{ message: errorChain(error), code: 'UNKNOWN' }`
   * flattened from any other error.
   */
  error: { kind: 'error'; error: LlmFailure }
  /** At least one step reached its output-token ceiling, even if a plugin continued the turn. */
  'max-tokens': { kind: 'max-tokens' }
  /**
   * A persistence backend closed a crash-orphaned turn on reload. The loop never
   * emits this marker, and the events recorded before the crash remain intact.
   */
  interrupted: { kind: 'interrupted' }
  /**
   * Fork-seed construction closed a turn that was still open at the fork
   * boundary in the source session. Only fork seeds carry this marker — the
   * loop never emits it — and the source events before the boundary remain
   * intact in the child.
   */
  forked: { kind: 'forked' }
}
```

`max-tokens` 镜像同名的模型调用 `FinishReason`：一轮内任何 `max-tokens` 步骤都使整轮以 `max-tokens` 而非 `completed` 结束（截断事实优先于后续续接），因此消费方能区分干净停止与被截断。取消与错误仍是独立结果。`interrupted` 是唯一没有 loop 发射的原因——它由崩溃恢复合成（见 [persistence.md](persistence.zh.md)）。该映射可合并扩展。

## 执行包围区间与独立事件

一个轮次包围一次 model-loop 执行，而非整个会话日志。AgentLoop 只记录进入轮次内 pre-step 批次的注入 `user/message` 事件；插件自持的 log-only 事件仍可能出现在 `turn/end` 与下一个 `turn/start` 之间，消耗事件 seq 但不递增轮次号。持久化把每个连续接受的事件纳入有界持久批次，而崩溃修复只关闭真正未闭合的尾部轮次。需要即时持久屏障的生产方显式等待 `ctx.sessions.flush(session)`。

可合并扩展事件的关系归声明它的插件所有，因此 core 不会仅因没有打开的轮次而拒绝未知事件。见[独立事件决策](../../.agents/notes/implemented/simplification/2026-07-28-remove-synthetic-log-only-turns.zh.md)。

## 结束种子边界：`session/end-seed`

以显式 seed 构造的 Session——restore、fork 或 replay——会紧随该构造器 seed 追加这条 log-only 事件，作为其首个实时写入。它之前的事件 seq 更小，均来自构造过程。它是 `firstLiveSeq` 的持久投影：该字段回答持有对象的 consumer「本生命周期的写入从哪里开始」，而事件为只持有存储字节的 consumer 回答同一问题。它不定义 fork 归属；归属由 `isSeeded` 加 `inheritedEventCount` 定义。载荷为空，因此位置与 `time` 承载全部含义，且不产生任何消息。`Session` 的构造器是唯一合法写入方。

显式提供的空 seed 会在 seq 0 写入 `session/end-seed`，从而区分空续接会话与全新会话。已以 `session/end-seed` 结尾的 seed 不再重复标记，因此重新打开未动过的会话不会随每次拾取增长日志。应在存储历史中定位**最后一条** `session/end-seed`，而不是假定它就在 `firstLiveSeq`：空载拾取之后，该事件的 seq 小于下一生命周期的 `firstLiveSeq`。

它存在的理由：seed 历史与实时工作在其他方面字节一致，使任何拥有独立开/闭括号的插件无法判定——一条未配对的 `compaction/start` 无论写入方在压缩中途崩溃还是正在压缩，读起来都一样。位于 `session/end-seed` 之前的开括号来自构造器 seed，属于某个已结束的生命周期（无论终结者是崩溃、正常退出的进程，还是从仍在运行的父会话 fork 而出），其持有方可以将其视为死亡。这只覆盖**本**会话继承的括号：并发存活的会话对同一历史持有开括号时另有自身边界，因此要容忍并发写入方还需日志之外的存活信号。Core 只写边界、不从中读取——括号词汇归其持有插件所有，这就是崩溃修复只关闭 turn/step/tool 边界而绝不碰 `compaction/*` 的原因。

按人工活动排序会话的 consumer 会排除此边界：拾取会话不算工作，若按日志尾部排序，每个被打开的会话都会浮到顶部。

## 插件贡献的 log-only 事件

插件可以通过声明合并追加 `SessionEventMap` 类型。这些类型是 **log-only**：不是 `SurfaceEventType`（不携带 `surfaceOp`，对派生历史无贡献）。其持有方决定它们属于打开的执行轮次还是可以独立于轮次存在。生成的[持久化日志事件目录](../persistence-catalog.zh.md)枚举每个 core 与插件贡献的事件及其载荷、surface 徽标与声明位置；compaction seam 的 `compaction/*` 语义见 [compaction.md](compaction.zh.md)。

当一个插件自持族内多条事件装配成一个 Web Client Conversation Node 时，该族内每个 start、update、result、resource 或 interruption 事件都携带或可独立派生同一个稳定业务 id。该要求适用于相关联的 Node 族，而非每条 Session 事件；它让客户端无需依赖相邻关系或扫描历史即可归组每条事件。见 [Conversation Node 手册](../cookbook/adding-a-conversation-node.zh.md)。

hook 桥的 `hook/invoked` / `hook/result` 配对（来自 `@deepseek-ai/dsh-hook-protocol`）按 `handlerId` 关联。`UserPromptSubmit`、`PreToolUse`、`PostToolUse` 与 `Stop` 在循环打开的轮次内触发，因此它们的 `hook/*` 记录天然被轮次包围。`SessionStart` 没有 `hook/*` 记录，因为它在轮次 1 之前运行；其上下文留在 inbox 中处于待决，直到一次唤醒投递打开轮次（见 [hook 桥 Agent Note](../../.agents/notes/implemented/feature/2026-06-30-hook-bridges.zh.md)）。

### 插件记录

实验性包在 `PluginRecordMap` 中声明插件自有的状态：`appendPluginRecord()` 根据每项声明约束名称与 payload 类型，并在 `plugin:` 命名空间中追加一条带 `ignorable: true` 标记的事件。`pluginRecordOf()` 读取已存记录，其 payload 为未知类型，不受当前声明约束。[实验性持久化目录](../experimental-persistence-catalog.zh.md)列出当前声明。调用方限制、保留方式与读取路径见[包 README](../../packages/core/session/README.zh.md#write-experimental-plugin-records)。

```ts type-equiv
/**
 * Event type of an experimental plugin record: `plugin:` followed by
 * slash-separated segments of lowercase letters, digits, `.`, `_`, and `-`,
 * each starting with a letter or digit. A record type is never a
 * {@link SessionEventMap} member.
 */
type PluginRecordType = `plugin:${string}`
```

```ts type-equiv
/**
 * Payloads written by experimental packages, keyed by their `plugin:` record
 * names. Packages augment this map to type writes and enter the current plugin
 * record catalog; these declarations do not enter {@link SessionEventMap} or
 * released persistence schemas. Stored records still require owner validation.
 */
interface PluginRecordMap {}
```

```ts type-equiv
/**
 * One committed experimental plugin record, read from the log by
 * `pluginRecordOf`. The record's owner validates `data` before use, because a
 * restored record carries whatever JSON an earlier build of its owner wrote.
 */
interface PluginRecord {
  /** The record type, chosen by the owning plugin. */
  readonly type: PluginRecordType
  /** The record's position in the Session log. */
  readonly seq: SessionSeq
  /** Unix epoch milliseconds at append. */
  readonly time: number
  /** The JSON payload as committed. */
  readonly data: unknown
}
```

## 持久化约定

持久化后端依赖的事实：持久日志无损持久每条事件，**包括** `assistant/chunk`——`seq` 必须保持连续，因此 chunk 不能从规范日志中过滤。后端可以为事件批次选择自己的存储编码，只要 `load` 返回逐字追加以的事件（JSONL 后端默认的打包 chunk 行就是这样一种编码——见 [persistence.md](persistence.zh.md)）。所有 `event.data` 必须可 JSON 序列化；`Session.append` 在源头强制执行（对不可序列化数据抛错），因此坏事件永不进入日志，`session.snapshotEvents()` 始终等于后端可持久的内容。新增携带不可序列化数据、破坏 core 执行嵌套或违反其持有方声明关系的事件类型，是对磁盘格式的破坏性变更。

消费此约定的后端见 [persistence.md](persistence.zh.md)。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxsessionautoresume--sessionautoresume"></a>

### `ctx.sessionAutoResume` — `SessionAutoResume`

Host service behind the `sessionAutoResume` Remote namespace.

```ts cordis-catalog
/**
 * Stream the current startup candidates: one view on open, then one after
 * each coalesced change, until the carrier closes the stream or the service stops.
 * @param signal - cancellation owned by the Remote stream carrier.
 * @returns whole-view frames.
 */
@Remote({ mode: 'stream' }) async *watch(signal: AbortSignal): AsyncIterable<SessionAutoResumeView>

/**
 * Apply one user decision. Resumed Sessions join the restoration queue;
 * dismissed undecided Sessions are forgotten durably; dismissed settled
 * items leave this run's report; acknowledged earlier runs' reports are
 * deleted. Ids in any other state are ignored.
 * @param decision - Sessions to resume and to clear, and earlier runs to close.
 */
@Remote decide(decision: SessionAutoResumeDecision): void
```

Source: [`packages/experimental/session-auto-resume/src/index.ts`](../../packages/experimental/session-auto-resume/src/index.ts)

<a id="ctxsessioncontroller--apisessioncontroller"></a>

### `ctx.sessionController` — `ApiSessionController`

The Host Session-resolution surface published as the `sessionController` cordis service.

```ts cordis-catalog
/**
 * Resolve one Session identity to its live Agent.
 * @param sessionId - the Session identity to resolve.
 * @returns the live Agent, or a typed refusal preserving the resolver's code.
 */
resolveAgent(sessionId: SessionId): Promise<ApiRemoteAgentResult>
```

Types: [SessionId](core.zh.md)

Source: [`packages/api/remotes/src/session-controller.ts`](../../packages/api/remotes/src/session-controller.ts)

<a id="ctxsessiondata--sessiondataservice"></a>

### `ctx.sessionData` — `SessionDataService`

The data owner validates construction inputs and folds host states independently of live publication.

```ts cordis-catalog
/**
 * Register a synchronous state unit for Session logs owned by this service.
 * @param definition - host-only fold to drive over committed events.
 * @returns an effect disposer tied to the calling plugin.
 */
register<S>(definition: SessionStateDefinition<S>): () => Promise<void>

/**
 * Validate and freeze creation metadata and any borrowed seed events.
 * @param id - new Session identity.
 * @param options - caller-owned seed, lineage and creation metadata.
 * @returns detached, frozen inputs that can be prepared without publishing a Session.
 */
create(id: SessionId, options?: CreateSessionOptions): SessionData

/**
 * Recover the original Session identity and adopt an ordered log from persistence.
 * @param id - identity requested from storage.
 * @param options - detached or shared-frozen storage objects transferred to this data owner.
 * @returns immutable restore inputs without a live attachment or storage write.
 */
restore(id: SessionId, options: RestoredSessionOptions): SessionData

/**
 * Reject records from a different data provider before acquiring a writer.
 * @param data - prepared input for this store.
 */
assertOwned(data: SessionData): void

/** Refuse work retained across provider withdrawal. */
assertActive(): void
```

Types: [CreateSessionOptions](persistence.zh.md) · [SessionId](core.zh.md)

Source: [`packages/core/session/src/index.ts`](../../packages/core/session/src/index.ts)

<a id="ctxsessions--sessionstore"></a>

### `ctx.sessions` — `SessionStore`

In-memory session store (`ctx.sessions`).

Persistence is intentionally not implemented here — persistence plugins subscribe to `session/event` and flush on `session/flush` / dispose.

```ts cordis-catalog
/**
 * Register synchronous resource admission for every Session attached to this store.
 * Refusal leaves the log and event feed unchanged. Reservations roll back in
 * reverse order if any admission, surface validation, or dispatch validation
 * fails; committed reservations pass to the `session/event` consumer.
 * @param admission - resource reservation over an immutable candidate; rollback must be synchronous.
 * @returns the registering fiber's disposer, which removes future admission calls.
 * @throws when the same callback already has a live registration.
 */
registerAppendAdmission(admission: SessionAppendAdmission): () => Promise<void>

/**
 * Register one event interpreter for live creation, restore, and fork.
 * Disposing the contribution makes sessions that used it refuse further derivation.
 * @param projection - pure definition owned by the event's plugin.
 * @returns the fiber-owned disposer.
 * @throws when another definition already owns this event type.
 */
registerMessageProjection(projection: SessionMessageProjection): () => Promise<void>

/**
 * Create a session owned by the calling fiber: disposing that fiber stops
 * event notification and removes the session from the store. `options.seed`
 * populates the session with a copy of those events (replay/fork);
 * `options.meta` attaches creation metadata (validated absolute `cwd`, seed
 * and parent lineage, and delegation depth) as the immutable
 * {@link SessionHeader} (the store fills `version`/`id`/`createdAt`).
 *
 * For an agent whose session must be torn down IN ORDER with its loop (so the
 * loop's final events are published before the store attachment ends), do NOT use this
 * — fold the session lifecycle into the agent's own effect via
 * {@link prepare} + {@link enter} + {@link announce} (see
 * `dsh-agent-loop`'s creation transaction).
 *
 * @param id - the session id; omitted, the store mints `session-<n>`.
 * @param options - seed events and/or creation metadata for the header.
 * @returns the live session, already entered and announced.
 * @throws if a session with `id` already exists, metadata is not a plain
 *   lossless-JSON record with valid scalar fields, or `meta.cwd` is a
 *   non-absolute path (storage backends key directories off it).
 */
create(id?: SessionId, options?: CreateSessionOptions): Session

/**
 * Build a session WITHOUT entering it into the store — validate the id/cwd and
 * construct the {@link Session} (with its immutable {@link SessionHeader}).
 * Pairs with {@link enter} + {@link announce}: a caller that owns a composite
 * `ctx.effect` (the agent factory) folds the session lifecycle into that ONE
 * effect so a fiber unload tears the session + agent down as a single ORDERED
 * chain rather than as racing sibling effects — which would remove the publication hooks
 * before the driver's closing events commit, dropping them.
 *
 * @param id - the session id; omitted, the store mints `session-<n>`.
 * @param options - seed events and/or creation metadata for the header. With
 *   `eventState`, storage values carry the aliasing state of the operation
 *   that produced them: `detached` events and metadata are fresh graphs whose
 *   ownership transfers to this call (validated and frozen in place through
 *   {@link Session.fromRestore}, so the caller must retain no mutable
 *   aliases), while `shared-frozen` values are already deeply frozen.
 * @returns the constructed session, NOT yet in the store.
 * @throws if a session with `id` already exists, metadata is not a plain
 *   lossless-JSON record with valid scalar fields, or `meta.cwd` is a
 *   non-absolute path.
 */
prepare(id?: SessionId, options?: PrepareSessionOptions): Session

/**
 * Construct a Session without entering it in the store or announcing it.
 * @param data - Session input created or restored by this store's data service.
 * @returns an unpublished Session with the store's message projections.
 */
prepare(data: SessionData): Session

/**
 * Enter a {@link prepare}d session into the store: install the module-private
 * append publication hooks and add it to the store. Returns the DETACH
 * disposer (hooks + store removal). Does NOT emit `session/created` —
 * the caller yields this disposer inside its effect and THEN calls
 * {@link announce}, so a throwing `session/created` listener rolls the attach
 * back instead of leaking it.
 *
 * Re-checks the id for a duplicate: `prepare` and `enter` are public
 * cross-package primitives and a caller may interleave arbitrary work (or
 * another create) between them, so a stale prepared session must NOT overwrite
 * a live store entry of the same id — its detach disposer would later delete
 * the REAL session. The {@link create} convenience and the agent factory call
 * the two back-to-back so they never trip this, but the public API cannot
 * assume that.
 *
 * @param session - a {@link prepare}d session not yet in the store.
 * @returns the detach disposer (publication hooks + store removal). When called from
 *   a synchronous `session/created` listener, removal and disposal wait until
 *   that creation dispatch unwinds. A pending confirmed write returns a drain promise.
 * @throws if a session with this id is already in the store.
 */
enter(session: Session): () => Promise<void> | void

/** Emit `session/created` exactly once for an {@link enter}ed session (with
 * the carrier {@link enter} captured). Separate from {@link enter} so the
 * caller can yield the detach disposer first (rollback safety — see
 * {@link enter}).
 * @param session - the entered session to announce to listeners.
 * @param setupStart - log offset at the start of private setup. Omit when no setup events need publication.
 * @throws if the session is not live or its announcement already began,
 *   including a reentrant call from a creation listener. */
announce(session: Session, setupStart: SessionLogOffset = session.seq): void

/**
 * Dispatch the awaited `session/flush` durability checkpoint for `session`,
 * with the carrier captured at {@link enter}. THE flush entry point: the
 * store owns the carrier, so callers (the checkpoint policy's per-request
 * barrier, goal-round-driver's idle checkpoint, teardown drains, and consumers
 * that flush themselves before reading storage) must come through here
 * rather than dispatch a raw `ctx.parallel('session/flush', …)` — one owner
 * and one spelling.
 * @param session - the session whose buffered events must reach durable storage.
 * @returns whether at least one durability listener participated, after every
 *   listener has settled successfully.
 * @throws the first registered listener failure after every listener settles.
 */
async flush(session: Session): Promise<boolean>

/**
 * Close publication on an exact live Session after its producers have settled.
 * The attachment remains available for the final durability checkpoint.
 * @param session - the Session whose owner is completing planned shutdown.
 * @returns the stable length of its final event prefix.
 * @throws if the Session is detached or publication is in progress.
 */
sealForShutdown(session: Session): SessionLogOffset

/**
 * Look up a live session.
 * @param id - the session id to look up.
 * @returns the session, or undefined when no live session has that id.
 */
get(id: SessionId): Session | undefined

/**
 * All live sessions, in creation order.
 * @returns a fresh array; mutating it does not affect the store.
 */
list(): Session[]

/**
 * Create a live child session from an exact prefix of a live source.
 * `boundary` is an inclusive source event seq; omitted means the source's
 * current last event. An open tail receives synthetic tool results and
 * step/turn closers with the forked cause. Closed steps and turns remain
 * unchanged, including any failed tool calls already missing results.
 * `inheritedEventCount` counts only copied source events, excluding these closers.
 *
 * @param source - Live source session object or id.
 * @param boundary - Inclusive source event seq to fork through; omitted means
 *   the source's current last event, and omitted on an empty source forks an
 *   empty child.
 * @param childSessionId - Optional child session id; omitted delegates to
 *   `SessionStore`'s id policy.
 * @returns The created live child session.
 */
fork(source: SessionForkSource, boundary?: SessionSeq, childSessionId?: SessionId): Session
```

Types: [CreateSessionOptions](persistence.zh.md) · [PrepareSessionOptions](persistence.zh.md) · [SessionId](core.zh.md)

Source: [`packages/core/session/src/index.ts`](../../packages/core/session/src/index.ts)

<a id="ctxthreadmessages--threadmessaging"></a>

### `ctx.threadMessages` — `ThreadMessaging`

One host-wide registration. No session subscription, timer or directory read runs on startup.

```ts cordis-catalog
/**
 * Manage the caller's collaboration switches or read one authorized partner title.
 * @param request - a browser operation scoped to the current authenticated transport.
 * @returns effective account settings.
 */
@Remote('request') async request(request: ThreadMessageRequest): Promise<ThreadMessageResult>
```

Source: [`packages/session/thread-messaging/src/index.ts`](../../packages/session/thread-messaging/src/index.ts)

<a id="session-events"></a>

### `session/*` events

<a id="sessioncreated--emit"></a>

#### `session/created` — emit

Creation announcement during session publication. A synchronous throw vetoes and rolls back with a paired disposal; detach requested during dispatch is deferred. A returned-promise rejection is logged but cannot retroactively veto this synchronous boundary. Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only sessions entered through that agent's context.

```ts cordis-catalog
/**
 * Creation announcement during session publication. A synchronous throw vetoes and rolls
 * back with a paired disposal; detach requested during dispatch is deferred.
 * A returned-promise rejection is logged but cannot retroactively veto this
 * synchronous boundary.
 * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners
 * receive only sessions entered through that agent's context.
 * @param session - the session just entered and announced.
 * @param setupEvents - events appended during private setup, omitted when empty. They do not repeat on `session/event`.
 * @mode emit
 */
'session/created'(this: Scoped<Session>, session: Session, setupEvents?: readonly SessionEvent[]): void
```

Types: [Scoped](scope.zh.md)

Source: [`packages/core/session/src/index.ts`](../../packages/core/session/src/index.ts)

<a id="sessiondisposed--emit"></a>

#### `session/disposed` — emit

Emitted once when an announced session leaves the store, including publication rollback, but never for an entry whose creation announcement did not begin. Listener failures are logged and contained. Scope-filtered dispatch (`@deepseek-ai/dsh-scope`) reuses the owner scope.

```ts cordis-catalog
/**
 * Emitted once when an announced session leaves the store, including
 * publication rollback, but never for an entry whose creation announcement
 * did not begin. Listener failures are logged and contained.
 * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`) reuses the owner scope.
 * @param session - the session that is no longer live in the store.
 * @mode emit
 */
'session/disposed'(this: Scoped<Session>, session: Session): void
```

Types: [Scoped](scope.zh.md)

Source: [`packages/core/session/src/index.ts`](../../packages/core/session/src/index.ts)

<a id="sessionevent--emit"></a>

#### `session/event` — emit

Post-commit, fire-and-forget append feed. The listener snapshot resolves before the log push, but callbacks run after it; observer failures are logged and contained without making the committed append fail. Array append commits every member before publishing them in order; `session.seq` and `session.surface` already include the complete batch. `session.currentBatchPublication` identifies the member being delivered. Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only events from sessions entered through that agent's context.

```ts cordis-catalog
/**
 * Post-commit, fire-and-forget append feed. The listener snapshot resolves
 * before the log push, but callbacks run after it; observer failures are
 * logged and contained without making the committed append fail.
 * Array append commits every member before publishing them in order;
 * `session.seq` and `session.surface` already include the complete batch.
 * `session.currentBatchPublication` identifies the member being delivered.
 * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners
 * receive only events from sessions entered through that agent's context.
 * @param session - the session whose log grew.
 * @param event - the appended event, exactly as recorded.
 * @mode emit
 */
'session/event'(this: Scoped<Session>, session: Session, event: SessionEvent): void
```

Types: [Scoped](scope.zh.md)

Source: [`packages/core/session/src/index.ts`](../../packages/core/session/src/index.ts)

<a id="sessionflush--parallel"></a>

#### `session/flush` — parallel

Awaited parallel durability checkpoint: every listener runs and the caller awaits all of them, with no waterfall veto. Scope-filtered dispatch (`@deepseek-ai/dsh-scope`) reuses the session's owner scope.

```ts cordis-catalog
/**
 * Awaited parallel durability checkpoint: every listener runs and the
 * caller awaits all of them, with no waterfall veto. Scope-filtered dispatch
 * (`@deepseek-ai/dsh-scope`) reuses the session's owner scope.
 * @param session - the session whose buffered events must reach durable storage.
 * @mode parallel
 */
'session/flush'(this: Scoped<Session>, session: Session): Promise<void> | void
```

Types: [Scoped](scope.zh.md)

Source: [`packages/core/session/src/index.ts`](../../packages/core/session/src/index.ts)

<a id="sessionfork-setup--bail"></a>

#### `session/fork-setup` — bail

Resolve the optional initializer for a permitted Session fork. It runs after the original preset and execution scope are installed, before publication.

```ts cordis-catalog
/**
 * Resolve the optional initializer for a permitted Session fork. It runs after
 * the original preset and execution scope are installed, before publication.
 * @mode bail
 * @param purpose - wire-validated fork purpose.
 * @returns initializer for a mounted extension, or undefined when unavailable.
 */
'session/fork-setup'(purpose: 'sidechat'): ((agent: Agent) => void) | undefined
```

Types: [Agent](core.zh.md)

Source: [`packages/api/remotes/src/session-controller.ts`](../../packages/api/remotes/src/session-controller.ts)

<a id="timeline-events"></a>

### `timeline/*` events

<a id="timelineinstallation--emit"></a>

#### `timeline/installation` — emit

Collect the Timeline installations that can manage one Agent; the nearest one in the Agent's scope chain owns its planning tools. Each installation answers with its own record. Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): an installation in a preset or Agent scope answers only for Agents in that scope.

```ts cordis-catalog
/**
 * Collect the Timeline installations that can manage one Agent; the
 * nearest one in the Agent's scope chain owns its planning tools. Each
 * installation answers with its own record.
 * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): an installation in a preset or Agent scope answers only for Agents in that scope.
 * @param installations - receives each answering installation's record.
 * @mode emit
 */
'timeline/installation'(this: Scoped<Agent>, installations: TimelineInstallation[]): void
```

Types: [Agent](core.zh.md) · [Scoped](scope.zh.md)

Source: [`packages/experimental/timeline/src/delegation.ts`](../../packages/experimental/timeline/src/delegation.ts)

<a id="timelinepriority--emit"></a>

#### `timeline/priority` — emit

A saved user edit entered or left P0. Model task patches do not emit it.

```ts cordis-catalog
/**
 * A saved user edit entered or left P0. Model task patches do not emit it.
 * @mode emit
 * @param session - the session that owns the task.
 */
'timeline/priority'(session: Session): void
```

Source: [`packages/experimental/timeline/src/storage.ts`](../../packages/experimental/timeline/src/storage.ts)
<!-- END GENERATED cordis-surface -->
