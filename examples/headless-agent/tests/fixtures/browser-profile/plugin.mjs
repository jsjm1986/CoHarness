import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'

export const inject = ['llm', 'tools']

/** Supply a private transport address and echo the next model request's tool message. */
export function apply(ctx) {
  ctx.provide('browserProfiles', {
    async acquire() {
      return {
        status: 'acquired', reused: true, engineKind: 'chromium_lite', agentMode: 'cdp',
        lease: { id: '22222222-2222-4222-8222-222222222222', fencing: 1, controlOwner: 'agent', handoffReason: null },
        cdpHttpEndpoint: 'http://127.0.0.1:8000/cdp/private-ticket',
        cdpWsEndpoint: 'ws://127.0.0.1:8000/cdp/private-ticket/browser',
      }
    },
  })
  class BrowserModel extends LlmAdapter {
    async *stream({ messages }) {
      if (JSON.stringify(messages).includes('private-ticket')) throw new Error('Private endpoint in model request')
      const result = messages.find(message => message.role === 'tool')
      const index = 0
      if (!result) {
        const name = 'browser_profile_use', id = ToolCallId('use-browser')
        const argumentsDelta = JSON.stringify({ profileId: '11111111-1111-4111-8111-111111111111' })
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id, name, argumentsDelta }
        yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: argumentsDelta } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      const text = result.content.filter(block => block.type === 'text').map(block => block.text).join('')
      yield { type: 'block-start', index, blockType: 'text' }
      yield { type: 'text-delta', index, text }
      yield { type: 'block-end', index, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['browser-profile-fixture'], new BrowserModel()))
}
