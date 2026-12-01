/** Filesystem aliases require an available directory identity. */
import type { BigIntStats } from 'node:fs'
import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { isPathUnder } from '../src/containment.ts'

vi.mock('node:fs/promises', () => ({ stat: vi.fn() }))
const root = resolve('writable'), alias = resolve('alternate-spelling')

function directory(dev: bigint, ino: bigint): BigIntStats {
  return { dev, ino, isDirectory: () => true } as BigIntStats
}

afterEach(() => { vi.mocked(stat).mockReset() })

it.each([[0n, 42n], [42n, 0n]] as const)('declines alias authorization when filesystem identity is unavailable (%s/%s)', async (dev, ino) => {
  vi.mocked(stat).mockResolvedValue(directory(dev, ino))
  expect(await isPathUnder(alias, root, true)).toBe(false)
  expect(stat).toHaveBeenCalledExactlyOnceWith(root, { bigint: true })
  expect(await isPathUnder(resolve(root, 'child'), root, true)).toBe(true)
})

it('recognizes a directory alias with a real identity', async () => {
  vi.mocked(stat).mockResolvedValue(directory(42n, 13n))
  expect(await isPathUnder(alias, root, true)).toBe(true)
  expect(stat).toHaveBeenCalledTimes(2)
})

it('uses the case-insensitive fast path for differently cased children', async () => {
  expect(await isPathUnder(resolve(root.toUpperCase(), 'child'), root, false)).toBe(true)
  expect(stat).not.toHaveBeenCalled()
})
