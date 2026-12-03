/** Private, bounded document copies retained for the desktop applications launched by one Host. */
import { constants, type BigIntStats } from 'node:fs'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { preserveDesktopDocumentOrigin } from './desktop-document-origin.ts'

/** Default disk reservation for all active and retained desktop copies in one Host. */
export const DEFAULT_DESKTOP_COPY_MAX_BYTES = 512 * 1024 * 1024
/** Default number of active and retained document copies in one Host. */
export const DEFAULT_DESKTOP_COPY_MAX_FILES = 64

/** A changed document or exhausted copy allowance can still be revealed in its file manager. */
export class DesktopDocumentRefusal extends Error {}

interface Reservation {
  readonly bytes: number
  directory?: string
  retained: boolean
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

  constructor(private readonly maxBytes: number, private readonly maxFiles: number) {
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
    const admission = this.admission.then(() => this.reserve(Number(expected.size), signal))
    this.admission = admission.then(() => {}, () => {})
    const entry = await admission
    try {
      await using source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      if (!sameDesktopDocument(expected, await source.stat({ bigint: true }))) throw changed()
      entry.directory = await mkdtemp(join(tmpdir(), 'coharness-document-'))
      const copy = join(entry.directory, basename(path))
      {
        await using output = await open(copy, 'wx', 0o600)
        const buffer = Buffer.allocUnsafe(Math.min(entry.bytes, 64 * 1024))
        let remaining = entry.bytes
        while (remaining > 0) {
          signal.throwIfAborted()
          const { bytesRead } = await source.read(buffer, 0, Math.min(remaining, buffer.length))
          if (bytesRead === 0) throw changed()
          await output.writeFile(buffer.subarray(0, bytesRead))
          remaining -= bytesRead
        }
      }
      await preserveDesktopDocumentOrigin(path, copy, signal)
      if (!sameDesktopDocument(expected, await source.stat({ bigint: true }))) throw changed()
      await verify()
      signal.throwIfAborted()
      await launch(copy, signal)
      entry.retained = true
    } finally {
      if (!entry.retained) await this.remove(entry)
    }
  }

  private async reserve(bytes: number, signal: AbortSignal): Promise<Reservation> {
    signal.throwIfAborted()
    let reserved = 0
    let activeBytes = 0
    let activeFiles = 0
    for (const entry of this.entries) {
      reserved += entry.bytes
      if (!entry.retained) {
        activeBytes += entry.bytes
        activeFiles++
      }
    }
    if (activeFiles >= this.maxFiles || bytes > this.maxBytes - activeBytes) {
      throw new DesktopDocumentRefusal('Desktop document copies are busy. Try again or reveal the original in the file manager.')
    }
    for (const entry of this.entries) {
      if (this.entries.size < this.maxFiles && bytes <= this.maxBytes - reserved) break
      if (!entry.retained) continue
      await this.remove(entry)
      reserved -= entry.bytes
    }
    signal.throwIfAborted()
    const entry: Reservation = { bytes, retained: false }
    this.entries.add(entry)
    return entry
  }

  private async remove(entry: Reservation): Promise<void> {
    if (entry.directory !== undefined) await rm(entry.directory, { recursive: true, force: true })
    this.entries.delete(entry)
  }

  /** Remove this Host's private copies after its desktop requests have drained. */
  async dispose(): Promise<void> {
    for (const entry of this.entries) await this.remove(entry)
  }
}
