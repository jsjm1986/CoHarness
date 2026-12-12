/** Report completed personal turns after local Session storage has finished writing. */
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { GatewayRuntime } from './index.ts'

/**
 * Deliver only the committed Session id and sequence. The Gateway resolves the recipient from the launch identity.
 * @param ctx - Personal Runtime scope with the live Session store.
 * @param runtime - Authenticated Gateway transport.
 * @param timeoutMs - Deadline for sending the completion metadata.
 */
export function publishPersonalCompletions(ctx: Context, runtime: Pick<GatewayRuntime, 'request'>, timeoutMs: number): void {
  const lifetime = new AbortController()
  const pending = new Set<Promise<void>>()
  const report = async (session: Session, eventSeq: number): Promise<void> => {
    // The persistence listener may be later in the same synchronous publication.
    await Promise.resolve()
    if (lifetime.signal.aborted || !await ctx.sessions.flush(session)) return
    lifetime.signal.throwIfAborted()
    const response = await runtime.request('/internal/runtime/personal/completed', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeoutMs)]),
      body: JSON.stringify({ sessionId: session.id, eventSeq }),
    })
    await response.body?.cancel()
    if (!response.ok) throw new Error(`Gateway completion returned HTTP ${response.status}`)
  }
  ctx.on('session/event', (session, event: SessionEvent) => {
    if (event.type !== 'turn/end' || event.data.reason.kind !== 'completed') return
    const task = report(session, event.seq).catch((error: unknown) => {
      if (!lifetime.signal.aborted) ctx.logger.warn('Personal turn notification failed', error)
    }).finally(() => { pending.delete(task) })
    pending.add(task)
  })
  ctx.effect(() => async () => {
    lifetime.abort()
    await Promise.allSettled(pending)
  }, 'gateway-runtime: personal turn notifications')
}
