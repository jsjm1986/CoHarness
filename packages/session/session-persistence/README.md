---
description: "Abstract durable session persistence seam (ctx.sessionPersistence) for the DeepSeek Harness"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-persistence

English | [中文](README.zh.md)

Session persistence is a capability seam. The abstract `SessionPersistence` service (`ctx.sessionPersistence`) is its Service Definition. It requires a persistence backend to store, reload, and list sessions durably without defining the storage implementation. The seam follows the `dsh-shell` roles ([capability seams](../../../.agents/notes/implemented/architecture/2026-06-13-capability-seams.md)): this package owns the Service Definition, a sibling package owns the Service Provider, and Consumers inject the service.

The persisted unit IS the existing `SessionEvent` (event-sourced model — the log is the single source of truth), so there is no parallel "persisted message" type. Metadata that is NOT replayable conversation state (format version, cwd, lineage, seed boundary, origin, delegation depth, and the transient browser-draft marker) travels separately as `SessionHeader`, owned by `dsh-session` and re-exported here.

## Summary

This package lets applications persist and resume session event logs through a backend-independent API. Readers can create, open, inspect, list, append to, read, flush, and close stored sessions while preserving contiguous append-only history. A completed flush is the durability barrier; readers never receive torn tails or invalid records, and only one writer per session is allowed within a backend instance. Choose [JSONL](../session-persistence-jsonl/README.md) for local files, [SQLite](../session-persistence-sqlite/README.md) for indexed storage, or [Gateway](../session-persistence-gateway/README.md) for managed project sessions.

## Table of Contents

