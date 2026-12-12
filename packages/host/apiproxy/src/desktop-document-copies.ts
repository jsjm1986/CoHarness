/** Private, bounded document copies retained for the desktop applications launched by one Host. */
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdtemp, open, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { desktopCopyRoot, recordDesktopCopy, recoverDesktopCopies } from './desktop-copy-recovery.ts'
import { basename, join } from 'node:path'
import { preserveDesktopDocumentOrigin } from './desktop-document-origin.ts'

/** Default disk reservation for all active and retained desktop copies in one Host. */
export const DEFAULT_DESKTOP_COPY_MAX_BYTES = 512 * 1024 * 1024
/** Default number of active and retained document copies in one Host. */
export const DEFAULT_DESKTOP_COPY_MAX_FILES = 64
/** Minimum protection from quota eviction after the desktop accepts an open request. */
export const DEFAULT_DESKTOP_COPY_MIN_RETENTION_MS = 60_000

/** A changed document or exhausted copy allowance can still be revealed in its file manager. */
export class DesktopDocumentRefusal extends Error {}

interface Reservation {
  readonly bytes: number
  directory?: string
  handoff?: { path: string; revision: BigIntStats; protectedUntil: number }
}

/**
 * Whether a descriptor and the verified workspace path represent the same regular file revision.
 * @param expected - file metadata selected through the authorized workspace path.
 * @param current - metadata from an open descriptor or a fresh check of the workspace path.
 * @returns whether both identity and content-change metadata match.
 */
export function sameDesktopDocument(expected: BigIntStats, current: BigIntStats): boolean {
  return current.isFile() && current.dev === expected.dev && current.ino === expected.ino
    && current.size === expected.size && current.mtimeNs === expected.mtimeNs && current.ctimeNs === expected.ctimeNs
    && current.mode === expected.mode
}

function changed(): DesktopDocumentRefusal {
  return new DesktopDocumentRefusal('The document changed during opening. Select it again.')
}

/** Holds a unique private directory per handoff, including while an OS handler is being selected or launched. */
export class DesktopDocumentCopies {
  private readonly entries = new Set<Reservation>()
  private admission: Promise<void> = Promise.resolve()

