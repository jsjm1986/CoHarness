/** Immutable, Session-owned historical comparisons stored independently of recorder scratch space. @module */
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, realpath, rm, statfs, unlink } from 'node:fs/promises'
import { dirname, join, parse, resolve } from 'node:path'
import { z } from 'zod'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ReviewPosition, WorkspaceChangesSummary, WorkspaceFileDiff, WorkspaceReviewId } from './types.ts'

const count = z.number().int().nonnegative()
const path = z.object({ path: z.string().min(1), display: z.string().min(1) })
const summarySchema = z.object({
  turn: z.number().int().positive(), cwd: z.string().min(1), total: count, added: count, deleted: count,
  files: z.array(path.extend({ added: count, deleted: count, binary: z.literal(true).optional(), oversized: z.literal(true).optional() })),
  snapshot: z.object({ before: z.string(), after: z.string() }).optional(),
})
const diffSchema = z.discriminatedUnion('kind', [
  path.extend({ kind: z.literal('binary') }), path.extend({ kind: z.literal('oversized') }),
  path.extend({ kind: z.literal('text'), before: z.boolean(), after: z.boolean(), coarse: z.boolean(),
    hunks: z.array(z.object({ oldStart: count, oldLines: count, newStart: count, newLines: count,
      lines: z.array(z.string().regex(/^[+ -]/u)),
    })),
  }),
])
const recordSchema = z.object({
  version: z.literal(1), sessionId: z.string().min(1), summary: summarySchema, diffs: z.array(diffSchema),
}).strict()

/** One complete historical review; comparisons preserve their summary indices. */
export interface StoredReview {
  readonly version: 1
  readonly sessionId: SessionId
  readonly summary: WorkspaceChangesSummary
  readonly diffs: readonly WorkspaceFileDiff[]
}

/** A recorded review cannot fit the configured artifact limit. */
export class ReviewCapacityError extends Error {
  /** @param requiredBytes - minimum observed serialized capacity needed by this record. */
  constructor(readonly requiredBytes: number) { super('Historical review exceeds its configured storage limit') }
}

/** Wall time in milliseconds spent in each storage probe operation, including asynchronous dispatch. */
export type ReviewProbeTiming = Partial<Record<
  'directoryMs' | 'ancestorMetadataMs' | 'ancestorSyncMs' | 'capacityMs' | 'probeIoMs'
  | 'probeFileSyncMs' | 'probeDirectorySyncMs' | 'cleanupMs', number
>>

const maxProbeDirectoryHandles = 4

function digest(data: string | Buffer): string { return createHash('sha256').update(data).digest('hex') }
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' }

const verificationSchema = z.object({
  version: z.literal(1), key: z.string(), files: z.array(z.object({
    sha256: z.string().regex(/^[0-9a-f]{64}$/u).nullable().optional(),
  }).strict()),
}).strict()

function verificationKey(session: SessionId, review: WorkspaceReviewId, position: ReviewPosition): string {
  return digest(JSON.stringify([session, review, position.createdAt, position.seq, position.time]))
}

function alignedFiles(record: {
  summary: { files: readonly { path: string; display: string }[] }
  diffs: readonly { path: string; display: string }[]
}): boolean {
  return record.summary.files.length === record.diffs.length && record.summary.files.every((file, index) => {
    const diff = record.diffs[index]
    return diff !== undefined && diff.path === file.path && diff.display === file.display
  })
}

async function syncDirectory(directory: string): Promise<void> {
  /* v8 ignore next -- Windows cannot open POSIX directory handles; NTFS journals entries, as for durable attachment storage. */
  if (process.platform === 'win32') return
  const handle = await open(directory, 'r')
  try { await handle.sync() }
  /* v8 ignore start -- a platform denying directory fsync journals the entries itself, as NTFS does on Windows. */
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error }
  /* v8 ignore stop */
  finally { await handle.close() }
}

async function checkDirectory(directory: string): Promise<void> {
  const entry = await lstat(directory)
  // System path aliases are resolved by the caller's canonical root before publication.
  if (entry.isSymbolicLink()) throw new Error('Historical review storage contains a symbolic-link directory')
  if (!entry.isDirectory()) throw new Error('Historical review storage is not an owned directory')
}

async function durableDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  let current = directory
  while (current !== parse(current).root) {
    await checkDirectory(current)
    await syncDirectory(dirname(current))
    current = dirname(current)
  }
}

/** Wait for every opened directory in a batch even when one check fails. */
async function checkProbeDirectories(directories: readonly string[], check: (path: string) => Promise<void>): Promise<void> {
  for (let i = 0; i < directories.length; i += maxProbeDirectoryHandles) {
    const results = await Promise.allSettled(directories.slice(i, i + maxProbeDirectoryHandles).map(check))
    for (const result of results) if (result.status === 'rejected') throw result.reason
  }
}

