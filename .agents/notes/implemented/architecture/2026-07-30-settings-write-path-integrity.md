# Agent Note: settings write-path integrity and observer lifecycle

Status: implemented

English | [中文](2026-07-30-settings-write-path-integrity.zh.md)

> Scope: write-path data integrity in `dsh-settings-file` (operation chain, read-modify-write, cross-process writer lock, diff-shaped YAML edits) and observer lifecycle in `dsh-settings` (watch disposal, async listener containment, the JSON-shape write boundary). This note reverses one deferral recorded in the [user-settings seam note](2026-07-28-user-settings-seam.md): the cross-process lockfile now ships.

## Problem

The provider's write path could destroy state it never observed, and the Service Definition's observer lifecycle leaked past disposal. Concretely: watcher reloads and document writes ran on two independent promise chains while every write rendered the whole next document from the cached text, so an external edit still inside the debounce window was overwritten — and the follow-up reload no-oped because the post-rename content matched the cache, erasing the edit without a trace. The initial `load()` raced the watcher's own setup, leaving a startup window whose changes never fire an event. Two processes sharing a harness home rendered from independent caches, last writer winning whole namespaces. On the Service Definition side, a `watch()` disposer only removed the observer from its set — an invocation already chained onto the watcher tail still ran after disposal, and nothing drained started invocations at service dispose; the `settings/updated` manual fan-out caught only synchronous throws, so an async listener's rejection escaped as an unhandled rejection; and `structuredClone` admitted Dates, Maps, BigInts, and cycles that YAML/JSON storage silently distorts on the reload round-trip (a Date lands as a timestamp string, a BigInt as a plain number). YAML writes replaced the whole namespace node, deleting every comment inside the section a comment-preserving provider had promised to keep.

## Decision

**One operation chain, and every write is a read-modify-write.** Watcher refreshes and file transaction phases share one settled chain. Under the lock, the provider observes the raw document before the seam checks the revision and builds the candidate. Authorization runs between phases. The final phase compares the revision and rejects an outdated candidate. A file that fails parsing blocks writes, while a watcher refresh keeps the last good document and reports the error. The watcher reconciles once on readiness to cover the gap after the initial load.

**Writes hold a `wx`-created `<file>.lock` sibling.** The read-render-rename cycle uses a cross-process lock with exponential backoff and a 2 s acquisition deadline. The [writer-lock recovery decision](../bug-fix/2026-09-24-exited-holder-lock-takeover.md) defines when a contender can take over an exited owner. Readers rely on the atomic rename.

**The write boundary admits JSON data only.** The call-time snapshot is a single `cloneJsonShaped` walk that detaches the patch and rejects any non-JSON value — Date, Map, BigInt, non-finite number, function, symbol, class instance, `undefined` array entry, circular reference — with its `$`-rooted path before anything persists. Object entries that are explicitly `undefined` still skip (the sparse-patch contract), now enforced at the boundary instead of inside `mergeLayers`.

**YAML edits are leaf-level diffs.** `renderYaml` diffs the stored section against the next one and applies only `setIn` for changed values and `deleteIn` for removed keys, recursing through maps. Comments, anchors, and formatting survive on every untouched node and on the key node of every changed pair; arrays and other non-map values replace wholesale when unequal (`deepEqualJson` is the shared predicate), taking comments inside them along.

## Alternatives considered

- **`proper-lockfile` instead of a hand-rolled lock** — the dependency-over-hand-rolling policy was weighed: the library is barely maintained, its ownership and retry policy is broader than this one-file protocol needs, and the shipped lock is a small exclusive-create loop with deterministic contention tests. The policy favors dependencies that delete owned code; this one would replace a narrow protocol with an opaque peer.
- **Revision/CAS instead of a lock** — rename cannot express compare-and-swap, so a CAS needs a version sidecar or content re-hash and a retry loop in every writer; the lock achieves the same serialization with one primitive and keeps readers free.
- **Holding the write lock during authorization.** Owner authorization may wait on I/O independently of file storage. Releasing the lock keeps unrelated writes responsive. A second read and revision check prevents persisting a candidate that authorization did not see.
- **Declaring async `settings/updated` listeners unsupported** — the typed signature is `void` and lint flags misused promises, but an unlinted JS plugin can still register an async listener; a contract note cannot un-throw an unhandled rejection, so containment is the only defense that holds at runtime.
- **Keeping `structuredClone` and validating in the provider** — the Service Definition is the durable boundary's owner (every provider stores JSON-shaped documents), and rejecting at call time gives the caller the offending path; a provider-side check would reject after merge, blaming the merged section instead of the caller's value.

## Consequences

The service effect withdraws publication and waits for dependents before draining writes and closing file resources. A write that acquired the lock but has yet to build its candidate is refused during unload. Accepted persistence settles before storage closes. Merge and path edits preserve distinct fields in one namespace. Whole-section replacement and unversioned writes to the same field take effect in lock order. Missed watcher events are discovered by the next signal or write. The [user-settings seam note](2026-07-28-user-settings-seam.md) describes the service definition and [the credential boundaries note](2026-07-30-credential-boundaries-and-atomic-registration.md) records the separate credential provider.
