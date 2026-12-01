/** Arrange overlapping SDK commands and deterministic model output. */
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'

export const inject = ['llm']

async function waitFor(promise, signal) {
  signal.throwIfAborted()
  const cancelled = Promise.withResolvers()
  const abort = () => cancelled.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try { await Promise.race([promise, cancelled.promise]) }
  finally { signal.removeEventListener('abort', abort) }
}

export async function apply(ctx) {
  const face = process.env.DSH_EXAMPLE_MODE === 'src' ? 'src/index.ts' : 'lib/index.js'
  const { CommandRuntime, CommandDefinitionId } = await import(
    new URL(`../../../../../packages/interaction/commands/${face}`, import.meta.url).href
  )
  await ctx.plugin(CommandRuntime)
  const commands = ctx.get('commands')
  if (commands === undefined) throw new Error('The fixture command runtime did not activate')
  const planEntered = Promise.withResolvers()
  const compactAdmitted = Promise.withResolvers()
  ctx.effect(() => commands.register({
    name: 'compact',
    definitionId: CommandDefinitionId('@deepseek-ai/dsh-command-compact'),
    description: 'Queue work after the plan command enters.',
    async handler({ agent, signal }) {
      await waitFor(planEntered.promise, signal)
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Summarize the turn.' }] }))
      compactAdmitted.resolve()
      return { kind: 'success', text: 'Input accepted.' }
    },
  }))
  ctx.effect(() => commands.register({
    name: 'plan',
    definitionId: CommandDefinitionId('@deepseek-ai/dsh-plan-mode'),
    description: 'Return native status while compact queues its input.',
    async handler({ signal }) {
      planEntered.resolve()
      await waitFor(compactAdmitted.promise, signal)
      return { kind: 'success', text: 'Plan state updated.' }
    },
  }))
  class Adapter extends LlmAdapter {
    async resolveModel(provider, model) {
      return { provider, id: model, name: model, context: { contextWindow: 100000 }, defaultMaxTokens: 512 }
    }

    async *stream(_options, dispatchRequest) {
      await dispatchRequest(async () => {})
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Turn summarized.' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['query-concurrency-fixture'], new Adapter()))
  ctx.provide('queryConcurrencyReady', true)
}
