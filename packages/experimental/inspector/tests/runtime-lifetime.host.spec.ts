/** Synthetic console subscriptions across asynchronous domain activation. */
import { expect, it, vi } from 'vitest'
import type { RuntimeBackend } from '../src/shared/cdp/realm.ts'
import { RuntimeDomainSession } from '../src/worker/cdp/domains/runtime/session.ts'
import type { InspectorRealmSession } from '../src/worker/inspection/realm.ts'
import type { InspectorRealmSessionSet } from '../src/worker/cdp/realm-sessions.ts'

it.each(['close', 'disable'] as const)('does not subscribe after %s during activation', async (action) => {
  const pending = Promise.withResolvers<undefined>()
  const subscribe = vi.fn(() => () => {})
  const realm: Partial<InspectorRealmSession> = {
    descriptor: { realmId: 'fixture' } as InspectorRealmSession['descriptor'],
    runtime: { state: 'supported', backend: { enable: async () => { await pending.promise }, disable: async () => {} } as RuntimeBackend },
    console: { state: 'supported', backend: { subscribe, clear: async () => {} } },
    context: { kind: 'synthetic', id: 1, uniqueId: 'fixture', origin: '' },
  }
  const realms: Pick<InspectorRealmSessionSet, 'all' | 'subscribe'> = {
    all: () => [realm as InspectorRealmSession],
    subscribe: () => () => {},
  }
  const enabled = Promise.withResolvers<unknown>()
  const disabled = Promise.withResolvers<unknown>()
  const session = new RuntimeDomainSession({
    send(payload) {
      if (!payload || typeof payload !== 'object' || !('id' in payload)) return
      if (payload.id === 1) enabled.resolve(payload)
      if (payload.id === 2) disabled.resolve(payload)
    },
    close() {},
  }, realms as InspectorRealmSessionSet)
  try {
    expect(session.handle({ id: 1, method: 'Runtime.enable', params: {} })).toBe(true)
    if (action === 'close') session.close()
    else {
      expect(session.handle({ id: 2, method: 'Runtime.disable', params: {} })).toBe(true)
      await expect(disabled.promise).resolves.toEqual({ id: 2, result: {} })
    }
    pending.resolve(undefined)
    await expect(enabled.promise).resolves.toEqual({ id: 1, result: {} })
    expect(subscribe).not.toHaveBeenCalled()
  } finally {
    pending.resolve(undefined)
    session.close()
  }
})
