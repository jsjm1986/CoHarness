/** Project source metadata through the real Web tool and model adapter. */
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'

export const inject = ['llm', 'web', 'tools']

/** Own the deterministic provider, route and saved transcript. */
export function apply(ctx) {
  ctx.web.registerSearchProvider({
    id: 'library-fixture',
    available: () => true,
    search: async () => ({
      sources: [
        { title: '[Archive] inventory', url: 'https://example.test/collection(2026)', snippet: 'New issue\nIncludes *notes*' },
        { title: 'Reference text', url: 'file:///fixture/local-reference' },
      ],
      truncated: false,
    }),
  })
  let captured
  class FixtureModel extends LlmAdapter {
    async *stream(options) {
      const results = options.messages.filter(message => message.role === 'tool')
      if (results.length === 0) {
        const id = ToolCallId('web-source-call'), name = 'web_search'
        const argumentsDelta = JSON.stringify({ queries: ['New archive inventory'] })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: argumentsDelta } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      captured = results[0].content.filter(block => block.type === 'text').map(block => block.text).join('')
      const text = 'ARCHIVE_SOURCE_SELECTED'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['web-source-fixture'], new FixtureModel()))
  ctx.on('agent/turn-stopping', ({ agent }) => {
    if (captured !== undefined) appendPluginRecord(agent.session, 'plugin:web-source-fixture/search', captured)
  })
  ctx.provide('webSourceFixtureReady', true)
}
