/**
 * Revision-fenced, bounded in-memory cache for hot per-stream collaboration
 * authorization reads on the Gateway.
 *
 * Every entry is fenced to the exact `accessMonitor.currentRevision()` observed
 * before its query, bounded by both size and a short safety TTL, and explicitly
 * invalidated on local session mutations (`append` materialization, `remove`,
 * `setVisibility`) and any access invalidation event. When the access monitor
 * is absent or unavailable, every read bypasses the cache (fail-closed).
 */

import type { RuntimeId } from './runtime-catalog.ts'

/** Cached collaboration metadata returned for one readable Session. */
export interface CachedReadableSession {
  readonly visibility: 'project' | 'private'
  readonly projectId: number
}

/** Coordinates identifying one user's project Runtime read cache slice. */
export interface ReadableCacheKey {
  readonly organizationId: string
  readonly runtimeId: RuntimeId
  readonly projectId: number
  readonly userId: number
}

/** Optional narrowing scope for explicit cache invalidation. */
export interface CollaborationReadCacheInvalidation {
  readonly projectId?: number
  readonly runtimeId?: RuntimeId
  readonly userId?: number
}

interface ComputerUseEntry {
  readonly allowed: boolean
  readonly expiresAt: number
}

interface SessionEntry {
  readonly projectId: number
  readonly runtimeId: RuntimeId
  readonly userId: number
  readonly result: CachedReadableSession | null
  readonly expiresAt: number
}

const DEFAULT_TTL_MS = 2_000
const DEFAULT_MAX_COMPUTER_USE_ENTRIES = 4_096
const DEFAULT_MAX_SESSION_ENTRIES = 8_192

/** Bounded, revision-fenced read cache shared across runtime API calls on one Gateway. */
export class CollaborationReadCache {
  private lastRevision: bigint | undefined
  private epoch = 0
  private readonly computerUse = new Map<string, ComputerUseEntry>()
  private readonly computerUseInflight = new Map<string, Promise<boolean>>()
  private readonly sessions = new Map<string, SessionEntry>()
  private readonly sessionsInflight = new Map<string, Promise<ReadonlyMap<string, CachedReadableSession>>>()

  /**
   * Create a bounded collaboration read cache.
   * @param options - optional TTL, entry bounds, and clock override for deterministic tests.
   */
  constructor(private readonly options: {
    readonly ttlMs?: number
    readonly maxComputerUseEntries?: number
    readonly maxSessionEntries?: number
    readonly now?: () => number
  } = {}) {}

  private get ttlMs(): number { return this.options.ttlMs ?? DEFAULT_TTL_MS }
  private get maxComputerUseEntries(): number { return this.options.maxComputerUseEntries ?? DEFAULT_MAX_COMPUTER_USE_ENTRIES }
  private get maxSessionEntries(): number { return this.options.maxSessionEntries ?? DEFAULT_MAX_SESSION_ENTRIES }
  private now(): number { return this.options.now?.() ?? Date.now() }

  private syncRevision(revision: bigint): void {
    if (this.lastRevision === revision) return
    this.lastRevision = revision
    this.epoch += 1
    this.computerUse.clear()
    this.sessions.clear()
  }

  /**
   * Drop cached entries affected by an access, visibility, or session lifecycle change.
   * @param scope - optional project, runtime, or user scope; omitting every field clears all entries.
   */
  invalidate(scope?: CollaborationReadCacheInvalidation): void {
    this.epoch += 1
    if (scope === undefined || (scope.projectId === undefined && scope.runtimeId === undefined && scope.userId === undefined)) {
      this.computerUse.clear()
      this.sessions.clear()
      return
    }
    if (scope.userId !== undefined) {
      const suffix = `:${String(scope.userId)}`
      for (const key of this.computerUse.keys()) {
        if (key.endsWith(suffix)) this.computerUse.delete(key)
      }
    }
    for (const [key, entry] of this.sessions) {
      if (scope.projectId !== undefined && entry.projectId !== scope.projectId) continue
      if (scope.runtimeId !== undefined && entry.runtimeId !== scope.runtimeId) continue
      if (scope.userId !== undefined && entry.userId !== scope.userId) continue
      this.sessions.delete(key)
    }
  }