async function measureProbe<T>(timing: ReviewProbeTiming | undefined, phase: keyof ReviewProbeTiming, work: () => Promise<T>): Promise<T> {
  if (timing === undefined) return work()
  const started = performance.now()
  try { return await work() } finally { timing[phase] = (timing[phase] ?? 0) + performance.now() - started }
}

/** Content-addressed review artifacts; successful publication includes file durability. */
export class ReviewStore {
  /** Configured Host storage root; recorders exclude it from workspace snapshots. */
  readonly root: string

  /**
   * @param root - private runtime-owned storage directory, separate from workspaces.
   * @param maxBytes - maximum serialized bytes accepted or read for one review.
   */
  constructor(root: string, private readonly maxBytes: number) { this.root = resolve(root) }

  /**
   * Refuse a growing review before retaining more comparison data.
   * @param bytes - serialized bytes accumulated by the recorder.
   */
  assertCapacity(bytes: number): void {
    if (bytes > this.maxBytes) throw new ReviewCapacityError(bytes)
  }

  private async directory(sessionId: SessionId, create = false): Promise<string> {
    if (create) await mkdir(this.root, { recursive: true, mode: 0o700 })
    return join(await realpath(this.root), digest(sessionId))
  }

  /**
   * Validate the review against the read schema before publishing it and announcing its ID.
   * @param record - captured summary and exact per-file comparisons.
   * @returns immutable content identity used by the announcing event.
   */
  async save(record: StoredReview): Promise<WorkspaceReviewId> {
    if (!alignedFiles(record)) throw new Error('Historical review file indices are inconsistent')
    const bytes = Buffer.from(JSON.stringify(record))
    this.assertCapacity(bytes.length)
    recordSchema.parse(record)
    const id = digest(bytes), directory = await this.directory(record.sessionId, true), target = join(directory, `${id}.json`)
    await durableDirectory(directory)
    await this.publish(target, bytes, async () => {
      if (await this.read(record.sessionId, id) === undefined) throw new Error('Historical review disappeared during publication')
    })
    return id as WorkspaceReviewId
  }

  private async publish(target: string, bytes: Buffer, existing: () => Promise<void>): Promise<void> {
    const directory = dirname(target)
    const temporary = join(directory, `.${randomUUID()}.pending`)
    try {
      const handle = await open(temporary, 'wx', 0o600)
      try { await handle.writeFile(bytes); await handle.sync() } finally { await handle.close() }
      try { await link(temporary, target) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        await existing()
      }
      await syncDirectory(directory)
    } finally {
      try { await unlink(temporary) } catch (error) { if (!missing(error)) throw error }
    }
  }

