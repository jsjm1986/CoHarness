import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import { WorktreeCreations } from '../src/worktree.ts'

async function waitForRestoration() {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  const session = {} as Session
  const lifetime = new AbortController()
  const agent = {
    session,
    runMaintenance: <T>(task: (signal: AbortSignal) => Promise<T>) => task(lifetime.signal),
  } as Agent
  const waiting = Promise.withResolvers<undefined>()
  const creations = new WorktreeCreations(ctx, () => { throw new Error('Unexpected projection read') }, 'test-', () => {
    if (creations.waitingOf(session) === 'restoration') waiting.resolve(undefined)
  })
  creations.holdRestoration(agent, async () => ({ branchExists: true }))
  await waiting.promise
  return { creations, session, lifetime }
}

it('accepts one recovery decision per wait and reopens the wait after failure', async () => {
  const { creations, session } = await waitForRestoration()
  const failure = new Error('did not finish')
  const work = vi.fn<() => Promise<void>>().mockRejectedValueOnce(failure).mockResolvedValue(undefined)
  const first = creations.within(session, work)
  expect(creations.within(session, work)).toBeUndefined()
  await expect(first).rejects.toBe(failure)
  await expect(creations.within(session, work)).resolves.toBeUndefined()
  expect(work).toHaveBeenCalledTimes(2)
  expect(creations.within(session, work)).toBeUndefined()
})

it('declines work immediately when the waiting message is cancelled', async () => {
  const { creations, session, lifetime } = await waitForRestoration()
  const work = vi.fn<() => Promise<void>>()
  lifetime.abort()
  expect(creations.within(session, work)).toBeUndefined()
  await creations.dispose()
  expect(work).not.toHaveBeenCalled()
})
