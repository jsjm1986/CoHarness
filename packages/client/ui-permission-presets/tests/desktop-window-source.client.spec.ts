/** Announced desktop phases, private pictures and decisions of one pane. */
import { expect, it, onTestFinished, vi } from 'vitest'
import { clientSessionKey, createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { DesktopConfirmation, SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { createDesktopWindowSource, type DesktopWindowDeps } from '../src/client/desktop-window-source.ts'

const ok = <T>(value: T) => ({ rpcId: 'r' as never, result: { ok: true as const, value } })
const refused = { rpcId: 'r' as never, result: { ok: false as const, error: { code: 'internal' as const, message: 'denied', details: {} } } }
const frame = (id: string) => ({ id, mediaType: 'image/webp' as const, data: id, capturedAt: 1 })

function fixture(sessionId = 'root' as SessionId, running = false) {
  const value: DesktopConfirmation = { rootSessionId: 'root' as SessionId, nodeId: 'node', desktop: 'display', userId: 7, eligible: true,
    confirmed: true, occupancy: { available: true, inUse: true, heldByThisSession: true, queued: 0 }, idleTtlMs: 1_800_000 }
  const status = vi.fn<DesktopWindowDeps['status']>().mockResolvedValue(ok(value))
  const confirm = vi.fn<DesktopWindowDeps['confirm']>().mockResolvedValue(ok(value))
  const session = createSnapshotStore({ running }), visible = createSnapshotStore(true)
  const activity = new Set<(root: SessionId) => void>(), reset = new Set<() => void>()
  const available = vi.fn(() => true)
  const source = createDesktopWindowSource({ sessionId, session, visible, status, confirm, available,
    subscribeActivity: (listener) => { activity.add(listener); return () => { activity.delete(listener) } },
    subscribeReset: (listener) => { reset.add(listener); return () => { reset.delete(listener) } } })
  const listener = vi.fn(), stop = source.subscribe(listener)
  onTestFinished(stop)
  const announce = (root = 'root') => { for (const notify of activity) notify(root as SessionId) }
  const phase = (next: DesktopConfirmation['activity'], extra: Partial<DesktopConfirmation> = {}) => {
    const { activity: _none, ...rest } = value
    status.mockResolvedValue(ok({ ...rest, ...extra, ...(next === undefined ? {} : { activity: next }) }))
    announce()
  }
  const settled = async () => {
    await Promise.allSettled(status.mock.results.map(result => result.value as Promise<unknown>))
    await Promise.resolve()
  }
  return { value, status, confirm, session, visible, activity, reset, available, source, stop, listener, announce, phase, settled }
}

it('stays silent for an idle conversation and follows announced phases of its own root', async () => {
  const f = fixture()
  expect(f.status).not.toHaveBeenCalled()
  f.announce('other')
  expect(f.status).not.toHaveBeenCalled()
  f.phase({ phase: 'waiting', position: 2 })
  await vi.waitFor(() => { expect(f.source.getSnapshot().status?.activity).toEqual({ phase: 'waiting', position: 2 }) })
  expect(f.status).toHaveBeenCalledExactlyOnceWith({ sessionId: 'root' }, expect.any(AbortSignal), 'low')
  f.phase(undefined)
  await vi.waitFor(() => { expect(f.source.getSnapshot()).toEqual({ collapsed: false, busy: false, failed: false }) })
})

it('requests pictures only while held, visible and expanded, and keeps the last unchanged picture', async () => {
  const f = fixture()
  const requests = () => f.status.mock.calls.map(([payload]) => ({ picture: payload.capturePreview, after: payload.afterFrame }))
  f.phase({ phase: 'held' }, { preview: {} })
  await vi.waitFor(() => { expect(requests()).toEqual([{}, { picture: true }]) })
  await f.settled()
  f.phase({ phase: 'held' }, { preview: { frame: frame('one') } })
  await vi.waitFor(() => { expect(f.source.getSnapshot().frame?.id).toBe('one') })
  f.phase({ phase: 'held' }, { preview: {} })
  await vi.waitFor(() => { expect(requests().at(-1)).toEqual({ picture: true, after: 'one' }) })
  await f.settled()
  expect(f.source.getSnapshot().frame?.id).toBe('one')
  f.source.collapse(true)
  f.announce()
  await f.settled()
  expect(requests().at(-1)).toEqual({ picture: undefined, after: undefined })
  f.source.collapse(false)
  await vi.waitFor(() => { expect(requests().at(-1)).toEqual({ picture: true, after: 'one' }) })
  await f.settled()
  const count = f.status.mock.calls.length
  f.visible.set(false)
  expect(f.status).toHaveBeenCalledTimes(count)
  f.visible.set(true)
  await vi.waitFor(() => { expect(f.status).toHaveBeenCalledTimes(count + 1) })
  f.phase({ phase: 'waiting', position: 1 })
  await vi.waitFor(() => { expect(f.source.getSnapshot().frame).toBeUndefined() })
})

it('polls a provider that captures on request and stops after release', async () => {
  const f = fixture()
  f.phase({ phase: 'held' }, { preview: { intervalMs: 5, frame: frame('one') } })
  await vi.waitFor(() => { expect(f.status.mock.calls.length).toBeGreaterThan(3) })
  f.phase(undefined)
  await vi.waitFor(() => { expect(f.source.getSnapshot().status).toBeUndefined() })
  const count = f.status.mock.calls.length
  await new Promise((resolve) => { setTimeout(resolve, 20) })
  expect(f.status).toHaveBeenCalledTimes(count)
})

it('combines announcements during a read into one further read', async () => {
  const f = fixture(), reply = Promise.withResolvers<Awaited<ReturnType<typeof f.status>>>()
  f.status.mockReturnValueOnce(reply.promise)
  f.announce(); f.announce(); f.announce()
  expect(f.status).toHaveBeenCalledOnce()
  reply.resolve(ok({ ...f.value, activity: { phase: 'applying' } }))
  await vi.waitFor(() => { expect(f.status).toHaveBeenCalledTimes(2) })
})

it('restores a running conversation after reload and learns the root of a subagent pane once', async () => {
  const reloaded = fixture('root' as SessionId, true)
  expect(reloaded.status).toHaveBeenCalledOnce()
  const key = clientSessionKey({ kind: 'project', projectId: 3 } as never, 'child' as SessionId)
  const f = fixture(key)
  f.announce()
  expect(f.status).not.toHaveBeenCalled()
  f.session.set({ running: true })
  await vi.waitFor(() => { expect(f.status).toHaveBeenCalledOnce() })
  await f.settled()
  f.session.set({ running: false })
  f.session.set({ running: true })
  expect(f.status).toHaveBeenCalledOnce()
  f.phase({ phase: 'held' })
  await vi.waitFor(() => { expect(f.source.getSnapshot().status?.activity).toEqual({ phase: 'held' }) })
})

it('clears private data after refusal, disconnection and an unavailable desktop', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  onTestFinished(() => { warn.mockRestore() })
  const f = fixture()
  const show = async () => {
    f.phase({ phase: 'held' }, { preview: { frame: frame('one') } })
    await vi.waitFor(() => { expect(f.source.getSnapshot().frame).toBeDefined() })
    await f.settled()
  }
  await show()
  f.status.mockResolvedValue(refused)
  f.announce()
  await vi.waitFor(() => { expect(f.source.getSnapshot().status).toBeUndefined() })
  await show()
  f.status.mockRejectedValueOnce(new Error('network'))
  f.announce()
  await vi.waitFor(() => { expect(warn).toHaveBeenCalled() })
  expect(f.source.getSnapshot().frame).toBeDefined()
  f.available.mockReturnValue(false)
  for (const notify of f.reset) notify()
  expect(f.source.getSnapshot().status).toBeUndefined()
  f.available.mockReturnValue(true)
  f.status.mockResolvedValue(ok({ unavailableReason: 'disabled' }))
  f.announce()
  await f.settled()
  expect(f.source.getSnapshot().status).toBeUndefined()
})

it('saves one decision at a time and keeps the request visible when saving fails', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  onTestFinished(() => { warn.mockRestore() })
  const f = fixture()
  await f.source.decide(true)
  expect(f.confirm).not.toHaveBeenCalled()
  f.phase({ phase: 'applying' }, { confirmed: false })
  await vi.waitFor(() => { expect(f.source.getSnapshot().status).toBeDefined() })
  f.confirm.mockResolvedValueOnce(refused)
  await f.source.decide(true)
  expect(f.source.getSnapshot()).toMatchObject({ busy: false, failed: true, status: { confirmed: false } })
  f.confirm.mockRejectedValueOnce(new Error('network'))
  await f.source.decide(true)
  expect(f.source.getSnapshot().failed).toBe(true)
  const reply = Promise.withResolvers<Awaited<ReturnType<typeof f.confirm>>>()
  f.confirm.mockReturnValueOnce(reply.promise)
  const saving = f.source.decide(true)
  expect(f.source.getSnapshot()).toMatchObject({ busy: true, failed: false })
  await f.source.decide(false)
  reply.resolve(ok({ ...f.value, activity: { phase: 'held' } }))
  await saving
  expect(f.source.getSnapshot()).toMatchObject({ busy: false, failed: false, status: { activity: { phase: 'held' } } })
  expect(f.confirm.mock.calls.map(call => call[1])).toEqual([true, true, true])
})

