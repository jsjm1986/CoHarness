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