  constructor(
    private readonly maxBytes: number,
    private readonly maxFiles: number,
    private readonly minRetentionMs = DEFAULT_DESKTOP_COPY_MIN_RETENTION_MS,
  ) {
    if (!Number.isSafeInteger(minRetentionMs) || minRetentionMs < 1) throw new RangeError('Invalid desktop copy retention time')
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(maxFiles) || maxFiles < 1) {
      throw new RangeError('Desktop document copy limits must be positive safe integers')
    }
  }

  /**
   * Give the opener a private copy of the selected revision and retain a successful handoff.
   * @param path - canonical Host workspace file.
   * @param expected - metadata from the admitted document.
   * @param signal - request and Host lifetime.
   * @param verify - check current workspace membership and file revision before the desktop receives the copy.
   * @param launch - desktop consumer, which may open its path after its launch promise resolves.
   * @returns when the launch completes.
   */
  async open(path: string, expected: BigIntStats, signal: AbortSignal, verify: () => Promise<void>,
    launch: (copy: string, signal: AbortSignal) => Promise<void>): Promise<void> {
    signal.throwIfAborted()
    if (expected.size > BigInt(this.maxBytes)) throw new DesktopDocumentRefusal('Document exceeds the desktop copy limit. Reveal it in the file manager.')
    const root = await desktopCopyRoot()
    const admission = this.admission.then(() => this.reserve(root, Number(expected.size), signal))
    this.admission = admission.then(() => {}, () => {})
    const entry = await admission
    try {
      await using source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      if (!sameDesktopDocument(expected, await source.stat({ bigint: true }))) throw changed()
      entry.directory = await mkdtemp(join(root, 'coharness-document-'))
      const hash = createHash('sha256')
      const copy = join(entry.directory, basename(path))
      {
        await using output = await open(copy, 'wx', 0o600)
        const buffer = Buffer.allocUnsafe(Math.min(entry.bytes, 64 * 1024))
        let remaining = entry.bytes
        while (remaining > 0) {
          signal.throwIfAborted()
          const { bytesRead } = await source.read(buffer, 0, Math.min(remaining, buffer.length))
          if (bytesRead === 0) throw changed()
          hash.update(buffer.subarray(0, bytesRead))
          await output.writeFile(buffer.subarray(0, bytesRead))
          remaining -= bytesRead
        }
      }
      await preserveDesktopDocumentOrigin(path, copy, signal)
      if (!sameDesktopDocument(expected, await source.stat({ bigint: true }))) throw changed()
      await verify()
      signal.throwIfAborted()
      const revision = await lstat(copy, { bigint: true })
      const digest = hash.digest('hex')
      await recordDesktopCopy(entry.directory, revision, digest, this.minRetentionMs)
      signal.throwIfAborted()
      await launch(copy, signal)
      entry.handoff = { path: copy, revision, protectedUntil: performance.now() + this.minRetentionMs }
      await recordDesktopCopy(entry.directory, revision, digest, this.minRetentionMs)
    } finally {
      if (!entry.handoff) await this.remove(entry)
    }
  }

  private async reserve(root: string, bytes: number, signal: AbortSignal): Promise<Reservation> {
    signal.throwIfAborted()
    const candidates: { entry: Reservation; protectedUntil: number }[] = []
    const retained = await recoverDesktopCopies(root, signal)
    let reserved = retained.bytes
    let protectedBytes = retained.bytes
    for (const entry of this.entries) {
      signal.throwIfAborted()
      const handoff = entry.handoff
      if (!handoff) {
        reserved += BigInt(entry.bytes)
        protectedBytes += BigInt(entry.bytes)
        continue
      }
      const current = await lstat(handoff.path, { bigint: true }).catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
        throw error
      })
      if (current === undefined) {
        await this.remove(entry)
        continue
      }
      reserved += current.size
      if (performance.now() >= handoff.protectedUntil && sameDesktopDocument(handoff.revision, current)) {
        candidates.push({ entry, protectedUntil: handoff.protectedUntil })
      } else protectedBytes += current.size
    }
    const remaining = BigInt(this.maxBytes - bytes)
    const busy = () => new DesktopDocumentRefusal('Desktop document copies are busy. Try again or reveal the original in the file manager.')
    if (this.entries.size + retained.files - candidates.length >= this.maxFiles || protectedBytes > remaining) throw busy()
    candidates.sort((a, b) => a.protectedUntil - b.protectedUntil)
    for (const { entry } of candidates) {
      if (this.entries.size + retained.files < this.maxFiles && reserved <= remaining) break
      signal.throwIfAborted()
      try {
        await this.remove(entry)
      } catch (error: unknown) {
        if (error instanceof Error && 'code' in error && ['EBUSY', 'EPERM', 'EACCES'].includes(String(error.code))) continue
        throw error
      }
      reserved -= BigInt(entry.bytes)
    }
    signal.throwIfAborted()
    if (this.entries.size + retained.files >= this.maxFiles || reserved > remaining) throw busy()
    const entry: Reservation = { bytes }
    this.entries.add(entry)
    return entry
  }

  private async remove(entry: Reservation): Promise<void> {
    if (entry.directory !== undefined) {
      await rm(entry.directory, { recursive: true, force: true })
      await rm(entry.directory + '.json', { force: true })
    }
    this.entries.delete(entry)
  }

  /** Remove this Host's private copies after its desktop requests have drained. */
  async dispose(): Promise<void> {
    const failures: unknown[] = []
    for (const entry of this.entries) {
      try { await this.remove(entry) } catch (error: unknown) { failures.push(error) }
    }
    if (failures.length) throw new AggregateError(failures, 'Could not remove all desktop document copies')
  }
}
