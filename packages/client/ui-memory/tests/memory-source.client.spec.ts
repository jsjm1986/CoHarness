/** The memory source's Remote-driven snapshots: catalog load, scope selection, and invalidation. */
import { describe, expect, it, vi } from 'vitest'
import type { RemoteFailure } from '@deepseek-ai/dsh-api-remotes/client'
import type { MemoryEntry, MemoryScope, MemoryScopeCatalog } from '@deepseek-ai/dsh-memory/client'
import { createMemorySource, type MemorySourceDeps } from '../src/client/memory-source.ts'
import { scopeKeyOf } from '../src/client/memory.ts'

function entry(scopeKey: string, key: string): MemoryEntry {
  const scope = scopeKey === 'project' ? { kind: 'project' as const } : { kind: 'personal' as const }
  return {
    scope, key: key as MemoryEntry['key'], kind: 'guidance', summary: `s-${key}`, content: `c-${key}`,
    revision: `rev-${key}` as MemoryEntry['revision'],
    created: { source: 'agent', at: '2026-01-01T00:00:00.000Z' },
    updated: { source: 'member', userId: 7, at: '2026-01-02T00:00:00.000Z' },
  }
}

function catalog(scopes: MemoryScopeCatalog['scopes']): MemoryScopeCatalog {
  return { enabled: true, scopes }
}

function harness(overrides: Partial<MemorySourceDeps> = {}) {
  const listeners = { changed: new Set<() => void>(), reset: new Set<() => void>() }
  const deps: MemorySourceDeps = {
    scopes: vi.fn(async () => ({
      ok: true as const,
      value: catalog([
        { scope: { kind: 'personal' }, writable: true, entries: 1 },
        { scope: { kind: 'project' }, writable: false, entries: 0 },
      ]),
    })),
    list: vi.fn(async (scope: MemoryScope) => ({ ok: true as const, value: scope.kind === 'personal' ? [entry('personal', 'a')] : [] })),
    save: vi.fn(async () => ({ ok: true as const, value: { ok: true as const, operation: 'create' as const, entry: entry('personal', 'n') } })),
    remove: vi.fn(async () => ({ ok: true as const, value: { ok: true as const, operation: 'delete' as const, entry: entry('personal', 'a') } })),
    subscribeChanged: (listener) => { listeners.changed.add(listener); return () => { listeners.changed.delete(listener) } },
    subscribeReset: (listener) => { listeners.reset.add(listener); return () => { listeners.reset.delete(listener) } },
    sourceKey: id => id,
    openSource: vi.fn(),
    ...overrides,
  }
  const source = createMemorySource(deps)
  return { deps, listeners, source, hook: source.hooks.memory }
}

/** Subscribe the source hook until `stop` releases it. */
async function subscribed<T>(source: ReturnType<typeof harness>, run: () => Promise<T> | T): Promise<T> {
  const unsubscribe = source.hook.subscribe(() => {})
  try {
    await vi.waitFor(() => { expect(source.hook.getSnapshot().status).not.toBe('loading') })
    return await run()
  } finally {
    unsubscribe()
  }
}

