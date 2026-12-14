/** The background pump owns each attempt, including failures before delivery. */
import { expect, it, vi } from 'vitest'
import { UsageOutbox } from '../src/outbox.ts'

const list = vi.hoisted(() => vi.fn())
vi.mock('node:fs', () => ({ mkdirSync: vi.fn(), readdirSync: list }))

it('reports an unavailable inventory and can resume the next tick', async () => {
  vi.useFakeTimers()
  list.mockImplementationOnce(() => { throw new Error('temporarily unavailable') }).mockReturnValue([])
  const warn = vi.fn()
  const outbox = new UsageOutbox('sample', '', '', warn)
  try {
    await vi.advanceTimersByTimeAsync(5000)
    expect(list).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalledOnce()
  } finally {
    await outbox.close()
    vi.useRealTimers()
  }
})
