/** Real SDK command admission with a controlled Inbox and a delayed storage response. */
import assert from 'node:assert/strict'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'

export const inject = ['llm', 'agents', 'sessionPersistence', 'sessions']

async function unloadCaller(ctx) {
  const id = SessionId('pending-owner')
  const storage = ctx.sessionPersistence
  const original = storage.create
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const closed = Promise.withResolvers()
  storage.create = async function (header, options) {
    const writer = await original.call(this, header, options)
    if (header.id !== id) return writer
    entered.resolve(options.signal)
    await release.promise
    return { close: async () => { await writer.close(); closed.resolve() } }
  }
  let creating
  try {
    const owner = await ctx.plugin(Object.assign(inner => {
      creating = inner.agentLoop.create(id).catch(error => error)
    }, { inject: ['agentLoop'] }))
    const signal = await Promise.race([entered.promise, creating])
    try {
      await owner.dispose()
      assert.equal(signal.aborted, true)
      assert.match(String(await creating), /owner disposed during setup/)
      assert.equal(ctx.agents.get(id), undefined)
      assert.equal(ctx.sessions.get(id), undefined)
    } finally {
      release.resolve()
    }
    await closed.promise
    return { kind: 'success', text: 'CANCELLED_BEFORE_PUBLICATION' }
  } finally {
    release.resolve()
    storage.create = original
  }
}

/** Supply the plan command and deterministic model to the SDK profile. */
export async function apply(ctx) {
  const face = process.env.DSH_EXAMPLE_MODE === 'src' ? 'src/index.ts' : 'lib/index.js'
  const { CommandRuntime, CommandDefinitionId } = await import(new URL(
    `../../../../../packages/interaction/commands/${face}`, import.meta.url))
  await ctx.plugin(CommandRuntime)
  const commands = ctx.get('commands')
  const inputs = new WeakMap()
  ctx.on('agent/before-inbox-claim', ({ agent }) => {
    const input = inputs.get(agent)
    if (input?.action === 'park') return 'park'
    if (input?.action === 'discard') agent.inbox.remove(input.id)
  })
  ctx.effect(() => commands.register({
    name: 'plan', definitionId: CommandDefinitionId('@deepseek-ai/dsh-plan-mode'), description: 'Accept one task',
    handler: ({ agent, rawInput }) => {
      const action = rawInput.trim()
      if (action === 'unload') return unloadCaller(ctx)
      const message = createUserMessage({ content: [{ type: 'text', text: action }], source: { kind: 'user' } })
      inputs.set(agent, { action, id: message.id })
      agent.followup(message)
      return { kind: 'success' }
    },
  }))
  class Model extends LlmAdapter {
    async *stream(_options, dispatchRequest) {
      await dispatchRequest(async () => {})
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'CLAIMED' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['query-completion'], new Model()))
  ctx.provide('queryCompletionReady', true)
}
