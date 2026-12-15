/** Synthetic child handles and progress notifications with one available slot. */
import { expect, it, vi } from 'vitest'
import { WorkflowExecution } from '../src/runtime.ts'

it('releases the child and its slot when the start observer throws', async () => {
  const dispose = vi.fn(async () => {})
  const start = vi.fn().mockImplementationOnce(() => { throw new Error('progress unavailable') })
  const run = new WorkflowExecution(
    { name: 'child-lifetime', description: 'single-slot recovery' },
    `try { await agent('first') } catch (error) {
       return [error.message, await agent('next')]
     }`,
    null,
    { maxTotalAgents: 2, maxConcurrentAgents: 1, maxItemsPerCall: 2, syncTimeoutMs: 5000 },
    { phase() {}, log() {}, agentStart: start, agentEnd() {} },
    {
      startAgent: async ({ prompt }) => ({
        id: prompt,
        result: Promise.resolve({ output: [{ type: 'text' as const, text: prompt }], stopReason: 'completed' }),
        dispose,
      }),
    },
  )
  await expect(run.drive()).resolves.toEqual({
    value: ['progress unavailable', 'next'], stopReason: 'completed', agentsStarted: 2,
  })
  expect(dispose).toHaveBeenCalledTimes(2)
})
