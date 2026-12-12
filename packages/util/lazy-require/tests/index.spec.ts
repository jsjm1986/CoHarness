import { createRequire } from 'node:module'
import { afterEach, expect, it } from 'vitest'
import { createLazyRequire } from '../src/index.ts'

interface FixtureGlobal {
  __dshLazyRequireLoads?: number
}

const fixtureGlobal = globalThis as FixtureGlobal

afterEach(() => {
  delete fixtureGlobal.__dshLazyRequireLoads
})

it('resolves from the caller and caches the successful module value', () => {
  const load = createLazyRequire<{ value: number }>('./fixtures/value.cjs', import.meta.url)
  expect(fixtureGlobal.__dshLazyRequireLoads).toBeUndefined()
  const first = load()
  expect(first).toEqual({ value: 42 })
  const require = createRequire(import.meta.url)
  const resolved = require.resolve('./fixtures/value.cjs')
  const cached = require.cache[resolved]
  Reflect.deleteProperty(require.cache, resolved)
  try {
    expect(load()).toBe(first)
    expect(fixtureGlobal.__dshLazyRequireLoads).toBe(1)
  } finally {
    require.cache[resolved] = cached
  }
})

it('does not cache a failed load', () => {
  const require = createRequire(import.meta.url)
  const resolved = require.resolve('./fixtures/retry.cjs')
  const load = createLazyRequire<unknown>('./fixtures/retry.cjs', import.meta.url)
  expect(load).toThrow('dependency not ready')
  expect(load()).toBeUndefined()
  Reflect.deleteProperty(require.cache, resolved)
  expect(load()).toBeUndefined()
  expect(fixtureGlobal.__dshLazyRequireLoads).toBe(2)
})