describe('createMemorySource', () => {
  it('loads the catalog and the first scope on subscribe', async () => {
    const test = harness()
    await subscribed(test, async () => {
      const snapshot = test.hook.getSnapshot()
      expect(snapshot.enabled).toBe(true)
      expect(snapshot.scopes).toHaveLength(2)
      expect(snapshot.selected).toBe('personal')
      expect(snapshot.entries?.map(e => e.key)).toEqual(['a'])
      expect(test.deps.list).toHaveBeenCalledWith({ kind: 'personal' })
    })
  })

  it('keeps the selection across a refresh when the scope still exists', async () => {
    const test = harness()
    await subscribed(test, async () => {
      test.source.select('project')
      await vi.waitFor(() => { expect(test.deps.list).toHaveBeenCalledWith({ kind: 'project' }) })
      expect(test.hook.getSnapshot().selected).toBe('project')
      test.source.refresh()
      await vi.waitFor(() => { expect(test.deps.scopes).toHaveBeenCalledTimes(2) })
      expect(test.hook.getSnapshot().selected).toBe('project')
    })
  })

  it('reloads on a memory/changed event', async () => {
    const test = harness()
    await subscribed(test, async () => {
      for (const listener of test.listeners.changed) listener()
      await vi.waitFor(() => { expect(test.deps.scopes).toHaveBeenCalledTimes(2) })
    })
  })

  it('reloads after a connection reset', async () => {
    const test = harness()
    await subscribed(test, async () => {
      for (const listener of test.listeners.reset) listener()
      await vi.waitFor(() => { expect(test.deps.scopes).toHaveBeenCalledTimes(2) })
    })
  })

  it('prefers the workspace scope matching the session directory on first load', async () => {
    const test = harness({
      scopes: vi.fn(async () => ({
        ok: true as const,
        value: catalog([
          { scope: { kind: 'personal' }, writable: true, entries: 0 },
          { scope: { kind: 'workspace', directory: '/repo/a' }, writable: true, entries: 2 },
          { scope: { kind: 'workspace', directory: '/repo/b' }, writable: true, entries: 1 },
        ]),
      })),
      sessionDirectory: () => '/repo/b',
    })
    await subscribed(test, async () => {
      expect(test.hook.getSnapshot().selected).toBe(scopeKeyOf({ kind: 'workspace', directory: '/repo/b' }))
      await vi.waitFor(() => {
        expect(test.deps.list).toHaveBeenCalledWith({ kind: 'workspace', directory: '/repo/b' })
      })
    })
  })

  it('keeps a manual selection through catalog reloads', async () => {
    const test = harness({ sessionDirectory: () => '/repo/b' })
    await subscribed(test, async () => {
      test.source.select('project')
      expect(test.hook.getSnapshot().selected).toBe('project')
      test.listeners.changed.forEach((listener) => { listener() })
      await vi.waitFor(() => { expect(test.deps.scopes).toHaveBeenCalledTimes(2) })
      expect(test.hook.getSnapshot().selected).toBe('project')
    })
  })

  it('keeps fresh entries after the member leaves and returns to a scope during its first read', async () => {
    const first = Promise.withResolvers<Awaited<ReturnType<MemorySourceDeps['list']>>>()
    const list = vi.fn<MemorySourceDeps['list']>().mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ ok: true, value: [] }).mockResolvedValueOnce({ ok: true, value: [entry('personal', 'current')] })
    const test = harness({ list, scopes: async () => ({ ok: true, value: catalog([
      { scope: { kind: 'personal' }, writable: true, entries: 1 },
      { scope: { kind: 'workspace', directory: '/project' }, writable: true, entries: 0 },
    ]) }) })
    await subscribed(test, async () => {
      test.source.select(scopeKeyOf({ kind: 'workspace', directory: '/project' }))
      test.source.select('personal')
      await vi.waitFor(() => { expect(test.hook.getSnapshot().entries?.[0]?.key).toBe('current') })
      first.resolve({ ok: true, value: [entry('personal', 'outdated')] })
      await first.promise
      expect(test.hook.getSnapshot().entries?.[0]?.key).toBe('current')
    })
  })

  it('an accepted write after the last subscriber leaves waits for a new subscriber to reread', async () => {
    const receipt = Promise.withResolvers<Awaited<ReturnType<MemorySourceDeps['save']>>>()
    const test = harness({ save: () => receipt.promise })
    const stop = test.hook.subscribe(() => {})
    await vi.waitFor(() => { expect(test.hook.getSnapshot().entries).toHaveLength(1) })
    const writing = test.source.save({ scope: { kind: 'personal' }, key: 'n', kind: 'guidance', summary: 's', content: 'c' })
    stop()
    receipt.resolve({ ok: true, value: { ok: true, operation: 'create', entry: entry('personal', 'n') } })
    await writing
    expect(test.deps.scopes).toHaveBeenCalledTimes(1)
    const stopAgain = test.hook.subscribe(() => {})
    await vi.waitFor(() => { expect(test.deps.list).toHaveBeenCalledTimes(2) })
    stopAgain()
  })

  it('reports an error snapshot when the catalog read fails', async () => {
    const test = harness({
      scopes: vi.fn(async () => ({
        ok: false as const,
        error: { isDSHRemoteError: true, name: 'RemoteError', code: 'gateway/internal', message: 'x', details: {} } as RemoteFailure,
      })),
    })
    await subscribed(test, () => {
      expect(test.hook.getSnapshot().status).toBe('error')
    })
  })

  it('retains the last successful list through a failed refresh only in the selected scope', async () => {
    const list = vi.fn<MemorySourceDeps['list']>().mockResolvedValueOnce({ ok: true, value: [entry('personal', 'a')] })
      .mockRejectedValue(new Error('offline'))
    const test = harness({ list })
    await subscribed(test, async () => {
      const loaded = test.hook.getSnapshot().entries
      expect(loaded).toHaveLength(1)
      test.source.refresh()
      await vi.waitFor(() => { expect(test.hook.getSnapshot().entriesFailed).toBe(true) })
      expect(test.hook.getSnapshot().entries).toBe(loaded)
      test.source.select('project')
      await vi.waitFor(() => { expect(test.hook.getSnapshot().entriesFailed).toBe(true) })
      expect(test.hook.getSnapshot().entries).toBeUndefined()
    })
  })

  it('re-reads after an accepted write', async () => {
    const test = harness()
    await subscribed(test, async () => {
      const result = await test.source.save({ scope: { kind: 'personal' }, key: 'n', kind: 'guidance', summary: 's', content: 'c' })
      expect(result.ok && result.value.ok).toBe(true)
      await vi.waitFor(() => { expect(test.deps.scopes).toHaveBeenCalledTimes(2) })
    })
  })

  it('unsubscribes remote listeners when the last subscriber leaves', async () => {
    const test = harness()
    const unsubscribe = test.hook.subscribe(() => {})
    await vi.waitFor(() => { expect(test.hook.getSnapshot().status).toBe('ready') })
    unsubscribe()
    expect(test.listeners.changed.size).toBe(0)
    expect(test.listeners.reset.size).toBe(0)
  })
})

describe('scopeKeyOf', () => {
  it('is stable and unique across scope kinds', () => {
    expect(scopeKeyOf({ kind: 'personal' })).toBe('personal')
    expect(scopeKeyOf({ kind: 'project' })).toBe('project')
    expect(scopeKeyOf({ kind: 'workspace', directory: '/a' })).not.toBe(scopeKeyOf({ kind: 'workspace', directory: '/b' }))
  })
})
