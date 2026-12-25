---
description: "JSONL durable session persistence backend for the DeepSeek Harness"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-persistence-jsonl

English | [中文](README.zh.md)

The JSONL durable session-persistence backend — a concrete `SessionPersistence` (the `dsh-session-persistence` seam). Each session has one append-only logical JSONL log, stored as `.jsonl.zstd` by default or raw `.jsonl` when compression is disabled.

Historical CoHarness headers and packed streams are decoded by `coharnessJsonlFormatCatalog`. Read handles prepare migration without publishing; a write handle publishes a verified current generation beside the unchanged source. Recognized permission origins, document references, stream credential attribution and draft metadata survive conversion. Missing historical message sources or turn coordinates are corruption, not values the reader invents.

## Summary

`dsh-session-persistence-jsonl` stores each session in a current append-only JSONL log and retains immutable historical format generations — checksummed Zstandard frames by default, raw newline-delimited lines when compression is disabled. It serves the current logical `SessionEvent` stream through persistence handles, so format migration, compression, historical decoding, and crash recovery remain storage-internal details. Choose it when consumers need a per-session file on disk; the logs are readable as plain lines when `compression: 'none'` is selected. A root directory is the one required configuration; durability, lazy materialization, [supported historical-format migration](../session-format-catalog/README.md), and torn-tail crash recovery come with the backend.

## Table of Contents

