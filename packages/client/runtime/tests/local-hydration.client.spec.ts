import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { HistoryEntry, SessionId, WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-remotes/client'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import {
  isLocalTailCacheAllowed,
  LOCAL_HYDRATION_IDB_NAME,
  pruneForeignLocalTails,
  LOCAL_HYDRATION_TTL_MS,
  MAX_HYDRATED_SESSIONS,
  MAX_HYDRATED_TAILS,
  preloadLocalSessionTails,
  pruneForeignLocalHydration,
  readLocalShellSnapshot,
  shellStorageKey,
  writeLocalSessionTail,
  writeLocalShellSnapshot,
  type LocalHydrationScope,
} from '../src/client/local-hydration.ts'
import { SessionManager } from '../src/client/sessions/manager.ts'
import { SessionRuntime } from '../src/client/sessions/service.ts'
import { WorkspaceManager } from '../src/client/workspaces/manager.ts'
import { FakeApiClient, err, fakeRemote, ok } from './fake-api.client.ts'

const sid = (id: string): SessionId => id as SessionId
const wid = (id: string): WorkspaceId => id as WorkspaceId

const PERSONAL_SCOPE: LocalHydrationScope = {
  principalId: 7,
  runtimeId: '10000000-0000-4000-8000-000000000001',
  kind: 'personal',
}

const OTHER_USER_SCOPE: LocalHydrationScope = {
  principalId: 9,
  runtimeId: '10000000-0000-4000-8000-000000000001',
  kind: 'personal',
}

const PROJECT_SCOPE: LocalHydrationScope = {
  principalId: 7,
  runtimeId: '10000000-0000-4000-8000-000000000002',
  kind: 'project',
  projectId: 42,
}

function userEntry(seq: number, text: string): HistoryEntry {
  return {
    event: {
      type: 'user/message',
      seq: SessionSeq(seq),
      time: 1000 + seq,
      surfaceOp: 'append',
      data: createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }),
    },
  }
}

function installFakeIndexedDB(): void {
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal('IDBKeyRange', IDBKeyRange)
}

function installFakeLocalStorage() {
  const map = new Map<string, string>()
  const storage = {
    get length() { return map.size },
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value) },
    removeItem: (key: string) => { map.delete(key) },
    clear: () => { map.clear() },
  }
  vi.stubGlobal('localStorage', storage)
  return map
}

