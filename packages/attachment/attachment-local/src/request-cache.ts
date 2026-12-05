/** Bounded, disposable request-image cache shared by attachment providers using one home. */
import { randomUUID } from 'node:crypto'
import { lstat, lutimes, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'

/** Disk capacity, entry capacity and maximum idle time for completed variants. */
export interface RequestImageCacheLimits {
  readonly maxBytes: number
  readonly maxEntries: number
  readonly ttlMs: number
}

/** Defaults for cached transformations; durable attachments use their separate store. */
export const DEFAULT_REQUEST_IMAGE_CACHE_LIMITS: RequestImageCacheLimits = Object.freeze({
  maxBytes: 128 * 1024 * 1024,
  maxEntries: 512,
  ttlMs: 7 * 24 * 60 * 60 * 1000,
})

const SHARD = /^[0-9a-f]{2}$/u
const VARIANT = /^[0-9a-f]{64}$/u
const STAGED = /^[0-9a-f]{64}\.[0-9a-f-]{36}\.tmp$/u

interface CachedFile {
  readonly path: string
  readonly size: number
  readonly touched: number
  readonly temporary: boolean
}

/** Own writes and eviction for one request-image disk cache. */
export class RequestImageCache {
  private readonly directory: string
  private readonly lock: string

  /**
   * @param root - absolute attachment cache root.
   * @param limits - resolved positive capacity and retention limits.
   * @param report - optional sink for operational cache failures.
   */
  constructor(root: string, private readonly limits = DEFAULT_REQUEST_IMAGE_CACHE_LIMITS,
    private readonly report?: (error: unknown) => void,
  ) {
    this.directory = join(root, 'request-images')
    this.lock = join(this.directory, '.budget')
  }

  /**
   * Locate one already-derived variant digest.
   * @param hash - verified hexadecimal variant digest.
   * @returns its cache path within a canonical shard directory.
   */
  path(hash: string): string { return join(this.directory, hash.slice(0, 2), hash) }

  /**
   * Check capacity and idle age before consuming cached bytes.
   * @param path - selected variant path.
   * @returns whether a regular cache file may be read.
   */
  async usable(path: string): Promise<boolean> {
    try {
      await this.verifyDirectory(this.directory)
      await this.verifyDirectory(dirname(path))
      const file = await lstat(path)
      return file.isFile() && file.size <= this.limits.maxBytes && file.mtimeMs + this.limits.ttlMs > Date.now()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.report?.(error)
      return false
    }
  }

  /**
   * Refresh an already verified hit before it competes for eviction.
   * @param path - selected variant path.
   * @returns after refreshing access time or allowing a concurrent eviction to stand.
   */
  async touch(path: string): Promise<void> {
    try {
      const now = new Date()
      await lutimes(path, now, now)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.report?.(error)
    }
  }

  /**
   * Publish a verified variant after making room under the shared writer lock.
   * @param path - exact variant path.
   * @param bytes - verified derived bytes; an oversize variant remains usable in memory.
   * @param signal - optional request cancellation.
   * @returns after the best-effort cache work settles.
   */
  async write(path: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    if (bytes.byteLength > this.limits.maxBytes) return
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      await this.verifyDirectory(this.directory)
      await withFileLock(this.lock, async () => {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 })
        await this.verifyDirectory(dirname(path))
        await this.evict({ path, size: bytes.byteLength })
        signal?.throwIfAborted()
        const temporary = `${path}.${randomUUID()}.tmp`
        try {
          await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx', ...(signal === undefined ? {} : { signal }) })
          signal?.throwIfAborted()
          await rename(temporary, path)
        } finally {
          await rm(temporary, { force: true })
        }
      }, signal === undefined ? undefined : { signal })
    } catch (error) {
      signal?.throwIfAborted()
      this.report?.(error)
    }
  }

  /** Enforce budgets and reclaim idle variants without creating a cache directory. */
  async sweep(): Promise<void> {
    try {
      await this.verifyDirectory(this.directory)
      await withFileLock(this.lock, () => this.evict())
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.report?.(error)
    }
  }

  private async verifyDirectory(path: string): Promise<void> {
    if (!(await lstat(path)).isDirectory()) throw new Error('The request-image cache requires real namespace directories.')
  }

  private async evict(incoming?: { readonly path: string; readonly size: number }): Promise<void> {
    const now = Date.now()
    const shards = await readdir(this.directory, { withFileTypes: true })
    const files = (await Promise.all(shards.filter(entry => entry.isDirectory() && SHARD.test(entry.name))
      .map(entry => this.filesIn(entry.name)))).flat()
    const retained = files.filter(file => !file.temporary && file.path !== incoming?.path)
    let count = retained.length + Number(incoming !== undefined)
    let size = retained.reduce((total, file) => total + file.size, incoming?.size ?? 0)
    for (const file of files) {
      if (file.temporary && file.touched + this.limits.ttlMs <= now) await rm(file.path, { force: true })
    }
    retained.sort((a, b) => a.touched - b.touched || a.path.localeCompare(b.path))
    for (const file of retained) {
      if (file.touched + this.limits.ttlMs > now && count <= this.limits.maxEntries && size <= this.limits.maxBytes) break
      await rm(file.path, { force: true })
      count -= 1
      size -= file.size
    }
  }

  private async filesIn(shard: string): Promise<CachedFile[]> {
    const result: CachedFile[] = []
    const directory = join(this.directory, shard)
    try {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.startsWith(shard)) continue
        const temporary = STAGED.test(entry.name)
        if (!temporary && !VARIANT.test(entry.name)) continue
        const path = join(directory, entry.name)
        try {
          const file = await lstat(path)
          if (file.isFile()) result.push({ path, size: file.size, touched: file.mtimeMs, temporary })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    return result
  }
}
