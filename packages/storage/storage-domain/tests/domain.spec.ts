import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import Storage, { storageBackendServiceKey } from '@deepseek-ai/dsh-storage'
import { apply, defineDomain, descriptorOf, DomainFacility, domainTable } from '../src/index.ts'
import type { Config } from '../src/index.ts'
import type { DomainChanged } from '../src/events.ts'
import { MemoryMediaPool, MemoryStorageBackend } from './helpers/memory-backend.ts'

const itemSchema = z.object({ label: z.string(), count: z.number().int() })
type Item = z.infer<typeof itemSchema>

const settingsSchema = z.object({ theme: z.string() })

const spec = defineDomain({
  name: 'demo',
  version: 1,
  global: { schema: settingsSchema, initial: { theme: 'plain' } },
  tables: { items: domainTable<string, Item>(itemSchema) },
})

const bareSpec = defineDomain({
  name: 'bare',
  version: 1,
  tables: { rows: domainTable<string, Item>(itemSchema) },
})

it('keeps the storage unit open until its registered owner finishes accepted work', async () => {
  const { ctx, facility } = await harness()
  const draining = Promise.withResolvers<undefined>()
  const finish = Promise.withResolvers<undefined>()
  const value = { label: 'committed during withdrawal', count: 1 }
  const domain = await facility.open(bareSpec, async () => {
    draining.resolve(undefined)
    await finish.promise
    await domain.table('rows').put('last', value)
  })
  const closing = facility.closeAll()
  try {
    await draining.promise
    expect(domain.table('rows').get('last')).toBeUndefined()
    await expect(facility.open(spec)).rejects.toMatchObject({ code: 'closed' })
  } finally {
    finish.resolve(undefined)
    await closing
  }
  const reopened = await new DomainFacility(ctx, { backend: 'memory' }).open(bareSpec)
  try { expect(reopened.table('rows').get('last')).toEqual(value) }
  finally { await reopened.close(); await ctx.fiber.dispose() }
})

/** Boot a context with the storage hub, one memory backend, and a facility over it. */
async function harness(options?: { pool?: MemoryMediaPool; config?: Partial<Config> }) {
  const ctx = new Context()
  await ctx.plugin(Storage)
  const backend = new MemoryStorageBackend(options?.pool)
  ctx.storage.backend.register('memory', backend)
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {}, ...options?.config })
  ctx.storage.mount('domain', facility)
  const changes: DomainChanged[] = []
  ctx.on('domain/changed', (change) => { changes.push(change) })
  return { ctx, backend, facility, changes }
}

describe('defineDomain', () => {
  it('rejects invalid names and versions loudly', () => {
    expect(() => defineDomain({ name: 'Bad-Name', version: 1, tables: {} })).toThrow(/must match/)
    expect(() => defineDomain({ name: 'ok', version: 1.5, tables: {} })).toThrow(/non-negative integer/)
    expect(() => defineDomain({
      name: 'ok', version: 1, tables: { 'Bad Table': domainTable<string, Item>(itemSchema) },
    })).toThrow(/table name/)
  })

  it('rejects a global schema that accepts null (the never-written sentinel)', () => {
    expect(() => defineDomain({
      name: 'ok',
      version: 1,
      global: { schema: settingsSchema.nullable(), initial: null },
      tables: {},
    })).toThrow(/must not accept null/)
  })

  it('validates compatibleVersions entries and projects them onto the descriptor', () => {
    expect(() => defineDomain({ name: 'ok', version: 2, compatibleVersions: [1.5], tables: {} }))
      .toThrow(/compatibleVersions/)
    expect(() => defineDomain({ name: 'ok', version: 2, compatibleVersions: [2], tables: {} }))
      .toThrow(/below version/)
    expect(() => defineDomain({ name: 'ok', version: 2, compatibleVersions: [-1], tables: {} }))
      .toThrow(/compatibleVersions/)
    expect(descriptorOf(defineDomain({ name: 'ok', version: 2, compatibleVersions: [0, 1], tables: {} })))
      .toMatchObject({ compatibleVersions: [0, 1] })
    // An undeclared set is absent from the descriptor.
    expect(descriptorOf(spec)).not.toHaveProperty('compatibleVersions')
  })

  it('rejects an unknown invalidRecords policy', () => {
    expect(() => defineDomain({
      name: 'ok', version: 1, invalidRecords: 'zap' as 'backup-and-skip', tables: {},
    })).toThrow(/invalidRecords/)
  })

  it('rejects an invalid layout and projects the declared one onto the descriptor', () => {
    // A spec built from config can carry any value; the union type is
    // compile-time only, so the runtime boundary check must reject it.
    expect(() => defineDomain({ name: 'ok', version: 1, layout: 'every-record' as 'single', tables: {} }))
      .toThrow(/layout/)
    expect(descriptorOf(defineDomain({ name: 'per', version: 1, layout: 'per-record', tables: {} })))
      .toMatchObject({ name: 'per', layout: 'per-record' })
    // The default (single) layout is absent from the descriptor.
    expect(descriptorOf(spec)).not.toHaveProperty('layout')
  })
})

