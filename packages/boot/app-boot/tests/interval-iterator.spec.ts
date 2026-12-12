/** Pending reads on a Cordis interval belong to the iterator's owning context. */
import { Context } from '@deepseek-ai/cordis'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import { expect, it, vi } from 'vitest'

it('serves overlapping interval reads in order, one per tick', async () => {
  const ctx = new Context()
  await ctx.plugin(TimerService).await()
  vi.useFakeTimers()
  try {
    const iterator = ctx.interval(10)
    const order: number[] = []
    const first = iterator.next().then(() => order.push(1))
    const second = iterator.next().then(() => order.push(2))
    await vi.advanceTimersByTimeAsync(10)
    expect(order).toEqual([1])
    await vi.advanceTimersByTimeAsync(10)
    await Promise.all([first, second])
    expect(order).toEqual([1, 2])
    await iterator.return?.()
  } finally {
    vi.useRealTimers()
    await ctx.fiber.dispose()
  }
})

it.each(['return', 'throw', 'dispose'] as const)('settles every waiting interval read on %s', async (end) => {
  const ctx = new Context()
  await ctx.plugin(TimerService).await()
  try {
    const iterator = ctx.interval<string>(60_000)
    const done: unknown[] = []
    const observe = () => iterator.next().then(
      (value) => { done.push(value) },
      (error: unknown) => { done.push(error) },
    )
    void observe()
    void observe()
    if (end === 'return') await iterator.return?.('finished')
    else if (end === 'throw') await iterator.throw?.(new Error('stopped'))
    else await ctx.fiber.dispose()
    await observe()
    const outcome = end === 'return' ? { done: true, value: 'finished' }
      : new Error(end === 'throw' ? 'stopped' : 'Context has been disposed')
    expect(done).toEqual([outcome, outcome, outcome])
  } finally {
    await ctx.fiber.dispose()
  }
})
