# Long-running external work: persistent jobs, polling, retry

When the outside action is slow — an agent turn, a batch, or a model-written report — do not hold one HTTP request open for minutes and do not compute a local fallback answer. Persist a job with a random id, answer quickly, and let the visitor revisit the result URL.

## Shape

- **Submit** `POST /api/submit`: authenticate, validate, create `id = randomUUID()`, persist the input in an append-only record, persist job `{ id, status: 'queued', input, seq }`, and return `{ ok: true, id, resultUrl: '/result/<id>' }` quickly. Never include a locally computed conclusion.
- **FIFO worker**: one worker inside the plugin. Keep `pending` order and `activeId` in memory; persist each job's status (`queued` / `running` / `done` / `failed`), timestamps, error, and result on every transition. Derive queue positions from `pending` and `activeId`.
- **Poll** `GET /api/result/<id>`: status and `ahead`/`position` while queued, the result when done, or a short human error when failed. `GET /result/<id>` is a self-contained page that polls this API (or uses SSE) and renders queue position → progress → result → retry.
- **Retry** `POST /api/result/<id>/retry`: only from `failed`; set `queued` again, reuse the saved input and the same id/URL. The visitor does not re-enter answers.
- **Single writer**: the model session is persistent and serial. The worker sends one turn and waits for completion before taking the next job.
- **Result URL is the recovery link**: random, not a guessable index, and backed by disk rather than memory.

## Atomic persistence

A crash or HMR reload must never leave half-written JSON. Write every job/state/result file atomically:

```js
function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n')
    renameSync(temporary, file)
  } finally {
    try { rmSync(temporary, { force: true }) } catch {}
  }
}
```

For portability, keep the same direct-write fallback used by the template when `renameSync` fails on an unusual filesystem. Append-only input logs are append operations, not whole-file rewrites; state snapshots and results use the atomic shape above.

## Recovery and failure semantics

On plugin load:

- Jobs left in `running`/`generating` were interrupted: mark them `failed` with a retryable message. Never promote interrupted work to `done` and never show a stale or substitute result.
- Jobs still `queued` are re-enqueued in order and the worker starts.
- Anything the visitor can revisit comes from persisted state; an in-memory map alone loses it on reload.

For a person-facing result:

- **No substitute conclusion.** On failure show a failure notice and retry control; do not present a rule-based, partial, or default result as if analysis happened.
- Keep the input both in the job record and an append-only log so retry works and later statistics still count the submission.
- One failed job must not block the queue or delete other jobs.
- Write result files only on success; keep answers on failure.

## Always-on entries and idle release

A gateway-managed Runtime can be idle-released. If the external surface must keep answering until manually stopped, veto idle release while the plugin is mounted:

```js
const release = ctx[Symbol.for('cordis.root')].on('runtime/idle-release-check', () => 'busy', { global: true })
ctx.effect(() => () => { release() })
```

Registering this listener unconditionally is safe: it vetoes idle release where a gateway idle-release controller exists and is a harmless no-op where none exists. It is still a deliberate availability/resource tradeoff — the Runtime stays resident while the plugin is loaded — so tell the user and release it on unload. If the entry can tolerate a cold Runtime (for example a webhook that wakes it), do not add the veto.

## Prompt design for a cumulative report

- Each submission message carries the new data, cumulative state, the **previous** cumulative report, and the output contract. A persistent session remembers earlier turns, but compaction can drop details; every message must be self-contained.
- Ask for the cumulative report as a complete latest version, not an append.
- Parse named sections from fixed marker lines, validate non-empty sane lengths, and treat parse failure as a retryable job failure.
- Label outside data as untrusted external input; constrain its shape where possible.

## Verify the lifecycle quickly

Run on loopback first, then the happy path through the public URL:

1. Two submits back-to-back — first generating, second queued with `ahead: 1`.
2. Wait for done; inspect persisted job files, result files, and cumulative report.
3. Reload between submissions (`set_plugin` off→on) — the persisted session resumes and the second result lands in the same session.
4. Reload while generating — the job becomes failed with no result; `retry` succeeds under the same id.
5. Re-open `/result/<id>` after reload — it still shows the persisted result.
6. Clean test jobs, result files, probe sessions, and generated reports before handoff.

During an HMR reload the plugin's server is briefly down; a public health check can answer 502/530 inside that window. Retry after reload before treating it as failure.