  private async readBytes(sessionId: SessionId, file: string, signal?: AbortSignal): Promise<Buffer | undefined> {
    let target: string
    try {
      const directory = await this.directory(sessionId)
      await checkDirectory(directory)
      target = join(directory, file)
      const info = await lstat(target)
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('Historical review is not a regular file')
    } catch (error) { if (missing(error)) return undefined; throw error }
    const handle = await open(target, process.platform === 'win32' ? 'r' : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let bytes: Buffer
    try {
      const info = await handle.stat()
      if (!info.isFile()) throw new Error('Historical review is not a regular file')
      const { size } = info
      this.assertCapacity(size)
      const buffer = Buffer.alloc(size + 1)
      let offset = 0
      while (offset < buffer.length) {
        signal?.throwIfAborted()
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
        if (bytesRead === 0) break
        offset += bytesRead
      }
      bytes = buffer.subarray(0, offset)
      if (offset !== size) throw new Error('Historical review digest mismatch')
      return bytes
    } finally { await handle.close() }
  }

  /**
   * Read and validate a review without touching the current workspace.
   * @param sessionId - the authorized Session whose event names this record.
   * @param id - content identity stored in that event.
   * @param signal - caller cancellation.
   * @returns detached recorded data, or undefined when an artifact is absent.
   */
  async read(sessionId: SessionId, id: string, signal?: AbortSignal): Promise<StoredReview | undefined> {
    if (!/^[a-f0-9]{64}$/u.test(id)) throw new Error('Invalid historical review identity')
    const bytes = await this.readBytes(sessionId, id + '.json', signal)
    if (bytes === undefined) return undefined
    if (digest(bytes) !== id) throw new Error('Historical review digest mismatch')
    const record = recordSchema.parse(JSON.parse(bytes.toString('utf8')) as unknown)
    if (record.sessionId !== sessionId || !alignedFiles(record)) throw new Error('Historical review ownership or file indices are inconsistent')
    const { summary } = record
    return { version: 1, sessionId, diffs: record.diffs, summary: {
      turn: summary.turn, cwd: summary.cwd, total: summary.total, added: summary.added, deleted: summary.deleted,
      files: summary.files.map(file => ({ path: file.path, display: file.display, added: file.added, deleted: file.deleted,
        ...(file.binary === undefined ? {} : { binary: file.binary }),
        ...(file.oversized === undefined ? {} : { oversized: file.oversized }),
      })),
      ...(summary.snapshot === undefined ? {} : { snapshot: summary.snapshot }),
    } }
  }

  /**
   * Publish optional verification evidence after the Session announces an immutable review.
   * @param session - Session owning the review.
   * @param review - digest of the unchanged comparison data.
   * @param position - Session creation time and exact announcing event.
   * @param files - positionally aligned end-of-turn hashes or deletion markers.
   */
  async saveVerification(
    session: SessionId, review: WorkspaceReviewId, position: ReviewPosition, files: readonly { readonly sha256?: string | null }[],
  ): Promise<void> {
    const directory = await this.directory(session)
    await checkDirectory(directory)
    const key = verificationKey(session, review, position)
    const name = key + '.verification'
    const payload = JSON.stringify(verificationSchema.parse({ version: 1, key, files }))
    const bytes = Buffer.from(digest(payload) + '\n' + payload)
    this.assertCapacity(bytes.length)
    await this.publish(join(directory, name), bytes, async () => {
      if (!(await this.readBytes(session, name))?.equals(bytes)) throw new Error('Conflicting verification evidence')
    })
  }

  /**
   * Read digest-checked, event-specific evidence without changing the historical review format.
   * @param review - validated historical comparison.
   * @param id - content digest stored in the Session.
   * @param position - Session creation time and exact announcing event.
   * @param signal - request cancellation.
   * @returns one entry per file, or undefined for a review with no verification evidence.
   */
  async verification(
    review: StoredReview, id: WorkspaceReviewId, position: ReviewPosition, signal: AbortSignal,
  ): Promise<readonly { readonly sha256?: string | null }[] | undefined> {
    const key = verificationKey(review.sessionId, id, position)
    const bytes = await this.readBytes(review.sessionId, key + '.verification', signal)
    if (bytes === undefined) return undefined
    const payload = bytes.subarray(65)
    if (bytes[64] !== 10 || bytes.toString('utf8', 0, 64) !== digest(payload)) throw new Error('Verification digest mismatch')
    const input: unknown = JSON.parse(payload.toString('utf8'))
    const record = verificationSchema.parse(input)
    if (record.key !== key || record.files.length !== review.diffs.length) throw new Error('Verification evidence does not match review')
    return record.files.map(({ sha256 }, index) => {
      const diff = review.diffs[index]
      if (sha256 === undefined) return {}
      if (diff?.kind !== 'text' || diff.after !== (sha256 !== null)) throw new Error('Verification evidence does not match file')
      return { sha256 }
    })
  }

  /**
   * Remove only this Session's immutable reviews after its lifecycle owner has released it.
   * @param sessionId - identity selected by an authorized permanent purge.
   * @param signal - cancellation before removal starts.
   */
  async remove(sessionId: SessionId, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    let directory: string
    try {
      directory = await this.directory(sessionId)
      const entry = await lstat(directory)
      if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('Historical review storage is not an owned directory')
    } catch (error) { if (missing(error)) return; throw error }
    signal?.throwIfAborted()
    await rm(directory, { recursive: true })
    await syncDirectory(dirname(directory))
  }

  /**
   * Verify durable storage is writable before resuming a Session after a storage failure.
   * @param sessionId - affected Session; no historical artifact is replaced.
   * @param requiredBytes - previously recorded capacity requirement; zero when none was recorded.
   * @param timing - optional destination for aggregate wall time by operation.
   */
  async probe(sessionId: SessionId, requiredBytes = 0, timing?: ReviewProbeTiming): Promise<void> {
    this.assertCapacity(requiredBytes)
    const directory = await measureProbe(timing, 'directoryMs', async () => {
      const path = await this.directory(sessionId, true)
      await mkdir(path, { recursive: true, mode: 0o700 })
      return path
    })
    const ancestors: string[] = []
    for (let current = directory; current !== parse(current).root; current = dirname(current)) ancestors.push(current)
    await measureProbe(timing, 'ancestorMetadataMs', () => checkProbeDirectories(ancestors, checkDirectory))
    // A probe can sync parent entries in any order before returning success.
    await measureProbe(timing, 'ancestorSyncMs', () => checkProbeDirectories(ancestors.map(dirname), syncDirectory))
    const space = await measureProbe(timing, 'capacityMs', () => statfs(directory, { bigint: true }))
    if (space.bavail * space.bsize < BigInt(this.maxBytes)) throw new Error('Historical review storage has insufficient free space')
    const file = join(directory, `.${randomUUID()}.probe`)
    try {
      const handle = await measureProbe(timing, 'probeIoMs', () => open(file, 'wx', 0o600))
      try {
        await measureProbe(timing, 'probeIoMs', () => handle.writeFile('review storage probe\n'))
        await measureProbe(timing, 'probeFileSyncMs', () => handle.sync())
      } finally {
        await measureProbe(timing, 'probeIoMs', () => handle.close())
      }
      await measureProbe(timing, 'probeDirectorySyncMs', () => syncDirectory(directory))
    } finally {
      try { await measureProbe(timing, 'cleanupMs', () => unlink(file)) } catch (error) { if (!missing(error)) throw error }
    }
  }
}