describe('DomainFacility.open', () => {
  it('opens, reads back stored records, and rejects a second open of the same name', async () => {
    const { facility } = await harness()
    const domain = await facility.open(spec)
    await domain.table('items').put('a', { label: 'first', count: 1 })
    await expect(facility.open(spec)).rejects.toMatchObject({ name: 'DomainError', code: 'already-open' })
    expect(domain.table('items').get('a')).toEqual({ label: 'first', count: 1 })
  })

  it('routes per domain name and fails loud on an unregistered route target', async () => {
    const { facility } = await harness({ config: { routes: { demo: 'nonexistent' } } })
    await expect(facility.open(spec)).rejects.toMatchObject({
      name: 'StorageError',
      code: 'backend-not-found',
    })
    // The failed open releases the name for a later attempt.
    const { facility: healthy } = await harness()
    await expect(healthy.open(spec)).resolves.toBeDefined()
  })

  it('rejects a backend without the kv facet', async () => {
    const { ctx, facility } = await harness({ config: { backend: 'nokv' } })
    ctx.storage.backend.register('nokv', { close: async () => {} })
    await expect(facility.open(spec)).rejects.toMatchObject({ code: 'facet-unsupported' })
  })

  it('falls back to the default backend when no route table is configured', async () => {
    // A second, unmounted facility whose config omits `routes` entirely
    // (exactOptionalPropertyTypes forbids an explicit undefined).
    const { ctx } = await harness()
    const routeless = new DomainFacility(ctx, { backend: 'memory' })
    await expect(routeless.open(bareSpec)).resolves.toBeDefined()
  })

  it('uses the default backend for a name with no own route entry', async () => {
    const { ctx, facility } = await harness()
    try {
      const domain = await facility.open(defineDomain({ ...bareSpec, name: 'constructor' }))
      await domain.table('rows').put('a', { label: 'stored on the default backend', count: 1 })
      expect(domain.table('rows').size).toBe(1)
      await domain.close()
    } finally { await ctx.fiber.dispose() }
  })

  it('treats a table key the backend omitted from loadAll as empty', async () => {
    // A sparse backend: loadAll omits declared table keys entirely instead of
    // returning them as empty objects.
    const { ctx, facility } = await harness({ config: { backend: 'sparse' } })
    ctx.storage.backend.register('sparse', {
      kv: {
        open: async () => ({
          loadAll: async () => ({ tables: {}, global: null }),
          putRecord: async () => {},
          deleteRecord: async () => {},
          setGlobal: async () => {},
          close: async () => {},
        }),
      },
      close: async () => {},
    })
    const domain = await facility.open(bareSpec)
    expect(domain.table('rows').size).toBe(0)
  })

  it('rejects stored records that fail their schema, naming table and key', async () => {
    const pool = new MemoryMediaPool()
    {
      const { facility } = await harness({ pool })
      await (await facility.open(spec)).table('items').put('bad', { label: 'x', count: 2 })
    }
    pool.media.get('demo')!.tables.get('items')!.set('bad', { label: 'x', count: 'NaN' })
    const { facility } = await harness({ pool })
    await expect(facility.open(spec)).rejects.toMatchObject({
      code: 'invalid-record',
      detail: { table: 'items', key: 'bad' },
    })
  })

  it('keeps the rejecting default under backup-and-skip when the backend cannot move documents', async () => {
    // The memory backend has no backupRecord, so the declared policy cannot
    // apply and the open falls back to failing loud.
    const salvageSpec = defineDomain({
      name: 'salvage',
      version: 1,
      invalidRecords: 'backup-and-skip',
      tables: { items: domainTable<string, Item>(itemSchema) },
    })
    const pool = new MemoryMediaPool()
    {
      const { facility } = await harness({ pool })
      await (await facility.open(salvageSpec)).table('items').put('bad', { label: 'x', count: 2 })
    }
    pool.media.get('salvage')!.tables.get('items')!.set('bad', { label: 'x', count: 'NaN' })
    const { facility } = await harness({ pool })
    await expect(facility.open(salvageSpec)).rejects.toMatchObject({
      code: 'invalid-record',
      detail: { table: 'items', key: 'bad' },
    })
  })

  it('moves an invalid record aside and opens without it when the backend can move documents', async () => {
    const salvageSpec = defineDomain({
      name: 'salvage',
      version: 1,
      invalidRecords: 'backup-and-skip',
      tables: { items: domainTable<string, Item>(itemSchema) },
    })
    const pool = new MemoryMediaPool()
    {
      const { facility } = await harness({ pool })
      const items = (await facility.open(salvageSpec)).table('items')
      await items.put('bad', { label: 'x', count: 2 })
      await items.put('good', { label: 'y', count: 3 })
    }
    pool.media.get('salvage')!.tables.get('items')!.set('bad', { label: 'x', count: 'NaN' })
    const { facility, backend, ctx } = await harness({ pool })
    const backupRecord = vi.fn(async (table: string, key: string) => `${table}/${key}.backup`)
    const open = backend.kv.open.bind(backend.kv)
    vi.spyOn(backend.kv, 'open').mockImplementation(async descriptor => Object.assign(await open(descriptor), { backupRecord }))
    const logged = vi.spyOn(ctx.logger, 'error').mockImplementation(() => {})
    const items = (await facility.open(salvageSpec)).table('items')
    expect(backupRecord).toHaveBeenCalledExactlyOnceWith('items', 'bad')
    expect(items.get('bad')).toBeUndefined()
    expect(items.get('good')).toEqual({ label: 'y', count: 3 })
    expect(logged).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("moved to 'items/bad.backup' and treated as absent"))
  })

  it('rejects a stored global that fails its schema with the global marker', async () => {
    const pool = new MemoryMediaPool()
    pool.versions.set('demo', 1)
    pool.media.set('demo', { tables: new Map(), global: { theme: 42 } })
    const { facility } = await harness({ pool })
    await expect(facility.open(spec)).rejects.toMatchObject({
      code: 'invalid-record',
      detail: { table: '', key: '' },
    })
  })

  it('passes through a backend version mismatch', async () => {
    const pool = new MemoryMediaPool()
    pool.versions.set('demo', 7)
    const { facility } = await harness({ pool })
    await expect(facility.open(spec)).rejects.toMatchObject({
      name: 'StorageError',
      code: 'version-mismatch',
    })
  })
})

