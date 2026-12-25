/**
 * Tiered repeat-visit local hydration for Gateway-authenticated Web sessions.
 *
 * - Tier 1 (`localStorage`): compact shell snapshot (workspaces, archive/pin
 *   sets, and the 50 most recent session summaries/titles) keyed strictly by
 *   `(principalId, runtimeId, scope)` for instant sidebar paint before live
 *   WebSocket baselines arrive.
 * - Tier 2 (`IndexedDB`): bounded tail snapshots of the 25 most recent
 *   sessions, enabled by default for personal spaces and policy-gated for
 *   project spaces. Every rehydrated tail is marked `stale: true` so
 *   `Session.open()` renders immediately and reconciles via background SWR
 *   `repairGap()`.
 * - Security & isolation: 24-hour TTL on all records, foreign-principal sweeps
 *   on boot, and immediate full wipe triggered by `BrowserIdentityFence` on
 *   logout, revocation, or account switch.
 */
import type {
  HistoryEntry, HistoryOmittedSpan, SessionId, SessionSummary as WireSessionSummary, WorkspaceView,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { HistoryDetailState } from './sessions/conversation.ts'
import { MAX_WARM_TAIL_EVENTS, warmTailLastSeq, type WarmTailSnapshot } from './contract/warm-tail.ts'

/** Prefix shared with `BrowserIdentityFence` for immediate logout/account-switch wipes. */
export const LOCAL_HYDRATION_STORAGE_PREFIX = 'dsh.hydrate.v1.'

/** IndexedDB database name shared with `BrowserIdentityFence` for immediate full wipes. */
export const LOCAL_HYDRATION_IDB_NAME = 'dsh-hydrate-v1'

const IDB_STORE_NAME = 'tails'
const IDB_VERSION = 2

/** Maximum age of any locally cached shell or session-tail record (24 hours). */
export const LOCAL_HYDRATION_TTL_MS = 24 * 60 * 60 * 1000

/** Maximum workspaces stored in the Tier 1 shell snapshot. */
export const MAX_HYDRATED_WORKSPACES = 50

/** Maximum recent session summaries stored in the Tier 1 shell snapshot. */
export const MAX_HYDRATED_SESSIONS = 50

/** Maximum session tails retained per namespace in Tier 2 IndexedDB. */
export const MAX_HYDRATED_TAILS = 25

/** Serialized UTF-16 length guard per persisted tail entry (~512 KiB). */
const MAX_PERSISTED_TAIL_CHARS = 512 * 1024
const MAX_SHELL_CHARS = 64 * 1024

/** Strict identity namespace for local hydration records. */
export interface LocalHydrationScope {
  readonly principalId: number
  readonly runtimeId: string
  readonly kind: 'personal' | 'project'
  readonly projectId?: number
}

/** Compact Tier 1 shell snapshot persisted in `localStorage`. */
export interface LocalShellSnapshot {
  readonly version: 1
  readonly updatedAt: number
  readonly workspaces?: {
    readonly savedAt?: number
    readonly items: readonly WorkspaceView[]
    readonly archivedSessionIds: readonly SessionId[]
    readonly pinnedSessionIds: readonly SessionId[]
    readonly archiveRevision?: number
  }
  readonly sessions?: {
    readonly savedAt?: number
    readonly items: readonly WireSessionSummary[]
    readonly titles: Readonly<Record<string, string>>
  }
}

interface PersistedTailRecord {
  readonly key: string
  readonly namespace: string
  readonly sessionId: SessionId
  readonly updatedAt: number
  readonly entries: readonly HistoryEntry[]
  readonly hasMore: boolean
  readonly omittedSpans: readonly HistoryOmittedSpan[]
  readonly historyDetail: HistoryDetailState
}

/**
 * Derive the unique storage namespace for one `(principalId, runtimeId, scope)` tuple.
 * @param scope - verified account and Runtime scope.
 * @returns deterministic namespace string.
 */
export function hydrationNamespace(scope: LocalHydrationScope): string {
  const space = scope.kind === 'project' ? `project.${String(scope.projectId ?? 0)}` : 'personal'
  return `${String(scope.principalId)}.${scope.runtimeId}.${space}`
}

/**
 * Compute the `localStorage` key for one Tier 1 shell snapshot.
 * @param scope - verified account and Runtime scope.
 * @returns prefixed `localStorage` key.
 */
export function shellStorageKey(scope: LocalHydrationScope): string {
  return `${LOCAL_HYDRATION_STORAGE_PREFIX}${hydrationNamespace(scope)}`
}

/**
 * Decide whether Tier 2 IndexedDB session-tail persistence is allowed for a scope.
 * Personal spaces allow it by default; project spaces require explicit policy opt-in.
 * @param scope - verified account and Runtime scope.
 * @param options - optional project policy flag.
 * @returns true when recent session tails may be cached in IndexedDB.
 */
export function isLocalTailCacheAllowed(
  scope: LocalHydrationScope,
  options?: { readonly allowProjectLocalTailCache?: boolean },
): boolean {
  if (scope.kind === 'personal') return true
  return options?.allowProjectLocalTailCache === true
}

function safeLocalStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    // Restricted environments (sandboxed iframes / private contexts) throw on storage access.
    return undefined
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function freshTimestamp(value: unknown, now: number): value is number {
  return nonnegativeInteger(value) && value <= now + 60_000 && now - value <= LOCAL_HYDRATION_TTL_MS
}

function isWorkspace(value: unknown): value is WorkspaceView {
  return isObjectRecord(value) && typeof value.workspaceId === 'string' && typeof value.path === 'string'
    && typeof value.title === 'string' && typeof value.createdAt === 'string' && Number.isFinite(Date.parse(value.createdAt))
    && typeof value.updatedAt === 'string' && Number.isFinite(Date.parse(value.updatedAt))
    && Array.isArray(value.sessionIds) && value.sessionIds.every(id => typeof id === 'string')
}

function cachedSummary(value: unknown): WireSessionSummary | undefined {
  if (!isObjectRecord(value) || typeof value.sessionId !== 'string' || !nonnegativeInteger(value.updatedAt)
    || value.blank !== false || value.origin === 'subagent') return undefined
  return {
    sessionId: value.sessionId as SessionId, updatedAt: value.updatedAt, blank: false, running: false,
    ...(typeof value.cwd === 'string' ? { cwd: value.cwd } : {}),
    ...(typeof value.parentSessionId === 'string' ? { parentSessionId: value.parentSessionId as SessionId } : {}),
    ...(typeof value.agentPreset === 'string' ? { agentPreset: value.agentPreset } : {}),
    ...(value.visibility === 'private' || value.visibility === 'project' ? { visibility: value.visibility } : {}),
    ...(nonnegativeInteger(value.projectId) ? { projectId: value.projectId } : {}),
    ...(value.executionRestriction === 'recovery-read-only' ? { executionRestriction: value.executionRestriction } : {}),
  }
}

/**
 * Remove any Tier 1 shell records belonging to a different principal on a shared browser.
 * @param principalId - currently authenticated principal id.
 */
export function pruneForeignLocalHydration(principalId: number): void {
  const storage = safeLocalStorage()
  if (storage === undefined) return
  const ownPrefix = `${LOCAL_HYDRATION_STORAGE_PREFIX}${String(principalId)}.`
  const foreignKeys: string[] = []
  try {
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index)
      if (key !== null && key.startsWith(LOCAL_HYDRATION_STORAGE_PREFIX) && !key.startsWith(ownPrefix)) {
        foreignKeys.push(key)
      }
    }
    for (const key of foreignKeys) storage.removeItem(key)
  } catch { /* Storage iteration/removal failures never block boot. */ }
}

