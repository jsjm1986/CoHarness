/** Bounded output tails and private spill files shared by process providers. */
import { isUtf8 } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import { closeSync, openSync, rmdirSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import type { CollectedOutput } from '@deepseek-ai/dsh-subprocess'
import { privateTemporaryDirectory } from './tempdir.ts'

/**
 * Receives one spill failure so the owner can log it through its own logger.
 * Called at most once per collector, after the spill has been discarded and
 * the in-memory tail has kept collecting. A reporter that throws is contained
 * and its failure written to stderr.
 * @param error - the `node:fs` failure from opening or appending the spill file.
 * @param label - the stream label of the collector that failed.
 */
export type SpillFailureReporter = (error: unknown, label: string) => void

/** Spill storage for one collected stream; `undefined` means tail-only collection. */
export interface SpillOptions {
  /** Whole-stream byte cap beyond which an incomplete spill is discarded. */
  maxBytes: number
  /** Private directory receiving the spill file. */
  dir: string
  /** Owner-side report of a spill open or write failure. */
  onFailure: SpillFailureReporter
}

/**
 * Owns one private default spill directory and its host-exit cleanup.
 * Disposal removes an empty directory and leaves retained files readable.
 */
export class DefaultSpillDirectory {
  private directory: string | undefined
  private retired = false

  /**
   * Create this owner's private spill directory on first use.
   * @returns the directory available to its collectors.
   * @throws when the owner has retired.
   */
  get(): string {
    if (this.retired) throw new Error('The default subprocess spill directory owner is retired.')
    if (this.directory === undefined) {
      this.directory = privateTemporaryDirectory('dsh-subprocess-')
      process.once('exit', this.dispose)
    }
    return this.directory
  }

  /** Detach exit cleanup after the last collector has settled. */
  readonly dispose = (): void => {
    this.retired = true
    const directory = this.directory
    if (directory === undefined) return
    this.directory = undefined
    process.off('exit', this.dispose)
    try { rmdirSync(directory) } catch (_spillDirectoryNotEmptyOrUnavailable) { /* Retained files survive disposal. */ }
  }
}

/**
 * The stderr reporter used when no owner supplies one: a bare
 * {@link prepareManagedProcessBinding} caller has no plugin logger, and the
 * failure must still reach the process diagnostics.
 * @param error - the spill failure.
 * @param label - the failed stream label.
 */
function reportSpillFailureToStderr(error: unknown, label: string): void {
  process.stderr.write(`dsh-subprocess-local: ${label} spill failed; only the in-memory tail is retained: ${String(error)}\n`)
}

/**
 * Build the reporter an owner passes as {@link SpillOptions.onFailure}: one
 * error-level log line naming the owner and stream, with the failure appended
 * so its `code`, `syscall`, and `path` reach the log.
 * @param logger - the owner's plugin logger.
 * @param owner - the component named in the line.
 * @returns the reporter.
 */
export function logSpillFailure(logger: { error(message: string, ...detail: unknown[]): void }, owner: string): SpillFailureReporter {
  return (error, label) => {
    const removedDirectory = (error as NodeJS.ErrnoException).code === 'ENOENT'
    logger.error(
      `${owner} could not write the complete ${label} stream to its spill file; the result keeps only the in-memory tail and reports no full-output path.`
      + (removedDirectory ? ' The spill directory no longer exists; a temporary-file cleaner removing it while empty is the usual cause.' : ''),
      error,
    )
  }
}

/** Inputs a managed native process needs before its output streams are bound. */
export interface ManagedProcessBinding {
  /** Directory receiving spill files. */
  spillDir: string
  /** Receives a spill open or write failure. */
  onSpillFailure: SpillFailureReporter
  /** Dispose launch-owned storage when abandoning the launch or after collection settles. */
  releaseSpill?: () => void
}

/**
 * Prepare fallible output storage before starting a managed native process.
 * This is the explicit resolve step for spill inputs: the spill directory
 * defaults to private storage owned by the caller or this launch. The
 * failure reporter defaults to a stderr line when the caller has no logger.
 * @param internals - optional caller-owned spill directory and failure reporter.
 * @param owner - optional shared storage owned by the launching provider.
 * @returns binding inputs whose spill directory is ready for use.
 */
export function prepareManagedProcessBinding(
  internals: { spillDir?: string; onSpillFailure?: SpillFailureReporter } = {},
  owner?: DefaultSpillDirectory,
): ManagedProcessBinding {
  const onSpillFailure = internals.onSpillFailure ?? reportSpillFailureToStderr
  if (internals.spillDir !== undefined) return { spillDir: internals.spillDir, onSpillFailure }
  const storage = owner ?? new DefaultSpillDirectory()
  return {
    spillDir: storage.get(),
    onSpillFailure,
    ...owner === undefined ? { releaseSpill: storage.dispose } : {},
  }
}


const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true })

