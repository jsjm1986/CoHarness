---
description: "Gateway PostgreSQL session persistence provider for DeepSeek Harness"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-persistence-gateway

English | [中文](README.zh.md)

Gateway PostgreSQL `SessionPersistence` provider for shared project runtimes. The provider keeps the standard `PersistenceCoordinator` lifecycle and moves stored headers/events, revisions, idempotent append batches, and crash-repair commits through the authenticated internal Gateway API.

## Summary

Use `dsh-session-persistence-gateway` as the Gateway PostgreSQL `SessionPersistence` provider for shared project runtimes: stored headers and events, revisions, idempotent append batches, and crash-repair commits move through the authenticated internal Gateway API under the standard `PersistenceCoordinator` lifecycle.

## Table of Contents

- [Persistence contract](#persistence-contract)
- [Configuration](#configuration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="persistence-contract"></a>
## Persistence contract

- Project runtime composition disables `session-persistence-jsonl` and mounts this provider. Personal runtimes retain their ordinary persistence provider.
- New root creation captures the request principal and the `project` or `private` visibility supplied by `dsh-collaboration`. Concurrent callers share the authorization request. A failed preparation can retry with those same inputs, subject to Gateway validation. The first materializing append sends the authorization with the Session header. Descendants are registered against the stored root by the Gateway repository.
- Append and repair batch ids are deterministic hashes of operation kind, session id, and payload. Gateway/PostgreSQL deduplication makes a retry idempotent without suppressing a different batch.
- Every response is validated before it enters the Session store. The provider supports full load, non-mutating inspect, revision checks, tail reads, snapshots, batched append, flush, and recovery through the shared coordinator.
- A cold handle can reuse the deeply frozen events validated at open for its first read from offset zero. `readAccessRevision(id, signal?)` uses the same authenticated `/internal/runtime/session/revision` request as the handle to recheck body access and the stored revision. A changed revision triggers a fresh body read, including any committed repair. Temporary recovery events stay outside the committed prefix.
- `locate()` returns `undefined` and `supportsRawArtifacts` is false because PostgreSQL owns no independent local transcript file.
- Browser-created roots reserve a scope-qualified draft id before Agent creation. PostgreSQL returns one canonical Session id for retries, expires an unused reservation after one hour, and stores no prompt text or credentials. The reservation is released after the first materializing append or a successful draft disposal. Recovery reads from the project Runtime's assigned content store and qualifies the current creator, project write access, Runtime lease and placement before returning metadata.
- A successful model selection saves only the provider, model, and optional reasoning effort on the same live reservation. The first materializing append records the restored selection in the Session log.
- `revision(id, signal?)` reads the revision from the same scoped PostgreSQL row as `stat(id)`. An absent or out-of-scope row yields `undefined`. `listSnapshots()` carries PostgreSQL-maintained `blank`, `visibleContentSeq`, and `lastPromptAt` facts. Draft-only rows stay out of ordinary session lists; command-only rows remain recoverable for maintenance.
- `stat(id)` resolves a local pending create or reads one row in the authenticated Runtime’s catalog scope. The Gateway returns its header, revision, and available content facts together. When a previous Gateway returns its original header-and-revision response, the provider reads the complete entry from that Gateway’s catalog. Absence, cancellation, malformed responses, and access errors retain their ordinary outcomes.
- `readHeader(id, signal?)` and `readRevision(id, signal?)` use indexed metadata endpoints. `readPage(id, request, signal?)` uses the PostgreSQL `(session_id, seq)` keyset query, returns at most 512 KiB/2,000 events/50 groups per page, and binds its continuation cursor to the source revision. `readHistoryIndex(id, maxItems?, signal?)` reads turn boundaries and bounded search previews without selecting event payloads. The provider preserves typed page failures and never sends a full detached history through the Gateway page route.
- `readCommittedEvent(id, seq, signal?)` supplies the exact committed event for receipt verification. The Gateway reads its header and event in a single indexed query scoped to the owning Runtime. The response carries the complete event under the internal response limit.
- Historical body reads issue an optional `POST /internal/runtime/session/migrate` with the source revision and an idempotent migration id. A successful publication returns the committed revision. A 404 retains the normalized in-memory fallback, including for page continuations. Current indexed pages refuse unsupported formats and unknown required records.

Draft release after a committed append is best-effort. If cleanup fails, Gateway expires the reservation on its ordinary schedule. Provider unload cancels pending creation requests, waits for them to settle, and removes the local registrations.

For a registered project question, the active root writer flushes earlier events and submits one conditional event with its immutable batch ID. Recovering a lost acknowledgement uses the identical serialized batch. A rejected answer version leaves the local message history untouched.

<a id="configuration"></a>
## Configuration

- `preparedSessionCacheSize` — positive number of cold preparations retained by the coordinator; default `5`.
- `writeBatchMaxDelayMs` — positive fixed batching window; default `200`, bounded by the shared maximum timer delay.
- `maxPendingEvents` — maximum events retained by one live session's write controller; default `100,000`.
- `maxPendingBytes` — maximum UTF-8 JSON bytes retained by one live session's write controller; default `48 MiB`, leaving envelope headroom below the Gateway's 64 MiB request ceiling.
- `requestTimeoutMs` — positive deadline for one internal Gateway request; default `30000`.

<a id="model-experience"></a>
## Model Experience

### Resumed shared conversation history

#### What the model sees

The provider contributes no live prompt text. A loaded project conversation reconstructs the same durable `SessionEvent` history and crash-repair results as other persistence providers, including participant attribution already stored in the log.

#### Token effect

Zero live-request tokens beyond the retained history and any shared persistence recovery results.

#### KV Cache effect

The provider does not rewrite valid history. Resume can reuse provider cache when the reconstructed prefix, current envelope, and route match; newly committed events append to the suffix.

## Known Limitations and Deferred Work

- **Gateway dependency** — cold reads, writes, flushes, and recovery require the loopback Gateway and PostgreSQL; there is no local fallback.
- **No raw artifact path** — callers cannot open or export a per-session file through `locate()`.
- **Bounded request lifetime** — an internal call exceeding `requestTimeoutMs` fails; the coordinator retains its ordinary retry/recovery responsibility rather than treating a timed-out write as absent.


<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
