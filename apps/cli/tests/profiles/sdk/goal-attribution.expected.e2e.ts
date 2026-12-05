/** Goal completion attribution through the public TypeScript SDK over stdio. */
import { readFile } from 'node:fs/promises'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import { withAuxiliaryModelHarness } from '../../../../../examples/headless-agent/tests/auxiliary-model-fixture.ts'

it('retains the goal reply when an independent prompt is already queued', async () => {
  const fixture = new URL('../../../../../examples/headless-agent/tests/fixtures/sdk-goal-attribution/', import.meta.url)
  const expected: unknown = JSON.parse(await readFile(new URL('expected.json', fixture), 'utf8'))
  await withAuxiliaryModelHarness(fixture, { provider: 'goal-attribution-fixture', model: 'main-model' }, async (harness) => {
    const sessionId = 'sdk-goal-attribution'
    const entered = Promise.withResolvers<undefined>()
    const running = harness.run('/goal Finish the assigned project.', {
      sessionId,
      onNotification(notification) {
        if (notification.method !== 'session.event') return
        const event = notification.params.event as SessionEvent
        if (event.type === 'user/message' && event.data.source.kind === 'goal') entered.resolve(undefined)
      },
    })
    await Promise.race([entered.promise, running.then(() => {
      throw new Error('The goal completed before its round entered')
    })])
    const messageId = await harness.client.prompt(sessionId, [{ type: 'text', text: 'Independent question.' }])
    const { events, finalResponse, finishReason } = await running
    expect(events.some(event => event.type === 'user/message' && event.data.id === messageId)).toBe(true)
    const replies = events.flatMap(event => event.type === 'assistant/message' ? event.data.message.content : [])
      .flatMap(block => block.type === 'text' ? [block.text] : [])
    expect({ finalResponse, finishReason, replies }).toEqual(expected)
  })
})