describe('plugin apply', () => {
  it('uses only the default backend when routes are omitted', async () => {
    const ctx = new Context()
    await ctx.plugin(Storage)
    const backend = new MemoryStorageBackend()
    ctx.storage.backend.register('memory', backend)
    const disposeBackend = ctx.provide(storageBackendServiceKey('memory'), backend)

    const fiber = await ctx.plugin({
      name: 'storage-domain-routeless-test',
      inject: ['storage'],
      apply: (domainCtx: Context) => apply(domainCtx, { backend: 'memory' }),
    })
    await vi.waitFor(() => { expect(ctx.storageDomain).toBeInstanceOf(DomainFacility) })

    disposeBackend()
    await vi.waitFor(() => { expect(ctx.get('storageDomain')).toBeUndefined() })
    await fiber.dispose()
  })

  it('closes its domains when a routed backend asks its consumers to drain', async () => {
    const ctx = new Context()
    await ctx.plugin(Storage)
    const backend = new MemoryStorageBackend()
    ctx.storage.backend.register('memory', backend)
    ctx.provide(storageBackendServiceKey('memory'), backend)
    await ctx.plugin({ name: 'storage-domain-drain-test', inject: ['storage'], apply: (scope: Context) => apply(scope, { backend: 'memory' }) })
    try {
      const domain = await ctx.storageDomain.open(bareSpec)
      await ctx.storage.backend.drain(backend)
      expect(ctx.storageDomain.get('bare')).toBeUndefined()
      await expect(domain.table('rows').put('late', { label: 'x', count: 1 })).rejects.toMatchObject({ code: 'closed' })
    } finally { await ctx.fiber.dispose() }
  })

  it('waits for routed backends, then mounts one lifecycle-bound service and form', async () => {
    const ctx = new Context()
    await ctx.plugin(Storage)
    const DomainPlugin = await import('../src/index.ts')
    const fiber = await ctx.plugin(DomainPlugin, { backend: 'memory' })
    expect(ctx.get('storageDomain')).toBeUndefined()
    expect(() => ctx.storage.form('domain')).toThrow(/not mounted/)

    const backend = new MemoryStorageBackend()
    ctx.storage.backend.register('memory', backend)
    const disposeBackend = ctx.provide(storageBackendServiceKey('memory'), backend)
    await vi.waitFor(() => { expect(ctx.storageDomain).toBeInstanceOf(DomainFacility) })
    expect(ctx.storage.domain).toBe(ctx.storageDomain)

    disposeBackend()
    await vi.waitFor(() => {
      expect(ctx.get('storageDomain')).toBeUndefined()
      expect(() => ctx.storage.form('domain')).toThrow(/not mounted/)
    })
    await fiber.dispose()
  })
})