/**
 * Read and validate a Tier 1 shell snapshot from `localStorage`.
 * Expired or malformed records are deleted immediately.
 * @param scope - verified account and Runtime scope.
 * @param now - current epoch ms (injectable for deterministic tests).
 * @returns validated snapshot, or undefined on miss/expiry.
 */
export function readLocalShellSnapshot(scope: LocalHydrationScope, now = Date.now()): LocalShellSnapshot | undefined {
  const storage = safeLocalStorage()
  if (storage === undefined) return undefined
  const key = shellStorageKey(scope)
  let raw: string | null
  try {
    raw = storage.getItem(key)
  } catch {
    return undefined
  }
  if (raw === null) return undefined
  try {
    if (raw.length > MAX_SHELL_CHARS) { storage.removeItem(key); return undefined }
    const parsed: unknown = JSON.parse(raw)
    if (!isObjectRecord(parsed) || parsed.version !== 1 || !freshTimestamp(parsed.updatedAt, now)) {
      storage.removeItem(key)
      return undefined
    }
    let workspaces: LocalShellSnapshot['workspaces']
    const wsTime = isObjectRecord(parsed.workspaces) ? parsed.workspaces.savedAt ?? parsed.updatedAt : undefined
    if (freshTimestamp(wsTime, now) && isObjectRecord(parsed.workspaces) && Array.isArray(parsed.workspaces.items)) {
      const archivedSessionIds = Array.isArray(parsed.workspaces.archivedSessionIds)
        ? parsed.workspaces.archivedSessionIds.filter((id): id is SessionId => typeof id === 'string')
        : []
      const pinnedSessionIds = Array.isArray(parsed.workspaces.pinnedSessionIds)
        ? parsed.workspaces.pinnedSessionIds.filter((id): id is SessionId => typeof id === 'string')
        : []
      const archiveRevision = nonnegativeInteger(parsed.workspaces.archiveRevision)
        ? parsed.workspaces.archiveRevision
        : undefined
      workspaces = {
        savedAt: wsTime,
        items: parsed.workspaces.items.filter(isWorkspace).slice(0, MAX_HYDRATED_WORKSPACES),
        archivedSessionIds,
        pinnedSessionIds,
        ...(archiveRevision === undefined ? {} : { archiveRevision }),
      }
    }
    let sessions: LocalShellSnapshot['sessions']
    const listTime = isObjectRecord(parsed.sessions) ? parsed.sessions.savedAt ?? parsed.updatedAt : undefined
    if (freshTimestamp(listTime, now) && isObjectRecord(parsed.sessions) && Array.isArray(parsed.sessions.items)) {
      const items = parsed.sessions.items.slice(0, MAX_HYDRATED_SESSIONS)
        .flatMap(row => cachedSummary(row) ?? [])
      const ids = new Set(items.map(row => row.sessionId))
      const titles = Object.fromEntries(Object.entries(isObjectRecord(parsed.sessions.titles) ? parsed.sessions.titles : {})
        .filter((entry): entry is [string, string] => ids.has(entry[0] as SessionId) && typeof entry[1] === 'string' && entry[1] !== ''))
      sessions = { savedAt: listTime, items, titles }
    }
    return {
      version: 1,
      updatedAt: parsed.updatedAt,
      ...(workspaces === undefined ? {} : { workspaces }),
      ...(sessions === undefined ? {} : { sessions }),
    }
  } catch {
    try { storage.removeItem(key) } catch { /* Ignore cleanup failure on restricted storage. */ }
    return undefined
  }
}