describe('tiered local hydration (Plan B)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('enforces personal-default vs project policy-gated Tier 2 IndexedDB eligibility', () => {
    expect(isLocalTailCacheAllowed(PERSONAL_SCOPE)).toBe(true)
    expect(isLocalTailCacheAllowed(PROJECT_SCOPE)).toBe(false)
    expect(isLocalTailCacheAllowed(PROJECT_SCOPE, { allowProjectLocalTailCache: false })).toBe(false)
    expect(isLocalTailCacheAllowed(PROJECT_SCOPE, { allowProjectLocalTailCache: true })).toBe(true)
  })

  it('isolates Tier 1 localStorage snapshots by (principalId, runtimeId, scope), enforces 24h TTL, and sweeps foreign principals', () => {
    const map = installFakeLocalStorage()
    const now = 1_700_000_000_000

    const items = Array.from({ length: MAX_HYDRATED_SESSIONS + 5 }, (_v, idx) => ({
      sessionId: sid(`s${idx}`),
      updatedAt: now - idx,
      running: true,
      blank: false,
    }))
    writeLocalShellSnapshot(PERSONAL_SCOPE, {
      sessions: { items, titles: { s0: 'First chat', s999: 'Dropped' } },
      workspaces: {
        items: [{ workspaceId: wid('w1'), path: '/repo', title: 'Repo', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:01.000Z', sessionIds: [sid('s0')] }],
        archivedSessionIds: [sid('arch1')],
        pinnedSessionIds: [sid('s0')],
        archiveRevision: 3,
      },
    }, now)
    writeLocalShellSnapshot(OTHER_USER_SCOPE, {
      sessions: { items: [{ sessionId: sid('foreign'), updatedAt: now, running: false, blank: false }], titles: { foreign: 'Secret' } },
    }, now)

    const loaded = readLocalShellSnapshot(PERSONAL_SCOPE, now + 1000)
    expect(loaded?.sessions?.items).toHaveLength(MAX_HYDRATED_SESSIONS)
    expect(loaded?.sessions?.items[0]?.running).toBe(false)
    expect(loaded?.sessions?.titles).toEqual({ s0: 'First chat' })
    expect(loaded?.workspaces?.items[0]?.title).toBe('Repo')
    expect(loaded?.workspaces?.pinnedSessionIds).toEqual([sid('s0')])
    expect(readLocalShellSnapshot(PROJECT_SCOPE, now + 1000)).toBeUndefined()

    // Sweeping foreign principals removes principal 9's key while preserving principal 7's key.
    pruneForeignLocalHydration(7)
    expect(map.has(shellStorageKey(OTHER_USER_SCOPE))).toBe(false)
    expect(map.has(shellStorageKey(PERSONAL_SCOPE))).toBe(true)

    // 24h TTL expiry deletes stale records on read.
    expect(readLocalShellSnapshot(PERSONAL_SCOPE, now + LOCAL_HYDRATION_TTL_MS + 1)).toBeUndefined()
    expect(map.has(shellStorageKey(PERSONAL_SCOPE))).toBe(false)
  })

  it('expires stale session titles even when a workspace refresh has renewed the shell', () => {
    installFakeLocalStorage()
    const now = 1_700_000_000_000
    writeLocalShellSnapshot(PERSONAL_SCOPE, {
      sessions: { items: [{ sessionId: sid('s'), updatedAt: now, running: false, blank: false }], titles: { s: 'old' } },
    }, now)
    writeLocalShellSnapshot(PERSONAL_SCOPE, {
      workspaces: { items: [], pinnedSessionIds: [], archivedSessionIds: [] },
    }, now + LOCAL_HYDRATION_TTL_MS - 1)
    const view = readLocalShellSnapshot(PERSONAL_SCOPE, now + LOCAL_HYDRATION_TTL_MS + 1)
    expect(view?.workspaces).toBeDefined()
    expect(view?.sessions).toBeUndefined()
  })

  it('ignores malformed shell rows and omits oversized shell snapshots', () => {
    const storage = installFakeLocalStorage()
    const key = shellStorageKey(PERSONAL_SCOPE)
    storage.set(key, JSON.stringify({ version: 1, updatedAt: 100,
      workspaces: { items: [{ workspaceId: 'incomplete' }] },
      sessions: { items: [{ sessionId: 'bad' }], titles: { bad: 'Unlisted' } },
    }))
    expect(readLocalShellSnapshot(PERSONAL_SCOPE, 101)).toMatchObject({ workspaces: { items: [] }, sessions: { items: [], titles: {} } })
    writeLocalShellSnapshot(PERSONAL_SCOPE, { sessions: {
      items: [{ sessionId: sid('s'), updatedAt: 100, blank: false, running: false }], titles: { s: 'x'.repeat(70_000) },
    } }, 102)
    expect(storage.has(key)).toBe(false)
  })

  it('upgrades a version-one store and purges withdrawn project data while keeping personal tails', async () => {
    installFakeIndexedDB()
    const legacy = indexedDB.open(LOCAL_HYDRATION_IDB_NAME, 1)
    await new Promise<void>((resolve, reject) => {
      legacy.onupgradeneeded = () => {
        legacy.result.createObjectStore('tails', { keyPath: 'key' }).createIndex('namespace', 'namespace')
      }
      legacy.onsuccess = () => { legacy.result.close(); resolve() }
      legacy.onerror = () => { reject(new Error('Could not create version-one cache', { cause: legacy.error })) }
    })
    const snapshot = { entries: [userEntry(0, 'saved')], hasMore: false, omittedSpans: [], historyDetail: 'full' as const, tailSeq: 0, stale: false }
    await Promise.all([PERSONAL_SCOPE, PROJECT_SCOPE, OTHER_USER_SCOPE].map(scope => writeLocalSessionTail(scope, sid('s'), snapshot)))
    await pruneForeignLocalTails(PERSONAL_SCOPE.principalId, PROJECT_SCOPE)
    expect(await preloadLocalSessionTails(PROJECT_SCOPE)).toEqual([])
    expect(await preloadLocalSessionTails(OTHER_USER_SCOPE)).toEqual([])
    expect(await preloadLocalSessionTails(PERSONAL_SCOPE)).toHaveLength(1)
    await writeLocalSessionTail(PERSONAL_SCOPE, sid('s'), { ...snapshot, executionRestriction: 'recovery-read-only' })
    expect(await preloadLocalSessionTails(PERSONAL_SCOPE)).toEqual([])
  })

  it('waits for live list membership before displaying a disk-cached conversation', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const runtime = new SessionRuntime(ctx, api, fakeRemote(api))
    const read = Promise.withResolvers<Awaited<ReturnType<typeof api.onHistory>>>()
    api.onHistory = () => read.promise
    try {
      runtime.hydrateShell([{ sessionId: sid('old'), updatedAt: 100, blank: false, running: false }], {})
      runtime.seedWarmTail(sid('old'), { entries: [userEntry(0, 'saved')], hasMore: false, omittedSpans: [], historyDetail: 'full', tailSeq: 0, stale: true })
      runtime.open(sid('old'))
      expect(runtime.binding(sid('old'))?.eventSource.getSnapshot().entries).toEqual([])
      read.resolve(ok({ events: [], hasMore: false }))
      await runtime.refresh()
      expect(runtime.list.getSnapshot().ids).not.toContain(sid('old'))
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each(['withdrawn', 'rewound'])('drops a previously readable disk tail when the Host has %s its history', async (outcome) => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const runtime = new SessionRuntime(ctx, api, fakeRemote(api))
    const read = Promise.withResolvers<Awaited<ReturnType<typeof api.onHistory>>>()
    const id = sid('s1')
    const deleted = vi.fn()
    api.onList = async () => ok({ items: [{ sessionId: id, updatedAt: 100, blank: false, running: false }] })
    api.onHistory = () => read.promise
    try {
      await runtime.refresh()
      runtime.setLocalTailHooks({ onTailUpdated: () => {}, onSessionRemoved: deleted })
      runtime.seedWarmTail(id, {
        entries: [userEntry(1, 'previous copy')], hasMore: false, omittedSpans: [], historyDetail: 'full', tailSeq: 1, stale: true,
      })
      runtime.open(id)
      const binding = runtime.binding(id)
      expect(binding?.eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual([1])
      read.resolve(outcome === 'withdrawn'
        ? err({ code: 'session-not-found', message: 'gone', details: { sessionId: id } })
        : ok({ events: [userEntry(0, 'restored')], hasMore: false }))
      await vi.waitFor(() => {
        expect(binding?.eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual(outcome === 'withdrawn' ? [] : [0])
      })
      if (outcome === 'withdrawn') {
        expect(deleted).toHaveBeenCalledWith(id)
        expect(binding?.session.getSnapshot().openState).toBe('error')
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('persists Tier 2 IndexedDB session tails with 25-entry LRU cap, marks rehydrated tails stale for SWR, and wipes cleanly', async () => {
    installFakeIndexedDB()
    const now = 1_700_000_000_000

    for (let i = 0; i < MAX_HYDRATED_TAILS + 3; i++) {
      await writeLocalSessionTail(PERSONAL_SCOPE, sid(`t${i}`), {
        entries: [userEntry(0, `msg-${i}`)],
        hasMore: false,
        omittedSpans: [],
        historyDetail: 'conversation',
        tailSeq: 0,
        stale: false,
      }, now + i * 100)
    }

    // Oldest 3 tails (t0..t2) were evicted; newest survive and always return stale: true.
    const stored = await preloadLocalSessionTails(PERSONAL_SCOPE, MAX_HYDRATED_TAILS + 5, now + 5000)
    expect(stored).toHaveLength(MAX_HYDRATED_TAILS)
    expect(stored.some(item => item.sessionId === sid('t0'))).toBe(false)
    expect(stored[0]?.snapshot.stale).toBe(true)

    const preloaded = await preloadLocalSessionTails(PERSONAL_SCOPE, 5, now + 5000)
    expect(preloaded.map(item => item.sessionId)).toEqual([
      sid(`t${MAX_HYDRATED_TAILS + 2}`),
      sid(`t${MAX_HYDRATED_TAILS + 1}`),
      sid(`t${MAX_HYDRATED_TAILS}`),
      sid(`t${MAX_HYDRATED_TAILS - 1}`),
      sid(`t${MAX_HYDRATED_TAILS - 2}`),
    ])
    expect(await preloadLocalSessionTails(PROJECT_SCOPE, 5, now + 5000)).toEqual([])
  })

  it('persists only the initial tail when a warm running prefix would exceed the IndexedDB size limit', async () => {
    installFakeIndexedDB()
    const now = 1_700_000_000_000
    const last = userEntry(2, 'latest')
    await writeLocalSessionTail(PERSONAL_SCOPE, sid('running'), {
      entries: [userEntry(0, 'x'.repeat(530000)), last],
      hasMore: false,
      omittedSpans: [{ startSeq: 1, endSeq: 1 }],
      historyDetail: 'conversation',
      tailSeq: 2,
      stale: false,
      liveHistory: { pages: 1, bytes: 530000, initialBase: 2, context: { turn: 1, startSeq: 0 } },
    }, now)
    const [persisted] = await preloadLocalSessionTails(PERSONAL_SCOPE, 1, now)
    expect(persisted?.snapshot).toEqual({
      entries: [last], hasMore: true, omittedSpans: [], historyDetail: 'conversation', tailSeq: 2, stale: true,
    })
  })

  it('upgrades an existing v1 IndexedDB store with pre-existing indexes without throwing ConstraintError', async () => {
    installFakeIndexedDB()
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open(LOCAL_HYDRATION_IDB_NAME, 1)
      open.onupgradeneeded = () => {
        const store = open.result.createObjectStore('tails', { keyPath: 'key' })
        store.createIndex('recency', ['namespace', 'updatedAt'])
      }
      open.onsuccess = () => { open.result.close(); resolve() }
      open.onerror = () => { reject(open.error ?? new Error('open failed')) }
    })
    const now = 1_700_000_000_000
    await writeLocalSessionTail(PERSONAL_SCOPE, sid('upgraded'), {
      entries: [userEntry(0, 'survived-upgrade')],
      hasMore: false,
      omittedSpans: [],
      historyDetail: 'conversation',
      tailSeq: 0,
      stale: false,
    }, now)
    const loaded = await preloadLocalSessionTails(PERSONAL_SCOPE, 5, now + 1000)
    expect(loaded.map(item => item.sessionId)).toEqual([sid('upgraded')])
  })

  it('hydrates SessionRuntime and WorkspaceManager before live baselines settle and reconciles cleanly via SWR', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const svc = new SessionRuntime(ctx, api, fakeRemote(api), undefined, { persistSelection: false })
    const wsManager = new WorkspaceManager(api)
    const ws: WorkspaceView = {
      workspaceId: wid('w1'), path: '/work', title: 'Work', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:01.000Z', sessionIds: [sid('s1')],
    }
    try {
      // Tier 1 hydration populates sidebar rows while phase stays pending.
      svc.hydrateShell([{ sessionId: sid('s1'), updatedAt: 100, running: false, blank: false }], { s1: 'Cached Title' })
      wsManager.hydrateShell({ items: [ws], archivedSessionIds: [], pinnedSessionIds: [sid('s1')], archiveRevision: 1 })
      expect(svc.list.getSnapshot().phase).toBe('pending')
      expect(svc.list.getSnapshot().ids).toEqual([sid('s1')])
      expect(svc.list.getSnapshot().byId[sid('s1')]?.title).toBe('Cached Title')
      expect(wsManager.getSnapshot().phase).toBe('pending')
      expect(wsManager.getSnapshot().items[0]?.title).toBe('Work')

      // Authoritative acceptRestoredSelection promotes a hydrated pending session to current immediately.
      const restoredManager = new SessionManager(api, fakeRemote(api), sid('s1'))
      restoredManager.hydrateShell([{ sessionId: sid('s1'), updatedAt: 100, running: false, blank: false }], { s1: 'Cached Title' })
      expect(restoredManager.getListSnapshot().current).toBeUndefined()
      restoredManager.acceptRestoredSelection({ sessionId: sid('s1'), updatedAt: 150, running: true, blank: false })
      expect(restoredManager.getListSnapshot().current).toBe(sid('s1'))
      expect(restoredManager.getListSnapshot().items[0]?.running).toBe(true)
      restoredManager.dispose()

      api.onList = async () => ok({ items: [{ sessionId: sid('s1'), updatedAt: 150, running: false, blank: false }] })
      await svc.refresh()
      svc.seedWarmTail(sid('s1'), {
        entries: [userEntry(0, 'cached-turn')],
        hasMore: false,
        omittedSpans: [],
        historyDetail: 'conversation',
        tailSeq: 0,
        stale: false,
      })
      api.onHistory = async () => ok({
        events: [userEntry(0, 'cached-turn'), userEntry(1, 'fresh-from-host')],
        hasMore: false,
      })
      svc.open(sid('s1'))
      expect(svc.binding(sid('s1'))?.session.getSnapshot().openState).toBe('open')
      expect(svc.binding(sid('s1'))?.eventSource.getSnapshot().entries.map(e => e.event.seq)).toEqual([0])
      await vi.waitFor(() => {
        expect(svc.binding(sid('s1'))?.eventSource.getSnapshot().entries.map(e => e.event.seq)).toEqual([0, 1])
      })

      // Live workspace.list replaces hydrated shell cleanly and flips phase to ready.
      api.onWorkspaceList = async () => ok({
        items: [{ ...ws, title: 'Live Work' }],
        archivedSessionIds: [],
        pinnedSessionIds: [],
        archiveRevision: 2,
      })
      await wsManager.refresh()
      expect(wsManager.getSnapshot().phase).toBe('ready')
      expect(wsManager.getSnapshot().items[0]?.title).toBe('Live Work')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('preserves persisted sessionStorage selection across pending Tier 1 hydrateShell until Host validation or explicit clear', async () => {
    const map = new Map<string, string>()
    vi.stubGlobal('sessionStorage', {
      get length() { return map.size },
      key: (index: number) => [...map.keys()][index] ?? null,
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, value) },
      removeItem: (key: string) => { map.delete(key) },
      clear: () => { map.clear() },
    })
    const selectionKey = 'dsh.sessions.current.v3.7.r1.personal'
    map.set(selectionKey, JSON.stringify({ sessionId: 's1' }))
    const ctx = new Context()
    const api = new FakeApiClient()
    const svc = new SessionRuntime(ctx, api, fakeRemote(api), undefined, { selectionPersistenceKey: selectionKey })
    try {
      svc.hydrateShell([{ sessionId: sid('s1'), updatedAt: 100, running: false, blank: false }], { s1: 'Cached' })
      expect(svc.list.getSnapshot().phase).toBe('pending')
      expect(svc.list.getSnapshot().current).toBeUndefined()
      expect(JSON.parse(map.get(selectionKey) ?? '{}')).toEqual({ sessionId: 's1' })

      svc.clear()
      await vi.waitFor(() => {
        expect(JSON.parse(map.get(selectionKey) ?? '{}')).toEqual({})
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