it('shares one subscription between observers and reads after reconnection only for active conversations', async () => {
  const f = fixture(), second = f.source.subscribe(() => {})
  expect(f.activity.size).toBe(1)
  for (const notify of f.reset) notify()
  expect(f.status).not.toHaveBeenCalled()
  f.phase({ phase: 'waiting', position: 1 })
  await vi.waitFor(() => { expect(f.source.getSnapshot().status).toBeDefined() })
  await f.settled()
  const count = f.status.mock.calls.length
  for (const notify of f.reset) notify()
  expect(f.status).toHaveBeenCalledTimes(count + 1)
  f.session.set({ running: false })
  second()
  expect(f.activity.size).toBe(1)
})

it.each([true, false])('drops replies after the pane closes (resolves=%s)', async (resolves) => {
  const f = fixture(), read = Promise.withResolvers<Awaited<ReturnType<typeof f.status>>>()
  const save = Promise.withResolvers<Awaited<ReturnType<typeof f.confirm>>>()
  f.phase({ phase: 'applying' })
  await vi.waitFor(() => { expect(f.source.getSnapshot().status).toBeDefined() })
  f.status.mockReturnValueOnce(read.promise)
  f.confirm.mockReturnValueOnce(save.promise)
  f.announce()
  const saving = f.source.decide(true)
  f.stop()
  expect(f.activity.size + f.reset.size).toBe(0)
  if (resolves) { read.resolve(ok({ ...f.value, activity: { phase: 'held' } })); save.resolve(ok(f.value)) }
  else { read.reject(new Error('closed')); save.reject(new Error('closed')) }
  await saving
  await f.settled()
  expect(f.source.getSnapshot()).toEqual({ collapsed: false, busy: false, failed: false })
  expect(f.status.mock.lastCall![1]!.aborted).toBe(true)
})

it('a transient preview read failure must not stop scheduled captures', async () => {
  vi.useFakeTimers()
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const f = fixture()
  f.phase({ phase: 'held' }, { preview: { intervalMs: 1000, frame: frame('one') } })
  await vi.advanceTimersByTimeAsync(0)
  f.status
    .mockRejectedValueOnce(new Error('transient'))
    .mockResolvedValue(
      ok({ ...f.value, activity: { phase: 'held' }, preview: { intervalMs: 1000, frame: frame('two') } }),
    )
  await vi.advanceTimersByTimeAsync(1000)
  expect(f.source.getSnapshot().frame?.id).toBe('one')
  await vi.advanceTimersByTimeAsync(1000)
  expect(f.source.getSnapshot().frame?.id).toBe('two')
  const calls = f.status.mock.calls.length
  f.source.collapse(true)
  await vi.advanceTimersByTimeAsync(5000)
  expect(f.status).toHaveBeenCalledTimes(calls)
})