/**
 * Select the Windows CJK OEM/ANSI fallback encoding for the host locale when
 * collected process output contains non-UTF-8 bytes (such as Windows PowerShell
 * 5.1 under ConstrainedLanguage or native Win32 tools on CJK Windows). Returns
 * `undefined` on non-Windows platforms and non-CJK locales so valid UTF-8 paths
 * perform no extra decoding.
 * @param platform - host Node platform (defaults to `process.platform`).
 * @param locale - BCP-47 locale identifier (defaults to the runtime ICU locale).
 * @returns WHATWG TextDecoder encoding name, or `undefined` when pure UTF-8 applies.
 */
export function windowsFallbackEncoding(
  platform: NodeJS.Platform = process.platform,
  locale: string = Intl.DateTimeFormat().resolvedOptions().locale,
): string | undefined {
  if (platform !== 'win32') return undefined
  const tag = locale.toLowerCase()
  if (tag === 'zh-tw' || tag === 'zh-hk' || tag === 'zh-mo' || tag.includes('-hant')) return 'big5'
  if (tag === 'zh' || tag.startsWith('zh-')) return 'gb18030'
  if (tag === 'ja' || tag.startsWith('ja-')) return 'shift_jis'
  if (tag === 'ko' || tag.startsWith('ko-')) return 'euc-kr'
  return undefined
}

/**
 * Slice-edge context for {@link decodeCollectedOutput}. Only edges that can
 * legitimately split a multi-byte UTF-8 sequence (head eviction / mid-stream
 * offset at the start, or an unsealed stream at the end) may strip boundary
 * bytes before strict UTF-8 validation.
 */
export interface DecodeCollectedOutputOptions {
  /** Allow leading UTF-8 continuation bytes when the slice starts mid-stream or after head truncation. */
  readonly splitStart?: boolean
  /** Allow an incomplete trailing UTF-8 sequence when the stream has not yet reached EOF. */
  readonly splitEnd?: boolean
}

/** Count a trailing UTF-8 prefix that can still become a complete character. */
function pendingUtf8Bytes(bytes: Buffer): number {
  for (let count = 1; count <= Math.min(3, bytes.length); count++) {
    const lead = bytes.readUInt8(bytes.length - count)
    if ((lead & 0xc0) === 0x80) continue
    if (lead < 0xc2 || lead > 0xf4) return 0
    const width = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4
    if (count >= width) return 0
    if (count > 1) {
      const second = bytes.readUInt8(bytes.length - count + 1)
      if ((lead === 0xe0 && second < 0xa0) || (lead === 0xed && second >= 0xa0)
        || (lead === 0xf0 && second < 0x90) || (lead === 0xf4 && second >= 0x90)) return 0
    }
    return count
  }
  return 0
}

/** Retain an unfinished codepage character if the final line cannot be UTF-8. */
function pendingOutputBytes(bytes: Buffer, fallbackEncoding?: string): number {
  const utf8 = pendingUtf8Bytes(bytes)
  if (fallbackEncoding === undefined) return utf8
  const line = bytes.subarray(bytes.lastIndexOf(0x0a) + 1)
  if (isUtf8(line.subarray(0, line.length - utf8))) return utf8

  // GB18030 can buffer three bytes. Feed only that suffix one byte at a time.
  const decoder = new TextDecoder(fallbackEncoding, { fatal: true })
  const start = Math.max(0, line.length - 3)
  let pending = 0
  try {
    decoder.decode(line.subarray(0, start), { stream: true })
    for (let i = start; i < line.length; i++) {
      const text = decoder.decode(line.subarray(i, i + 1), { stream: true })
      pending = text.length === 0 ? pending + 1 : 0
    }
  } catch {
    // Invalid in both encodings. Leave the lossy UTF-8 decoder in charge.
    return utf8
  }
  return pending
}

