// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import type { ChatSnapshot, ConversationSnapshot, SaveToDocumentsSource, SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import { TurnTailNodeView } from '../src/client/chat/TurnTailNodeView.tsx'
import { en } from '../src/client/locales.ts'
import type { ChatNode } from '../src/client/contract/chat-nodes.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('TurnTailNodeView assistant reply export', () => {
  it('downloads assistant Markdown and saves to My Documents when available', () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:reply-md')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    const t = makeTranslate(en, commonEn)
    const saved: SaveToDocumentsSource[] = []
    const closing = {
      time: 1_000,
      blocks: [{ kind: 'text' as const, text: '# Release Summary\n\nAll checks passed.' }],
      finalNode: { seq: 5, messageId: 'm1' },
    }
    const turn = {
      turn: 1,
      start: { seq: 1, time: 100 },
      end: { seq: 6, time: 1_000 },
      data: new Map(),
    }
    const tailNode: Extract<ChatNode, { kind: 'turn-tail' }> = {
      key: 'tail:1',
      kind: 'turn-tail',
      id: '1',
      target: 'chat',
      anchorSeq: 6,
      location: { kind: 'turn', turn },
      visibility: 'visible',
      data: {
        turn: 1,
        seq: 6,
        closing,
        branchUnavailable: false,
      },
    } as never

    const chat: ChatSnapshot = {
      locations: { getTurn: () => [] },
      nodes: { get: () => undefined },
      timeline: { turnOrder: [1], turns: new Map() },
    } as never
    const snapshot = { chat } as ConversationSnapshot

    const tailProps: Parameters<typeof TurnTailNodeView>[0] = {
      sessionId: 's1' as SessionId,
      node: tailNode,
      openFile: vi.fn(),
      forkAt: vi.fn(),
      renderSlot: () => null,
      useSession: <S,>(selector: (value: ConversationSnapshot) => S) => selector(snapshot),
      usePerformanceUsage: <S,>(selector: (mode: 'compact' | 'detailed') => S) => selector('compact'),
      useCanSaveToDocuments: <S,>(selector: (value: boolean) => S) => selector(true),
      saveToDocuments: (source: SaveToDocumentsSource) => { saved.push(source) },
      t,
    } as never
    const view = render(<TurnTailNodeView {...tailProps} />)

    fireEvent.click(view.getByRole('button', { name: en['message.downloadMarkdown'] }))
    expect(click).toHaveBeenCalledOnce()
    const anchor = click.mock.instances[0] as HTMLAnchorElement
    expect(anchor.download).toBe('Release Summary.md')

    fireEvent.click(view.getByRole('button', { name: en['message.saveToDocuments'] }))
    expect(saved).toEqual([{
      kind: 'text',
      fileName: 'Release Summary.md',
      mediaType: 'text/markdown; charset=utf-8',
      text: '# Release Summary\n\nAll checks passed.',
    }])
  })
})