- [On-disk layout](#on-disk-layout)
- [Config](#config)
- [Physical encoding](#physical-encoding)
- [Durability and crash semantics](#durability-and-crash-semantics)
- [Write path](#write-path)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="on-disk-layout"></a>
## On-disk layout

```
<root>/
  --<normalized-cwd>--/          # readable project directory (or _no-cwd/)
    <encoded-id>/                # session-owned directory
      session.v<version>.jsonl.zstd      # default: checksummed header frame + append frames
      session.v<version>.jsonl           # only with compression: 'none'
```

- Interrupted message verification accepts matching replay metadata for the retained blocks and the original complete metadata from earlier writers.
- The current artifact is `session.v<version>.jsonl.zstd` or `session.v<version>.jsonl`, where `<version>` is the writer version identified by [Session format status](../../../docs/session-format-status.md); older committed generations retain their versioned names. Its first logical line is the `session` header with that generation’s version. `isSeeded` is explicit; the inherited prefix length is carried by the inherited `session/end-seed` marker. `delegationDepth` is required on disk and is `0` for a top-level Session. The optional `draft` field accepts only a boolean and retains both explicit values through listing, inspection, and cold reads; omission stays absent. Unknown header fields remain invalid. `agentPreset` is durable because it determines the resumed tools and prompt. Each subsequent current-format line stores one settled Session event, including its nested Assistant stream data, with contiguous event sequences.
- A storage record is one `SessionEvent` JSON verbatim. Released v0/v1 and CoHarness v2/v3 artifacts may instead contain **packed chunk rows** (`text-chunks` / `reasoning-chunks` / `tool-call-chunks`; bare slash-less tags like the header's `session`): one line holding a run of ≥3 consecutive same-block `assistant/chunk` delta events, `seq0`/`time0` plus per-member `dt` gaps reconstructing every member's `seq`/`time` exactly. The lossless codec lives in `@deepseek-ai/dsh-session` (`packChunkRuns`/`decodeStorageRecord`); the current writer never packs — packed rows reach this backend only inside the historical generations its catalog decodes, which load identically to unpacked rows.
- Surface `sourceEventSeqs` arrays use lossless inclusive ranges for profitable consecutive runs; readers accept both range and legacy number-array forms.
- The project directory keeps the normalized cwd readable for navigation and is bounded for filesystem component limits. Separator replacement and truncation are intentionally lossy, so cwd strings that normalize alike share a project directory; session ids still select distinct session directories. On a case-insensitive filesystem, identity validation accepts an alternate path spelling only when filesystem canonicalization resolves both spellings to the same transcript. The configured root remains deployment-controlled: it may be project-local, shared, temporary, or centralized. The [project-session directory decision](../../../.agents/notes/implemented/architecture/2026-07-24-project-session-directories.md) records this tradeoff.
- Session ids are unvalidated branded strings, so they are injectively escaped to a single safe path segment before use (no traversal, no collision). The resulting directory is reserved for additional session-owned artifacts; discovery reads only the fixed transcript filename.

<a id="config"></a>
## Config

| Key | Type | Notes |
|---|---|---|
| `root` | `string` (required) | Root directory for all session files. **No default** — a `process.cwd()` default would scatter files as the process's cwd changes (bash calls, subprocesses). An existing root must be a readable directory; an absent root is created on first materialization. |
| `compression` | `'zstd' \| 'none'` | Defaults to `'zstd'`; `'none'` retains newline-delimited UTF-8 text. |
| `listConcurrency` | `number` (positive integer) | Maximum concurrent filesystem reads while enumerating sessions; defaults to `3`. |
| `verificationConcurrency` | `number` (positive safe integer) | Maximum admitted or running migration verifications in this provider; defaults to `2`. |
| `maxQueuedVerifications` | `number` (nonnegative safe integer) | Maximum migration verifications waiting for a provider slot; defaults to `128`. A full queue refuses the request before Worker allocation. |
| `maxReadBytes` | `number` (positive integer) | Maximum bytes for each of the stored and decoded forms of a full log read; defaults to `536870912` (512 MiB). For larger valid logs, raise the setting within Node's Buffer size limit. |
| `maxPendingEvents` | `number` (positive safe integer) | Maximum events reserved across all this provider's write handles, including active writes; defaults to `100000`. |
| `maxPendingBytes` | `number` (positive safe integer) | Maximum complete UTF-8 JSON event bytes reserved across those writes; defaults to `67108864` (64 MiB). |

`locate(meta)` returns `{ kind: 'jsonl', path }` for the fixed transcript inside the resolved project/session directories. It performs no filesystem I/O: the target can be returned before the directory or file exists, and an existing file contains only the last flushed prefix.

<a id="physical-encoding"></a>
## Physical encoding

The default artifact is a standard concatenation of independent [Zstandard frames](../../../.agents/notes/implemented/architecture/2026-07-19-zstandard-jsonl-session-logs.md): one checksummed frame containing only the header line, followed by one checksummed frame per durable append batch. The backend uses Node's built-in Zstandard API with its default compression level and exposes no level knob. Listing reads and validates only the header frame. `compression: 'none'` keeps the same logical lines in the original raw representation.

Current-generation handle reads carry the revision of the same decoded file snapshot, including empty slices. `readRaw()` returns decompressed JSONL with its generation filename ending in `.jsonl`; compression suffixes belong only to storage. Export validation and content use one physical snapshot, and the committed generation stays unchanged.

Full reads, exports, and migrations apply the read budget before reading or decoding the log. Header probes accept up to 1 MiB of decoded data, and compressed logs accept up to 1,000,000 complete frames. A read that exceeds a limit reports `too-large` and preserves the stored generation.

A root belongs to one encoding. Startup discovery and targeted lookup reject the opposite suffix with an error naming the incompatible artifact and instructing the caller to select the matching mode or a separate root. Flat `<project>/<id>.jsonl*` artifacts are also rejected instead of ignored. Format migration preserves the configured encoding; compression conversion, mixed-root fallback, and dual write remain unsupported.

<a id="durability-and-crash-semantics"></a>
## Durability and crash semantics

The standalone Python runtime starts the migration verifier with a filesystem path so its embedded loader can locate `worker.cjs`. Reopening a migrated Session reads the published successor and leaves the original generation unchanged.

- **Bound storage identity.** Lookup requires one matching session directory across the readable project directories, then verifies that the header id equals the requested id and that the header's id/cwd derive the selected transcript path. Listing applies the same path check and rejects duplicate ids. Identity failures occur before repair or append.
- **Lazy materialization.** `create(meta)` writes nothing; browser drafts keep boundary and policy events in memory until a materializing event arrives, then the backend writes and `fsync`s the complete buffered prefix and first batch in a temporary file. A visible message promotes the header out of draft status; command-only artifacts remain hidden from ordinary lists. POSIX publishes it without overwrite via a hard link and `fsync`s the parent directory. Windows publishes it without overwrite via `MoveFileExW(..., MOVEFILE_WRITE_THROUGH)` and creates missing directories through the same write-through pattern. A created-but-never-appended session leaves nothing on disk and is absent from `list`.
- **Append-only.** Flushed events are never rewritten. Subsequent raw batches append lines; compressed batches append one frame. Both paths `fsync`, and a caught write or sync failure rolls the file back to its prior byte length.
- **Crash recovery.** Reads keep complete records from an unfinished final frame without modifying the log. Before discarding its incomplete bytes, the next append durably stages those records as a checksummed frame in `<generation>.repair-v1` beside the log. The writer holds the Session lease and checks the selected generation, inode and committed prefix. Repair opens the existing log for update so Windows permits truncation. It writes the frame at the verified offset, retrying short writes and stopping if a write makes no progress. If the repair stops midway, readers recover the records from the matching file and the next append finishes the repair on the original inode before writing new events. Keep the repair file with the generation until the writer removes it. Raw logs discard only the incomplete final line. A missing complete compressed header, an invalid complete frame, or damage at or before the last committed `turn/end` rejects the read. The shared [persistence rules](../../../.agents/notes/implemented/architecture/2026-06-14-session-persistence.md) govern interrupted tools, steps and turns.
- **Non-mutating inspection.** `inspect()` returns an immutable balanced logical view with its exact inherited cut and may synthesize recovery closers in memory, without truncating an incomplete tail or changing the lightweight revision. `readFrom(id, fromOffset)` accepts a `SessionLogOffset`, parses the whole artifact, skips forward, and returns the suffix beside the same cut; header-only listing exposes `isSeeded` without reading event bodies.
- **Contiguous-seq.** `append` rejects a batch whose first `seq` does not continue the stored log, and rejects non-JSON-serializable `event.data` naming the offending event type.
- **Targeted metadata.** `readHeader(id, signal?)`, `revision(id, signal?)`, and `readRevision(id, signal?)` use `stat(id, { signal })`: they search project directories for the requested id, validate only its selected generation's header, and return the same pending-creation metadata or `undefined` result as `stat`. Generation, identity, encoding, and header-decoding errors propagate from `stat`; an unsupported highest generation never falls back to a predecessor. Root encoding admission still checks the configured root. No cross-request header cache is retained, and metadata reads do not inspect event bodies. The [storage-identity decision](../../../.agents/notes/implemented/bug-fix/2026-07-20-jsonl-storage-identity.md) explains targeted discovery and refusal.
- **Lightweight revisions.** Source identity includes device, inode, size, and nanosecond timestamps; historical generations also include the corpus revision, so their lookup still discovers and stats the selected generations across the root. `listSnapshots(signal?)` applies the same identities to every discovered artifact. The identity changes after append, repair, replacement, or store changes. A full-prefix read requires the same identity before and after reading the bytes, and `readStoredRevision()` also uses it to validate retained preparations. Snapshot listing forwards the exact signal through artifact discovery and checks cancellation around every `stat`; because filesystem `stat` is not interruptible, cancellation waits for the active call to settle, then rejects without starting another. When a projection requests append evidence, the provider retains the SHA-256 digest and physical length of complete snapshots for up to two Sessions. A later stable read can confirm that the entire original prefix is byte-identical, including with Zstandard compression.
- **Repeated catalog reads.** When listing is the first storage operation, generation discovery also validates the root encoding. An `openSnapshotListing()` observer enumerates generation names on every read. For an eligible current-generation snapshot, `readListedPrefix()` checks the selected Session directory and reads up to the listed size from the same file descriptor, with its revision verified before and after the read. For a new header, it compares the open file’s revision before reading with the revision at its canonical path afterward. Subsequent reads check the selected file revision before reusing the header. When a POSIX Host has already loaded the system addon, one I/O task enumerates a Session directory and checks its current regular file for reuse. Read-only Hosts can use standard filesystem reads throughout. Symbolic links use a path lookup that follows the link.

`readCommittedEvent` resolves and validates the current generation once, then returns a detached copy of the requested complete event. A historical generation uses the ordinary read handle. It never publishes a migrated generation or changes the stored prefix.

<a id="write-path"></a>
## Write path

The plugin borrows immutable Session events into one write handle per live session. Before a live event commits, the provider reserves its event count and complete UTF-8 JSON bytes across every pending queue, explicit append, and active write. Refused candidates never enter the Session or event feed. A capacity refusal closes that live writer to further events: flush drains its accepted prefix and rejects, close drains and releases ownership while reporting the same refusal, and a fresh resume repairs interrupted steps and turns before continuing. Callers must resolve persistent storage failures before closing if queued events need to become durable. Explicit append validates and snapshots its caller-owned input before reserving; rejected explicit batches never reach storage and do not close the live writer.

If the supplied signal is already aborted, `flush` rejects with the cancellation reason before starting a live write. A later flush or close can still drain the pending events.

Live batching uses a fixed per-handle window, and `session/flush` or disposal drains current and pending batches. Failed writes retain their reservations for ordered retry. A live reservation borrows the already-frozen candidate without another payload copy; successful durability releases its capacity. A per-session cursor prevents resumed sessions from re-appending stored events. Limits belong to one provider in one Host process, not the whole server or durable history. The [append-admission decision](../../../.agents/notes/implemented/bug-fix/2026-10-23-jsonl-provider-retention-admission.md) owns refusal and recovery rationale.

Plaintext body reads scan bounded byte windows and retain decoded events without a complete raw-file buffer. They check cancellation between reads and retry changed revisions. Successor publication rechecks the source revision after writing the temporary file; a changed or missing source refuses publication. Successors are encoded in bounded batches with cancellation checks between events and writes. Compressed reads and logical preparation still retain complete input or event arrays.


Each provider owns its migration verification queue. A verifier retains its resource provider before entering either the local or process-admission queue. Withdrawal, replacement or newly installed admission before Worker creation rejects with `ResourceAdmissionError` reason `unavailable` and returns any unused permit to its original provider; retry with a fresh write open. Managed compositions refuse a missing provider. Permits carry infrastructure attribution. Capacity refusal, Worker startup failure, and invalid Worker responses remain distinct from stored-log corruption. Failed termination retains the local slot and uncertain node occupation until the thread is confirmed stopped. See the [ownership decision](../../../.agents/notes/implemented/bug-fix/2026-10-31-migration-verification-resource-owner.md).

Provider-triggered unload waits for injecting consumers and accepted opens, including migration preparation and publication, before removing live-event routing and closing handles. Publication runs to settlement once started, even if its caller cancels. Consumer cleanup must belong to its injecting scope; concurrent root disposal has no dependency ordering guarantee.

<a id="model-experience"></a>

## Model Experience

### Resumed conversation history

#### What the model sees

JSONL storage contributes no live prompt or schema. Loading restores stored surface history and preserves prior request headers for reconstruction; the new loop composes its current envelope. Recovery balances an assistant request without a durable call with `TOOL_NOT_STARTED`; a durable call without a result becomes `TOOL_OUTCOME_UNKNOWN`, which tells the model to retry only read-only or idempotent work and to verify possible side effects or ask the user. Embedded Assistant streams and log-only attempts do not duplicate messages.

#### Token effect

Zero live-request tokens. A resumed agent pays for retained history and its current envelope, plus the quoted repair result for each interrupted call.

#### KV Cache effect

JSONL storage does not mutate live request prefixes. A resumed loop can reuse provider cache only when its reconstructed history, current envelope, and model route match; crash-repair results append.

## Known Limitations and Deferred Work

- Managed launches with `DSH_MANAGED_DATA_MANIFEST` register the resolved Session directory, including all committed generations before data writes. An invalid inventory refuses initialization; [inventory and backup rules](../../util/managed-data/README.md) govern retained roots and deployment approval.
- **Only the configured encoding and catalogued generations load** — this backend migrates [catalogued historical generations](../session-format-catalog/README.md) to the current format beside the preserved source; changing compression requires a separate root, and retained predecessors do not provide automatic fallback or downgrade support.
- **The flat-file storage layout does not load** — use a separate root or move pre-release artifacts into the project/session directory layout before loading.
- **Compressed files are not directly line-readable** — use the backend to load them, or select `compression: 'none'` before writing a fresh root when external line readers are required.
- **Explicit permanent removal** — the archive purge owner releases idle runtime resources and removes descendants before their root. Removal takes the same leases as the writers and refuses an active writer before deleting data. The lease file remains at its original name. Ordinary reads and migrations retain committed generations.
- **One live writer per session** — a materialized write handle holds a kernel lease on `session.lock`. POSIX uses non-blocking `flock`; Windows opens the same file with read sharing only, including through directory aliases. Ownership ends when the writer closes its handle or exits. A live holder continues to block other writers. POSIX honours live PID records from older writers and uses the kernel for marked flock records. Advisory `flock` is unreliable on NFSv3.
- **Windows upgrade** — stop older Session writers sharing the same root before starting this provider. The kernel file lease supersedes the earlier named semaphore. Session logs remain in place and require no conversion.
- **POSIX materialization requires hard-link support** — first append uses `link()` so same-id races fail instead of overwriting a committed log; Windows uses write-through rename without replacement.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
