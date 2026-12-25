---
description: "Session-projection seam: the merge-extensible projection type table, the provider contract, and the ctx.sessionProjections registry serving whole current values of log-derived per-session state"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-projection

English | [中文](README.zh.md)

Session-projection Service Definition and drive registry. It owns `ctx.sessionProjections`, the registry that drives every registered projection unit over committed session events and serves finished whole values to carriers, currently the api-proxy history tail page and `session/projection` push frame. A domain registers pure mathematics; the framework owns the drive. The [session-projection RFC](../../../.agents/notes/proposed/architecture/2026-07-27-session-projection-and-command-log.md) records the design rationale.

## Summary

Use `dsh-session-projection` when clients need current per-session state—such as todos, goals, or conversation statistics—without replaying the raw event log. Domains define synchronous projections from committed session events, and clients receive complete, schema-validated JSON values through snapshots and change notifications. Snapshots identify the last event reflected by every returned value, so carriers can pair state with the matching history cut. Projection state can be checkpointed for faster cold reads, while host-only projections remain private to the host.

## Table of Contents

- [Service: `SessionProjectionRegistry` (ctx key: `sessionProjections`)](#service-sessionprojectionregistry-ctx-key-sessionprojections)
- [Contract](#contract)
- [Role](#role)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="service-sessionprojectionregistry-ctx-key-sessionprojections"></a>
## Service: `SessionProjectionRegistry` (ctx key: `sessionProjections`)

### Public API

- `ctx.sessionProjections.register(definition)` registers a unit on the calling fiber. Matching keys share one state version until the last owner withdraws. A conflicting version fails at registration.
- `ctx.sessionProjections.onChanged(listener)` delivers the first observed value of each client-visible unit, then changes to its raw view reference. Reads never consume pending notifications.
- `ctx.sessionProjections.onEventChanged(listener)` groups those changes in registration order after per-key listeners. An atomic append batch produces at most one frame at the final sequence number.
- `ctx.sessionProjections.onRegistrationChanged(listener)` fires with `(key, caller)` when a client-visible unit enters or leaves the active registration set (`0 -> 1` or `1 -> 0` references).

All three listeners return their Cordis disposers and can be yielded by a composite effect to order their withdrawal after dependent cleanup.
- `ctx.sessionProjections.revision` — Monotone registration-set revision for read-model caches; it changes when a projection key is added or removed, not for ordinary value updates.
- `ctx.sessionProjections.stateOf(session, key)` Read one registered unit's current host state without computing unrelated views. The returned value is a live read-only reference; callers must not mutate it.
- `ctx.sessionProjections.getProjections(subject, keys?)` accepts a Session or a read-only log. `snapshot(session)` reads all registered keys. A failed fold keeps its last accepted value and sequence in `meta[key]`. Only failures on keys in `values` populate `error`. Direct `stateOf` reads rethrow the failure.

### Key Types

- `SessionProjectionMap` — the merge-extensible client-view table shared by wire blocks and client hooks. Values are wire-JSON whole values; rendering belongs to the slot system, never this layer.
- `SessionProjectionStateMap` — the merge-extensible host fold-state table. Every client-visible key appears in both tables; host-only keys appear only here.
- `ProjectionDefinition<K, S>` — `{ key, stateSchema, init(header, inheritedEventCount), apply(state, event), wire?, stateVersion }`: a synchronous state-driven computation unit. `init` receives the immutable header and the Session's exact fork-inherited cut (a `SessionLogOffset`) and must not infer that cut from `firstLiveSeq` or `session/end-seed`. `wire` supplies `viewSchema` and `view`; omitting it makes the unit host-only.

<a id="contract"></a>
## Contract

- **State and publication.** The Session data owner folds committed events. Each view compares with its last published value independently of host reads. A failing unit stops at its accepted prefix and warns once. Other units continue normally.
- **Stable references.** Return the same state reference for unrelated events. After first publication the registry skips view work while that reference stays unchanged.
- **Whole-value event rule (load-bearing).** A state-carrying log event MUST carry the complete post-change state, never a bare delta — it keeps every transition trivially cheap and every served value self-describing (last-wins for consumers).
- **Synchronous unit discipline.** `init`/`apply`/`wire.view` MUST be synchronous; carriers read `snapshot()` in the same tick as their page slice, which is what makes `asOfSeq` one consistent cut. An accidentally async view returns a Promise, which fails `wire.viewSchema.parse`.
- **State is validated plain JSON, `stateVersion` is its invalidation anchor.** The persisted projection cache stores `(sessionId, key, ver, seq, val)` rows and validates `val` with `stateSchema` before use; bump `stateVersion` whenever the state fields or fold semantics change. Every unit's state is checkpointed — client-visible and host-only alike — through `checkpoint(session)`, and the sibling [session-projection-cache](../session-projection-cache/README.md) persists those checkpoints so cold reads skip full log loads. Checkpoint watermarks use `SessionSeqCursor` (`-1` for an empty log), while replay starts use `SessionLogOffset`; `restoreFloor(checkpoint)` and `restore(checkpoint, events, baseSeq, header, inheritedEventCount)` implement the read recipe without conflating an existing event with a log gap, and hand the exact cut to every unit's `init`. A prepared restore builds the views together. If any view throws or fails validation, none of the new state enters the prepared Session.
- **No wire vocabulary here.** The registry exposes only the change feed and the snapshot read face; carriers (api-proxy) mint their own frames (`session/projection`) and blocks from them.
- **Optional capability.** Domain plugins register under `ctx.inject(['sessionProjections'], …)` so headless assemblies without the registry stay unaffected; carriers use `ctx.get('sessionProjections')` and omit their block/frames entirely when the registry is absent.

<a id="role"></a>
## Role

This package owns the Service Definition and drive roles of the capability seam: domain host plugins (e.g. `dsh-tool-todo`) contribute units, carriers (`dsh-host-apiproxy`) consume the snapshot and change feed, and neither knows the other.

<a id="model-experience"></a>
## Model Experience

None, as the projection registry serves client-facing read models of already-logged session state and registers nothing model-facing.

#### KV Cache effect

None; projections never assemble or send provider requests.

## Known Limitations and Deferred Work

- **Every tail page carries every client-visible key** — there is no per-key opt-out or lazy-key request shape yet; acceptable while values are UI-scale whole states (a todo list, a goal snapshot), revisit if a domain's value grows large.
- **The unit table is process-wide, so key presence is not a per-session capability signal** — a key registered by ANY agent preset appears in every session's snapshot, including sessions whose own composition mounts nothing that produces it. A client must read the VALUE (`plan.active`, an empty todo list) rather than treat an absent key as absence of the feature; a unit whose empty value is indistinguishable from a real one belongs on the host plane instead, which is why `dsh-token-meter` sits there.
- **Eager drive touches every unit per event** — cheap by construction (whole-value rule, same-reference gate), but a hot path would justify per-unit event-type prefilters, addable without contract change.
- **Registry cells live in memory only** — a restart rebuilds by folding the log on first touch; compositions that mount `dsh-session-projection-cache` seed that fold from persisted rows instead.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
