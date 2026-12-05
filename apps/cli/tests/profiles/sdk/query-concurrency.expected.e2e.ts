/** SDK completion receipts for overlapping commands over the assembled stdio profile. */
import { readFile } from 'node:fs/promises'
import type { HarnessNotification } from '@deepseek-ai/dsh-sdk-client'
import type { SessionQueryResult } from '@deepseek-ai/dsh-sdk-protocol'
import { expect, it } from 'vitest'
import { withAuxiliaryModelHarness } from '../../../../../examples/headless-agent/tests/auxiliary-model-fixture.ts'

it('keeps concurrent command completions with their owners over stdio', async () => {
  const fixture = new URL('../../../../../examples/headless-agent/tests/fixtures/sdk-command-concurrency/', import.meta.url)
  const expected: unknown = JSON.parse(await readFile(new URL('expected.json', fixture), 'utf8'))
  await withAuxiliaryModelHarness(fixture, { provider: 'query-concurrency-fixture', model: 'main-model' }, async (harness) => {
    await harness.start()
    const sessionId = 'sdk-query-concurrency'
    const notifications = harness.client.subscribe((notification) => {
      if (notification.method === 'session.query.completed') return true
      const event = notification.params.event
      return notification.method === 'session.event' && typeof event === 'object' && event !== null
        && 'type' in event && event.type === 'command/run'
    })
    const query = (command: string) => harness.client.request('session/query', {
      sessionId, contentBlocks: [{ type: 'text', text: `/${command}` }],
    })
    const compact = query('compact')
    try {
      // The command/run notification proves that both native invocations will overlap.
      const entered = await Promise.race([notifications.next(), compact.then(() => {
        throw new Error('Compact finished before the overlapping command entered')
      })])
      expect(entered).toMatchObject({
        method: 'session.event', params: { event: { type: 'command/run', data: { name: 'compact' } } },
      })
      const commands = ['compact', 'plan']
      const acknowledgments = await Promise.all([compact, query('plan')]) as SessionQueryResult[]
      await harness.client.request('session/wait', { sessionId })
      const completions: HarnessNotification['params'][] = []
      for (let next = notifications.tryNext(); next !== undefined; next = notifications.tryNext()) {
        if (next.method === 'session.query.completed') completions.push(next.params)
      }
      expect(completions).toHaveLength(commands.length)
      const transcript = acknowledgments.map((ack, index) => {
        if (ack.kind !== 'command') throw new Error('Expected native command acknowledgment')
        const completion = completions.find(item => item.commandId === ack.execution.commandId)
        return { command: commands[index], finishReason: completion?.finishReason, finalResponse: completion?.finalResponse }
      })
      expect(transcript).toEqual(expected)
    } finally {
      notifications.close()
    }
  })
})
