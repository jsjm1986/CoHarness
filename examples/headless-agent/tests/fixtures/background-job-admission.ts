/** Snapshot synchronization for the bounded background job scenario. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-jobs'

/** Fixture plugin name. */
export const name = 'background-job-admission'

/**
 * Keep the side-effect check after the cancelled job releases its slot.
 * @param ctx - the assembled example context.
 */
export function apply(ctx: Context): void {
  ctx.on('agent/pre-step', async ({ agent, turn, step, signal }, next) => {
    if (turn === 1 && step === 4) {
      const jobs = agent.ctx.get('jobs')
      const first = agent.session.snapshotEvents().find(event => event.type === 'job/registered')
      if (jobs === undefined || first?.data.toolCall?.callId !== 'bounded-task-first') {
        throw new Error('expected an admitted background job')
      }
      const settled = await jobs.wait(first.data.jobId, 5_000, agent.id, signal)
      if (settled.status !== 'killed') throw new Error(`expected the background job to stop, got ${settled.status}`)
    }
    return next()
  })
}
