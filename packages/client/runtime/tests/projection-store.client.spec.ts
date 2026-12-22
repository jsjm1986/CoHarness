/**
 * Projection value store (push model; session-projection subsystem page:
 * docs/subsystems/session-projection.md): the single
 * higher-seq-wins rule on both paths (a stale baseline cannot overwrite a
 * newer push frame; a replayed frame cannot regress), capability absence as
 * undefined, generation truncation, and the Session/manager wiring (tail-page
 * seeding, session/projection frame routing pre- and post-instantiation, the
 * list rows' title projection).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { ProjectionValueStore } from '../src/client/sessions/projection-store.ts'
import { Session } from '../src/client/sessions/session.ts'
import { SessionManager } from '../src/client/sessions/manager.ts'
import { FakeApiClient, fakeRemote, ok } from './fake-api.client.ts'
import { entries, ev, plainTurn } from './event-script.client.ts'

// Test-domain keys merged into the projection map (the Service Definition package's
// pure-type outlet), the same way domain host plugins merge theirs.
declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    'test/marks': { marks: string[] }
  }
}

const SID = 'fk-s1' as SessionId

afterEach(() => { vi.unstubAllGlobals() })

describe('ProjectionValueStore semantics', () => {
  it('resamples a stationary tail and ignores a cached or late sample after re-entry', () => {
    const store = new ProjectionValueStore()
    const block = { values: {}, asOfSeq: 33, serverNow: 1_000 }
    store.seed(block)
    expect(store.hostClock?.serverNow).toBe(1_000)
    store.seed({ ...block, serverNow: 81_000 })
    const fresh = store.hostClock
    expect(fresh?.serverNow).toBe(81_000)
    store.seed(block)
    store.seed({ ...block, serverNow: 81_000 })
    expect(store.hostClock).toBe(fresh)
  })

  it('reads undefined until a value lands (capability absence)', () => {
    const store = new ProjectionValueStore()
    expect(store.get('test/marks')).toBeUndefined()
    expect(store.faceOf('test/marks').getSnapshot()).toBeUndefined()
  })

  it('exposes a watermark only for keys carrying a row', () => {
    const store = new ProjectionValueStore()
    expect(store.seqOf('test/marks')).toBeUndefined()
    store.apply('test/marks', { marks: ['a'] }, 4)
    store.apply('test/marks', { marks: ['stale'] }, 2)
    expect(store.seqOf('test/marks')).toBe(4)
    store.seed({ asOfSeq: 6, values: {} })
    expect(store.seqOf('test/marks')).toBeUndefined()
    store.seed({ asOfSeq: 8, values: { 'test/marks': { marks: ['baseline'] } } })
    expect(store.seqOf('test/marks')).toBe(8)
  })

  it('applies frames last-wins by seq: replayed and stale frames drop', () => {
    const store = new ProjectionValueStore()
    store.apply('test/marks', { marks: ['a'] }, 5)
    store.apply('test/marks', { marks: ['a', 'b'] }, 9)
    expect(store.get('test/marks')).toEqual({ marks: ['a', 'b'] })
    store.apply('test/marks', { marks: ['stale'] }, 5)
    store.apply('test/marks', { marks: ['equal'] }, 9)
    expect(store.get('test/marks')).toEqual({ marks: ['a', 'b'] })
  })

  it('a stale baseline can neither overwrite nor clear a newer frame; a fresh one reseeds and clears', () => {
    const store = new ProjectionValueStore()
    store.apply('test/marks', { marks: ['frame-20'] }, 20)
    // Stale cut: carried key loses to the newer frame; omitted key survives.
    store.seed({ asOfSeq: 10, values: { 'test/marks': { marks: ['baseline-10'] } } })
    expect(store.get('test/marks')).toEqual({ marks: ['frame-20'] })
    store.seed({ asOfSeq: 15, values: {} })
    expect(store.get('test/marks')).toEqual({ marks: ['frame-20'] })
    // Fresh cut: carried key reseeds…
    store.seed({ asOfSeq: 30, values: { 'test/marks': { marks: ['baseline-30'] } } })
    expect(store.get('test/marks')).toEqual({ marks: ['baseline-30'] })
    // …and an omitting fresh cut clears (capability absent as of the cut).
    store.seed({ asOfSeq: 40, values: {} })
    expect(store.get('test/marks')).toBeUndefined()
  })

  it('keeps absent keys absent through late frames and older baselines', () => {
    const store = new ProjectionValueStore()
    store.apply('test/marks', { marks: ['before'] }, 7)
    store.seed({ asOfSeq: 10, values: {} })
    const snapshot = store.values()
    store.apply('test/marks', { marks: ['late'] }, 9)
    store.apply('other', 'replay', 10)
    store.seed({ asOfSeq: 8, values: { 'test/marks': { marks: ['old'] } } })
    expect(store.values()).toBe(snapshot)
    expect(store.values()).toEqual({})
    expect(store.confirmed('test/marks')).toBeUndefined()
    expect(store.seqOf('test/marks')).toBeUndefined()
    store.apply('test/marks', { marks: ['new'] }, 11)
    expect(store.confirmed('test/marks')).toEqual({ marks: ['new'] })
  })

  it('forgets an absence past the durable cut but keeps it across a later cut', () => {
    const store = new ProjectionValueStore()
    store.seed({ asOfSeq: 10, values: {} })
    store.truncate(12)
    store.apply('other', 'late', 9)
    expect(store.get('other')).toBeUndefined()
    store.truncate(5)
    store.seed({ asOfSeq: 5, values: { 'test/marks': { marks: ['survived'] } } })
    expect(store.seqOf('test/marks')).toBe(5)
  })

  it('truncate drops rows past the durable baseline and keeps the rest', () => {
    const store = new ProjectionValueStore()
    store.apply('test/marks', { marks: ['durable'] }, 5)
    store.apply('other', 'phantom', 50)
    store.truncate(10)
    expect(store.get('test/marks')).toEqual({ marks: ['durable'] })
    expect(store.get('other')).toBeUndefined()
  })

  it('notifies the key face on change (batched) and not on dropped applications', async () => {
    const store = new ProjectionValueStore()
    let keyTicks = 0
    let anyTicks = 0
    store.faceOf('test/marks').subscribe(() => { keyTicks += 1 })
    store.subscribeAny(() => { anyTicks += 1 })
    store.apply('test/marks', { marks: ['a'] }, 5)
    await Promise.resolve()
    expect(keyTicks).toBe(1)
    expect(anyTicks).toBe(1)
    store.apply('test/marks', { marks: ['replay'] }, 3)
    await Promise.resolve()
    expect(keyTicks).toBe(1)
    expect(anyTicks).toBe(1)
  })

  it('publishes face and any-key notifications on the animation-frame channel', () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    })
    const store = new ProjectionValueStore()
    let keyTicks = 0
    let anyTicks = 0
    store.faceOf('test/marks').subscribe(() => { keyTicks += 1 })
    store.subscribeAny(() => { anyTicks += 1 })
    store.apply('test/marks', { marks: ['a'] }, 5)
    store.apply('test/marks', { marks: ['a', 'b'] }, 6)
    // Stream-cadence: both applications coalesce into one frame publication
    // per notifier (the per-key channel and the any-key channel are separate
    // batched notifiers, so two frame callbacks queue).
    expect(keyTicks).toBe(0)
    expect(anyTicks).toBe(0)
    expect(frames).toHaveLength(2)
    for (const frame of frames.splice(0)) frame(0)
    expect(keyTicks).toBe(1)
    expect(anyTicks).toBe(1)
  })

  it('faces are identity-stable per key (the React binding cache premise)', () => {
    const store = new ProjectionValueStore()
    expect(store.faceOf('test/marks')).toBe(store.faceOf('test/marks'))
  })

  it('publishes one reference-stable whole-value snapshot until a row changes', () => {
    const store = new ProjectionValueStore()
    const empty = store.values()
    expect(store.values()).toBe(empty)
    store.apply('test/marks', { marks: ['a'] }, 1)
    const populated = store.values()
    expect(populated).toEqual({ 'test/marks': { marks: ['a'] } })
    expect(populated).not.toBe(empty)
    expect(store.values()).toBe(populated)
  })

  it('stages token-fenced optimistic overlays that roll back or clear on durable apply', () => {
    const store = new ProjectionValueStore()
    store.apply('test/marks', { marks: ['durable'] }, 5)
    const undoFirst = store.setOptimistic('test/marks', { marks: ['preview-1'] })
    expect(store.confirmed('test/marks')).toEqual({ marks: ['durable'] })
    expect(store.get('test/marks')).toEqual({ marks: ['preview-1'] })
    expect(store.faceOf('test/marks').getSnapshot()).toEqual({ marks: ['preview-1'] })
    expect(store.values()).toEqual({ 'test/marks': { marks: ['preview-1'] } })

    // A newer optimistic stage supersedes the earlier rollback disposer.
    const undoSecond = store.setOptimistic('test/marks', { marks: ['preview-2'] })
    undoFirst()
    expect(store.get('test/marks')).toEqual({ marks: ['preview-2'] })
    undoSecond()
    expect(store.get('test/marks')).toEqual({ marks: ['durable'] })

    // A durable higher-seq apply clears any staged optimistic overlay.
    const undoThird = store.setOptimistic('test/marks', { marks: ['preview-3'] })
    store.apply('test/marks', { marks: ['committed'] }, 6)
    expect(store.get('test/marks')).toEqual({ marks: ['committed'] })
    undoThird()
    expect(store.get('test/marks')).toEqual({ marks: ['committed'] })
  })
})

describe('Session tail-page seeding', () => {
  it('seeds the store from a history response carrying a projections block', async () => {
    const api = new FakeApiClient()
    const session = new Session(SID, api, fakeRemote(api))
    api.onHistory = () => Promise.resolve(ok({
      events: entries(plainTurn(0, 0, '问', '答')) as never[], hasMore: false,
      projections: { asOfSeq: 5, values: { 'test/marks': { marks: ['from-baseline'] } } },
    } as never))
    await session.open()
    expect(session.projections.get('test/marks')).toEqual({ marks: ['from-baseline'] })
  })

  it('a resync serving a stale block keeps the newer pushed value (seq rule end to end)', async () => {
    const api = new FakeApiClient()
    const session = new Session(SID, api, fakeRemote(api))
    api.onHistory = () => Promise.resolve(ok({
      events: entries(plainTurn(0, 0, 'a', 'b')) as never[], hasMore: false,
      projections: { asOfSeq: 5, values: { 'test/marks': { marks: ['baseline'] } } },
    } as never))
    await session.open()
    session.projections.apply('test/marks', { marks: ['pushed-9'] }, 9)
    await session.resync()
    expect(session.projections.get('test/marks')).toEqual({ marks: ['pushed-9'] })
  })

  it('treats a blockless response as no reset: pushed values survive', async () => {
    const api = new FakeApiClient()
    const session = new Session(SID, api, fakeRemote(api))
    api.onHistory = () => Promise.resolve(ok({ events: entries(plainTurn(0, 0, 'a', 'b')) as never[], hasMore: false }))
    await session.open()
    session.projections.apply('test/marks', { marks: ['pushed'] }, 9)
    await session.resync()
    expect(session.projections.get('test/marks')).toEqual({ marks: ['pushed'] })
  })
})

describe('manager frame routing', () => {
  const sid = (s: string): SessionId => s as SessionId

  it('keeps samples session-local across offstage starts, live starts and unchanged reconnect cursors', async () => {
    const api = new FakeApiClient()
    const manager = new SessionManager(api, fakeRemote(api))
    const emit = (sessionId: SessionId, time: number) => {
      manager.handleMuxEnvelope({
        rpcId: 'clock' as never, payload: { type: 'session/subscribed', sessionId, lastSeq: 0, serverNow: time },
      })
    }
    const start = (sessionId: SessionId) => {
      manager.handleMuxEnvelope({
        rpcId: 'start' as never, payload: { type: 'session/event', sessionId, event: ev.turnStart(0, 1) },
      })
    }
    const a = sid('a')
    const b = sid('b')
    start(a)
    emit(b, 5_000)
    const session = manager.get(a)
    expect(session.getSnapshot().hostClock?.serverNow).toBe(ev.turnStart(0, 1).time)
    expect(manager.get(b).getSnapshot().hostClock?.serverNow).toBe(5_000)
    start(b)
    expect(manager.get(b).projections.hostClock?.serverNow).toBe(ev.turnStart(0, 1).time)
    emit(a, 1_800_000_000_000)
    await Promise.resolve()
    expect(session.getSnapshot().hostClock?.serverNow).toBe(1_800_000_000_000)
    expect(api.callsOf('session.history')).toHaveLength(0)
  })

  it('lands session/projection frames before instantiation and the Session adopts the same store', async () => {
    const api = new FakeApiClient()
    const manager = new SessionManager(api, fakeRemote(api))
    manager.handleMuxEnvelope({
      rpcId: 'p1' as never,
      payload: { type: 'session/projection', sessionId: sid('s1'), key: 'test/marks', value: { marks: ['early'] }, seq: 7 } as never,
    })
    const session = manager.get(sid('s1'))
    expect(session.projections.get('test/marks')).toEqual({ marks: ['early'] })
    // Frames after instantiation land in the same store.
    manager.handleMuxEnvelope({
      rpcId: 'p2' as never,
      payload: { type: 'session/projection', sessionId: sid('s1'), key: 'test/marks', value: { marks: ['later'] }, seq: 9 } as never,
    })
    expect(session.projections.get('test/marks')).toEqual({ marks: ['later'] })
  })

  it('projects the title key into list rows and truncates phantom rows on the subscribed baseline', async () => {
    const api = new FakeApiClient()
    const manager = new SessionManager(api, fakeRemote(api))
    api.onList = () => Promise.resolve(ok({
      items: [{ sessionId: sid('s1'), updatedAt: 1, running: false, blank: false }],
    }) as never)
    await manager.refreshList()
    manager.handleMuxEnvelope({
      rpcId: 't1' as never,
      payload: { type: 'session/projection', sessionId: sid('s1'), key: 'title', value: 'Projected title', seq: 4 } as never,
    })
    await Promise.resolve()
    expect(manager.getListSnapshot().items[0]?.title).toBe('Projected title')
    // The durable baseline says the host only knows up to seq 2: the row rode
    // lost state and must drop (the un-flushed title precedent).
    manager.handleMuxEnvelope({
      rpcId: 'sub' as never,
      payload: { type: 'session/subscribed', sessionId: sid('s1'), lastSeq: 2 } as never,
    })
    await Promise.resolve()
    expect(manager.getListSnapshot().items[0]?.title).toBeUndefined()
  })

  it('projects every retained value into list rows with stable snapshot identity', async () => {
    const api = new FakeApiClient()
    const manager = new SessionManager(api, fakeRemote(api))
    api.onList = () => Promise.resolve(ok({
      items: [{
        sessionId: sid('s1'), updatedAt: 1, running: false, blank: false,
        projections: {
          asOfSeq: 2,
          values: { 'test/marks': { marks: ['baseline'] } },
        },
      }],
    }) as never)
    await manager.refreshList()
    const baseline = manager.getListSnapshot().items[0]?.projectionValues
    expect(baseline).toEqual({ 'test/marks': { marks: ['baseline'] } })
    expect(manager.getListSnapshot().items[0]?.projectionValues).toBe(baseline)

    manager.handleMuxEnvelope({
      rpcId: 'p2' as never,
      payload: {
        type: 'session/projection', sessionId: sid('s1'), key: 'test/marks',
        value: { marks: ['live'] }, seq: 3,
      } as never,
    })
    await Promise.resolve()
    expect(manager.getListSnapshot().items[0]?.projectionValues)
      .toEqual({ 'test/marks': { marks: ['live'] } })
    expect(manager.getListSnapshot().items[0]?.projectionValues).not.toBe(baseline)
  })

  it('drops the projection store with the removed session', async () => {
    const api = new FakeApiClient()
    const manager = new SessionManager(api, fakeRemote(api))
    api.onList = () => Promise.resolve(ok({
      items: [{ sessionId: sid('s1'), updatedAt: 1, running: false, blank: false }],
    }) as never)
    await manager.refreshList()
    manager.handleMuxEnvelope({
      rpcId: 't1' as never,
      payload: { type: 'session/projection', sessionId: sid('s1'), key: 'title', value: 'Doomed', seq: 4 } as never,
    })
    manager.handleHostEnvelope({
      rpcId: 'rm' as never,
      payload: { type: 'host/session-removed', sessionId: sid('s1') } as never,
    })
    expect(manager.get(sid('s1')).projections.get('title')).toBeUndefined()
  })

  it('invalidateBaseline allows a fresh baseline at the same seq to add and remove keys without flicker', () => {
    const store = new ProjectionValueStore()
    store.seed({ asOfSeq: 5, values: { title: 'Keep' } })
    // Same-seq baseline normally drops.
    store.seed({ asOfSeq: 5, values: { title: 'Keep', 'test/marks': { marks: ['new'] } } })
    expect(store.get('test/marks')).toBeUndefined()
    // After invalidation, current rows stay visible until the replacement cut lands.
    store.invalidateBaseline()
    expect(store.get('title')).toBe('Keep')
    store.seed({ asOfSeq: 5, values: { title: 'Keep', 'test/marks': { marks: ['new'] } } })
    expect(store.get('test/marks')).toEqual({ marks: ['new'] })
    // Subsequent invalidation also removes keys dropped by the host at the same seq.
    store.invalidateBaseline()
    store.seed({ asOfSeq: 5, values: { title: 'Keep' } })
    expect(store.get('test/marks')).toBeUndefined()
    expect(store.get('title')).toBe('Keep')
  })

  it('refreshes projections on host/projections-changed for open, loading, and cold sessions without clearing pending waits', async () => {
    const api = new FakeApiClient()
    const manager = new SessionManager(api, fakeRemote(api))
    let includeMarks = false
    let releaseLoading!: () => void
    const loadingGate = new Promise<void>((resolve) => { releaseLoading = resolve })
    let loadingCalls = 0
    api.onList = () => Promise.resolve(ok({
      items: [
        { sessionId: sid('s1'), updatedAt: 2, running: false, blank: false },
        { sessionId: sid('s2'), updatedAt: 1, running: false, blank: false },
        { sessionId: sid('s3'), updatedAt: 0, running: false, blank: false },
      ],
    }) as never)
    api.onHistory = async ({ sessionId }) => {
      if (sessionId === sid('s2') && loadingCalls++ === 0) await loadingGate
      return ok({
        events: entries(plainTurn(0, 0, 'q', 'a')) as never[],
        hasMore: false,
        projections: {
          asOfSeq: 5,
          values: includeMarks ? { 'test/marks': { marks: ['hot-enabled'] } } : {},
        },
      } as never)
    }

    await manager.refreshList()
    const s1 = manager.get(sid('s1'))
    const s2 = manager.get(sid('s2'))
    const s3 = manager.get(sid('s3'))
    manager.select(sid('s1'))
    await s1.open()
    // Seed a pending approval on s1 so we verify refreshProjections preserves it.
    manager.handleMuxEnvelope({
      rpcId: 'ap-1' as never,
      payload: { type: 'approval/requested', sessionId: sid('s1'), approvalId: 'ap-1' as never, toolName: 'bash' },
    })
    expect(s1.getSnapshot().pending).toHaveLength(1)
    expect(s1.projections.get('test/marks')).toBeUndefined()

    // Start opening s2 while s3 remains cold.
    const openingS2 = s2.open()
    await Promise.resolve()

    includeMarks = true
    manager.handleHostEnvelope({
      rpcId: 'proj-chg' as never,
      payload: { type: 'host/projections-changed' },
    })

    await vi.waitFor(() => {
      expect(s1.projections.get('test/marks')).toEqual({ marks: ['hot-enabled'] })
    })
    expect(s1.getSnapshot().pending).toHaveLength(1)

    // Finish s2's initial load; the queued projection refresh repairs it with the new unit.
    releaseLoading()
    await openingS2
    await vi.waitFor(() => {
      expect(s2.projections.get('test/marks')).toEqual({ marks: ['hot-enabled'] })
    })

    // Cold s3 had its baseline invalidated and picks up the new unit when opened.
    await s3.open()
    expect(s3.projections.get('test/marks')).toEqual({ marks: ['hot-enabled'] })
  })
})
