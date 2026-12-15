---
description: "Host-plane durable per-scope memory service: scoped facts that survive sessions, with serialized writes, project authorization, and bounded search"
kind: "package-reference"
---

# @deepseek-ai/dsh-memory

English | [中文](README.zh.md)

The host-plane durable memory service `ctx.memory`: scope resolution, validation, serialized read-check-write mutation, project-write authorization, and bounded relevance search over scoped facts that survive sessions.

## Summary

`dsh-memory` stores small durable facts — the memory entries later conversations still see. Each entry belongs to exactly one scope; the composition's `space` config decides which scope families exist. The service is a Cordis `Service` default-exported as `memory` with `inject = ['storageDomain']`; it owns the `memory` storage domain (one JSON document per entry), validates every field before mutation, serializes all writes on one promise chain, authorizes project writes through the execution-authority capability, and ranks bounded search results. The agent-plane consumers — `dsh-memory-context` (catalog publication) and `dsh-tool-memory` (model tools) — own every model-facing frame.

## Table of Contents

- [Configuration](#configuration)
- [Scopes and spaces](#scopes-and-spaces)
- [Write rules](#write-rules)
- [Member Remote surface](#member-remote)
- [Storage](#storage)
- [Search](#search)
- [Events](#events)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

<a id="configuration"></a>
## Configuration

| Field | Type | Default | Bounds |
|---|---|---|---|
| `space` | `'personal' \| 'project'` | `'personal'` | — |
| `entryMaxBytes` | integer | `8192` | 256–65536 (UTF-8 bytes of `content`) |
| `summaryMaxChars` | integer | `150` | 20–500 (Unicode code points) |
| `maxEntriesPerScope` | integer | `200` | 1–10000 |
| `searchMaxResults` | integer | `10` | 1–50 |
| `extraction` | boolean | `false` | `memory` settings `extraction` — turn-end extraction pass |
| `consolidation` | boolean | `false` | `memory` settings `consolidation` — scheduled consolidation pass |
| `recall` | boolean | `false` | `memory` settings `recall` — per-question recall injection |

Resolved values are exposed read-only as `service.space` and `service.limits`. The Gateway project runtime patch selects `space: project`. The three switch fields seed the `memory` settings section the service installs (`settingsNamespace('memory')`, project ownership): a settings provider overrides them live, and `service.switches()` returns the resolved value at each decision point so consumers never memoize.

<a id="scopes-and-spaces"></a>
## Scopes and spaces

`scopesFor(agent)` returns the scopes a session may address, synchronously:

- `personal` space → `{ kind: 'personal' }` plus `{ kind: 'workspace', directory, sshTarget? }` when the session header carries `cwd` (`SessionHeader.cwd` / `sshTarget`); the SSH target id keys the workspace so a remote directory never aliases the same host path.
- `project` space → `{ kind: 'project' }` only.

`list(scope)` returns catalog rows (entries without bodies) ordered by kind (`guidance`, `profile`, `background`, `resource`), then `updated.at` descending, then key ascending. `read(scope, key)` returns one full entry or `undefined`. `entries(scope)` returns full entries in the same catalog order — the consolidation pass's digest and review input.

`getCursor(key)` / `writeCursor(key, cursor)` read and commit durable curation cursors from the domain's `cursors` table — `extraction-{sessionId}` (`lastSeq`) and `consolidation-{scopeId}` (`lastRunAt`, `lastDigest`, `changedSince`) via the exported `memoryExtractionCursorKey` / `memoryConsolidationCursorKey` helpers. Cursor writes serialize on the same chain as entry writes. Both cursor write methods accept an optional operation signal and a `beforeCommit` authorization callback. The callback authorizes after queue and storage waits and returns a synchronous check invoked immediately before persistence; rejection leaves the cursor unchanged. It must not enqueue memory writes or cursors on the same chain. Cancellation is checked before and after the callback. Each admitted save/delete persists its `changedSince` marker before the entry mutation: a failed cursor write leaves the entry unchanged, while a later entry failure can conservatively overcount changes. Consolidation compares the content digest before requesting a review.

`writeCursorIfUnchanged(key, expected, cursor)` compares and commits one cursor in the entry-write queue. It returns `false` without changing storage when the current record differs from `expected`; an undefined expectation requires an absent record.

<a id="write-rules"></a>
## Write rules

`save(request, writer)` and `delete(request, writer)` serialize every read-check-write on one promise chain inside the service, enforced in this order before any mutation:

1. The scope must belong to the space and match the stored scope schema. Otherwise the write returns `memory_invalid` / `scope-unavailable`.
2. An agent writer may address only its own session's workspace scope (same directory and `sshTarget`) — else `memory_invalid` / `workspace-mismatch`; a session with no `cwd` gets `scope-unavailable`.
3. Field validation (save only): key `^[a-z0-9]+(?:-[a-z0-9]+)*$` at most 64 characters → `key`; trimmed non-empty single-line summary at most `summaryMaxChars` code points → `summary`; trimmed non-empty content at most `entryMaxBytes` UTF-8 bytes → `content`. Stored summary and content are the trimmed values.
4. Project scope plus agent writer authorizes through `ctx.get('executionAuthority')`: a policy denial propagates unchanged and nothing is written; the attested `primaryActorUserId` lands in the attribution record.
5. Revision semantics: save without `expectedRevision` is create-only (`memory_exists`); with it, replace-only (`memory_not_found`, `memory_stale`). Delete with `expectedRevision` requires a match (`memory_stale`); a missing key is `memory_not_found`.
6. A create at the scope cap (`maxEntriesPerScope`) refuses `memory_full`; replaces and deletes never do.
7. The write mints a fresh `randomUUID()` revision, keeps `created` on update, and stamps `updated` with `{ source, sessionId?, userId?, at }` — `source` is `writer.source ?? 'agent'` for agent writers and `member` for browser writes, and `sessionId` appears only for agent writers. The durable write resolves before the service returns, and `memory/changed` emits after the commit.

Attribution `source` is a closed union (`agent`, `extraction`, `consolidation`, `member`); `agent` is the default for the model tools, `dsh-memory-curation` writes with `extraction`/`consolidation`, and `member` records browser edits through the Remote surface below.

After the consolidation marker is durable, every mutation rechecks that its scope remains enabled. Agent writes check their operation signal before authorization and immediately before the entry mutation. Project writes obtain a fresh permission check from their original execution-authority provider after the marker; a changed execution state, replaced provider, revoked qualification, or unavailable authorization stream refuses the mutation even while the Agent is idle. Permission checks do not reserve or bill model requests. Member writes retain their captured expiry and provider lifetime. A refusal can leave a conservative change marker while preserving the entry. See the [write lifetime decision](../../../.agents/notes/implemented/bug-fix/2026-10-23-memory-member-authority.md).

<a id="member-remote"></a>
## Member Remote surface

`MemoryService` is a `TypertRemoteService`; five `@Remote` methods serve the browser Memory page. `memory/scopes` returns the scope catalog — personal plus non-empty workspace scopes in a personal runtime, the project scope alone in a project runtime — with each view's live entry count and the calling member's `writable` flag, plus the `memory` section's `enabled` flag. `memory/list` and `memory/read` serve entries member-wide; the API proxy admits the three reads through `PROJECT_TYPERT_PROCESS_WIDE_READS`. `memory/save` and `memory/delete` write with the complete captured collaboration authority through `memberWriter()` and are admitted through `PROJECT_TYPERT_REGISTRY_AUTHORIZED`: a project-scope write requires a `project` participant with `mode: 'rw'`; personal/workspace writes require a `personal` participant; a missing principal or a read-only membership rejects with the shared `collaboration-forbidden` refusal. Queued writes check principal expiry and provider lifetime before persistence and again before the entry mutation; expired or invalidated authority refuses without changing the entry. An independent application without a [collaboration requirement](../../context/collaboration/README.md#application-authorization) keeps owner semantics.

The service registers the `memory` settings namespace (`installSettingsSection`, owner `project`, `projectWrite: 'manager'`) with the `enabled` field (default `true`) and the `extraction`, `consolidation`, and `recall` switches (default `false`). Setting `enabled` to `false` removes every scope from `scopesFor` — agents see no catalog and every write refuses `scope-unavailable` — while member reads and the stored entries stay inspectable.

<a id="storage"></a>
## Storage

The `memory` domain declares `layout: 'per-record'` with `invalidRecords: 'backup-and-skip'`: one JSON document per entry under `<backend-root>/memory/entries/<recordKey>.json` and one per curation cursor under `memory/cursors/`, so a corrupt record moves aside (`<key>.json.bak.<timestamp>`) instead of bricking the domain. Record keys are `${scopeId}_${key}`: `_` is the separator because neither the scope id (`personal`, `project`, `workspace-<first 16 hex of sha256(JSON.stringify([sshTarget ?? null, directory]))>`) nor the entry-key slug can contain it, and the whole key stays inside the per-record unit's path-safe `[a-zA-Z0-9_-]+` grammar. The record schema is a strict zod mirror of `MemoryEntry`; the domain opens once at service construction (a readiness promise every access awaits) and closes on dispose. Provider disposal joins a pending open. Both provider disposal and storage shutdown stop new writes and drain admitted entry and cursor writes before releasing the domain. See the [lifecycle decision](../../../.agents/notes/implemented/bug-fix/2026-10-24-memory-domain-open-disposal.md).

The service requires `storageDomain`: the storage family is mounted only in the Web bundle today, so `dsh-memory` mounts in the `web-app` bundle after `storage-domain`; the agent-plane rows stay inert in compositions without it.

<a id="search"></a>
## Search

`search(scopes, query)` normalizes NFKC + lowercase, extracts terms (Latin/digit tokens of length ≥ 2; CJK runs ≥ 2 plus their 2-gram bigrams), then scores each entry per field (key ×3, summary ×2, content ×1): `+10×weight` when the field contains the whole normalized query and `+weight×(1+min(occurrences,5))` per contained term. Score-0 entries drop; results sort by score descending, `updated.at` descending, key ascending, capped at `searchMaxResults`. Each hit carries the catalog row plus a whitespace-collapsed excerpt of at most 160 code points around the first matching term (the exact query when it yields no terms, with the summary as fallback), with `…` at a cut edge. An empty query after trim returns `{ ok: false, code: 'memory_invalid', reason: 'query' }`.

Excerpt positions map normalized matches back to the original content through compatibility decomposition and grapheme boundaries. Compatibility characters, combining sequences and lowercase expansions retain their original text and matched context; see the [source-position decision](../../../.agents/notes/implemented/bug-fix/2026-10-28-memory-search-source-offsets.md).

<a id="events"></a>
## Events

`memory/changed(scopeId, key)` emits after a write commits; consumers re-read through the service rather than trusting the payload. Synchronous observer failures are logged and do not reject an already committed mutation.

`memory/switches-updated` asks consumers to re-read their own injected service after a memory settings commit or settings-provider attachment, replacement or removal. It carries no snapshot and may repeat during wiring. Synchronous subscribers cancel unavailable work immediately; their existing owners join asynchronous cleanup. Observer failures do not prevent delivery to later subscribers. Provider loss retains the documented composition fallback. See the [effective-source decision](../../../.agents/notes/implemented/bug-fix/2026-11-01-memory-provider-availability.md).

<a id="invariants"></a>
## Invariants

**Runtime invariant:** No companion is published. The service validates and commits each write through `storageDomain` inside one serialized chain; the durable record and the `memory/changed` emission are the same committed fact, so there is no independently observed relation to compare.

<a id="model-experience"></a>
## Model Experience

Indirectly, through `dsh-memory-context` and `dsh-tool-memory`, which own every model-facing catalog frame, tool schema, and prompt section this service backs.

#### KV Cache effect

None directly: the service constructs no model input; its consumers' catalog and guidance contributions own any cache behavior.

## Known Limitations and Deferred Work

- **Single-runtime visibility** — writes in one runtime are visible to that runtime's sessions and Remote members; cross-runtime propagation (federation) is deferred.
- **Storage family only in the Web bundle** — `dsh-memory` requires `storageDomain`, which only the `web-app` bundle mounts; personal-space CLI/headless profiles keep the agent-plane rows inert until their host composition mounts storage and this service.
- **`danger-full-access` can edit storage files** — the JSON documents sit under the Harness home in plain text; a session granted unrestricted filesystem access can read or corrupt them outside the service's write rules.


<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