/**
 * Merge and persist a Tier 1 shell patch (workspaces and/or sessions) into `localStorage`.
 * @param scope - verified account and Runtime scope.
 * @param patch - partial shell state to update.
 * @param now - current epoch ms.
 */
export function writeLocalShellSnapshot(
  scope: LocalHydrationScope,
  patch: Pick<LocalShellSnapshot, 'workspaces' | 'sessions'>,
  now = Date.now(),
): void {
  const storage = safeLocalStorage()
  if (storage === undefined) return
  const existing = readLocalShellSnapshot(scope, now)
  const workspaces = patch.workspaces === undefined
    ? existing?.workspaces
    : {
      savedAt: now,
      items: patch.workspaces.items.slice(0, MAX_HYDRATED_WORKSPACES).map(row => ({
        ...row, sessionIds: row.sessionIds.slice(0, MAX_HYDRATED_SESSIONS),
      })),
      archivedSessionIds: patch.workspaces.archivedSessionIds.slice(0, MAX_HYDRATED_SESSIONS),
      pinnedSessionIds: patch.workspaces.pinnedSessionIds.slice(0, MAX_HYDRATED_SESSIONS),
      ...(patch.workspaces.archiveRevision === undefined ? {} : { archiveRevision: patch.workspaces.archiveRevision }),
    }
  const sessions = patch.sessions === undefined
    ? existing?.sessions
    : (() => {
      const bounded = patch.sessions.items
        .filter(item => !item.blank && item.origin !== 'subagent')
        .slice(0, MAX_HYDRATED_SESSIONS)
        .flatMap(item => cachedSummary(item) ?? [])
      const titles = Object.fromEntries(bounded.flatMap(({ sessionId }) => {
        const title = patch.sessions?.titles[sessionId]
        return typeof title === 'string' && title !== '' ? [[sessionId, title]] : []
      }))
      return { savedAt: now, items: bounded, titles }
    })()
  const next: LocalShellSnapshot = {
    version: 1,
    updatedAt: now,
    ...(workspaces === undefined ? {} : { workspaces }),
    ...(sessions === undefined ? {} : { sessions }),
  }
  try {
    const serialized = JSON.stringify(next)
    if (serialized.length <= MAX_SHELL_CHARS) storage.setItem(shellStorageKey(scope), serialized)
    else storage.removeItem(shellStorageKey(scope))
  } catch { /* Quota or private-mode errors degrade gracefully to no persistence. */ }
}