- [Service API (`ctx.sessionPersistence`)](#service-api-ctxsessionpersistence)
- [Invariants every backend must honor](#invariants-every-backend-must-honor)
- [The write coordinator](#the-write-coordinator)
- [Metadata and location types](#metadata-and-location-types)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="service-api-ctxsessionpersistence"></a>
## Service API (`ctx.sessionPersistence`)

When `create` receives `parentSource`, it flushes a live parent and verifies the declared stored prefix against the supplied child `seed` before reserving the child writer. An inherited suffix of synthetic recovery events stays outside that comparison. A mismatch fails with `SESSION_FORK_PREFIX_NOT_PERSISTED`. The caller writes the child batch after setup. Provider withdrawal invalidates existing readers and writers, while repeated close remains safe.

`create`/`open` return the per-session {@link SessionHandle} — the canonical channel with `read`/`write` access, offset/length reads, append, per-handle `flush`, and idempotent `close`/`AsyncDisposable`. A write handle claims single-writer ownership; a second writer rejects with `SESSION_ALREADY_OWNED`, and a read handle rejects `append`/`flush` with `SESSION_READ_ONLY`. `create` is lazy: the session is observable through `stat`/`list`/`open` in this process immediately, but no durable artifact exists until the first `append` or `flush`; closing a still-pending write handle erases the reservation. `createHandle`/`openHandleAsync`/`openHandle` remain as the legacy ownership seam while providers and Consumers migrate.

| Method | Contract |
|---|---|
| `create(header, options?): Promise<SessionHandle>` | Create a new stored session lazily and return its `write` handle. `options.inheritedEventCount` is required for a seeded header and forbidden otherwise. Rejects `SESSION_ALREADY_EXISTS` for a duplicate id, including a concurrent create racing the check. |
| `open(id, access, options?): Promise<SessionHandle>` | Open an existing session. `read` never takes ownership and works while another writer is active; `write` atomically claims ownership. Absent ids reject `SESSION_PERSISTENCE_NOT_FOUND`; taken write ownership rejects `SESSION_ALREADY_OWNED`. |
| `flush(): Promise<void>` | Durability barrier over every active write handle owned by this instance: pending creates materialize. A concurrently-closing handle counts as flushed; failures aggregate into one `AggregateError`. |
| `stat(id, options?): Promise<SessionPersistenceSnapshot \| undefined>` | Observe one Session without taking ownership. A detached pending create is visible locally. A durable entry has the same header, revision, and optional content facts as a listing. |
| `list(options?): Promise<readonly SessionPersistenceSnapshot[]>` | Every stored session visible to this process including unmaterialized pending creates, in no promised order. |
| `locate(meta): SessionLocation \| undefined` | Resolve an absolute per-session artifact target without I/O or materialization. Backends without an independent local artifact return `undefined`. |
| `supportsRawArtifacts: boolean` | State explicitly whether this backend exposes one verbatim artifact per session. Consumers check this capability before calling `readRaw`; `false` is not session absence. |
| `readRaw(id, signal?): Promise<SessionRawArtifact \| undefined>` | Read a supported backend's own artifact text verbatim, decoded from its physical encoding but never reconstructed from events. `undefined` means only that the requested artifact is absent; an unsupported backend rejects. |
| `createStored(meta, inheritedEventCount?): Promise<void>` | Register session metadata. Storage may defer the physical write until the first append. |
| `remove(id, signal?): Promise<void>` | Remove the selected session on providers that support deletion. JSONL removes the local artifact. Gateway accepts authorized project tree removals. Other providers inherit an explicit rejection unless they implement removal. |
| `createHandle(meta, inheritedEventCount?): Promise<SessionHandle>` / `openHandleAsync(id, mode): Promise<SessionHandle>` | Acquire explicit read/write ownership for one Session. A second local or provider-locked writer rejects with `SESSION_ALREADY_OWNED` or a provider lock error; a read handle rejects append with `SESSION_READ_ONLY`. Seeded creation passes its exact inherited prefix length. |
| `append(id, events): Promise<void>` | Durably persist a batch. Append-only; first event `seq` == stored next-seq after any repair; rejects non-JSON-serializable data naming the offending type. |
| `prepare(id, signal?): Promise<SessionPreparation>` | Reserve the exact unpublished Session used by resume. A coordinator reuses an earlier inspection when available, commits pending recovery, and releases an unpublished reservation back to its bounded cache on disposal. |
| `load(id): Promise<{ meta; events }>` | Return an immutable balanced logical log after converting supported older records from the same format version and committing cold recovery. A live load first flushes its snapshot and rejects while its turn is open; a cold load preserves an interrupted final turn and durably closes it with synthetic `tool/result`/`step/end?`/`turn/end {interrupted}` events. Only a torn tail fragment is dropped; committed corruption and malformed records reject as `SessionPersistenceCorruptionError`, while an unsupported format `version` or an event type unknown to this build (without the envelope's `ignorable` marker) refuses as `SessionFormatUnsupportedError`, naming the refusal direction and the raw log path when the backend keeps one artifact per session. |
| `inspect(id, signal?): Promise<{ meta; events }>` | Return an upgraded, validated, deeply frozen logical view without committing recovery or publishing a Session. A cold view receives in-memory synthetic recovery closers while its physical torn tail remains untouched; an already-live view is its current immutable snapshot and may contain an open turn. Coordinator-backed implementations retain the exact cold unpublished Session in a bounded LRU for later `prepare`, but discard and reload it when the stored revision changes. Same-id inspections share an in-flight read. |
| `readFrom(id, fromSeq, signal?): Promise<{ meta; events }>` | Return valid stored events with `seq >= fromSeq` without preparation caching, truncation, closers, or coordinator state. A `fromSeq` at or past the stored end returns an empty event list; a negative or non-safe-integer `fromSeq` rejects. Seek-capable backends (SQLite) read only the suffix unless converting a supported older record requires earlier records; sequential backends (JSONL) parse the whole artifact and skip forward. Unknown-type refusal follows that access pattern: a seek read checks only the returned suffix, while the sequential fallback also refuses on an unknown required event below the window. Intended for checkpoint consumers that apply only events after a stored sequence number. |
| `readHeader(id, signal?): Promise<SessionHeader \| undefined>` | Read one session header without materializing event rows. First-party indexed providers answer by session id; the default filters `listSnapshots()` for third-party compatibility. |
| `readRevision(id, signal?): Promise<SessionPersistenceRevision \| undefined>` | Named lightweight revision lookup for callers that only need freshness. First-party providers use their per-id index; the default delegates to `revision()`. |
| `readAccessRevision?(id, signal?): Promise<SessionPersistenceRevision \| undefined>` | Verify current permission to reuse an already read body at the returned revision. Providers that check only catalog visibility omit this method. An absent or out-of-scope Session returns `undefined`. |
| `readCommittedEvent(id, seq, signal?): Promise<SessionEvent \| undefined>` | Validate the stored Session and return one exact event from its committed prefix. An absent sequence returns `undefined`. This read has no page cursor and may observe an earlier intact prefix while appends continue. |
| `readPage(id, request, signal?): Promise<SessionPersistencePage>` | Read one bounded ascending event range with `maxBytes` (512 KiB), `maxEvents` (2,000), and `maxGroups` (50) limits. Group accounting keeps assistant stream chunks from one turn/step together and keeps each tool call lifecycle independent, so token chunks do not consume one group each. A revision-bound cursor continues in the same direction and becomes invalid after an append or repair, reported as `dependency` like a revision that moves inside one page read; a cursor for another session or direction is a `protocol` fault. Providers classify `too-large`, `aborted`, `timeout`, `dependency`, and `protocol` failures; providers without a seek implementation retain the complete-read compatibility fallback. |
| `readHistoryIndex(id, maxItems?, signal?): Promise<SessionHistoryIndex \| undefined>` | Read bounded turn ranges and short prompt/response previews without materializing event payloads. First-party indexed providers return at most 2,000 markers and bind the result to the source revision; `undefined` means the backend does not provide this optional acceleration, so callers keep ordinary paging. |
| `listHeaders(signal?): Promise<SessionHeader[]>` | Lightweight listing from metadata, no full-log parse. The optional signal cancels backend listing work. Pending local creates can appear in `list()` before materialization. |
| `revision(id, signal?): Promise<SessionPersistenceRevision \| undefined>` | Read one materialized log's opaque source-qualified revision without loading its events. First-party providers use their per-id storage lookup; `undefined` means the id is absent. The default implementation filters `listSnapshots` so a third-party provider remains compatible but may scan its catalog. |
| `listSnapshots(signal?): Promise<SessionPersistenceSnapshot[]>` | Catalog metadata plus an opaque branded per-log revision. Each provider supplies its available content facts. A revision stays equal while that log and its backing store are unchanged, changes after append or mutating load repair, and cannot collide solely because two stores use the same local counter. The optional signal requests cancellation of backend discovery work; first-party backends settle any started listing work before rejecting so an awaited call is quiescent. |
| `openSnapshotListing()` | Reuse one cancellable listing function for a consumer. Every read includes independent storage changes. Dropping the function releases its observer state. |
| `readListedPrefix(snapshot, maxBytes, signal?)` | A provider may reuse the exact file observation carried by its listing for one bounded, validated committed-prefix read. `undefined` leaves the ordinary read path available. |
| `reserveDraft(request): Promise<SessionDraftReservation \| undefined>` | Optionally reserve a browser draft before Agent creation. Gateway providers return one scope-qualified canonical Session id and an expiring lease; local providers return `undefined`. The request contains only ids, cwd, visibility, and preset metadata. |
| `reservedProjectDraft(id, signal?)` | Read the current user's reservation for an unmaterialized project draft. An authorized Host can adopt the reservation after restoring the Session. |
| `saveDraftModelSelection(id, selection): Promise<void>` | Commit an unmaterialized project draft's model choice in its tracked reservation before acknowledging selection. Providers without a project reservation return immediately. |
| `heartbeatDraft(request): Promise<void>` / `releaseDraft(request): Promise<void>` | Renew or release a provider-owned draft lease. Both operations are idempotent and never persist prompt text or credentials. |

A backend may include the exact revision of the snapshot supplying a handle read alongside its event slice. A projection can pass `trackAppend: true` to request append evidence. If a later read returns its previous revision in `appendedToRevision`, the entire earlier event sequence is verified as a prefix. Providers may omit this evidence.

<a id="invariants-every-backend-must-honor"></a>
## Invariants every backend must honor

- **Append-only; a crashed turn is closed, not truncated.** Flushed events are never rewritten. A crash can leave an unclosed final turn whose events are real and possibly large; `load` preserves them and durably appends synthetic closers (a risk-classified error `tool/result` per unanswered assistant call, then `step/end?`+`turn/end {interrupted}`) to balance the log and keep the rehydrated history a valid provider transcript. Only a never-fully-written torn tail fragment is discarded.
- **Contiguous seq.** `load` rejects a `seq` gap/parse error in the MIDDLE of the log; `append`'s first `seq` must equal the stored next-seq.
- **JSON-serializable data.** `append` validates and detaches each direct or replay batch in one lossless JSON pass. The live write queue borrows the Session's deeply frozen committed events. It counts their exact UTF-8 JSON bytes before accepting them.
- **Durability.** `append` returns only once the batch is durable.

<a id="the-write-coordinator"></a>
## The write coordinator

An unconfirmed batch retries with the same events in the same order. Events accepted after that batch wait behind it. SQLite and Gateway keep event and flush routing available until injected consumers finish cleanup, then drain accepted writes and close the backend.

A cold read can retain a migrated preparation under an exact successor revision returned by the commit. Live adoption of a historical prefix verifies the normalized seed and waits for that exact migration receipt before appending new events. A page without a cursor can use that successor if the read migrated the starting revision and the successor is still current. A continuation always requires the cursor’s exact revision.

`PersistenceCoordinator` owns per-id state and serialization, one bounded write controller per live session, lazy materialization, crash-tail repair, session adoption, and quiescent disposal. A browser draft buffers policy and boundary events in memory. The first non-empty message, receipt-bearing inbox insertion, or command, goal, or plan state atomically materializes the complete buffered prefix. Only visible content promotes the stored draft state. Disposing an unmaterialized draft drops its buffer. SQLite and Gateway use the coordinator with their own `PersistenceBackend` hooks. JSONL manages its own handles, write leases, and file generations. See the [coordinator Agent Note](../../../.agents/notes/implemented/architecture/2026-06-18-shared-persistence-write-coordinator.md), [flush-controller simplification](../../../.agents/notes/implemented/simplification/2026-07-23-collapse-persistence-flush-state.md), and [bounded batching decision](../../../.agents/notes/implemented/architecture/2026-08-08-bounded-session-persistence-write-batching.md).

Each `session/event` copies its event into the session controller. The first pending event starts a fixed batching window; later events join without resetting its deadline. The configured `writeBatchMaxDelayMs` bounds this intentional wait, not event-loop, initialization, serialized-operation, or backend latency. Events admitted during a write form a new bounded batch; `maxPendingEvents` and `maxPendingBytes` reject a producer before that controller can retain an unbounded queue. The default limits are 100,000 events and 64 MiB of UTF-8 JSON per live session. Refused live-event admission leaves a permanent failure on that controller: retained events can drain, but every subsequent flush and teardown reports the gap. Session observer containment cannot turn this failure into a successful durability barrier, and draining the queue does not restore the affected lifecycle. `session/flush` cancels the wait and is a shared quiescence barrier that drains events admitted while it runs. A background failure is logged once, retains the ordered batch, and pauses automatic retry; a new event starts a fresh window, while explicit flush or backend teardown retries immediately and surfaces a repeated failure.

Crash repair is cold-only. For a live id, `load(id)` snapshots the authoritative in-memory log, waits for that snapshot to become durable, and returns it only when balanced; an open live turn rejects instead of receiving synthetic interruption closers. For a cold id, inspection reads, validates, freezes, and constructs one unpublished Session; repeated inspection reuses that object graph only while its source revision remains current. `prepare(id)` performs the same check before repair, reserves the exact Session, commits any pending torn-tail/interrupted-turn repair, and returns it for publication. HMR adoption reads through `loadStored`, applies the coordinator's cwd check, and never closes the active turn.

Providers migrate supported older data one version at a time to `SESSION_FORMAT_VERSION` (currently 7) using the [Session format catalog](../session-format/README.md). A missing migration step stops the read. Only the versioned migration interprets historical preset names. A current header and its selection events keep the stored preset id. Pre-identity messages receive the deterministic id `legacy-message:<session-id>:<event-seq>`; a tool-result content replacement inherits its target's imported id. A pre-react-loop `turn/start` loses its obsolete trigger, a removed `steering/message` becomes the same identified `user/message`, and an older `turn/end` maps its terminal reason without inventing a caller that the old record did not name. The coordinator uses the converted view for `load`, `inspect`, `readFrom`, ownerless-state claims, and HMR prefix adoption. Storage remains append-only: source generations are preserved and later writes target the current generation.

When a live session emits `session/disposed`, the coordinator waits for its controller, serializes a final drain, then releases state owned by that exact `Session` object. Failed retirement leaves the controller in the live-session map, so backend teardown can retry it. Backend teardown stops event admission first, flushes every remaining controller, awaits per-id operations, and only then closes the storage handle.

The side-effect-free `locate`, lightweight `revision`/`listSnapshots`, and backend `readStoredRevision` queries remain storage-owned because they describe topology and revision identity rather than write orchestration. `revision(id, signal?)` delegates to the first-party per-id hook, while `listSnapshots(signal?)` passes the caller's exact signal into backend discovery so observers can cancel that work without detaching it.

The `PersistenceBackend<TornMarker>` hooks (the only contract between the coordinator and storage):

| Hook | Role |
|---|---|
| `name` | Backend label for the dispose-failure `AggregateError`. |
| `loadStored(id, signal?)` | Read a stored prefix by id across every storage scope. Used by resume/load, non-mutating inspect, live adoption, and the create-collision probe. The optional signal belongs to observation-only reads. Returned metadata identifies `id`; `revision` identifies exactly the returned header and events; an opaque `tornMarker` is present iff a torn tail must be truncated. |
| `readStoredRevision(id, signal?)` | Read the current source-qualified revision for one id without loading its event log. It uses the same revision representation as `loadStored` and returns `undefined` when the id is absent. |
| `loadStoredFrom?(id, fromSeq, signal?)` | Optional seek-capable suffix read behind the service's `readFrom`: the header plus stored events with `seq >= fromSeq`, non-mutating, no torn marker. SQLite implements it (`WHERE seq >= ?`); a backend that omits it gets the coordinator's fallback — `loadStored` plus a forward skip. |
| `appendBatch(meta, events, isMaterialized)` | Durably append a contiguous batch, lazily materializing ATOMICALLY when not yet materialized. |
| `commitRepair(meta, tornMarker, closers)` | Make a crash repair durable: truncate the torn tail (iff `tornMarker !== undefined` — a marker may be falsy, e.g. seq/offset `0`) and append `closers`. NOT required to be atomic. Used by load (truncate + closers) and live-adoption (truncate only). |
| `listStored(signal?)` | List all stored headers and honor cancellation. |
| `close?()` | Optional lifecycle teardown (e.g. close a db handle), awaited after the dispose drain. |

The coordinator asserts the stored id and compares stored/live cwd before repair or live adoption. Its `inspect()` path takes ownership of fresh backend values, validates and freezes them once, and retains at most the configured number of unpublished Sessions without calling `commitRepair`. A retained source is reused or repaired only when its revision still equals `readStoredRevision`; otherwise the coordinator reloads it. This freshness check does not add cross-process writer exclusion. Revision retries converge when the durable log remains unchanged for one read/check round trip; continuous external writers can delay `load`, `inspect`, or `prepare`. The `tornMarker` is fully OPAQUE: the coordinator only tests `!== undefined` and round-trips it to `commitRepair`, never inspecting its value (the JSONL backend uses the byte offset to truncate to, the SQLite backend the seq to delete from). A third-party backend MAY implement the abstract service directly without the coordinator, but it must provide the same non-mutating inspection and trustworthy lightweight snapshot revisions. See [the write-coordinator Agent Note](../../../.agents/notes/implemented/architecture/2026-06-18-shared-persistence-write-coordinator.md).

A provider can confirm a conditional publication through the coordinator attached to the live Session. Confirmation flushes the previous prefix and commits the candidate through the same serialized writer. The subsequent Session notification does not enqueue that event a second time.

<a id="metadata-and-location-types"></a>
## Metadata and location types

Re-exported from `dsh-session`: `SessionHeader` (immutable session metadata: `version`, `id`, `createdAt`, `cwd?`, `parentSession?`, `seedLength?`, `origin?`, `delegationDepth?`, `draft?`). `SessionPersistenceSnapshot.content`, when supplied by an authoritative backend, carries `blank`, `visibleContentSeq`, and `lastPromptAt` for cold list projections. `SessionLocation` is `{ readonly kind: string; readonly path: string }`; its path is an absolute backend target, not proof that the artifact exists or contains an unflushed turn.


<a id="model-experience"></a>
## Model Experience

### Resumed conversation history

#### What the model sees

The seam adds no prompt or schema. Resume restores stored surface events as message history; stored request headers reconstruct earlier calls, while the new loop composes the current system prompt, tools, and session prefix for its next request. Crash repair marks an assistant request without a durable call as `TOOL_NOT_STARTED`; a durable call without a result becomes `TOOL_OUTCOME_UNKNOWN`, whose text lets the model retry read-only or idempotent work but directs it to verify side effects or ask the user instead of retrying blindly.

#### Token effect

Zero tokens during ordinary persistence. Resume restores retained history cost and pays the current request envelope normally; each repaired call adds the quoted retained error text.

#### KV Cache effect

Persistence does not mutate live request prefixes. A resumed loop can reuse provider cache only when its reconstructed history, current envelope, and model route match; crash-repair results append without rewriting earlier history.

## Known Limitations and Deferred Work

- **Retention** depends on the provider and deployment. The service exposes no automatic pruning policy.
- **`list()`** returns snapshots of all visible sessions without pagination.
- **Repair-time synthetic closers are the only crash story** — a backend must synthesize `tool/result`/`step/end`/`turn/end` closers on load; there is no partial-turn resume that continues an interrupted turn instead of closing it.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