/**
 * Detect a buffer that is valid UTF-8 everywhere except an incomplete
 * multi-byte character split across an explicitly permitted slice boundary.
 */
function isEdgeSplitUtf8(bytes: Buffer, splitStart: boolean, splitEnd: boolean): boolean {
  let start = 0
  if (splitStart) {
    while (start < bytes.length && start < 3 && (bytes.readUInt8(start) & 0xc0) === 0x80) start++
  }
  const end = bytes.length - (splitEnd ? pendingUtf8Bytes(bytes) : 0)
  if (start === 0 && end === bytes.length) return false
  try {
    strictUtf8Decoder.decode(bytes.subarray(start, end))
    return true
  } catch {
    // Interior bytes also failed strict UTF-8 validation.
    return false
  }
}

/**
 * Decode collected subprocess output bytes as UTF-8, falling back line-by-line
 * to a Windows OEM/ANSI encoding only when bytes fail strict UTF-8 validation
 * inside the stream (not merely at a permitted truncated or open slice edge).
 * Lines that are valid UTF-8 remain UTF-8 even in mixed-encoding output; bytes
 * invalid in both encodings fall back to lossy UTF-8.
 * @param bytes - raw output slice to decode.
 * @param fallbackEncoding - optional Windows TextDecoder encoding name.
 * @param options - which slice edges may carry a split multi-byte UTF-8 character.
 * @returns decoded text.
 */
export function decodeCollectedOutput(
  bytes: Buffer,
  fallbackEncoding?: string,
  options?: DecodeCollectedOutputOptions,
): string {
  if (fallbackEncoding === undefined || bytes.length === 0) return bytes.toString('utf8')
  try {
    return strictUtf8Decoder.decode(bytes)
  } catch {
    // Non-UTF-8 bytes present; distinguish a permitted edge-split UTF-8 slice from Windows codepage output.
  }
  const splitStart = options?.splitStart === true
  const splitEnd = options?.splitEnd === true
  if ((splitStart || splitEnd) && isEdgeSplitUtf8(bytes, splitStart, splitEnd)) return bytes.toString('utf8')
  const fallbackDecoder = new TextDecoder(fallbackEncoding, { fatal: true })
  let decoded = ''
  let offset = 0
  while (offset < bytes.length) {
    const newline = bytes.indexOf(0x0a, offset)
    const end = newline === -1 ? bytes.length : newline + 1
    const segment = bytes.subarray(offset, end)
    offset = end
    try {
      decoded += strictUtf8Decoder.decode(segment)
    } catch {
      // Segment failed strict UTF-8; try the Windows OEM/ANSI codepage before lossy UTF-8.
      try {
        decoded += fallbackDecoder.decode(segment)
      } catch {
        // Segment is invalid in both UTF-8 and the fallback codepage; preserve lossy UTF-8.
        decoded += segment.toString('utf8')
      }
    }
  }
  return decoded
}

/**
 * Collects one stream with a bounded in-memory tail. With spill options, on
 * first overflow a spill file is created and every chunk (including those
 * already collected) is appended there while the full stream remains within
 * the cap; without them, only the in-memory tail is ever retained (the
 * diagnostic-tail shape — a language server's stderr).
 *
 * Spilling is best-effort: a spill open or write failure discards the spill,
 * reports once through {@link SpillOptions.onFailure}, and never interrupts
 * in-memory collection, because `push()` runs inside the stream's `'data'`
 * listener where a thrown error would become an uncaught exception.
 *
 * Tail-keep rationale (pi/OpenCode): errors and final results cluster at the
 * end of command output; the spill file covers the head.
 */