type CacheMode = 'readonly' | 'readwrite'

/** Complete only after the transaction commits. Each operation closes its own connection. */
function withTails<T>(mode: CacheMode, fallback: T, run: (store: IDBObjectStore, publish: (v: T) => void) => void): Promise<T> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(fallback)
  return new Promise<T>((resolve) => {
    let request: IDBOpenDBRequest
    try { request = indexedDB.open(LOCAL_HYDRATION_IDB_NAME, IDB_VERSION) }
    catch { resolve(fallback); return }
    let blocked = false
    request.onblocked = () => { blocked = true; resolve(fallback) }
    request.onerror = () => { resolve(fallback) }
    request.onupgradeneeded = () => {
      const db = request.result
      const store = db.objectStoreNames.contains(IDB_STORE_NAME)
        ? request.transaction?.objectStore(IDB_STORE_NAME)
        : db.createObjectStore(IDB_STORE_NAME, { keyPath: 'key' })
      if (store && !store.indexNames.contains('recency')) store.createIndex('recency', ['namespace', 'updatedAt'])
      if (store && !store.indexNames.contains('updatedAt')) store.createIndex('updatedAt', 'updatedAt')
    }
    request.onsuccess = () => {
      const db = request.result
      if (blocked) { db.close(); return }
      db.onversionchange = () => { db.close() }
      try {
        const tx = db.transaction(IDB_STORE_NAME, mode)
        let result = fallback
        tx.oncomplete = () => { resolve(result) }
        tx.onabort = () => { resolve(fallback) }
        run(tx.objectStore(IDB_STORE_NAME), (value) => { result = value })
      } catch { resolve(fallback) }
      finally { db.close() }
    }
  })
}

function namespaceRange(namespace: string): IDBKeyRange {
  return IDBKeyRange.bound([namespace, 0], [namespace, Number.MAX_SAFE_INTEGER])
}

function isHistoryEntry(entry: unknown): entry is HistoryEntry {
  return isObjectRecord(entry) && isObjectRecord(entry.event) && nonnegativeInteger(entry.event.seq)
    && nonnegativeInteger(entry.event.time) && typeof entry.event.type === 'string' && 'data' in entry.event
}

function isOmittedSpan(span: unknown): span is HistoryOmittedSpan {
  return isObjectRecord(span) && nonnegativeInteger(span.startSeq) && nonnegativeInteger(span.endSeq) && span.endSeq >= span.startSeq
}

function decodeTail(record: unknown, now: number): WarmTailSnapshot | undefined {
  if (!isObjectRecord(record) || !freshTimestamp(record.updatedAt, now)
    || typeof record.sessionId !== 'string' || typeof record.hasMore !== 'boolean'
    || !Array.isArray(record.entries) || !record.entries.length || record.entries.length > MAX_WARM_TAIL_EVENTS
    || !record.entries.every(isHistoryEntry) || !Array.isArray(record.omittedSpans) || !record.omittedSpans.every(isOmittedSpan)
    || record.historyDetail !== 'conversation' && record.historyDetail !== 'full') return undefined
  return {
    entries: [...record.entries], omittedSpans: record.omittedSpans, hasMore: record.hasMore,
    historyDetail: record.historyDetail, tailSeq: warmTailLastSeq(record.entries, record.omittedSpans), stale: true,
  }
}

/**
 * Persist the original readable session tail and evict older keys from the same namespace.
 * Running-session previews and the extra warm prefix stay in memory.
 * @param scope - Authenticated document owner.
 * @param sessionId - Session whose committed tail was read.
 * @param snapshot - Bounded history window.
 * @param now - Timestamp used for expiry and eviction.
 * @returns After the write transaction settles.
 */
