/** Assistant block classifier (moved here with sessions/conversation.ts). */

import { describe, expect, it } from 'vitest'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-api-remotes/client'
import { sanitizeAssistantText, toAssistantBlock, toAssistantBlocks } from '../src/client/sessions/conversation.ts'

describe('toAssistantBlock', () => {
  it('displays a custom XML element intact once its name is complete', () => {
    const text = '  <analysis-report month="June">Sales</analysis-report>'
    expect(sanitizeAssistantText('  <analysis ')).toBe('')
    expect(sanitizeAssistantText('  <analysis-report')).toBe('')
    expect(toAssistantBlock({ type: 'text', text })).toEqual({ kind: 'text', text })
    expect(sanitizeAssistantText('<thinking-地图/>')).toBe('<thinking-地图/>')
    expect(sanitizeAssistantText('<thinker/>')).toBe('<thinker/>')
  })

  it('classifies the four block shapes', () => {
    const attachment = {
      attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`),
      mediaType: 'image/png' as const,
      bytes: 68,
      width: 1,
      height: 1,
    }
    const blocks: ContentBlock[] = [
      { type: 'text', text: '正文' },
      { type: 'reasoning', text: '思考' },
      { type: 'tool-call', id: 'c1', name: 'echo', arguments: '{}' } as ContentBlock,
      { type: 'image', attachment },
    ]
    expect(toAssistantBlocks(blocks)).toEqual([
      { kind: 'text', text: '正文' },
      { kind: 'reasoning', text: '思考' },
      { kind: 'tool-call', callId: 'c1', name: 'echo', argsRaw: '{}' },
      { kind: 'image', attachment },
    ])
    expect(toAssistantBlock(blocks[0] as ContentBlock)).toEqual({ kind: 'text', text: '正文' })
  })

  it('hides tagged thinking prefixes from historical visible text', () => {
    expect(sanitizeAssistantText('<thinking>private</thinking>answer')).toBe('answer')
    expect(sanitizeAssistantText('<thinking>private')).toBe('')
    expect(sanitizeAssistantText('Use <thinking> as an example')).toBe('Use <thinking> as an example')
    expect(toAssistantBlock({ type: 'text', text: '<analysis>private</analysis>answer' })).toEqual({ kind: 'text', text: 'answer' })
    expect(toAssistantBlocks([{ type: 'text', text: '<think>private</think>' }])).toEqual([{ kind: 'text', text: '' }])
  })
})