export class OutputCollector {
  private chunks: Buffer[] = []
  private bytes = 0
  private dropped = false
  private sealed = false
  private spillFd: number | undefined
  private spillFile: string | undefined
  private spillDisabled: boolean
  /** Total bytes ever pushed (not just retained). */
  private total = 0

  /**
   * @param maxBytes - in-memory tail cap in bytes.
   * @param label - stream label used in spill file names and failure reports.
   * @param spill - spill storage; omit for tail-only collection.
   * @param fallbackEncoding - optional Windows OEM/ANSI TextDecoder name for non-UTF-8 output lines.
   */
  constructor(
    private readonly maxBytes: number,
    private readonly label: string,
    private readonly spill: SpillOptions | undefined,
    private readonly fallbackEncoding: string | undefined = windowsFallbackEncoding(),
  ) {
    this.spillDisabled = spill === undefined
  }

  /**
   * Ingest one stream chunk, counting it toward the whole-stream total. On
   * first overflow of the in-memory cap a spill file is opened (when spilling
   * is enabled) and every chunk (already-collected ones included) is appended
   * there from then on; the in-memory tail then drops whole chunks from its
   * head (or the head of a single over-cap chunk) until it fits the cap again.
   * @param chunk - the raw bytes from one stream 'data' event.
   */
  push(chunk: Buffer): void {
    this.total += chunk.length
    const overflows = this.bytes + chunk.length > this.maxBytes
    const spill = this.spill
    if (spill !== undefined && !this.spillDisabled && (overflows || this.spillFd !== undefined)) this.spillAll(spill, chunk)
    this.chunks.push(chunk)
    this.bytes += chunk.length
    while (this.bytes > this.maxBytes) {
      const head = this.chunks[0] as Buffer
      const excess = this.bytes - this.maxBytes
      if (head.length <= excess) {
        // Drop the whole head chunk (length ≥ 1 is guaranteed while over cap).
        this.chunks.shift()
        this.bytes -= head.length
      } else {
        // Trim the head so the retained window is byte-exact at the cap — a
        // diagnostic tail (an LSP server's stderr) must hold the LAST
        // maxBytes regardless of how the stream was chunked.
        const tail = head.subarray(excess)
        this.chunks[0] = head.buffer.byteLength > Math.max(this.maxBytes, Buffer.poolSize)
          ? Buffer.from(tail)
          : tail
        this.bytes -= excess
      }
      this.dropped = true
    }
  }

  /**
   * Open the spill file lazily and append `chunk` (and any prior chunks once).
   * Runs inside the stream's `'data'` listener, so every filesystem failure is
   * contained here: the spill is discarded, reported once, and collection
   * continues with the in-memory tail alone.
   */
  private spillAll(spill: SpillOptions, chunk: Buffer): void {
    if (this.total > spill.maxBytes) {
      this.discardSpill()
      return
    }
    try {
      if (this.spillFd === undefined) {
        // Random suffix + O_EXCL + no-follow-equivalent ('wx' fails on any
        // existing path, symlink or not) + owner-only mode: defeats spill-path
        // prediction and symlink planting in shared tmp dirs. The path is
        // published only once the open succeeded, so a failed open (EEXIST on a
        // planted entry included) never lets discardSpill unlink a path this
        // process did not create.
        const file = join(
          spill.dir,
          `dsh-subprocess-${process.pid}-${randomBytes(12).toString('hex')}-${this.label}.log`,
        )
        const fd = openSync(file, 'wx', 0o600)
        this.spillFile = file
        this.spillFd = fd
        for (const prior of this.chunks) this.writeSpillChunk(fd, prior)
      }
      this.writeSpillChunk(this.spillFd, chunk)
    } catch (error) {
      // ENOENT (spill directory removed by a temp cleaner), EACCES/EPERM,
      // EMFILE, or ENOSPC: the spill file is a recovery aid, not a
      // precondition of collection.
      this.discardSpill()
      try {
        spill.onFailure(error, this.label)
      } catch (reporterFailure) {
        // The reporter runs inside the stream listener too; a failing logger
        // must not become the uncaught exception this path exists to prevent.
        process.stderr.write(`dsh-subprocess-local: spill failure reporter threw: ${String(reporterFailure)}\n`)
      }
    }
  }

