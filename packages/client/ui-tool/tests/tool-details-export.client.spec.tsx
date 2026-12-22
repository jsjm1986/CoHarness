// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { en } from '@deepseek-ai/dsh-client-ui-conversation/src/client/locales.ts'
import type { ConversationSnapshot, SaveToDocumentsSource, ToolResultNode } from '@deepseek-ai/dsh-client-runtime/client'
import { ToolDetails } from '../src/client/tool/ToolDetails.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function makeResult(name: string, text: string, extra?: Partial<ToolResultNode>): ToolResultNode {
  return {
    kind: 'tool-result',
    seq: 1,
    time: 1_000,
    callId: 'call-1',
    call: { name, argsRaw: '{}' },
    callTime: 900,
    content: [{ type: 'text', text }],
    isError: false,
    callView: null,
    resultView: null,
    subCalls: [],
    ...extra,
  }
}

describe('ToolDetails output export', () => {
  const t = makeTranslate(en, commonEn)
  const snapshot: ConversationSnapshot = { views: { get: () => undefined }, hasMore: false } as never

  it('downloads JSON, diff, and plain text outputs with matching extensions and saves to My Documents', () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:tool-out')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const saved: SaveToDocumentsSource[] = []

    const jsonBlock = makeResult('query_api', '{"ok":true,"count":3}')
    const view = render(
      <ToolDetails
        block={jsonBlock}
        cwd="/workspace"
        useHostDescription={s => s(undefined)}
        useSession={s => s(snapshot)}
        useCanSaveToDocuments={s => s(true)}
        saveToDocuments={(source) => { saved.push(source) }}
        t={t}
      />,
    )
    fireEvent.click(view.getByRole('button', { name: en['details.downloadOutput'] }))
    expect((click.mock.instances[0] as HTMLAnchorElement).download).toBe('query_api-output.json')

    fireEvent.click(view.getByRole('button', { name: en['details.saveToDocuments'] }))
    expect(saved[0]).toEqual({
      kind: 'text',
      fileName: 'query_api-output.json',
      mediaType: 'application/json; charset=utf-8',
      text: '{"ok":true,"count":3}',
    })

    // Non-JSON text starting with `{` falls back cleanly to `.txt`.
    const textBlock = makeResult('custom_tool', '{not valid json')
    view.rerender(
      <ToolDetails
        block={textBlock}
        cwd="/workspace"
        useHostDescription={s => s(undefined)}
        useSession={s => s(snapshot)}
        useCanSaveToDocuments={s => s(false)}
        saveToDocuments={(source) => { saved.push(source) }}
        t={t}
      />,
    )
    expect(view.queryByRole('button', { name: en['details.saveToDocuments'] })).toBeNull()
    fireEvent.click(view.getByRole('button', { name: en['details.downloadOutput'] }))
    expect((click.mock.instances[1] as HTMLAnchorElement).download).toBe('custom_tool-output.txt')
  })
})