describe('table and snapshot reads', () => {
  it('serves entries, keys, and size as stable snapshots; unknown table names throw', async () => {
    const { facility } = await harness()
    const domain = await facility.open(spec)
    const table = domain.table('items')
    await table.put('a', { label: 'x', count: 1 })
    await table.put('b', { label: 'y', count: 2 })
    expect(table.size).toBe(2)
    expect([...table.keys()].sort()).toEqual(['a', 'b'])
    expect(new Map(table.entries()).get('a')).toEqual({ label: 'x', count: 1 })
    expect(() => domain.table('nope' as never)).toThrow(/declares no table/)
  })
})

describe('KvTable writes', () => {
  it('serializes concurrent updates on one key without losing increments', async () => {
    const { facility } = await harness()
    const table = (await facility.open(spec)).table('items')
    await table.put('counter', { label: 'c', count: 0 })
    await Promise.all(Array.from({ length: 50 }, () =>
      table.update('counter', current => ({ ...current, count: current.count + 1 }))))
    expect(table.get('counter')).toEqual({ label: 'c', count: 50 })
  })

  it('update rejects a missing key; delete reports prior existence', async () => {
    const { facility } = await harness()
    const table = (await facility.open(spec)).table('items')
    await expect(table.update('ghost', v => v)).rejects.toMatchObject({ code: 'missing-key' })
    await table.put('a', { label: 'x', count: 1 })
    await expect(table.delete('a')).resolves.toBe(true)
    await expect(table.delete('a')).resolves.toBe(false)
  })

  it('emits domain/changed per durable write, in order, with tombstones and global marker', async () => {
    const { facility, changes } = await harness()
    const domain = await facility.open(spec)
    const table = domain.table('items')
    await table.put('a', { label: 'x', count: 1 })
    await table.update('a', current => ({ ...current, count: 2 }))
    await table.delete('a')
    await table.delete('a') // no event: already absent
    await domain.global.set({ theme: 'dark' })
    expect(changes).toEqual([
      { domain: 'demo', table: 'items', key: 'a', operation: 'put', value: { label: 'x', count: 1 } },
      { domain: 'demo', table: 'items', key: 'a', operation: 'put', value: { label: 'x', count: 2 } },
      { domain: 'demo', table: 'items', key: 'a', operation: 'deleted' },
      { domain: 'demo', table: '', key: '', operation: 'put', value: { theme: 'dark' } },
    ])
  })
})