  /** Complete one append or let spillAll discard an incomplete recovery file. */
  private writeSpillChunk(fd: number, chunk: Buffer): void {
    let offset = 0
    while (offset < chunk.length) {
      const written = writeSync(fd, chunk, offset, chunk.length - offset)
      if (written === 0) throw new Error('Subprocess spill write made no progress.')
      offset += written
    }
  }

  /** Stop spilling and remove the file once it can no longer hold the complete stream. */
  private discardSpill(): void {
    const fd = this.spillFd
    const file = this.spillFile
    this.spillFd = undefined
    this.spillFile = undefined
    this.spillDisabled = true
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // The OS releases the descriptor number even when close fails; retrying
        // later in seal() could close an unrelated descriptor that reused it.
      }
    }
    if (file !== undefined) {
      try {
        unlinkSync(file)
      } catch {
        // A failed unlink leaves at most maxSpillBytes behind, never an unbounded file.
      }
    }
  }

  /**
   * Incremental read in whole-stream byte coordinates: returns everything
   * pushed since `fromByte`. Until EOF, an incomplete UTF-8 or fallback character
   * stays at the next read offset. When `fromByte` has already slid out of the
   * in-memory tail window, the read is `lossy` — it returns the whole
   * retained tail and the gap is only recoverable from the spill file.
   * @param fromByte - whole-stream offset to resume from (a prior read's `nextOffset`; 0 for the first read).
   * @returns the delta text, the offset for the next read, the `lossy` flag, and the spill path when one was created.
   */
  readFrom(fromByte: number): { text: string; nextOffset: number; lossy: boolean; spillPath?: string } {
    const windowStart = this.total - this.bytes
    const buffer = Buffer.concat(this.chunks)
    const lossy = fromByte < windowStart
    const start = lossy ? 0 : fromByte - windowStart
    const slice = buffer.subarray(start)
    const pending = this.sealed ? 0 : pendingOutputBytes(slice, this.fallbackEncoding)
    const prefix = buffer.subarray(0, start)
    const splitStart = start === 0
      ? windowStart > 0
      : pendingUtf8Bytes(prefix) > 0 && pendingOutputBytes(prefix, this.fallbackEncoding) > 0
    return {
      text: decodeCollectedOutput(slice.subarray(0, slice.length - pending), this.fallbackEncoding, {
        splitStart,
      }),
      nextOffset: this.total - pending,
      lossy,
      ...this.spillFile !== undefined ? { spillPath: this.spillFile } : {},
    }
  }

  /**
   * Copy the retained raw tail with its position in the complete observed stream.
   * @returns independent tail bytes and the total byte count before truncation.
   */
  snapshot(): { bytes: Buffer; totalBytes: number } {
    return { bytes: Buffer.concat(this.chunks), totalBytes: this.total }
  }

  /**
   * Close the spill file once the stream has ended. A failed close (delayed
   * writeback fault) stops advertising the spill path — the file may be
   * missing its tail — while every in-memory read keeps working. Idempotent;
   * the spawn path seals both collectors at settlement so reads after exit
   * never point at a still-open file.
   */
  seal(): void {
    this.sealed = true
    if (this.spillFd === undefined) return
    try {
      closeSync(this.spillFd)
    } catch {
      // A delayed writeback failure makes the spill unreliable; keep the
      // in-memory result but stop advertising that file.
      this.spillFile = undefined
    }
    this.spillFd = undefined
  }

  /**
   * Seal the spill file and return the final output.
   * @returns the final collected output: tail text, truncation flag, and the spill path when intact.
   */
  finalize(): CollectedOutput {
    this.seal()
    return {
      text: decodeCollectedOutput(Buffer.concat(this.chunks), this.fallbackEncoding, {
        splitStart: this.dropped,
        splitEnd: false,
      }),
      truncated: this.dropped,
      ...this.spillFile !== undefined ? { spillPath: this.spillFile } : {},
    }
  }
}
