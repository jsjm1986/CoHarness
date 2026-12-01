/** Memory domain ownership when asynchronous opening overlaps provider disposal. */
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it } from 'vitest'
import MemoryService from '../src/index.ts'
import { memoryHarness } from './harness.ts'

const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())) })

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

it('closes a domain acquired while its provider is unloading and permits replacement', async () => {
  const entered = gate(), release = gate()
  let fiber: ReturnType<Context['plugin']> | undefined, closes = 0, first = true
  const starting = memoryHarness({
    beforeService: (ctx) => { contexts.push(ctx) },
    onService: (value) => { fiber = value },
    beforeOpen: (backend) => {
      const open = backend.kv.open.bind(backend.kv)
      backend.kv.open = async (descriptor) => {
        const unit = await open(descriptor)
        const close = unit.close.bind(unit)
        unit.close = async () => { closes += 1; await close() }
        if (first) { first = false; entered.resolve(); await release.promise }
        return unit
      }
    },
  })
  const started = starting.then(value => ({ value }), (error: unknown) => ({ error }))
  let disposal: Promise<void> | undefined
  try {
    await entered.promise
    if (fiber === undefined) throw new Error('Memory provider did not publish its fixture handle')
    disposal = fiber.dispose()
    expect(fiber.uid).toBeNull()
  } finally {
    release.resolve()
    await disposal
  }
  const result = await started
  if ('error' in result) throw result.error
  expect(closes).toBe(1)
  expect(result.value.facility.get('memory')).toBeUndefined()
  await result.value.ctx.plugin(MemoryService)
  expect(await result.value.ctx.memory.entries({ kind: 'personal' })).toEqual([])
})

it.each(['provider', 'facility'] as const)('drains an admitted cursor before %s shutdown closes storage', async (owner) => {
  const { ctx, facility, fiber, service } = await memoryHarness()
  contexts.push(ctx)
  const admitted = gate(), release = gate()
  const committed = service.writeCursor('extraction-example', { lastSeq: 12 }, undefined, async () => {
    admitted.resolve()
    await release.promise
    return () => {}
  })
  const outcome = expect(committed).resolves.toBeUndefined()
  let stopped: Promise<void> | undefined
  try {
    await admitted.promise
    stopped = owner === 'provider' ? fiber.dispose() : facility.closeAll()
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    expect(facility.get('memory')).toBeDefined()
    await expect(service.writeCursor('extraction-late', { lastSeq: 13 })).rejects.toThrow('Memory service is stopping')
  } finally {
    release.resolve()
    await Promise.all([outcome, stopped])
  }
  expect(facility.get('memory')).toBeUndefined()
  if (owner === 'provider') {
    await ctx.plugin(MemoryService)
    expect(await ctx.memory.getCursor('extraction-example')).toEqual({ lastSeq: 12 })
  }
})
