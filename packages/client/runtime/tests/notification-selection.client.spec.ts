// @vitest-environment jsdom
/** Notification taps use authenticated Session recovery in the destination document. */
import { Context } from '@deepseek-ai/cordis'
import { clientSessionKey } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionRuntime, takeNotificationSession } from '../src/client/sessions/service.ts'
import { FakeApiClient, fakeRemote, ok } from './fake-api.client.ts'

const runtime = '10000000-0000-4000-8000-00000000000a'
const other = '20000000-0000-4000-8000-00000000000b'

afterEach(() => { history.replaceState(null, '', '/'); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it.each([true, false])('applies a tapped Session after its destination catalog validates visibility (%s)', async (visible) => {
  history.replaceState({ page: 1 }, '', `/?dshRuntime=${runtime}#dshPushSession=noticed`)
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => { throw new Error('storage unavailable') } })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const ctx = new Context()
  const api = new FakeApiClient()
  const id = 'noticed' as SessionId
  api.onList = async () => ok({ items: visible ? [{ sessionId: id, updatedAt: 1, running: false, blank: false }] : [] })
  const initialSelection = takeNotificationSession(runtime.toUpperCase())
  const sessions = new SessionRuntime(ctx, api, fakeRemote(api), undefined, { initialSelection, selectionPersistenceKey: 'account-runtime' })
  try {
    expect(initialSelection).toBe(id)
    expect(location.hash).toBe('')
    expect(history.state).toEqual({ page: 1 })
    expect(takeNotificationSession(runtime)).toBeUndefined()
    await sessions.refresh()
    expect(sessions.list.getSnapshot().current).toBe(visible ? id : undefined)
    expect(api.calls.filter(c => c.method === 'session.history')).toHaveLength(visible ? 1 : 0)
  } finally { await ctx.fiber.dispose() }
})

it('ignores a different Runtime, an addressed Session from the pool, and a standalone document', () => {
  history.replaceState(null, '', `/?dshRuntime=${other}#dshPushSession=noticed`)
  expect(takeNotificationSession(undefined)).toBeUndefined()
  expect(takeNotificationSession(runtime)).toBeUndefined()
  const composite = clientSessionKey({ kind: 'project', projectId: 7 }, 'noticed' as SessionId)
  history.replaceState(null, '', `/?dshRuntime=${runtime}#${new URLSearchParams({ dshPushSession: composite })}`)
  expect(takeNotificationSession(runtime)).toBeUndefined()
})
