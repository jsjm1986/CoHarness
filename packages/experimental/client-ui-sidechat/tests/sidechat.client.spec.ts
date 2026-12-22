// @vitest-environment jsdom
import { SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import { afterEach, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@deepseek-ai/dsh-client-runtime/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSidechat } from '../src/client/control.ts'

const runtimes: SlotTestRuntime[] = []
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.dispose()
})

async function setup() {
  const runtime = await SlotTestRuntime.create()
  runtimes.push(runtime)
  const { sessions, ctx } = runtime
  const archiveSession = vi.fn(async () => {})
  const unarchiveSession = vi.fn(async () => {})
  runtime.provide('uiWorkspace', { archiveSession, unarchiveSession })
  const append = vi.fn(() => true)
  runtime.provide('conversation', { captureDraftAppender: () => append })
  const main = await sessions.add({ id: 'main', summary: { projectId: 7 } })
  const projectionValues: NonNullable<SessionSummary['projectionValues']> & { sideConversation: boolean } = { sideConversation: true }
  const extra = async (id: string, projectId: number, running = false) => sessions.add({
    id, summary: { parentId: main, projectId, running, projectionValues },
  }, { current: false })
  const side = await extra('side', 7)
  const active = await extra('active', 7, true)
  const foreign = await extra('foreign', 8)
  const open = vi.fn((_id: SessionId) => true as const)
  ctx.on('workspace/open-session-aside', open)
  const control = createSidechat(ctx)
  return { sessions, control, append, main, side, active, foreign, open, archiveSession, unarchiveSession }
}

it('limits child activities to this source and project, and refuses active or foreign archives', async () => {
  const { main, active, side, foreign, control, open, archiveSession, unarchiveSession } = await setup()
  const activity = control.observe(main)
  const before = activity.getSnapshot()
  expect(activity.getSnapshot()).toBe(before)
  expect(before.map(row => [row.id, row.status])).toEqual([[active, 'running'], [side, 'inactive']])
  control.focus(main, foreign)
  expect(open).not.toHaveBeenCalled()
  control.focus(main, side)
  expect(open).toHaveBeenCalledWith(side)
  await control.manage(main, active, 'archive')
  await control.manage(main, foreign, 'archive')
  expect(archiveSession).not.toHaveBeenCalled()
  await control.manage(main, side, 'archive')
  expect(archiveSession).toHaveBeenCalledWith(side)
  control.undo(main, foreign)
  expect(unarchiveSession).not.toHaveBeenCalled()
  control.undo(main, side)
  expect(unarchiveSession).toHaveBeenCalledWith(side)
})

it('deduplicates rapid requests and does not open the child after selection changes', async () => {
  const { sessions, control, main, side, foreign, open } = await setup()
  const pending = Promise.withResolvers<SessionId>()
  const fork = vi.spyOn(sessions, 'fork').mockReturnValue(pending.promise)
  const first = control.fork(main)
  await control.fork(main)
  expect(fork).toHaveBeenCalledExactlyOnceWith({ sessionId: main, forkPurpose: 'sidechat' })
  await sessions.setCurrent(foreign)
  pending.resolve(side)
  await first
  expect(open).not.toHaveBeenCalled()
  expect(control.hooks.feedback.getSnapshot()).toBeUndefined()
  await control.fork(foreign)
  expect(fork).toHaveBeenCalledTimes(1)
})

it('quotes a side reply only into its selected parent and refuses stale or foreign targets', async () => {
  const { sessions, control, append, main, side, foreign } = await setup()
  expect(control.quote(main, side, 'First line\n/command')).toBe(true)
  expect(append).toHaveBeenCalledWith('> First line\n> /command')
  expect(control.quote(main, foreign, 'Wrong owner')).toBe(false)
  await sessions.setCurrent(foreign)
  expect(control.quote(main, side, 'Late')).toBe(false)
  expect(append).toHaveBeenCalledTimes(1)
})

