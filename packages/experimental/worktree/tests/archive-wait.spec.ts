import { expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import { WorktreeReclamation, type ReclamationHost } from '../src/archive.ts'
import type { WorktreeCleanup } from '../src/types.ts'

it('waits for settlement when a scheduled listener asks for the advertised revision', async () => {
  const session = { id: 'archived' } as Session
  const inspected = Promise.withResolvers<undefined>()
  let waiting: Promise<WorktreeCleanup | null> | undefined
  const ctx = new Context()
  const sessions: Pick<Context['sessions'], 'get'> = { get: vi.fn().mockReturnValueOnce(session) }
  const query: Pick<Context['sessionQuery'], 'inspectSession'> = {
    async inspectSession(_id, read) {
      await inspected.promise
      return read(session)
    },
  }
  const policy: Pick<Context['sandboxPolicy'], 'resolve'> = { resolve: vi.fn().mockReturnValue({ mode: 'read-only' }) }
  ctx.provide('sessions', sessions as Context['sessions'])
  ctx.provide('sessionQuery', query as Context['sessionQuery'])
  ctx.provide('sandboxPolicy', policy as Context['sandboxPolicy'])
  const host: ReclamationHost = {
    retainOnArchive: () => false,
    projectionState: () => ({
      created: [{ owned: true, worktree: { path: 'fixture', branch: 'test', baseCommit: 'base', repositoryRoot: 'fixture' } }],
      entered: [], inheritedEventCount: 0,
    }),
    exclusiveCheckout: vi.fn(),
    removeCheckout: vi.fn(),
  }
  const owner = new WorktreeReclamation(ctx, host, 2)
  ctx.on('worktree/cleanup', ({ cleanup }) => {
    if (cleanup.status === 'scheduled') waiting = owner.cleanupOf(session, cleanup.revision)
  })
  try {
    ctx.emit('workspace/session-archived', { sessionId: session.id })
    expect(waiting).toBeDefined()
    await expect(owner.cleanupOf(session, null)).resolves.toMatchObject({ status: 'scheduled' })
    inspected.resolve(undefined)
    await expect(waiting).resolves.toMatchObject({ status: 'retained' })
  } finally {
    inspected.resolve(undefined)
    await ctx.fiber.dispose()
  }
})
