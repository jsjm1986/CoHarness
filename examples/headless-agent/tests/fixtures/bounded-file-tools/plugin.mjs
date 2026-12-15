/** Drive the real file tools through a deterministic model turn. */
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'

export const inject = ['llm', 'tools']

/** Register the route and retain its observed tool transcript in the Session. */
export function apply(ctx) {
  const path = join(process.cwd(), 'notes.txt')
  const canonicalPath = realpathSync(path)
  const displayPaths = new Set([path, canonicalPath, canonicalPath.replace(/^\/private\/var\//u, '/var/')])
  const transcript = []
  const patch = ['*** Begin Patch', '*** Add File: planned.txt', '+new',
    '*** Update File: notes.txt', '@@', '-abcdefghi', '+updated', '*** End Patch'].join('\n')
  const calls = [
    ['apply_patch', { input: patch }],
    ['str_replace_editor', { command: 'str_replace', path, old_str: 'abcdefghi', new_str: 'updated' }],
    ['str_replace_editor', { command: 'create', path, file_text: 'updated' }],
    ['str_replace_editor', { command: 'str_replace', path: join(process.cwd(), 'overlap.txt'), old_str: 'aba', new_str: 'x' }],
  ]
  class FixtureModel extends LlmAdapter {
    async *stream(options) {
      const results = options.messages.filter(message => message.role === 'tool')
      if (results.length === 0) {
        for (const [index, [name, args]] of calls.entries()) {
          const id = ToolCallId('bounded-file-call-' + String(index)), argumentsDelta = JSON.stringify(args)
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id, name, argumentsDelta }
          yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: argumentsDelta } }
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      transcript.push(...results.map(result => result.content
        .filter(block => block.type === 'text')
        .map(block => {
          let text = block.text
          for (const displayPath of displayPaths) text = text.replaceAll(displayPath, '<workspace>/notes.txt')
          return text
        }).join('')))
      const text = 'FILE_CHANGES_REFUSED'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['bounded-file-tools'], new FixtureModel()))
  ctx.on('agent/turn-stopping', ({ agent }) => appendPluginRecord(agent.session, 'plugin:bounded-file-tools/complete', transcript))
  ctx.provide('boundedFileToolsReady', true)
}
