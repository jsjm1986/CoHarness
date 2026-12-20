import { createSnapshotStore, type SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import { expect, it, vi } from 'vitest'
import { SessionPanelActivityHub, type SessionPanelActivityItem as Item } from '../src/client/panel/activities.ts'

const sid = 'active' as SessionId
const task: Item = { id: 'check', text: 'Check', status: 'running' }

function fixture() {
  const hub = new SessionPanelActivityHub()
  const rows = createSnapshotStore<readonly Item[]>([])
  hub.register({ id: 'jobs', title: () => 'Jobs', observe: () => rows })
  hub.hold(sid)
  const items = () => hub.items.getSnapshot().get(sid)?.get('jobs')
  return { hub, rows, items }
}

it('attaches late contributors to each live session and releases every report exactly once', (test) => {
  const hub = new SessionPanelActivityHub()
  test.onTestFinished(() => { hub.dispose() })
  const other = 'other' as SessionId
  const release = hub.hold(sid)
  hub.hold(other)
  const first = createSnapshotStore<readonly Item[]>([])
  const second = createSnapshotStore<readonly Item[]>([task])
  const released = vi.fn()
  const roster = vi.fn()
  const changed = vi.fn()
  const offRoster = hub.registeredActivities.subscribe(roster)
  const offItems = hub.items.subscribe(changed)
  const observe = vi.fn((id: SessionId) => {
    const source = id === sid ? first : second
    return {
      getSnapshot: () => source.getSnapshot(),
      subscribe(listener: () => void) {
        const off = source.subscribe(listener)
        listener()
        return () => { off(); released(id) }
      },
    }
  })
  const activity = { id: 'jobs', title: () => 'Jobs', observe }
  const remove = hub.register(activity)
  expect(roster).toHaveBeenCalledOnce()
  expect(changed).toHaveBeenCalledOnce()
  const registry = hub.registeredActivities.getSnapshot()
  expect(registry).toEqual([activity])
  const before = hub.items.getSnapshot()
  expect(before.get(sid)?.get('jobs')).toEqual([])
  expect(before.get(other)?.get('jobs')).toMatchObject([task])
  first.set([task])
  expect(hub.items.getSnapshot().get(other)).toBe(before.get(other))
  expect(hub.items.getSnapshot().get(sid)).not.toBe(before.get(sid))
  expect(hub.registeredActivities.getSnapshot()).toBe(registry)
  remove()
  expect(released.mock.calls).toEqual([[sid], [other]])
  expect(hub.items.getSnapshot().get(sid)?.size).toBe(0)
  expect(hub.registeredActivities.getSnapshot()).toEqual([])
  expect(roster).toHaveBeenCalledTimes(2)
  expect(changed).toHaveBeenCalledTimes(3)
  offRoster()
  offItems()
  hub.register(activity)
  remove()
  hub.dispose()
  release()
  hub.hold(other)()
  expect(observe).toHaveBeenCalledTimes(4)
  expect(released.mock.calls).toEqual([[sid], [other], [sid], [other]])
  expect(roster).toHaveBeenCalledTimes(2)
  expect(changed).toHaveBeenCalledTimes(3)
})

it('tracks fallback times per status and drops them when a row vanishes or switches to a label', (test) => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(100)
  const { hub, rows, items } = fixture()
  test.onTestFinished(() => { now.mockRestore(); hub.dispose() })
  const times = () => items()?.map(item => item.time)
  const peer = { ...task, id: 'peer' }
  rows.set([{ ...task, time: 20 }, peer, { ...task, id: 'paused', time: null }])
  expect(times()).toEqual([20, 100, null])
  now.mockReturnValue(200)
  rows.set([task, { ...peer, status: 'done' }])
  expect(times()).toEqual([20, 200])
  rows.set([{ ...task, time: 'later' }, { ...peer, time: 75 }])
  expect(times()).toEqual(['later', 75])
  now.mockReturnValue(300)
  rows.set([task, peer])
  expect(times()).toEqual([300, 75])
  rows.set([peer])
  now.mockReturnValue(400)
  rows.set([task, peer])
  expect(times()).toEqual([400, 75])
})

it('preserves identical reports while publishing changes to actions, stopping and detail fields', (test) => {
  const { hub, rows, items } = fixture()
  test.onTestFinished(() => { hub.dispose() })
  const changed = vi.fn()
  hub.items.subscribe(changed)
  const navigate = vi.fn()
  const rich = (): Item => ({
    ...task, time: 1,
    action: { kind: 'goto', onClick: navigate },
    details: { title: 'Build', description: ['one', 'two'], usage: { tokens: 10, durationMs: 200 } },
  })
  const first = rich()
  rows.set([first])
  const cached = items()
  rows.set([first])
  rows.set([{ ...first, details: { ...first.details } }])
  rows.set([rich()])
  expect(items()).toBe(cached)
  expect(changed).toHaveBeenCalledOnce()
  const update = (patch: Partial<Item>) => {
    const next = { ...first, ...patch }
    const before = items()
    rows.set([next])
    expect(items()).not.toBe(before)
    expect(items()).toEqual([next])
    rows.set([first])
    expect(items()).toEqual([first])
  }
  update({ id: 'other' })
  update({ icon: 'icon.png' })
  update({ time: 2 })
  update({ weight: 3 })
  update({ onStop: () => false })
  update({ action: { kind: 'goto', onClick: vi.fn() } })
  update({ action: undefined })
  update({ details: undefined })
  update({ details: { ...first.details, title: null } })
  update({ details: { ...first.details, statusText: 'Pending' } })
  update({ details: { ...first.details, description: undefined } })
  update({ details: { ...first.details, description: ['one'] } })
  update({ details: { ...first.details, description: ['one', 'three'] } })
  update({ details: { ...first.details, usage: undefined } })
  update({ details: { ...first.details, usage: { tokens: 20, durationMs: 200 } } })
  update({ details: { ...first.details, usage: { tokens: 10, durationMs: 500 } } })
  rows.set([{ ...first, action: { kind: 'expand' } }])
  const expanded = items()
  rows.set([{ ...first, action: { kind: 'expand' } }])
  expect(items()).toBe(expanded)
})
