/** Keep the goal's closing round open until the SDK queues a separate prompt. */
import assert from 'node:assert/strict'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'

export const inject = ['llm', 'agents', 'goals']

export function apply(ctx) {
  const independentPrompt = Promise.withResolvers()
  ctx.on('agent/inbox/inserted', ({ message }) => {
    if (message.source.kind === 'user'
      && message.content.some(block => block.type === 'text' && block.text === 'Independent question.')) {
      independentPrompt.resolve()
    }
  }, { global: true })

  class Adapter extends LlmAdapter {
    async resolveModel(provider, model) {
      return { provider, id: model, name: model, context: { contextWindow: 100000 }, defaultMaxTokens: 512 }
    }

    async *stream(options, dispatchRequest) {
      await dispatchRequest(async () => {})
      const agent = ctx.agents.get(options.sessionId)
      assert.ok(agent)
      const goal = ctx.goals.get(agent)
      assert.ok(goal)
      if (goal.phase === 'active') {
        const signal = options.signal
        assert.ok(signal)
        signal.throwIfAborted()
        const cancelled = Promise.withResolvers()
        const abort = () => cancelled.reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        try {
          await Promise.race([independentPrompt.promise, cancelled.promise])
        } finally {
          signal.removeEventListener('abort', abort)
        }
        ctx.goals.complete(agent, { id: goal.id, revision: goal.revision })
      }
      const text = goal.phase === 'active' ? 'Goal closing reply.' : 'Ordinary prompt reply.'
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  ctx.effect(() => ctx.llm.registerAdapter(['goal-attribution-fixture'], new Adapter()))
  ctx.provide('goalAttributionReady', true)
}