it('publishes the latest activity and releases listeners after the pane closes', async () => {
  const { control, sessions, main, side, open } = await setup()
  const activity = control.observe(main)
  const changed = vi.fn()
  const unsubscribe = activity.subscribe(changed)
  const row = () => activity.getSnapshot().find(item => item.id === side)
  await sessions.updateSummary(side, { completed: true })
  expect(row()?.status).toBe('done')
  await sessions.updateSummary(side, { completionFailed: true })
  expect(row()?.status).toBe('failed')
  await sessions.updateSummary(side, { pendingInteraction: 'question' })
  expect(row()?.status).toBe('attention')
  expect(changed).toHaveBeenCalled()
  const action = row()?.action
  if (action?.kind !== 'goto') throw new Error('Missing navigation')
  action.onClick()
  expect(open).toHaveBeenCalledExactlyOnceWith(side)
  unsubscribe()
  changed.mockClear()
  await sessions.updateSummary(side, { projectId: 9 })
  expect(changed).not.toHaveBeenCalled()
  expect(row()).toBeUndefined()
  action.onClick()
  expect(open).toHaveBeenCalledTimes(1)
})

it('rejects empty names, refused renames and transport failures without retaining the child', async () => {
  const { sessions, control, main } = await setup()
  const rename = vi.fn(async () => ({ ok: false as const, error: { code: 'cancelled' as const, message: 'private', details: {} } }))
  const projectionValues: NonNullable<SessionSummary['projectionValues']> & { sideConversation: boolean } = { sideConversation: true }
  const child = await sessions.add({
    id: 'rename', session: { rename },
    summary: { parentId: main, projectId: 7, projectionValues },
  }, { current: false })
  const failed = { source: main, notice: 'failed' }
  await control.manage(main, child, 'rename', '  ')
  expect(rename).not.toHaveBeenCalled()
  expect(control.hooks.feedback.getSnapshot()).toEqual(failed)
  await control.manage(main, child, 'rename', '  First  ')
  expect(rename).toHaveBeenCalledExactlyOnceWith('First')
  expect(control.hooks.feedback.getSnapshot()).toEqual(failed)
  rename.mockRejectedValueOnce(new Error('private'))
  await control.manage(main, child, 'rename', 'Second')
  expect(control.hooks.feedback.getSnapshot()).toEqual(failed)
  expect(sessions.retainInfo(child).getSnapshot().referenceCount).toBe(0)
  const retain = sessions.retain.bind(sessions)
  vi.spyOn(sessions, 'retain').mockImplementationOnce((target, options) => {
    const ref = retain(target, options)
    sessions.list.update((draft) => { Reflect.deleteProperty(draft.byId, child) })
    return ref
  })
  await control.manage(main, child, 'rename', 'After removal')
  expect(rename).toHaveBeenCalledTimes(2)
  expect(control.hooks.feedback.getSnapshot()).toEqual(failed)
  expect(sessions.retainInfo(child).getSnapshot().referenceCount).toBe(0)
})

it('leaves the second parent’s pending action alone when an earlier fork fails', async () => {
  const { sessions, control, main, open } = await setup()
  const first = Promise.withResolvers<SessionId>()
  const second = Promise.withResolvers<SessionId>()
  vi.spyOn(sessions, 'fork').mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  const earlier = control.fork(main)
  const other = await sessions.add({ id: 'another parent' })
  const latest = control.fork(other)
  first.reject(new Error('expired'))
  await earlier
  expect(control.hooks.feedback.getSnapshot()).toEqual({ source: other, busy: true })
  second.resolve(main)
  await latest
  expect(open).not.toHaveBeenCalled()
  expect(control.hooks.feedback.getSnapshot()).toEqual({ source: other, notice: 'openFailed' })
})

it('distinguishes fork-unavailable from generic redacted failures', async () => {
  const { sessions, control, main } = await setup()
  const unavailable = Object.assign(new Error('fork unavailable'), {
    name: 'SessionForkError',
    rpcError: { code: 'fork-unavailable', message: 'This fork mode is unavailable.', details: { sessionId: main } },
  })
  vi.spyOn(sessions, 'fork').mockRejectedValueOnce(unavailable)
  await control.fork(main)
  expect(control.hooks.feedback.getSnapshot()).toEqual({ source: main, notice: 'unavailable' })

  const denied = Object.assign(new Error('forbidden'), {
    name: 'SessionForkError',
    rpcError: { code: 'collaboration-forbidden', message: 'private', details: { sessionId: main } },
  })
  vi.spyOn(sessions, 'fork').mockRejectedValueOnce(denied)
  await control.fork(main)
  expect(control.hooks.feedback.getSnapshot()).toEqual({ source: main, notice: 'failed' })
})
