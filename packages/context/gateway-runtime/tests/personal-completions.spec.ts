/** Personal Runtime notification timing and disposal. */
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import { publishPersonalCompletions } from '../src/personal-completions.ts'

it.each(['written', 'no-writer', 'disposed', 'rejected'] as const)('publishes only a durable personal completion (%s)', async (outcome) => {
  const ctx = new Context()
  const barrier = Promise.withResolvers<boolean>()
  const flush = vi.fn(() => barrier.promise)
  ctx.provide('sessions', { flush } as never)
  await ctx.plugin(() => {}).await()
  const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
  const request = vi.fn(async () => outcome === 'rejected' ? new Response(null, { status: 503 }) : Response.json({ accepted: true }))
  publishPersonalCompletions(ctx, { request }, 1000)
  const session = { id: SessionId('child') }
  const publish = (kind: string): void => {
    ctx.emit('session/event', session as never, { type: 'turn/end', seq: 42, data: { reason: { kind } } } as never)
  }
  try {
    publish('aborted')
    publish('completed')
    await vi.waitFor(() => { expect(flush).toHaveBeenCalledOnce() })
    expect(request).not.toHaveBeenCalled()
    const disposing = outcome === 'disposed' ? ctx.fiber.dispose() : undefined
    barrier.resolve(outcome !== 'no-writer')
    if (outcome === 'rejected') {
      await vi.waitFor(() => {
        expect(warn).toHaveBeenCalledWith('Personal turn notification failed', new Error('Gateway completion returned HTTP 503'))
      })
      expect(request).toHaveBeenCalledOnce()
    } else if (outcome === 'written') {
      await vi.waitFor(() => {
        expect(request).toHaveBeenCalledWith('/internal/runtime/personal/completed', expect.objectContaining({
          method: 'POST', body: JSON.stringify({ sessionId: session.id, eventSeq: 42 }),
        }))
      })
    } else {
      await disposing
      await ctx.fiber.dispose()
      expect(request).not.toHaveBeenCalled()
    }
  } finally { barrier.resolve(false); await ctx.fiber.dispose(); warn.mockRestore() }
})
