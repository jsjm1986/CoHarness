/** Queue scheduling with a synthetic idle cleanup and no model or worker. */
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { Config } from '../src/config.ts'
import { SenseVoiceWorker } from '../src/recognizer.ts'

it('accepts a new preparation after the previous worker exited', async () => {
  const ctx = new Context()
  const worker = new SenseVoiceWorker(ctx, Config({ dataRoot: 'fixture', idleTimeoutMs: 0 }))
  const prior = { closed: false } as NonNullable<SenseVoiceWorker['worker']>
  const start = vi.fn(async () => prior)
  worker['start'] = start
  try {
    worker['worker'] = prior
    worker.prepare()
    expect(worker['preparing']).toBeUndefined()
    prior.closed = true
    worker.prepare()
    await worker['preparing']?.settled
    expect(start).toHaveBeenCalledTimes(1)
  } finally {
    worker['worker'] = undefined
    await worker.dispose()
    await ctx.fiber.dispose()
  }
})

it('reports failed idle cleanup without rejecting the next job', async () => {
  vi.useFakeTimers()
  const ctx = new Context()
  const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
  const worker = new SenseVoiceWorker(ctx, Config({ dataRoot: 'fixture', idleTimeoutMs: 10, maxPending: 2 }))
  const failed = new Error('idle cleanup')
  worker['stop'] = vi.fn<() => Promise<void>>().mockRejectedValueOnce(failed)
  const signal = new AbortController().signal
  try {
    await worker['enqueue'](async () => 'first', signal)
    await vi.advanceTimersByTimeAsync(10)
    expect(warn).toHaveBeenCalledWith('Speech worker idle cleanup failed', failed)
    await expect(worker['enqueue'](async () => 'next', signal)).resolves.toBe('next')
  } finally {
    vi.useRealTimers()
    vi.restoreAllMocks()
    await worker.dispose()
    await ctx.fiber.dispose()
  }
})
