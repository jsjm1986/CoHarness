/** Store lifecycle with a synthetic open operation. No database or SQL is used. */
import { expect, it, vi } from 'vitest'
import { SqliteStore } from '../src/store.ts'

function fixture() {
  const store = new SqliteStore({ path: ':memory:', journalMode: 'wal', busyTimeoutMs: 0 })
  const attempt = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  Object.defineProperty(store, 'openDb', { value: attempt })
  return { store, attempt }
}

it.each([5, 6, 261, 262])('shares a contended open (%i) and retries only on the next call', async (errcode) => {
  const { store, attempt } = fixture()
  const failure = Object.assign(new Error('busy'), { errcode })
  attempt.mockRejectedValueOnce(failure)
  const first = store.open()
  expect(store.open()).toBe(first)
  await expect(first).rejects.toBe(failure)
  expect(attempt).toHaveBeenCalledOnce()
  const next = store.open()
  expect(store.open()).toBe(next)
  await next
  expect(attempt).toHaveBeenCalledTimes(2)
})

it.each([new Error('ownership'), Object.assign(new Error('schema'), { errcode: 17 })])(
  'retains a permanent rejection (%s)', async (failure) => {
    const { store, attempt } = fixture()
    attempt.mockRejectedValueOnce(failure)
    await expect(store.open()).rejects.toBe(failure)
    await expect(store.open()).rejects.toBe(failure)
    expect(attempt).toHaveBeenCalledOnce()
  },
)

it('does not reopen after close while the first open is settling', async () => {
  const { store, attempt } = fixture()
  attempt.mockRejectedValueOnce({ errcode: 5 })
  const first = store.open()
  await store.close()
  await expect(first).rejects.toEqual({ errcode: 5 })
  await expect(store.open()).rejects.toThrow('closed')
  expect(attempt).toHaveBeenCalledOnce()
})
