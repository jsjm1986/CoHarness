/** Grant matching and the JSONL-backed grant store for the VNC provider.
 * @module @deepseek-ai/dsh-remote-desktop-vnc/grants
 */

import { mkdir, readFile, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteDesktopError, RemoteDesktopGrantId } from '@deepseek-ai/dsh-remote-desktop'
import type {
  RemoteDesktopGrant,
  RemoteDesktopTarget,
} from '@deepseek-ai/dsh-remote-desktop'

/**
 * Identify an endpoint or grant file replacement even when its modification time is preserved.
 * @param file - local provider state file.
 * @returns device, inode, byte count and nanosecond modification/change timestamps; undefined only when absent.
 */
export async function remoteDesktopFileRevision(file: string): Promise<string | undefined> {
  try {
    const info = await stat(file, { bigint: true })
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * Live grants authorizing `{principal, target, sessionId?}` at `at`:
 * unrevoked rows matching the principal and target whose scope is either a
 * machine grant or an unexpired session grant for `sessionId`.
 * @param grants - the stored rows to filter.
 * @param principal - the caller principal to match.
 * @param target - the desktop target to match.
 * @param sessionId - the caller Session admitting session-scoped rows.
 * @param at - the timestamp session scopes are checked against.
 * @returns the unrevoked rows authorizing the request.
 */
export function matchingGrants(
  grants: readonly RemoteDesktopGrant[],
  principal: string,
  target: RemoteDesktopTarget,
  sessionId: SessionId | undefined,
  at: number,
): RemoteDesktopGrant[] {
  return grants.filter(g =>
    g.revokedAt === undefined
    && g.principal === principal
    && g.target.nodeId === target.nodeId
    && (g.target.desktop ?? '') === (target.desktop ?? '')
    && (g.scope.kind === 'machine'
      || (sessionId !== undefined && g.scope.sessionId === sessionId && g.scope.expiresAt > at)))
}

interface StoredGrant {
  id: string
  target: RemoteDesktopTarget
  principal: string
  level: 'view' | 'control'
  scope: RemoteDesktopGrant['scope']
  recording: boolean
  grantedBy: string
  createdAt: number
  revokedAt?: number
}

function grantRow(value: unknown): value is StoredGrant {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const { id, target, principal, level, scope, recording, grantedBy, createdAt, revokedAt } = value as Record<string, unknown>
  if (target === null || typeof target !== 'object' || scope === null || typeof scope !== 'object') return false
  const { nodeId, desktop } = target as Record<string, unknown>
  const { kind, sessionId, expiresAt } = scope as Record<string, unknown>
  return typeof id === 'string' && id !== ''
    && typeof nodeId === 'string' && nodeId !== ''
    && (desktop === undefined || typeof desktop === 'string')
    && typeof principal === 'string' && principal !== ''
    && (level === 'view' || level === 'control')
    && (kind === 'machine' || kind === 'session' && typeof sessionId === 'string' && sessionId !== '' && Number.isFinite(expiresAt))
    && typeof recording === 'boolean' && typeof grantedBy === 'string'
    && Number.isFinite(createdAt) && (revokedAt === undefined || Number.isFinite(revokedAt))
}

/**
 * Decode and brand a stored grant, retaining its audience and scope.
 * @param value - parsed grant from the file or Gateway response.
 * @param source - location for reporting a malformed grant.
 * @returns the typed grant row.
 */
export function parseGrant(value: unknown, source: string): RemoteDesktopGrant {
  if (!grantRow(value)) throw new RemoteDesktopError(`invalid grant row in ${source}`, 'REMOTE_DESKTOP_TRANSPORT')
  return { ...value, id: RemoteDesktopGrantId(value.id) }
}

function parseGrants(text: string, source: string): Map<string, RemoteDesktopGrant> {
  const next = new Map<string, RemoteDesktopGrant>()
  for (const [index, line] of text.split('\n').entries()) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const location = `${source} line ${index + 1}`
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      throw new RemoteDesktopError(`invalid JSON in ${location}`, 'REMOTE_DESKTOP_TRANSPORT')
    }
    const grant = parseGrant(parsed, location)
    next.set(grant.id, grant)
  }
  return next
}