export function writeLocalSessionTail(
  scope: LocalHydrationScope, sessionId: SessionId, snapshot: WarmTailSnapshot, now = Date.now(),
): Promise<void> {
  const initial = snapshot.liveHistory?.initialBase
  const entries = initial === undefined ? snapshot.entries : snapshot.entries.filter(({ event }) => event.seq >= initial)
  if (!entries.length || entries.length > MAX_WARM_TAIL_EVENTS || snapshot.executionRestriction === 'recovery-read-only') {
    return deleteLocalSessionTail(scope, sessionId)
  }
  const namespace = hydrationNamespace(scope)
  const key = `${namespace}:${sessionId}`
  const omittedSpans = initial === undefined ? snapshot.omittedSpans : snapshot.omittedSpans.filter(span => span.endSeq >= initial)
  const record: PersistedTailRecord = { key, namespace, sessionId, updatedAt: now, entries,
    omittedSpans, hasMore: snapshot.hasMore || initial !== undefined, historyDetail: snapshot.historyDetail }
  try { if (JSON.stringify(record).length > MAX_PERSISTED_TAIL_CHARS) return deleteLocalSessionTail(scope, sessionId) }
  catch { return deleteLocalSessionTail(scope, sessionId) }
  return withTails('readwrite', undefined, (store) => {
    store.put(record)
    const recent = store.index('recency').openKeyCursor(namespaceRange(namespace), 'prev')
    let count = 0
    recent.onsuccess = () => {
      const cursor = recent.result
      if (!cursor) return
      const [, timestamp] = cursor.key as [string, number]
      if (now - timestamp > LOCAL_HYDRATION_TTL_MS || timestamp > now + 60_000 || ++count > MAX_HYDRATED_TAILS) {
        store.delete(cursor.primaryKey)
      }
      cursor.continue()
    }
  })
}

/**
 * Read at most the requested number of valid recent tails in descending time order.
 * @param scope - Authenticated document owner.
 * @param limit - Maximum tails to load.
 * @param now - Timestamp used to reject expired or future records.
 * @returns Stale snapshots for reconciliation with the Host.
 */
export function preloadLocalSessionTails(
  scope: LocalHydrationScope, limit = MAX_HYDRATED_TAILS, now = Date.now(),
): Promise<Array<{ sessionId: SessionId; snapshot: WarmTailSnapshot }>> {
  const namespace = hydrationNamespace(scope)
  return withTails<Array<{ sessionId: SessionId; snapshot: WarmTailSnapshot }>>('readonly', [], (store, publish) => {
    const items: Array<{ sessionId: SessionId; snapshot: WarmTailSnapshot }> = []
    const request = store.index('recency').openCursor(namespaceRange(namespace), 'prev')
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor || items.length >= limit) return
      const record = cursor.value as PersistedTailRecord
      const snapshot = decodeTail(record, now)
      if (snapshot && record.key === `${namespace}:${record.sessionId}`) {
        items.push({ sessionId: record.sessionId, snapshot })
        publish(items)
      }
      if (items.length < limit) cursor.continue()
    }
  })
}

/**
 * Remove a persisted tail after withdrawal of its Session.
 * @param scope - Authenticated document owner.
 * @param sessionId - Removed Session.
 * @returns After the removal transaction settles.
 */
export function deleteLocalSessionTail(scope: LocalHydrationScope, sessionId: SessionId): Promise<void> {
  return withTails('readwrite', undefined, (store) => { store.delete(`${hydrationNamespace(scope)}:${sessionId}`) })
}

/**
 * Remove foreign, expired and policy-disabled records without reading cached conversation bodies.
 * @param principalId - Account authenticated for this document.
 * @param disabled - Namespace whose policy now forbids persisted tails.
 * @returns After the cleanup transaction settles.
 */
export function pruneForeignLocalTails(principalId: number, disabled?: LocalHydrationScope): Promise<void> {
  const ownPrefix = `${String(principalId)}.`
  const disabledPrefix = disabled === undefined ? undefined : `${hydrationNamespace(disabled)}:`
  return withTails('readwrite', undefined, (store) => {
    const keys = store.openKeyCursor()
    keys.onsuccess = () => {
      const cursor = keys.result
      if (!cursor) return
      const key = cursor.primaryKey
      if (typeof key !== 'string' || !key.startsWith(ownPrefix) || disabledPrefix !== undefined && key.startsWith(disabledPrefix)) store.delete(key)
      cursor.continue()
    }
    const expired = store.index('updatedAt').openKeyCursor(IDBKeyRange.upperBound(Date.now() - LOCAL_HYDRATION_TTL_MS, true))
    expired.onsuccess = () => {
      const cursor = expired.result
      if (cursor) { store.delete(cursor.primaryKey); cursor.continue() }
    }
  })
}
