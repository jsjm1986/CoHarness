import { describe, expect, it, vi } from 'vitest'
import { createBrowserAccountPreferencesTransport } from '@deepseek-ai/dsh-client-connection/client'
import type {
  AccountPreferenceMutation, AccountPreferencesTransport, AccountPreferencesView,
} from '@deepseek-ai/dsh-client-connection/client'
import {
  AccountOrHostSettingsScopeController,
  AccountPreferencesMirror,
  AccountSettingsScopeController,
} from '../src/client/account-scope.ts'
import type { SettingsScope, SettingsScopeSnapshot } from '@deepseek-ai/dsh-client-runtime/client'
import { DeveloperToolsPreference } from '../src/client/developer-tools.ts'
import type { DeveloperToolsSettings } from '../src/developer-tools-settings.ts'

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((finish, fail) => { resolve = finish; reject = fail })
  return { promise, resolve, reject }
}

function tracked<T>(work: Promise<unknown>[], promise: Promise<T>): Promise<T> {
  work.push(Promise.allSettled([promise]))
  return promise
}

async function microtaskBarrier(): Promise<void> {
  await new Promise<void>((resolve) => { queueMicrotask(resolve) })
}

const initial: AccountPreferencesView = {
  revision: 0,
  migrated: true,
  values: {
    locale: {},
    'ui-theme': { preference: 'system', fontSize: 14, codeFontSize: 11, terminalFontSize: 13,
      textFontFamily: '', codeFontFamily: '', terminalFontFamily: '' },
    'ui-conversation': {
      busyEnter: 'queue', chatContentWidth: 748, chatFullWidth: false, chatFontSize: 14,
      transcriptView: 'detailed', performanceUsage: 'detailed', linkOpening: 'sidebar',
    },
  },
  overrides: { locale: {}, 'ui-theme': {}, 'ui-conversation': {} },
}

/** Product defaults each `ui-conversation` field falls back to after an unset. */
const CONVERSATION_DEFAULTS: Record<string, unknown> = {
  busyEnter: 'queue',
  chatContentWidth: 748,
  chatFullWidth: false,
  chatFontSize: 14,
  transcriptView: 'detailed',
  performanceUsage: 'detailed',
  linkOpening: 'sidebar',
}

function themeView(revision: number, preference: 'light' | 'dark'): AccountPreferencesView {
  return {
    ...initial,
    revision,
    values: { ...initial.values, 'ui-theme': { ...initial.values['ui-theme'], preference } },
    overrides: { ...initial.overrides, 'ui-theme': { preference } },
  }
}

function conflictError(): Error {
  return Object.assign(new Error('stale account preference revision'), {
    status: 409, code: 'account-preferences-conflict',
  })
}

function transport(): AccountPreferencesTransport & { calls: AccountPreferenceMutation[] } {
  let current = structuredClone(initial)
  const calls: AccountPreferenceMutation[] = []
  return {
    calls,
    async describe() { return structuredClone(current) },
    async mutate(mutation) {
      calls.push(mutation)
      current = {
        ...current,
        revision: current.revision + 1,
        values: {
          ...current.values,
          [mutation.namespace]: mutation.namespace === 'locale'
            ? (mutation.operation === 'unset' ? {} : { preference: mutation.value as 'zh' | 'en' })
            : mutation.namespace === 'ui-theme'
              ? { ...current.values['ui-theme'], preference: mutation.operation === 'unset' ? 'system' : mutation.value as 'light' | 'dark' | 'system' }
              : {
                ...current.values['ui-conversation'],
                [mutation.field]: mutation.operation === 'unset'
                  ? CONVERSATION_DEFAULTS[mutation.field]
                  : mutation.value,
              },
        },
        overrides: {
          ...current.overrides,
          [mutation.namespace]: mutation.operation === 'unset'
            ? {}
            : mutation.namespace === 'locale'
              ? { preference: mutation.value as 'zh' | 'en' }
              : mutation.namespace === 'ui-theme'
                ? { preference: mutation.value as 'light' | 'dark' | 'system' }
                : {
                  ...current.overrides['ui-conversation'],
                  [mutation.field]: mutation.value,
                },
        },
      }
      return structuredClone(current)
    },
  }
}

function hostScope(): SettingsScope<unknown> {
  const snapshot: SettingsScopeSnapshot<unknown> = {
    status: 'ready', value: { preference: 'system' }, base: {}, user: {}, revision: 1,
    writable: true, writableReason: undefined, write: { status: 'idle' }, mode: 'host',
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    set: vi.fn(async () => {}),
    unset: vi.fn(async () => {}),
  }
}

function codingViewScope(enabled: boolean, hostWritable: boolean) {
  const api = transport()
  const mirror = new AccountPreferencesMirror(api)
  mirror.accept({
    ...initial,
    values: { ...initial.values, 'ui-settings': { enabled } },
    overrides: { ...initial.overrides, 'ui-settings': { enabled } },
  })
  const account = new AccountSettingsScopeController<DeveloperToolsSettings>(api, { namespace: 'ui-settings' }, mirror)
  const snapshot = { ...hostScope().getSnapshot(), value: { enabled: false }, writable: hostWritable }
  const hostSet = vi.fn(async () => {})
  const host = { ...hostScope(), getSnapshot: () => snapshot, set: hostSet }
  const scope = new AccountOrHostSettingsScopeController(account, host, mirror, 'ui-settings')
  return { api, mirror, scope, hostSet }
}