/** Durable grant store: JSONL file, rewritten atomically on each mutation and
 * reloaded when an external writer (the deployment's grant administration
 * surface) changes the file. */
export class VncGrantStore {
  private readonly grants = new Map<string, RemoteDesktopGrant>()
  private seenRevision: string | undefined
  private pending: Promise<void> = Promise.resolve()

  private constructor(private readonly file: string) {}

  /**
   * Open the store. `':memory:'` opens an empty volatile store — a valid
   * choice for tests and an explicit opt-out of durability.
   * @param file - the JSONL store path, or `':memory:'`.
   * @returns the opened store with any durable rows loaded.
   */
  static async open(file: string): Promise<VncGrantStore> {
    const store = new VncGrantStore(file)
    if (file === ':memory:') return store
    await store.reload()
    return store
  }

  /**
   * Re-read when the file identity or metadata changes.
   * A failed reload keeps the last good rows and leaves the revision unconsumed,
   * so every call retries until the file parses again.
   */
  async refresh(): Promise<void> {
    await this.serialize(async () => {
      if (this.file === ':memory:') return
      const revision = await remoteDesktopFileRevision(this.file)
      if (revision === this.seenRevision) return
      await this.reload()
      this.seenRevision = revision
    })
  }

  private async read(): Promise<Map<string, RemoteDesktopGrant>> {
    let text: string
    try {
      text = await readFile(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      text = ''
    }
    return parseGrants(text, `remote-desktop grants file "${this.file}"`)
  }

  /**
   * Replace the in-memory snapshot with the latest committed Gateway rows.
   * @param text - the Gateway grant snapshot in JSONL format.
   */
  replaceSnapshot(text: string): void {
    this.publish(parseGrants(text, 'Gateway desktop grants'))
  }

  private publish(next: ReadonlyMap<string, RemoteDesktopGrant>): void {
    this.grants.clear()
    for (const [id, grant] of next) this.grants.set(id, grant)
  }

  private async reload(): Promise<void> {
    this.publish(await this.read())
  }

  /**
   * All stored rows, including revoked ones.
   * @returns every committed grant row.
   */
  all(): RemoteDesktopGrant[] {
    return [...this.grants.values()]
  }

  /**
   * Insert one grant row and persist.
   * @param grant - the committed row to append.
   */
  async insert(grant: RemoteDesktopGrant): Promise<void> {
    await this.mutate((next) => {
      next.set(grant.id, grant)
    })
  }

  /**
   * Apply a partial update to a stored row, persist, and return the result.
   * @param id - the grant row to update.
   * @param patch - the fields to apply; `id` cannot be rewritten.
   * @returns the updated row.
   */
  async update(id: RemoteDesktopGrantId, patch: Partial<Omit<StoredGrant, 'id'>>): Promise<RemoteDesktopGrant> {
    return this.mutate((next) => {
      const existing = next.get(id)
      if (!existing) {
        throw new RemoteDesktopError('remote-desktop grant not found', 'REMOTE_DESKTOP_GRANT_NOT_FOUND')
      }
      const updated = { ...existing, ...patch }
      next.set(id, updated)
      return updated
    })
  }

  private mutate<T>(operation: (next: Map<string, RemoteDesktopGrant>) => T): Promise<T> {
    return this.serialize(async () => {
      const commit = async (): Promise<T> => {
        const next = this.file === ':memory:' ? new Map(this.grants) : await this.read()
        const result = operation(next)
        await this.persist(next)
        this.publish(next)
        return result
      }
      if (this.file === ':memory:') return commit()
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
      return withFileLock(this.file, commit)
    })
  }

  /** Serialize reloads and writes; a rejected write does not block the next operation. */
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation)
    this.pending = result.then(() => {}, () => {})
    return result
  }

  private async persist(grants: ReadonlyMap<string, RemoteDesktopGrant>): Promise<void> {
    if (this.file === ':memory:') return
    const body = [...grants.values()].map(g => JSON.stringify(g)).join('\n') + '\n'
    await writeFileAtomic(this.file, body, { dirMode: 0o700, mode: 0o600 })
    // Seen revision is not advanced: an external writer landing between the
    // rename and the next refresh must still be picked up.
  }
}