  /**
   * Resolve whether a user may use the owning computer under the current access revision.
   * @param revision - live monitor revision; `undefined` bypasses the cache fail-closed.
   * @param organizationId - organization UUID.
   * @param userId - public numeric user id.
   * @param loader - authoritative PostgreSQL check run on cache miss.
   * @returns whether computer use is currently admitted for that user.
   */
  async checkComputerUse(
    revision: bigint | undefined,
    organizationId: string,
    userId: number,
    loader: () => Promise<boolean>,
  ): Promise<boolean> {
    if (revision === undefined) return loader()
    this.syncRevision(revision)
    const now = this.now()
    const key = `${organizationId}:${String(userId)}`
    const cached = this.computerUse.get(key)
    if (cached !== undefined && cached.expiresAt > now) {
      this.computerUse.delete(key)
      this.computerUse.set(key, cached)
      return cached.allowed
    }
    if (cached !== undefined) this.computerUse.delete(key)
    const startEpoch = this.epoch
    const inflightKey = `${revision.toString()}:${String(startEpoch)}:${key}`
    const existing = this.computerUseInflight.get(inflightKey)
    if (existing !== undefined) return existing
    const pending = loader().then((allowed) => {
      if (this.lastRevision === revision && this.epoch === startEpoch) {
        this.putComputerUse(key, { allowed, expiresAt: this.now() + this.ttlMs })
      }
      return allowed
    }).finally(() => {
      if (this.computerUseInflight.get(inflightKey) === pending) this.computerUseInflight.delete(inflightKey)
    })
    this.computerUseInflight.set(inflightKey, pending)
    return pending
  }

  /**
   * Resolve readable Session metadata for one user and project Runtime under the current access revision.
   * @param revision - live monitor revision; `undefined` bypasses the cache fail-closed.
   * @param key - organization, Runtime, project, and user scope.
   * @param sessionIds - requested Session ids.
   * @param loader - authoritative PostgreSQL query run only for uncached Session ids.
   * @returns map of readable Session ids to their inherited visibility and project metadata.
   */
  async resolveReadableSessions(
    revision: bigint | undefined,
    key: ReadableCacheKey,
    sessionIds: readonly string[],
    loader: (uncachedIds: readonly string[]) => Promise<ReadonlyMap<string, CachedReadableSession>>,
  ): Promise<Map<string, CachedReadableSession>> {
    if (sessionIds.length === 0) return new Map()
    if (revision === undefined) return new Map(await loader(sessionIds))
    this.syncRevision(revision)
    const now = this.now()
    const prefix = `${key.organizationId}:${key.runtimeId}:${String(key.projectId)}:${String(key.userId)}:`
    const resolved = new Map<string, CachedReadableSession>()
    const missing: string[] = []
    const seenMissing = new Set<string>()
    for (const sessionId of sessionIds) {
      const entryKey = `${prefix}${sessionId}`
      const cached = this.sessions.get(entryKey)
      if (cached !== undefined && cached.expiresAt > now) {
        this.sessions.delete(entryKey)
        this.sessions.set(entryKey, cached)
        if (cached.result !== null) resolved.set(sessionId, cached.result)
      } else {
        if (cached !== undefined) this.sessions.delete(entryKey)
        if (!seenMissing.has(sessionId)) {
          seenMissing.add(sessionId)
          missing.push(sessionId)
        }
      }
    }
    if (missing.length === 0) return resolved
    const startEpoch = this.epoch
    const sortedKey = missing.length === 1 ? (missing[0] ?? '') : [...missing].sort().join('\u0000')
    const inflightKey = `${revision.toString()}:${String(startEpoch)}:${prefix}${sortedKey}`
    let pending = this.sessionsInflight.get(inflightKey)
    if (pending === undefined) {
      pending = loader(missing).then((loaded) => {
        if (this.lastRevision === revision && this.epoch === startEpoch) {
          const expiresAt = this.now() + this.ttlMs
          for (const sessionId of missing) {
            this.putSession(`${prefix}${sessionId}`, {
              projectId: key.projectId,
              runtimeId: key.runtimeId,
              userId: key.userId,
              result: loaded.get(sessionId) ?? null,
              expiresAt,
            })
          }
        }
        return loaded
      }).finally(() => {
        if (this.sessionsInflight.get(inflightKey) === pending) this.sessionsInflight.delete(inflightKey)
      })
      this.sessionsInflight.set(inflightKey, pending)
    }
    const loaded = await pending
    for (const [sessionId, metadata] of loaded) resolved.set(sessionId, metadata)
    return resolved
  }

  private putComputerUse(key: string, entry: ComputerUseEntry): void {
    this.computerUse.delete(key)
    while (this.computerUse.size >= this.maxComputerUseEntries) {
      const oldest = this.computerUse.keys().next().value
      if (oldest === undefined) break
      this.computerUse.delete(oldest)
    }
    this.computerUse.set(key, entry)
  }

  private putSession(key: string, entry: SessionEntry): void {
    this.sessions.delete(key)
    while (this.sessions.size >= this.maxSessionEntries) {
      const oldest = this.sessions.keys().next().value
      if (oldest === undefined) break
      this.sessions.delete(oldest)
    }
    this.sessions.set(key, entry)
  }
}
