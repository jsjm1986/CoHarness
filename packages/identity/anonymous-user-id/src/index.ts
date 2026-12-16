/**
 * Per-harness-home anonymous user id shared by telemetry and feedback.
 *
 * The id is a random UUID persisted as a bare line in `.anonymous-user-id` inside the
 * harness home resolved by {@link resolveDshHome} (`$DSH_HOME` > `~/.dsh`),
 * and never derived from the hostname, network address, git remote, or any
 * other identifying source. Processes sharing a harness home reuse its persisted
 * id. If persistence fails, a process can retain its own id for that run.
 * Deleting the file mints a fresh identity on the next launch.
 *
 * Reads and writes are synchronous so boot-time and command consumers can
 * use one API. The result is memoized per resolved file path: one process
 * touches the disk once, and a file deleted mid-run keeps the process's id
 * until the next launch.
 *
 * @module @deepseek-ai/dsh-anonymous-user-id
 */

import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Branded } from '@deepseek-ai/dsh-brand'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { registerManagedDataPath } from '@deepseek-ai/dsh-managed-data'

/** A harness-home-scoped anonymous user id (random UUID v4). */
export type AnonymousUserId = Branded<'AnonymousUserId'>

/** File inside the harness home storing the id: a bare UUID line, no wrapper format. */
export const ANONYMOUS_USER_ID_FILE_NAME = '.anonymous-user-id'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Ambient hooks for locating and generating the id; every field has a default. */
export interface AnonymousUserIdOptions {
  /** Environment consulted for `DSH_HOME`; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv
  /** UUID generator; defaults to `crypto.randomUUID` (test hook). */
  randomUUID?: () => string
}

/** Process-lifetime memo keyed by resolved file path, so distinct test homes never share an id. */
const memo = new Map<string, { id: AnonymousUserId; inventory: string | undefined }>()

type PersistedId =
  | { kind: 'present'; id: AnonymousUserId }
  | { kind: 'corrupt'; dev: bigint; ino: bigint }
  | { kind: 'missing' | 'unavailable' }

/** The anonymous ID is read from an opened regular file with the observed identity. */
function readPersistedId(file: string): PersistedId {
  try {
    const entry = lstatSync(file, { bigint: true, throwIfNoEntry: false })
    if (entry === undefined) return { kind: 'missing' }
    if (!entry.isFile()) return { kind: 'unavailable' }
    const handle = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    try {
      const opened = fstatSync(handle, { bigint: true })
      if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) return { kind: 'unavailable' }
      const value = readFileSync(handle, 'utf8').trim()
      return UUID_PATTERN.test(value)
        ? { kind: 'present', id: value as AnonymousUserId }
        : { kind: 'corrupt', dev: opened.dev, ino: opened.ino }
    } finally { closeSync(handle) }
  } catch {
    // Unreadable files leave identity persistence best-effort for this run.
    return { kind: 'unavailable' }
  }
}

/** Publish a complete private UUID line or adopt the winner of first creation. */
function persistId(file: string, created: AnonymousUserId): AnonymousUserId {
  const temporary = `${file}.${randomUUID()}.tmp`
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const handle = openSync(temporary, 'wx', 0o600)
  try {
    try { writeFileSync(handle, `${created}\n`, 'utf8') } finally { closeSync(handle) }
    const current = readPersistedId(file)
    if (current.kind === 'present') return current.id
    if (current.kind === 'missing') linkSync(temporary, file)
    if (current.kind === 'corrupt') {
      const latest = lstatSync(file, { bigint: true })
      if (latest.isFile() && latest.dev === current.dev && latest.ino === current.ino) renameSync(temporary, file)
    }
    return created
  } finally { rmSync(temporary, { force: true }) }
}

/**
 * Return the harness home's anonymous user id, creating and persisting one on
 * first use. A concurrent first launch publishes a complete file, and the
 * losing process reads the winner's ID. Persistence is
 * best-effort — a write failure (read-only home) still returns a usable id
 * for the current run so feedback and telemetry are never blocked. Managed
 * deployments record ownership on first lookup and when the explicitly
 * selected inventory changes; an unreadable inventory rejects that admission.
 * @param options - home-location and UUID-generation seams.
 * @returns the stable per-harness-home anonymous user id.
 */
export function getOrCreateAnonymousUserId(options: AnonymousUserIdOptions = {}): AnonymousUserId {
  const environment = options.env ?? process.env
  const file = join(resolveDshHome(undefined, environment), ANONYMOUS_USER_ID_FILE_NAME)
  const inventory = environment.DSH_MANAGED_DATA_MANIFEST
  const cached = memo.get(file)
  if (cached !== undefined && cached.inventory === inventory) return cached.id
  registerManagedDataPath({ owner: '@deepseek-ai/dsh-anonymous-user-id', kind: 'file', path: file }, inventory)
  if (cached !== undefined) {
    cached.inventory = inventory
    return cached.id
  }

  const persisted = readPersistedId(file)
  let id: AnonymousUserId
  if (persisted.kind === 'present') id = persisted.id
  else {
    const generate = options.randomUUID ?? randomUUID
    const created = generate() as AnonymousUserId
    try {
      id = persisted.kind === 'unavailable' ? created : persistId(file, created)
    } catch {
      // A concurrent publisher may already have committed; read its complete ID.
      const winner = readPersistedId(file)
      id = winner.kind === 'present' ? winner.id : created
    }
  }
  memo.set(file, { id, inventory })
  return id
}