describe('account settings scope', () => {
  it('reports an unavailable mirror without a transport and ignores unknown namespaces', async () => {
    const mirror = new AccountPreferencesMirror(undefined)
    expect(mirror.getSnapshot()).toMatchObject({ status: 'unavailable', unsupported: true })
    await mirror.ensure()
    await mirror.load()
    expect(mirror.namespace('unknown')).toBeUndefined()
    const scope = new AccountSettingsScopeController(undefined, { namespace: 'ui-theme' }, mirror)
    expect(scope.getSnapshot()).toMatchObject({ status: 'unavailable', writable: false, writableReason: 'account' })
    await scope.set('preference', 'dark')
    await scope.unset('preference')
    await scope.dispose()
  })

  it('projects every account namespace and preserves a transient read failure after a good view', async () => {
    const api = transport()
    const mirror = new AccountPreferencesMirror(api)
    await mirror.ensure()
    expect(mirror.namespace('locale')).toMatchObject({ ns: 'locale', base: {}, user: {} })
    expect(mirror.namespace('ui-theme')).toMatchObject({ ns: 'ui-theme', base: { preference: 'system' } })
    expect(mirror.namespace('ui-conversation')).toMatchObject({
      ns: 'ui-conversation',
      base: {
        busyEnter: 'queue', chatContentWidth: 748, chatFullWidth: false, chatFontSize: 14,
        transcriptView: 'detailed', performanceUsage: 'detailed', linkOpening: 'sidebar',
      },
    })
    expect(mirror.namespace('other')).toBeUndefined()

    const failing: AccountPreferencesTransport = {
      describe: async () => { throw new Error('temporary account store failure') },
      mutate: async () => initial,
    }
    const held = new AccountPreferencesMirror(failing)
    held.accept(initial)
    await held.load()
    expect(held.getSnapshot()).toMatchObject({ status: 'ready', error: 'temporary account store failure', unsupported: false })
  })

  it('coalesces an in-flight account read and skips a ready read', async () => {
    const pending = deferred<AccountPreferencesView>()
    const api: AccountPreferencesTransport = {
      describe: () => pending.promise.then(value => structuredClone(value)),
      mutate: async () => structuredClone(initial),
    }
    const mirror = new AccountPreferencesMirror(api)
    const first = mirror.load()
    expect(mirror.load()).toBe(first)
    pending.resolve(initial)
    await first
    await expect(mirror.ensure()).resolves.toBeUndefined()
  })

  it('claims the read slot before publishing loading, so reentrant callers join one wire call', async () => {
    const pending = deferred<AccountPreferencesView>()
    const describe = vi.fn(() => pending.promise.then(value => structuredClone(value)))
    const mirror = new AccountPreferencesMirror({
      describe,
      mutate: async () => structuredClone(initial),
    })
    const calls: Promise<void>[] = []
    mirror.subscribe(() => {
      if (mirror.getSnapshot().status === 'loading') calls.push(mirror.ensure(), mirror.load())
    })
    const first = mirror.load()
    pending.resolve(initial)
    await first
    await Promise.all(calls)
    expect(describe).toHaveBeenCalledOnce()
    expect(calls.length).toBeGreaterThan(0)
  })

  it('retires a same-turn predecessor before admission and coalesces behind the sole started GET', async () => {
    const pending = deferred<AccountPreferencesView>()
    const started = deferred<undefined>()
    const describe = vi.fn<AccountPreferencesTransport['describe']>(() => {
      started.resolve(undefined)
      return pending.promise
    })
    const mirror = new AccountPreferencesMirror({ describe, mutate: async () => initial })
    const work: Promise<unknown>[] = []
    try {
      const old = tracked(work, mirror.load())
      const fresh = tracked(work, mirror.load(true))
      expect(mirror.load()).toBe(fresh)
      expect(mirror.ensure()).toBe(fresh)
      await started.promise
      await old
      expect(describe).toHaveBeenCalledOnce()
      expect(describe.mock.calls[0]?.[0]?.aborted).toBe(false)
      expect(mirror.load()).toBe(fresh)
      expect(mirror.ensure()).toBe(fresh)
      pending.resolve(themeView(3, 'light'))
      await fresh
      expect(mirror.getSnapshot()).toMatchObject({ status: 'ready', error: null, view: { revision: 3 } })
    } finally {
      pending.resolve(initial)
      await Promise.allSettled([...work, mirror.dispose()])
    }
  })

  it.each(['refresh', 'dispose', 'accept'] as const)(
    'retires a read before wire admission after loading subscriber %s',
    async (action) => {
      const pending = deferred<AccountPreferencesView>()
      const started = deferred<undefined>()
      const describe = vi.fn<AccountPreferencesTransport['describe']>(() => {
        started.resolve(undefined)
        return pending.promise
      })
      const mirror = new AccountPreferencesMirror({ describe, mutate: async () => initial })
      const work: Promise<unknown>[] = []
      const disposals: Promise<void>[] = []
      const settlements: string[] = []
      const snapshots: Array<ReturnType<typeof mirror.getSnapshot>> = []
      let acted = false
      let successor: Promise<void> | undefined
      const unsubscribe = mirror.subscribe(() => {
        const snapshot = mirror.getSnapshot()
        snapshots.push(snapshot)
        if (snapshot.status !== 'loading' || acted) return
        acted = true
        if (action === 'refresh') successor = tracked(work, mirror.load(true))
        else if (action === 'dispose') {
          disposals.push(tracked(work, mirror.dispose().then(() => { settlements.push('dispose-1') })))
          disposals.push(tracked(work, mirror.dispose().then(() => { settlements.push('dispose-2') })))
        } else mirror.accept(themeView(5, 'dark'))
      })
      try {
        const old = tracked(work, mirror.load().then(() => { settlements.push('read') }))
        await microtaskBarrier()
        expect(acted).toBe(true)
        if (action === 'refresh') {
          await started.promise
          expect(describe).toHaveBeenCalledOnce()
          expect(describe.mock.calls[0]?.[0]?.aborted).toBe(false)
          await old
          expect(mirror.load()).toBe(successor)
          pending.resolve(themeView(4, 'light'))
          await successor
          expect(mirror.getSnapshot()).toMatchObject({ status: 'ready', error: null, view: { revision: 4 } })
          expect(snapshots.map(snapshot => snapshot.status)).toEqual(['loading', 'ready'])
        } else {
          expect(describe).not.toHaveBeenCalled()
          await old
          await Promise.all(disposals)
          if (action === 'dispose') {
            expect(settlements).toEqual(['read', 'dispose-1', 'dispose-2'])
            expect(mirror.getSnapshot()).toMatchObject({ status: 'loading', view: undefined, error: null })
            expect(snapshots.map(snapshot => snapshot.status)).toEqual(['loading'])
          } else {
            expect(mirror.getSnapshot()).toMatchObject({ status: 'ready', error: null, view: { revision: 5 } })
            expect(snapshots.map(snapshot => snapshot.status)).toEqual(['loading', 'ready'])
            await mirror.ensure()
          }
        }
        expect(snapshots.every(snapshot => snapshot.error === null)).toBe(true)
      } finally {
        unsubscribe()
        pending.resolve(themeView(100, 'light'))
        await Promise.allSettled([...work, mirror.dispose()])
      }
    },
  )

  it.each([
    { revision: 0, outcome: 'resolve' },
    { revision: 0, outcome: 'reject' },
    { revision: 9, outcome: 'resolve' },
    { revision: 9, outcome: 'reject' },
  ] as const)('serves accepted revision $revision while a retired GET waits to $outcome', async ({ revision, outcome }) => {
    const pending = deferred<AccountPreferencesView>()
    const started = deferred<undefined>()
    const describe = vi.fn<AccountPreferencesTransport['describe']>(() => {
      started.resolve(undefined)
      return pending.promise
    })
    const api: AccountPreferencesTransport = { describe, mutate: async () => structuredClone(initial) }
    const mirror = new AccountPreferencesMirror(api)
    const work: Promise<void>[] = []
    try {
      mirror.accept(initial)
      const stale = mirror.load()
      work.push(stale)
      await started.promise
      mirror.accept({
        ...initial,
        revision,
        values: { ...initial.values, 'ui-theme': { ...initial.values['ui-theme'], preference: 'dark' } },
      })
      const accepted = mirror.getSnapshot()
      expect(describe.mock.calls[0]?.[0]?.aborted).toBe(true)
      const ensured = vi.fn()
      work.push(mirror.ensure().then(() => { ensured() }))
      const firstDisposed = vi.fn()
      const secondDisposed = vi.fn()
      work.push(mirror.dispose().then(() => { firstDisposed() }))
      work.push(mirror.dispose().then(() => { secondDisposed() }))
      await microtaskBarrier()
      expect(ensured).toHaveBeenCalledOnce()
      expect(firstDisposed).not.toHaveBeenCalled()
      expect(secondDisposed).not.toHaveBeenCalled()
      const listener = vi.fn()
      const unsubscribe = mirror.subscribe(listener)
      try {
        if (outcome === 'resolve') pending.resolve({ ...initial, revision: 100 })
        else pending.reject(new Error('retired account read failed'))
        await Promise.all(work)
        expect(firstDisposed).toHaveBeenCalledOnce()
        expect(secondDisposed).toHaveBeenCalledOnce()
        expect(mirror.getSnapshot()).toBe(accepted)
        expect(listener).not.toHaveBeenCalled()
        await mirror.ensure()
        expect(describe).toHaveBeenCalledOnce()
      } finally {
        unsubscribe()
      }
    } finally {
      pending.resolve(initial)
      await Promise.allSettled([...work, mirror.dispose()])
    }
  })

  it('ignores a mutation answer carrying an older revision than the held view', async () => {
    const mirror = new AccountPreferencesMirror({
      describe: async () => structuredClone(initial),
      mutate: async () => structuredClone(initial),
    })
    mirror.accept({ ...initial, revision: 9 })
    mirror.accept({ ...initial, revision: 8 })
    expect(mirror.getSnapshot().view?.revision).toBe(9)
  })

  it('does not retire a current read for an older accept or regress the held revision with its GET', async () => {
    const pending = deferred<AccountPreferencesView>()
    const started = deferred<undefined>()
    const describe = vi.fn<AccountPreferencesTransport['describe']>(() => {
      started.resolve(undefined)
      return pending.promise
    })
    const mirror = new AccountPreferencesMirror({ describe, mutate: async () => structuredClone(initial) })
    const work: Promise<void>[] = []
    try {
      mirror.accept({ ...initial, revision: 9 })
      const read = mirror.load()
      work.push(read)
      await started.promise
      mirror.accept({ ...initial, revision: 8 })
      expect(describe.mock.calls[0]?.[0]?.aborted).toBe(false)
      expect(mirror.load()).toBe(read)
      pending.resolve({ ...initial, revision: 7 })
      await read
      expect(mirror.getSnapshot()).toMatchObject({ status: 'ready', error: null, view: { revision: 9 } })
      expect(describe).toHaveBeenCalledOnce()
    } finally {
      pending.resolve(initial)
      await Promise.allSettled([...work, mirror.dispose()])
    }
  })

  it.each(['resolve', 'reject'] as const)('keeps the successor slot after a started predecessor %s', async (outcome) => {
    const first = deferred<AccountPreferencesView>()
    const second = deferred<AccountPreferencesView>()
    const firstStarted = deferred<undefined>()
    const secondStarted = deferred<undefined>()
    const describe = vi.fn<AccountPreferencesTransport['describe']>()
      .mockImplementationOnce(() => { firstStarted.resolve(undefined); return first.promise })
      .mockImplementationOnce(() => { secondStarted.resolve(undefined); return second.promise })
    const mirror = new AccountPreferencesMirror({ describe, mutate: async () => structuredClone(initial) })
    const work: Promise<void>[] = []
    try {
      const old = mirror.load()
      work.push(old)
      await firstStarted.promise
      const fresh = mirror.load(true)
      work.push(fresh)
      await secondStarted.promise
      expect(fresh).not.toBe(old)
      expect(describe.mock.calls[0]?.[0]?.aborted).toBe(true)
      expect(describe.mock.calls[1]?.[0]?.aborted).toBe(false)
      if (outcome === 'resolve') first.resolve(initial)
      else first.reject(new Error('retired account read failed'))
      await old
      expect(mirror.load()).toBe(fresh)
      expect(mirror.ensure()).toBe(fresh)
      second.resolve({ ...initial, revision: 4 })
      await fresh
      expect(mirror.getSnapshot()).toMatchObject({ status: 'ready', error: null, view: { revision: 4 } })
      expect(describe).toHaveBeenCalledTimes(2)
    } finally {
      first.resolve(initial)
      second.resolve({ ...initial, revision: 4 })
      await Promise.allSettled([...work, mirror.dispose()])
    }
  })

  it.each(['resolve', 'reject'] as const)('both disposals await a retired GET after its successor settles: %s', async (outcome) => {
    const first = deferred<AccountPreferencesView>()
    const second = deferred<AccountPreferencesView>()
    const firstStarted = deferred<undefined>()
    const secondStarted = deferred<undefined>()
    const describe = vi.fn<AccountPreferencesTransport['describe']>()
      .mockImplementationOnce(() => { firstStarted.resolve(undefined); return first.promise })
      .mockImplementationOnce(() => { secondStarted.resolve(undefined); return second.promise })
    const mirror = new AccountPreferencesMirror({ describe, mutate: async () => structuredClone(initial) })
    const work: Promise<void>[] = []
    try {
      const old = mirror.load()
      work.push(old)
      await firstStarted.promise
      const fresh = mirror.load(true)
      work.push(fresh)
      await secondStarted.promise
      second.resolve({ ...initial, revision: 4 })
      await fresh
      const accepted = mirror.getSnapshot()
      const listener = vi.fn()
      const unsubscribe = mirror.subscribe(listener)
      try {
        const firstDisposed = vi.fn()
        const secondDisposed = vi.fn()
        work.push(mirror.dispose().then(() => { firstDisposed() }))
        work.push(mirror.dispose().then(() => { secondDisposed() }))
        await microtaskBarrier()
        expect(firstDisposed).not.toHaveBeenCalled()
        expect(secondDisposed).not.toHaveBeenCalled()
        if (outcome === 'resolve') first.resolve({ ...initial, revision: 100 })
        else first.reject(new Error('retired account read failed'))
        await Promise.all(work)
        expect(firstDisposed).toHaveBeenCalledOnce()
        expect(secondDisposed).toHaveBeenCalledOnce()
        mirror.accept({ ...initial, revision: 100 })
        await mirror.ensure()
        await mirror.load()
        await mirror.load(true)
        expect(mirror.getSnapshot()).toBe(accepted)
        expect(describe).toHaveBeenCalledTimes(2)
        expect(listener).not.toHaveBeenCalled()
      } finally {
        unsubscribe()
      }
    } finally {
      first.resolve(initial)
      second.resolve({ ...initial, revision: 4 })
      await Promise.allSettled([...work, mirror.dispose()])
    }
  })

  it('keeps malformed account values unavailable and reports blocked or invalid writes', async () => {
    const malformed = new AccountPreferencesMirror({
      describe: async () => structuredClone(initial),
      mutate: async () => initial,
    })
    const malformedApi: AccountPreferencesTransport = {
      describe: async () => structuredClone(initial),
      mutate: async () => initial,
    }
    const malformedScope = new AccountSettingsScopeController(
      malformedApi,
      { namespace: 'ui-theme', decode: () => undefined },
      malformed,
    )
    malformed.accept(initial)
    expect(malformedScope.getSnapshot().status).toBe('unavailable')
    await malformedScope.dispose()

    const arrayMirror = new AccountPreferencesMirror({
      describe: async () => structuredClone(initial),
      mutate: async () => initial,
    })
    const arrayApi: AccountPreferencesTransport = {
      describe: async () => structuredClone(initial),
      mutate: async () => initial,
    }
    const arrayScope = new AccountSettingsScopeController(arrayApi, { namespace: 'ui-theme' }, arrayMirror)
    arrayMirror.accept({ ...initial, values: { ...initial.values, 'ui-theme': [] as never } })
    expect(arrayScope.getSnapshot().status).toBe('unavailable')
    await arrayScope.dispose()

    const api: AccountPreferencesTransport = {
      describe: async () => structuredClone(initial),
      mutate: async (mutation) => {
        if ((mutation as { field: string }).field === 'bad') throw new Error('write failed')
        return structuredClone(initial)
      },
    }
    const mirror = new AccountPreferencesMirror(api)
    const scope = new AccountSettingsScopeController(api, { namespace: 'ui-theme' }, mirror)
    await mirror.ensure()
    await scope.set('preference.with.dot', 'dark')
    expect(scope.getSnapshot().write).toMatchObject({ status: 'error', code: 'invalid-field' })
    await scope.set('preference', 'dark')
    expect(scope.getSnapshot().write).toMatchObject({ status: 'idle' })
    await scope.set('bad', 'dark')
    expect(scope.getSnapshot().write).toMatchObject({ status: 'error', code: 'transport' })
    await scope.dispose()
  })

  it('blocks writes while the account mirror has no namespace and handles non-Error failures', async () => {
    const api: AccountPreferencesTransport = {
      describe: async () => { throw 'account read failed' },
      mutate: async () => { throw 'account write failed' },
    }
    const mirror = new AccountPreferencesMirror(api)
    const scope = new AccountSettingsScopeController(api, { namespace: 'ui-theme' }, mirror)
    await mirror.load()
    await scope.set('preference', 'dark')
    expect(scope.getSnapshot().write).toMatchObject({ status: 'blocked', reason: 'account' })
    await scope.dispose()
  })

  it('drains the current write without publishing it or starting queued writes after disposal', async () => {
    const pending = deferred<AccountPreferencesView>()
    const mutate = vi.fn(async () => pending.promise)
    const api: AccountPreferencesTransport = {
      describe: async () => structuredClone(initial),
      mutate,
    }
    const mirror = new AccountPreferencesMirror(api)
    const scope = new AccountSettingsScopeController(api, { namespace: 'ui-theme' }, mirror)
    await mirror.ensure()
    const write = scope.set('preference', 'dark')
    await vi.waitFor(() => { expect(scope.getSnapshot().write.status).toBe('saving') })
    const queued = scope.set('preference', 'light')
    const disposed = scope.dispose()
    pending.resolve(structuredClone(initial))
    await Promise.all([write, queued, disposed])
    await scope.set('preference', 'system')
    expect(mutate).toHaveBeenCalledOnce()
    expect(scope.getSnapshot().write.status).toBe('saving')
  })

  it('drops a superseded failed write and reports coded non-Error failures', async () => {
    const first = deferred<AccountPreferencesView>()
    const requests: AccountPreferenceMutation[] = []
    const api: AccountPreferencesTransport = {
      describe: async () => structuredClone(initial),
      mutate: async (mutation) => {
        requests.push(mutation)
        if (requests.length === 1) return first.promise
        throw { code: 'coded-failure' }
      },
    }
    const mirror = new AccountPreferencesMirror(api)
    const scope = new AccountSettingsScopeController(api, { namespace: 'ui-theme' }, mirror)
    await mirror.ensure()
    const firstWrite = scope.set('preference', 'dark')
    await vi.waitFor(() => { expect(requests).toHaveLength(1) })
    const secondWrite = scope.set('preference', 'light')
    first.reject(new Error('first write failed'))
    await Promise.all([firstWrite, secondWrite])
    expect(scope.getSnapshot().write).toMatchObject({ status: 'error', code: 'coded-failure', message: '[object Object]' })
  })

  it('loads, writes, and clears one account namespace through the shared face', async () => {
    const api = transport()
    const mirror = new AccountPreferencesMirror(api)
    const scope = new AccountSettingsScopeController(api, { namespace: 'ui-theme' }, mirror)
    await mirror.ensure()
    expect(scope.getSnapshot()).toMatchObject({ status: 'ready', mode: 'account', owner: 'account', writable: true })
    await scope.set('preference', 'dark')
    expect(api.calls[0]).toMatchObject({ namespace: 'ui-theme', operation: 'set', value: 'dark', expectedRevision: 0 })
    expect(scope.getSnapshot().value).toEqual({ ...initial.values['ui-theme'], preference: 'dark' })
    await scope.unset('preference')
    expect(api.calls[1]).toMatchObject({ namespace: 'ui-theme', operation: 'unset', expectedRevision: 1 })
    expect(scope.getSnapshot().value).toEqual(initial.values['ui-theme'])
    await scope.dispose()
  })

  it('keeps conversation display write types intact on the account transport', async () => {
    const api = transport()
    const mirror = new AccountPreferencesMirror(api)
    const scope = new AccountSettingsScopeController(api, { namespace: 'ui-conversation' }, mirror)
    await mirror.ensure()
    await scope.set('chatContentWidth', 920)
    await scope.set('chatFullWidth', true)
    await scope.set('chatFontSize', 16)
    expect(api.calls).toEqual([
      expect.objectContaining({ field: 'chatContentWidth', value: 920 }),
      expect.objectContaining({ field: 'chatFullWidth', value: true }),
      expect.objectContaining({ field: 'chatFontSize', value: 16 }),
    ])
    expect(scope.getSnapshot().value).toMatchObject({ chatContentWidth: 920, chatFullWidth: true, chatFontSize: 16 })
    await scope.dispose()
  })

  it('uses a completed response as the fence for a queued successor', async () => {
    const first = deferred<AccountPreferencesView>()
    let current = structuredClone(initial)
    let call = 0
    const requests: AccountPreferenceMutation[] = []
    const api: AccountPreferencesTransport = {
      describe: async () => structuredClone(current),
      mutate: async (mutation) => {
        call += 1
        requests.push(mutation)
        if (mutation.expectedRevision !== undefined && mutation.expectedRevision !== current.revision) {
          throw new Error('account preference revision conflict')
        }
        if (call === 1) {
          current = await first.promise
          return structuredClone(current)
        }
        current = {
          ...current,
          revision: current.revision + 1,
          values: {
            ...current.values,
            'ui-theme': { ...current.values['ui-theme'], preference: mutation.value as 'light' | 'dark' | 'system' },
          },
          overrides: {
            ...current.overrides,
            'ui-theme': { preference: mutation.value as 'light' | 'dark' | 'system' },
          },
        }
        return structuredClone(current)
      },
    }
    const mirror = new AccountPreferencesMirror(api)
    const scope = new AccountSettingsScopeController(api, { namespace: 'ui-theme' }, mirror)
    await mirror.ensure()
    const dark = scope.set('preference', 'dark')
    await vi.waitFor(() => { expect(call).toBe(1) })
    const light = scope.set('preference', 'light')
    first.resolve({
      ...current,
      revision: 1,
      values: { ...current.values, 'ui-theme': { ...current.values['ui-theme'], preference: 'dark' } },
      overrides: { ...current.overrides, 'ui-theme': { preference: 'dark' } },
    })
    await Promise.all([dark, light])
    expect(requests[1]).toMatchObject({ expectedRevision: 1, value: 'light' })
    expect(scope.getSnapshot().value).toEqual({ ...initial.values['ui-theme'], preference: 'light' })
    await scope.dispose()
  })

  it('retries a stale-revision write once on the recovered revision', async () => {
    let current = structuredClone(initial)
    const requests: AccountPreferenceMutation[] = []
    const api: AccountPreferencesTransport = {
      describe: async () => structuredClone(current),
      mutate: async (mutation) => {
        requests.push(mutation)
        if (mutation.expectedRevision !== current.revision) {
          throw Object.assign(new Error('stale'), { status: 409, code: 'account-preferences-conflict' })
        }
        current = {
          ...current,
          revision: current.revision + 1,
          values: { ...current.values, 'ui-theme': { ...current.values['ui-theme'], preference: mutation.value as 'light' | 'dark' | 'system' } },
          overrides: { ...current.overrides, 'ui-theme': { preference: mutation.value as 'light' | 'dark' | 'system' } },
        }
        return structuredClone(current)
      },
    }
    const mirror = new AccountPreferencesMirror(api)
    const scope = new AccountSettingsScopeController(api, { namespace: 'ui-theme' }, mirror)
    await mirror.ensure()
    // A concurrent writer moves the shared revision between the mirror's read
    // and this scope's write.
    current = { ...current, revision: current.revision + 1 }
    await scope.set('preference', 'dark')
    expect(requests).toHaveLength(2)
    expect(requests[0]?.expectedRevision).toBe(0)
    expect(requests[1]?.expectedRevision).toBe(1)
    expect(scope.getSnapshot().value).toEqual({ ...initial.values['ui-theme'], preference: 'dark' })
    expect(scope.getSnapshot().write).toEqual({ status: 'idle' })
    await scope.dispose()
  })

  it('does not retry a superseded conflict and fences the queued successor against recovery', async () => {
    const first = deferred<AccountPreferencesView>()
    const mutationStarted = deferred<undefined>()
    const recovery = deferred<AccountPreferencesView>()
    const recoveryStarted = deferred<undefined>()
    const recovered = themeView(1, 'dark')
    const committed = themeView(2, 'light')
    const describe = vi.fn<AccountPreferencesTransport['describe']>()
      .mockResolvedValue(recovered)
      .mockResolvedValueOnce(initial)
      .mockImplementationOnce(() => { recoveryStarted.resolve(undefined); return recovery.promise })
    const mutate = vi.fn<AccountPreferencesTransport['mutate']>()
      .mockResolvedValue(committed)
      .mockImplementationOnce(() => { mutationStarted.resolve(undefined); return first.promise })
    const api: AccountPreferencesTransport = { describe, mutate }
    const mirror = new AccountPreferencesMirror(api)
    const scope = new AccountSettingsScopeController(api, { namespace: 'ui-theme' }, mirror)
    const work: Promise<unknown>[] = []
    const writeStates: string[] = []
    const unsubscribe = scope.subscribe(() => { writeStates.push(scope.getSnapshot().write.status) })
    try {
      await tracked(work, mirror.ensure())
      const dark = tracked(work, scope.set('preference', 'dark'))
      await mutationStarted.promise
      const light = tracked(work, scope.set('preference', 'light'))
      first.reject(conflictError())
      await recoveryStarted.promise
      expect(mutate).toHaveBeenCalledOnce()
      recovery.resolve(recovered)
      await Promise.all([dark, light])
      expect(mutate.mock.calls.map(([mutation]) => ({
        value: mutation.value, expectedRevision: mutation.expectedRevision,
      }))).toEqual([
        { value: 'dark', expectedRevision: 0 },
        { value: 'light', expectedRevision: 1 },
      ])
      expect(describe).toHaveBeenCalledTimes(2)
      expect(scope.getSnapshot()).toMatchObject({
        status: 'ready', revision: 2, value: { preference: 'light' }, write: { status: 'idle' },
      })
      expect(writeStates).not.toContain('error')
    } finally {
      unsubscribe()
      first.resolve(initial)
      recovery.resolve(recovered)
      await Promise.allSettled([...work, scope.dispose()])
      await mirror.dispose()
    }
  })

  it('does not retry or publish when the scope is disposed during conflict recovery', async () => {
    const first = deferred<AccountPreferencesView>()
    const mutationStarted = deferred<undefined>()
    const recovery = deferred<AccountPreferencesView>()
    const recoveryStarted = deferred<undefined>()
    const recovered = themeView(1, 'dark')
    const describe = vi.fn<AccountPreferencesTransport['describe']>()
      .mockResolvedValue(recovered)
      .mockResolvedValueOnce(initial)
      .mockImplementationOnce(() => { recoveryStarted.resolve(undefined); return recovery.promise })
    const mutate = vi.fn<AccountPreferencesTransport['mutate']>(() => {
      mutationStarted.resolve(undefined)
      return first.promise
    })
    const api: AccountPreferencesTransport = { describe, mutate }
    const mirror = new AccountPreferencesMirror(api)
    const scope = new AccountSettingsScopeController(api, { namespace: 'ui-theme' }, mirror)
    const work: Promise<unknown>[] = []
    let unsubscribe: (() => void) | undefined
    try {
      await tracked(work, mirror.ensure())
      const write = tracked(work, scope.set('preference', 'dark'))
      await mutationStarted.promise
      first.reject(conflictError())
      await recoveryStarted.promise
      const held = scope.getSnapshot()
      const listener = vi.fn()
      unsubscribe = scope.subscribe(listener)
      const settled = vi.fn()
      const disposed = tracked(work, scope.dispose().then(() => { settled() }))
      await microtaskBarrier()
      expect(settled).not.toHaveBeenCalled()
      recovery.resolve(recovered)
      await Promise.all([write, disposed])
      expect(settled).toHaveBeenCalledOnce()
      expect(mutate).toHaveBeenCalledOnce()
      expect(mutate.mock.calls[0]?.[0]).toMatchObject({ value: 'dark', expectedRevision: 0 })
      expect(describe).toHaveBeenCalledTimes(2)
      expect(scope.getSnapshot()).toBe(held)
      expect(listener).not.toHaveBeenCalled()
      expect(mirror.getSnapshot()).toMatchObject({ status: 'ready', view: { revision: 1 } })
    } finally {
      unsubscribe?.()
      first.resolve(initial)
      recovery.resolve(recovered)
      await Promise.allSettled([...work, scope.dispose()])
      await mirror.dispose()
    }
  })

  it('recovers the held value and reports a coded rejection of the single conflict retry', async () => {
    const first = deferred<AccountPreferencesView>()
    const mutationStarted = deferred<undefined>()
    const recovery = deferred<AccountPreferencesView>()
    const recoveryStarted = deferred<undefined>()
    const failureRead = deferred<AccountPreferencesView>()
    const failureReadStarted = deferred<undefined>()
    const current = themeView(1, 'light')
    const denied = Object.assign(new Error('retry denied'), { code: 'account-preferences-forbidden' })
    const describe = vi.fn<AccountPreferencesTransport['describe']>()
      .mockResolvedValue(current)
      .mockResolvedValueOnce(initial)
      .mockImplementationOnce(() => { recoveryStarted.resolve(undefined); return recovery.promise })
      .mockImplementationOnce(() => { failureReadStarted.resolve(undefined); return failureRead.promise })
    const mutate = vi.fn<AccountPreferencesTransport['mutate']>()
      .mockRejectedValue(denied)
      .mockImplementationOnce(() => { mutationStarted.resolve(undefined); return first.promise })
    const api: AccountPreferencesTransport = { describe, mutate }
    const mirror = new AccountPreferencesMirror(api)
    const scope = new AccountSettingsScopeController(api, { namespace: 'ui-theme' }, mirror)
    const work: Promise<unknown>[] = []
    try {
      await tracked(work, mirror.ensure())
      const write = tracked(work, scope.set('preference', 'dark'))
      await mutationStarted.promise
      first.reject(conflictError())
      await recoveryStarted.promise
      recovery.resolve(current)
      await failureReadStarted.promise
      expect(mutate).toHaveBeenCalledTimes(2)
      expect(describe).toHaveBeenCalledTimes(3)
      expect(scope.getSnapshot().write).toEqual({ status: 'saving' })
      failureRead.resolve(current)
      await write
      expect(mutate.mock.calls.map(([mutation]) => ({
        value: mutation.value, expectedRevision: mutation.expectedRevision,
      }))).toEqual([
        { value: 'dark', expectedRevision: 0 },
        { value: 'dark', expectedRevision: 1 },
      ])
      expect(scope.getSnapshot()).toMatchObject({
        status: 'ready', revision: 1, value: { preference: 'light' },
        write: { status: 'error', code: 'account-preferences-forbidden', message: 'retry denied' },
      })
      expect(describe).toHaveBeenCalledTimes(3)
    } finally {
      first.resolve(initial)
      recovery.resolve(current)
      failureRead.resolve(current)
      await Promise.allSettled([...work, scope.dispose()])
      await mirror.dispose()
    }
  })

  it('keeps account writes off the Host when an intermediary serves a temporary page', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response('<html>Back soon</html>', { headers: { 'content-type': 'text/html' } }))
      .mockResolvedValueOnce(Response.json(initial))
    const api = createBrowserAccountPreferencesTransport(fetcher)
    const mirror = new AccountPreferencesMirror(api)
    const account = new AccountSettingsScopeController(api, { namespace: 'ui-theme' }, mirror)
    const host = { ...hostScope(), set: vi.fn(async () => {}) }
    const scope = new AccountOrHostSettingsScopeController(account, host, mirror, 'ui-theme')
    try {
      await mirror.ensure()
      await scope.set('preference', 'dark')
      expect(host.set).not.toHaveBeenCalled()
      expect(scope.getSnapshot()).toMatchObject({ mode: 'account', status: 'unavailable', writable: false })
      await mirror.ensure()
      expect(scope.getSnapshot()).toMatchObject({ mode: 'account', status: 'ready', writable: true })
      expect(fetcher).toHaveBeenCalledTimes(2)
    } finally {
      await scope.dispose()
      await mirror.dispose()
    }
  })

  it('publishes the Host value and permissions together when a refresh finds no account endpoint', async () => {
    const { api, mirror, scope } = codingViewScope(true, false)
    try {
      await mirror.ensure()
      const current = mirror.getSnapshot().view!
      expect(scope.getSnapshot()).toMatchObject({ mode: 'account', writable: true, value: { enabled: true } })
      api.describe = vi.fn().mockRejectedValueOnce(Object.assign(new Error('unsupported'), { status: 501 })).mockResolvedValue(current)
      await mirror.load(true)
      expect(scope.getFieldControlState('enabled')).toMatchObject({ mode: 'host', writable: false })
      expect(scope.getSnapshot()).toMatchObject({ mode: 'host', writable: false, value: { enabled: false } })
      await mirror.load(true)
      expect(scope.getSnapshot()).toMatchObject({ mode: 'account', writable: true, value: { enabled: true } })
    } finally {
      await scope.dispose()
      await mirror.dispose()
    }
  })

  it.each(['legacy', 'unavailable'])('reports a coding view conflict without retrying against a %s Gateway', async (gateway) => {
    const { api, mirror, scope, hostSet } = codingViewScope(false, true)
    if (gateway === 'unavailable') api.describe = vi.fn().mockRejectedValue(Object.assign(new Error('offline'), { status: 503 }))
    const mutate = vi.fn().mockRejectedValue(conflictError())
    api.mutate = mutate
    try {
      const preference = new DeveloperToolsPreference(scope)
      await expect(preference.setEnabled(true)).rejects.toThrow('not saved')
      expect(mutate).toHaveBeenCalledTimes(1)
      expect(hostSet).not.toHaveBeenCalled()
      expect(scope.getSnapshot().mode).toBe(gateway === 'legacy' ? 'host' : 'account')
      expect(preference.enabled.getSnapshot()).toBe(false)
    } finally {
      await scope.dispose()
      await mirror.dispose()
    }
  })

  it('keeps coding view with an older Gateway’s Host until the account advertises the field', async () => {
    const api = transport()
    const mirror = new AccountPreferencesMirror(api)
    const account = new AccountSettingsScopeController(api, { namespace: 'ui-settings' }, mirror)
    const hostSet = vi.fn(async () => {})
    const snapshot = { ...hostScope().getSnapshot(), value: { enabled: false } }
    const host = { ...hostScope(), getSnapshot: () => snapshot, set: hostSet }
    const scope = new AccountOrHostSettingsScopeController(account, host, mirror, 'ui-settings')
    try {
      await mirror.ensure()
      expect(scope.getSnapshot()).toMatchObject({ mode: 'host', value: { enabled: false } })
      await scope.set('enabled', true)
      expect(hostSet).toHaveBeenCalledExactlyOnceWith('enabled', true)
      expect(api.calls).toEqual([])
      mirror.accept({
        ...initial, revision: 1,
        values: { ...initial.values, 'ui-settings': { enabled: true } },
        overrides: { ...initial.overrides, 'ui-settings': {} },
      })
      expect(scope.getSnapshot()).toMatchObject({ mode: 'account', value: { enabled: true }, user: {} })
    } finally {
      await scope.dispose()
      await mirror.dispose()
    }
  })

  it('falls back to the Host scope only for an unsupported account endpoint', async () => {
    const mirror = new AccountPreferencesMirror({
      describe: async () => { throw Object.assign(new Error('missing'), { status: 404 }) },
      mutate: async () => initial,
    })
    const account = new AccountSettingsScopeController({
      describe: () => Promise.reject(Object.assign(new Error('missing'), { status: 404 })),
      mutate: () => Promise.resolve(initial),
    }, { namespace: 'locale' }, mirror)
    const host = hostScope()
    const composite = new AccountOrHostSettingsScopeController(account, host, mirror, 'locale')
    await mirror.ensure()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(composite.getSnapshot().mode).toBe('host')
    await composite.dispose()
  })

  it('delegates account-or-host writes before and after an account fallback', async () => {
    const accountApi = transport()
    const mirror = new AccountPreferencesMirror(accountApi)
    const account = new AccountSettingsScopeController(accountApi, { namespace: 'ui-theme' }, mirror)
    const hostSet = vi.fn(async () => {})
    const hostUnset = vi.fn(async () => {})
    let hostListener: (() => void) | undefined
    const host = {
      ...hostScope(),
      set: hostSet,
      unset: hostUnset,
      subscribe: (listener: () => void) => {
        hostListener = listener
        return () => { hostListener = undefined }
      },
    }
    const composite = new AccountOrHostSettingsScopeController(account, host, mirror, 'ui-theme')
    await mirror.ensure()
    await composite.set('preference', 'dark')
    expect(accountApi.calls).toHaveLength(1)
    const unsupported = new AccountPreferencesMirror({
      describe: async () => { throw Object.assign(new Error('missing'), { status: 501 }) },
      mutate: async () => initial,
    })
    const fallbackAccount = new AccountSettingsScopeController(accountApi, { namespace: 'ui-theme' }, unsupported)
    const fallback = new AccountOrHostSettingsScopeController(fallbackAccount, host, unsupported, 'ui-theme')
    await unsupported.ensure()
    await new Promise(resolve => setTimeout(resolve, 0))
    await fallback.set('preference', 'light')
    expect(hostSet).toHaveBeenCalledWith('preference', 'light')
    await fallback.unset('preference')
    expect(hostUnset).toHaveBeenCalledWith('preference')
    expect(fallback.subscribe(() => {})).toEqual(expect.any(Function))
    const retainedHostListener = hostListener
    retainedHostListener?.()
    await fallback.dispose()
    await composite.dispose()
    retainedHostListener?.()
  })

  it('routes account-owned fields to the endpoint and unlisted fields to the Host scope', async () => {
    const accountApi = transport()
    const mirror = new AccountPreferencesMirror(accountApi)
    const account = new AccountSettingsScopeController(accountApi, { namespace: 'ui-conversation' }, mirror)
    const hostSet = vi.fn(async () => {})
    const hostUnset = vi.fn(async () => {})
    const hostSnapshot: SettingsScopeSnapshot<unknown> = {
      status: 'ready',
      value: {
        busyEnter: 'steer',
        transcriptView: 'compact',
        pluginNotes: 'off',
      },
      base: { transcriptView: 'detailed' },
      user: { transcriptView: 'compact', busyEnter: 'steer' },
      revision: 3,
      writable: true, writableReason: undefined, write: { status: 'idle' }, mode: 'host',
    }
    let hostListener: (() => void) | undefined
    const host: SettingsScope<unknown> = {
      ...hostScope(),
      getSnapshot: () => hostSnapshot,
      set: hostSet,
      unset: hostUnset,
      subscribe: (listener: () => void) => {
        hostListener = listener
        return () => { hostListener = undefined }
      },
    }
    const composite = new AccountOrHostSettingsScopeController(account, host, mirror, 'ui-conversation')
    await mirror.ensure()
    // Whitelisted fields carry the account layer while keys the endpoint does
    // not own keep their Host-stored values.
    expect(composite.getSnapshot().value).toEqual({
      busyEnter: 'queue',
      chatContentWidth: 748,
      chatFullWidth: false,
      chatFontSize: 14,
      transcriptView: 'detailed',
      performanceUsage: 'detailed',
      linkOpening: 'sidebar',
      pluginNotes: 'off',
    })
    expect(composite.getSnapshot().user).toEqual({})
    await composite.set('transcriptView', 'standard')
    expect(accountApi.calls).toHaveLength(1)
    expect(accountApi.calls[0]?.field).toBe('transcriptView')
    expect(hostSet).not.toHaveBeenCalled()
    expect(composite.getSnapshot().user).toEqual({ transcriptView: 'standard' })
    await composite.set('pluginNotes', 'on')
    expect(hostSet).toHaveBeenCalledWith('pluginNotes', 'on')
    await composite.unset('pluginNotes')
    expect(hostUnset).toHaveBeenCalledWith('pluginNotes')
    // A Host-routed write failure still reaches the rendered write state.
    hostSnapshot.write = { status: 'error', code: 'host-write', message: 'host write failed' }
    hostListener?.()
    expect(composite.getSnapshot().write).toEqual({ status: 'error', code: 'host-write', message: 'host write failed' })
    // A later write on the account leg supersedes the earlier terminal state
    // instead of leaving the merged row pinned to the stale error.
    await composite.set('chatFontSize', 16)
    expect(composite.getSnapshot().write).toEqual({ status: 'idle' })
    await composite.dispose()
  })

  it('keeps project Host fields read-only while account font controls remain writable', async () => {
    const accountApi = transport()
    const mirror = new AccountPreferencesMirror(accountApi)
    const account = new AccountSettingsScopeController(accountApi, { namespace: 'ui-theme' }, mirror)
    const host = hostScope()
    const snapshot = host.getSnapshot()
    snapshot.writable = false
    snapshot.writableReason = 'project'
    const composite = new AccountOrHostSettingsScopeController(account, host, mirror, 'ui-theme')
    try {
      await mirror.ensure()
      expect(composite.getSnapshot()).toMatchObject({ writable: true, mode: 'account' })
      expect(composite.getFieldControlState('preference')).toMatchObject({ writable: true, mode: 'account' })
      for (const field of ['fontSize', 'codeFontSize', 'terminalFontSize', 'textFontFamily', 'codeFontFamily', 'terminalFontFamily']) {
        expect(composite.getFieldControlState(field)).toMatchObject({ writable: true, mode: 'account' })
      }
      expect(composite.getFieldControlState('pluginNotes')).toMatchObject({ writable: false, writableReason: 'project', mode: 'host' })
      snapshot.writable = true
      snapshot.writableReason = undefined
      expect(composite.getFieldControlState('fontSize')).toMatchObject({ writable: true, mode: 'account' })
      expect(composite.getFieldControlState('pluginNotes')).toMatchObject({ writable: true, mode: 'host' })
    } finally {
      await composite.dispose()
      await mirror.dispose()
    }
  })

  it('keeps the account layer whole for unmapped namespaces and unloaded Host sections', async () => {
    const accountApi = transport()
    const mirror = new AccountPreferencesMirror(accountApi)
    const account = new AccountSettingsScopeController(accountApi, { namespace: 'ui-theme' }, mirror)
    const unloaded: SettingsScopeSnapshot<unknown> = {
      status: 'loading', value: undefined, base: undefined, user: undefined, revision: undefined,
      writable: false, writableReason: 'account', write: { status: 'idle' }, mode: 'host',
    }
    const host: SettingsScope<unknown> = { ...hostScope(), getSnapshot: () => unloaded }
    const composite = new AccountOrHostSettingsScopeController(account, host, mirror, 'ui-theme')
    await mirror.ensure()
    expect(composite.getSnapshot().value).toEqual(initial.values['ui-theme'])
    const unmapped = new AccountOrHostSettingsScopeController(
      new AccountSettingsScopeController(accountApi, { namespace: 'unmapped' }, mirror),
      host,
      mirror,
      'unmapped',
    )
    await unmapped.set('preference', 'dark')
    expect(unmapped.getSnapshot().value).toBeUndefined()
    await composite.dispose()
    await unmapped.dispose()
  })
})
