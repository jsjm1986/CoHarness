/**
 * Atomic whole-file replacement for the JSON backend.
 *
 * Publish protocol: write a same-directory temp file, fsync it, then
 * `rename()` over the target. Rename is an atomic replace on POSIX and on
 * Windows (libuv maps it to `MoveFileExW(..., MOVEFILE_REPLACE_EXISTING)`),
 * and replacement is the intended semantic here — unlike the session-log
 * backend's link()+unlink() no-clobber protocol, a unit file has exactly one
 * writer per process and last-write-wins is correct. After the rename the
 * backend attempts to sync the containing directory on POSIX.
 * @module @deepseek-ai/dsh-storage-json/src/atomic
 */

import { mkdir, open, rename, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

const WINDOWS_TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const WINDOWS_RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80, 160, 320, 500, 500] as const

/** Optional overrides for deterministic testing of Windows atomic-rename retries. */
export interface RenameRetryOptions {
  /** Filesystem rename implementation; defaults to `node:fs/promises` `rename`. */
  readonly renameFile?: (from: string, to: string) => Promise<void>
  /** Platform identity controlling transient sharing-violation retries; defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform
  /** Millisecond backoff schedule between transient Windows retries. */
  readonly retryDelaysMs?: readonly number[]
}

function isTransientWindowsRenameError(error: unknown): boolean {
  return error instanceof Error
    && 'code' in error
    && typeof error.code === 'string'
    && WINDOWS_TRANSIENT_RENAME_CODES.has(error.code)
}

/**
 * Atomically replace `path` with `tmp`, retrying transient Windows sharing
 * violations (`EPERM`, `EACCES`, `EBUSY`) while a concurrent reader or scanner
 * releases its file handle.
 * @param tmp - Same-directory temporary file path.
 * @param path - Absolute target file path to replace.
 * @param options - Optional rename, platform, and retry-schedule overrides.
 * @returns Resolution once the replacement directory entry is committed.
 */
export async function renameOverTarget(
  tmp: string,
  path: string,
  options: RenameRetryOptions = {},
): Promise<void> {
  const renameFile = options.renameFile ?? rename
  const platform = options.platform ?? process.platform
  const retryDelaysMs = options.retryDelaysMs ?? WINDOWS_RENAME_RETRY_DELAYS_MS
  for (let attempt = 0; ; attempt++) {
    try {
      await renameFile(tmp, path)
      return
    } catch (error) {
      const delay = retryDelaysMs[attempt]
      if (platform !== 'win32' || delay === undefined || !isTransientWindowsRenameError(error)) {
        throw error
      }
      await new Promise<void>((resolve) => { setTimeout(resolve, delay) })
    }
  }
}

/**
 * Create the storage directory and its missing parents.
 * @param path - directory that will contain a unit or its documents.
 * @returns after attempting to sync each newly created entry in its parent on POSIX.
 */
export async function ensureStorageDirectory(path: string): Promise<void> {
  const first = await mkdir(path, { recursive: true, mode: 0o700 })
  if (first === undefined || process.platform === 'win32') return
  const existing = dirname(resolve(first))
  let current = resolve(path)
  while (current !== existing && current !== dirname(current)) {
    current = dirname(current)
    try {
      await fsyncDirectory(current)
    } catch {
      // Some filesystems do not support directory sync. Still try the remaining parents.
    }
  }
}

async function cleanupAfterFailure(cleanup: () => Promise<void>): Promise<void> {
  try {
    await cleanup()
  } catch {
    // Preserve the original error if closing or removing the temporary file also fails.
  }
}

/**
 * Durably replace `path` with `data`.
 * Before replacement, the first failure propagates even if closing or
 * removing the temporary file also fails. A temporary file may remain.
 * @param path - Absolute target file path.
 * @param data - Full new file content.
 * @returns resolution once the replacement is committed; the post-commit
 *   directory fsync is best-effort, so a failure there weakens crash
 *   durability without rejecting.
 */
export async function writeAtomic(path: string, data: string): Promise<void> {
  const tmp = join(dirname(path), `.${randomUUID()}.tmp`)
  try {
    const handle = await open(tmp, 'wx', 0o600)
    try {
      await handle.writeFile(data, 'utf8')
      await handle.sync()
    } catch (error) {
      await cleanupAfterFailure(() => handle.close())
      throw error
    }
    await handle.close()
    await renameOverTarget(tmp, path)
  } catch (error) {
    await cleanupAfterFailure(() => rm(tmp, { force: true }))
    throw error
  }
  try {
    await fsyncDirectory(dirname(path))
  } catch {
    // The rename already committed the new directory entry; rejecting now
    // would fork memory from media, because the caller rolls its in-memory
    // state back while the file on disk keeps the new value.
  }
}

/**
 * fsync a POSIX directory so a just-renamed or just-unlinked entry is crash-durable.
 * @param path - absolute directory path.
 * @returns resolution after the directory is synced, or immediately on Windows.
 */
/* v8 ignore start -- Windows rejects O_RDONLY directory opens; POSIX coverage exercises this. */
export async function fsyncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return
  const handle = await open(path, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}
/* v8 ignore stop */