describe('durability failure', () => {
  it('leaves memory untouched and emits nothing when the backend rejects a write', async () => {
    const pool = new MemoryMediaPool()
    const { facility, changes } = await harness({ pool })
    const domain = await facility.open(spec)
    const table = domain.table('items')
    await table.put('a', { label: 'x', count: 1 })
    const seen = changes.length

    pool.failNextWrites = 3
    await expect(table.put('a', { label: 'x', count: 99 })).rejects.toThrow(/injected/)
    await expect(table.update('a', c => ({ ...c, count: c.count + 1 }))).rejects.toThrow(/injected/)
    await expect(table.delete('a')).rejects.toThrow(/injected/)

    // Reads still serve the pre-failure record; no events leaked.
    expect(table.get('a')).toEqual({ label: 'x', count: 1 })
    expect(pool.media.get('demo')!.tables.get('items')!.get('a')).toEqual({ label: 'x', count: 1 })
    expect(changes).toHaveLength(seen)

    // The chain survives rejections: the next write lands cleanly with no residue.
    await table.update('a', c => ({ ...c, count: c.count + 1 }))
    expect(table.get('a')).toEqual({ label: 'x', count: 2 })
  })

  it('keeps serving initial when the first global set fails durability', async () => {
    const pool = new MemoryMediaPool()
    const { facility } = await harness({ pool })
    const domain = await facility.open(spec)
    pool.failNextWrites = 1
    await expect(domain.global.set({ theme: 'dark' })).rejects.toThrow(/injected/)
    expect(domain.global.get()).toEqual({ theme: 'plain' })
    expect(pool.media.get('demo')!.global).toBeNull()
  })
})

describe('global singleton', () => {
  it('serves initial before first set without materializing, then persists the first set', async () => {
    const pool = new MemoryMediaPool()
    {
      const { facility } = await harness({ pool })
      const domain = await facility.open(spec)
      expect(domain.global.get()).toEqual({ theme: 'plain' })
      expect(pool.media.get('demo')!.global).toBeNull() // initial never touches the medium
      await domain.global.set({ theme: 'dark' })
      expect(pool.media.get('demo')!.global).toEqual({ theme: 'dark' })
    }
    const { facility } = await harness({ pool })
    expect((await facility.open(spec)).global.get()).toEqual({ theme: 'dark' })
  })

  it('throws on access when the spec declares no global', async () => {
    const { facility } = await harness()
    const domain = await facility.open(bareSpec)
    expect(() => (domain as { global: unknown }).global).toThrow(/declares no global/)
  })
})

describe('close and lifecycle', () => {
  it.each([false, true])('retires a unit whose opening overlaps facility withdrawal (close reports failure: %s)', async (fails) => {
    const { ctx, backend, facility } = await harness()
    const loading = Promise.withResolvers<undefined>()
    const resume = Promise.withResolvers<undefined>()
    const open = backend.kv.open.bind(backend.kv)
    const failure = new Error('open unit cleanup failed')
    vi.spyOn(backend.kv, 'open').mockImplementationOnce(async (descriptor) => {
      const unit = await open(descriptor)
      const loadAll = unit.loadAll.bind(unit)
      const close = unit.close.bind(unit)
      if (fails) vi.spyOn(unit, 'close').mockImplementationOnce(async () => { await close(); throw failure })
      vi.spyOn(unit, 'loadAll').mockImplementationOnce(async () => {
        loading.resolve(undefined)
        await resume.promise
        return loadAll()
      })
      return unit
    })
    try {
      const opening = facility.open(spec)
      await loading.promise
      const closed = facility.closeAll()
      resume.resolve(undefined)
      if (fails) {
        await Promise.all([
          expect(opening).rejects.toMatchObject({ errors: [expect.objectContaining({ code: 'closed' }), failure] }),
          expect(closed).rejects.toMatchObject({ errors: [failure] }),
        ])
      } else {
        await expect(opening).rejects.toMatchObject({ code: 'closed' })
        await closed
      }
      const reopened = await new DomainFacility(ctx, { backend: 'memory' }).open(spec)
      await reopened.close()
    } finally {
      resume.resolve(undefined)
      await ctx.fiber.dispose()
    }
  })

  it('releases its name when the backend reports a failure after closing the unit', async () => {
    const { ctx, backend, facility } = await harness()
    const open = backend.kv.open.bind(backend.kv)
    vi.spyOn(backend.kv, 'open').mockImplementationOnce(async (descriptor) => {
      const unit = await open(descriptor)
      const close = unit.close.bind(unit)
      vi.spyOn(unit, 'close').mockImplementationOnce(async () => {
        await close()
        throw new Error('unit close reported a failure')
      })
      return unit
    })
    try {
      const domain = await facility.open(spec)
      await expect(domain.close()).rejects.toThrow('unit close reported a failure')
      const reopened = await facility.open(spec)
      await reopened.close()
    } finally { await ctx.fiber.dispose() }
  })

  it('reports both load and release errors to the opening caller', async () => {
    const { ctx, backend, facility } = await harness()
    const open = backend.kv.open.bind(backend.kv)
    const loadFailure = new Error('unable to load stored records')
    const closeFailure = new Error('unit reported a release failure')
    vi.spyOn(backend.kv, 'open').mockImplementationOnce(async (descriptor) => {
      const unit = await open(descriptor)
      const close = unit.close.bind(unit)
      vi.spyOn(unit, 'loadAll').mockRejectedValueOnce(loadFailure)
      vi.spyOn(unit, 'close').mockImplementationOnce(async () => { await close(); throw closeFailure })
      return unit
    })
    try {
      await expect(facility.open(spec)).rejects.toMatchObject({ errors: [loadFailure, closeFailure] })
      const reopened = await facility.open(spec)
      await reopened.close()
      await expect(facility.closeAll()).resolves.toBeUndefined()
    } finally { await ctx.fiber.dispose() }
  })

  it('shares one close with a synchronous call from the owner drain', async () => {
    const { ctx, facility, changes } = await harness()
    let nested: Promise<void> | undefined
    let drains = 0
    try {
      const domain = await facility.open(bareSpec, async () => {
        drains++
        if (drains > 1) return
        nested = domain.close()
        await domain.table('rows').put('last', { label: 'draining', count: 1 })
      })
      const closing = domain.close()
      await Promise.all([closing, nested])
      expect(nested).toBe(closing)
      expect(drains).toBe(1)
      expect(changes).toHaveLength(1)
    } finally { await ctx.fiber.dispose() }
  })

  it('releases the unit and reports both owner and backend errors during close', async () => {
    const { ctx, backend, facility } = await harness()
    const ownerFailure = new Error('owner could not finish accepted work')
    const closeFailure = new Error('unit reported a release failure')
    const open = backend.kv.open.bind(backend.kv)
    vi.spyOn(backend.kv, 'open').mockImplementationOnce(async (descriptor) => {
      const unit = await open(descriptor)
      const close = unit.close.bind(unit)
      vi.spyOn(unit, 'close').mockImplementationOnce(async () => { await close(); throw closeFailure })
      return unit
    })
    try {
      const domain = await facility.open(spec, async () => { throw ownerFailure })
      await expect(domain.close()).rejects.toMatchObject({ errors: [ownerFailure, closeFailure] })
      const reopened = await facility.open(spec)
      await reopened.close()
    } finally { await ctx.fiber.dispose() }
  })

  it('releases every domain when one owner drain fails', async () => {
    const { ctx, facility } = await harness()
    const first = await facility.open(spec, async () => { throw new Error('owner drain failed') })
    const second = await facility.open(bareSpec)
    try {
      await expect(facility.closeAll()).rejects.toThrow('storage domains failed to close')
      await expect(first.table('items').put('x', { label: 'closed', count: 1 })).rejects.toMatchObject({ code: 'closed' })
      await expect(second.table('rows').put('x', { label: 'closed', count: 1 })).rejects.toMatchObject({ code: 'closed' })
    } finally { await ctx.fiber.dispose() }
  })

  it('close drains queued writes, then rejects reads and writes, and frees the name', async () => {
    const pool = new MemoryMediaPool()
    const { facility } = await harness({ pool })
    const domain = await facility.open(spec)
    const table = domain.table('items')
    const pending = Promise.all([
      table.put('a', { label: 'x', count: 1 }),
      table.put('b', { label: 'y', count: 2 }),
    ])
    await Promise.all([domain.close(), domain.close()]) // idempotent
    await pending // queued before close → still landed
    // Durability is the drain contract: both queued writes reached the medium.
    expect([...pool.media.get('demo')!.tables.get('items')!.keys()].sort()).toEqual(['a', 'b'])
    await expect(table.put('c', { label: 'z', count: 3 })).rejects.toMatchObject({ code: 'closed' })
    expect(() => table.get('a')).toThrow(/closed/)
    // The name is free again: reopening sees the drained state.
    const reopened = await facility.open(spec)
    expect([...reopened.table('items').keys()].sort()).toEqual(['a', 'b'])
  })

  it('facility unmount closes domains the consumer never closed', async () => {
    const ctx = new Context()
    await ctx.plugin(Storage)
    const backend = new MemoryStorageBackend()
    ctx.storage.backend.register('memory', backend)
    ctx.provide(storageBackendServiceKey('memory'), backend)
    const DomainPlugin = await import('../src/index.ts')
    const fiber = await ctx.plugin(DomainPlugin, { backend: 'memory' })
    const domain = await ctx.storageDomain.open(bareSpec)
    const table = domain.table('rows')
    await table.put('a', { label: 'x', count: 1 })
    await fiber.dispose()
    await expect(table.put('b', { label: 'y', count: 2 })).rejects.toMatchObject({ code: 'closed' })
    expect(() => ctx.storage.form('domain')).toThrow(/not mounted/)
  })

  it('keeps a committed change when reporting an observer error fails', async () => {
    const { ctx, facility } = await harness()
    const format = vi.fn(() => { throw new Error('format') })
    const failure = Object.assign(new Error('observer'), { toString: format })
    try {
      const domain = await facility.open(spec)
      ctx.on('domain/changed', () => { throw failure })
      await expect(domain.global.set({ theme: 'dark' })).resolves.toBeUndefined()
      expect(format).toHaveBeenCalledOnce()
      expect(domain.global.get()).toEqual({ theme: 'dark' })
    } finally { await ctx.fiber.dispose() }
  })

  it('reports a direct dispatch failure without undoing a committed change', async () => {
    const { ctx, facility } = await harness()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    try {
      const domain = await facility.open(spec)
      vi.spyOn(ctx, 'emit').mockImplementationOnce(() => { throw new Error('dispatch unavailable') })
      await expect(domain.global.set({ theme: 'dark' })).resolves.toBeUndefined()
      expect(warn).toHaveBeenCalledWith("domain 'demo': domain/changed listener failed: Error: dispatch unavailable")
      expect(domain.global.get()).toEqual({ theme: 'dark' })
    } finally {
      warn.mockRestore()
      await ctx.fiber.dispose()
    }
  })

  it('contains a throwing domain/changed listener without rejecting the committed write', async () => {
    const pool = new MemoryMediaPool()
    const { ctx, facility, changes } = await harness({ pool })
    const domain = await facility.open(spec)
    const table = domain.table('items')
    ctx.on('domain/changed', () => {
      throw new Error('hostile observer')
    })
    await expect(table.put('a', { label: 'x', count: 1 })).resolves.toBeUndefined()
    // Commit survived intact on both planes, and well-behaved listeners
    // (registered before the thrower) still observed the event.
    expect(table.get('a')).toEqual({ label: 'x', count: 1 })
    expect(pool.media.get('demo')!.tables.get('items')!.get('a')).toEqual({ label: 'x', count: 1 })
    expect(changes).toHaveLength(1)
    // The chain is unpoisoned: subsequent writes proceed normally.
    await expect(table.delete('a')).resolves.toBe(true)
  })
})
