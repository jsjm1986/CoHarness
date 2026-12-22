// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import {
  clientSessionKey, type ConversationSnapshot, type SaveToDocumentsSource, type SessionId,
} from '@deepseek-ai/dsh-client-runtime/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { SessionLogDownloadController } from '../src/client/controller.ts'
import { SessionLogDownloadHeaderAction } from '../src/client/HeaderAction.tsx'
import { SessionLogDownloadDialog, type SessionLogDownloadDialogProps } from '../src/client/Dialog.tsx'
import { SessionLogExportWorkspaceMenuItem } from '../src/client/WorkspaceMenuItem.tsx'
import { formatSessionMarkdown, sessionMarkdownFilename } from '../src/client/markdown.ts'
import { en } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const SID = 'session-remote-export' as SessionId

describe('session-log-export remote Web adaptations', () => {
  it('formats Markdown transcripts and builds safe filenames', () => {
    const snapshot: ConversationSnapshot = {
      sessionId: SID,
      nodes: [
        { kind: 'user', seq: 1, time: 1, content: [{ type: 'text', text: 'Analyze logs' }, { type: 'image' }, 'raw'], source: null },
        { kind: 'user', seq: 11, time: 1, content: [], source: null },
        { kind: 'steering', seq: 2, time: 2, content: [{ type: 'text', text: 'Focus on errors' }], source: null },
        { kind: 'steering', seq: 12, time: 2, content: [], source: null },
        { kind: 'assistant', seq: 3, time: 3, turn: 1, step: 1, blocks: [{ kind: 'text', text: 'Found 2 issues.' }, { kind: 'reasoning', text: 'ignored' }] },
        { kind: 'assistant', seq: 13, time: 3, turn: 1, step: 1, blocks: [] },
        {
          kind: 'tool-result',
          seq: 4,
          time: 4,
          callId: 'c1',
          call: { name: 'grep', argsRaw: '{}' },
          callTime: 3,
          content: [{ type: 'text', text: 'error.ts:10' }, { type: 'image', mediaType: 'image/png' }],
          isError: false,
          callView: null,
          resultView: null,
          subCalls: [],
        },
        {
          kind: 'tool-result',
          seq: 14,
          time: 4,
          callId: 'c-empty',
          call: null,
          callTime: 3,
          content: [{ type: 'text', text: '   ' }],
          isError: false,
          callView: null,
          resultView: null,
          subCalls: [],
        },
        { kind: 'turn-error', seq: 5, time: 5, turn: 1, step: 1, message: 'Timed out' },
        { kind: 'compaction', seq: 6, time: 6 },
      ],
    } as never

    const md = formatSessionMarkdown(snapshot, 'Incident / Analysis')
    expect(md).toContain('# Incident / Analysis')
    expect(md).toContain('## User\n\nAnalyze logs')
    expect(md).toContain('## User (Steering)\n\nFocus on errors')
    expect(md).toContain('## Assistant\n\nFound 2 issues.')
    expect(md).toContain('### Tool: grep\n\n```\nerror.ts:10')
    expect(md).toContain('"mediaType": "image/png"')
    expect(md).toContain('> Error: Timed out')
    expect(formatSessionMarkdown(snapshot)).toContain(`# ${SID}`)
    expect(sessionMarkdownFilename(SID, 'Incident / Analysis')).toBe('Incident Analysis.md')
    expect(sessionMarkdownFilename(SID)).toBe(`dsh-session-${SID}.md`)
  })

  it('addresses multi-computer dshRuntime URLs and saves ZIP URLs to My Documents', async () => {
    const fetcher = vi.fn(async (_url: string | URL) => new Response(null, { status: 200 }))
    const opened: SaveToDocumentsSource[] = []
    const runtimeId = '11111111-2222-3333-4444-555555555555' as never
    const controller = new SessionLogDownloadController(
      fetcher,
      vi.fn(),
      value => value,
      () => ({ kind: 'personal', runtimeId }),
    )
    const key = clientSessionKey({ kind: 'personal', runtimeId }, SID)
    await controller.saveZipToDocuments(key, (source) => { opened.push(source) })

    const target = new URL(String(fetcher.mock.calls[0]?.[0]))
    expect(target.searchParams.get('dshTarget')).toBe('personal')
    expect(target.searchParams.get('dshRuntime')).toBe(runtimeId)
    expect(opened).toEqual([{
      kind: 'url',
      url: target.toString(),
      fileName: `dsh-session-${SID}.zip`,
      mediaType: 'application/zip',
    }])

    // Preflight HTTP 501 publishes error dialog state without invoking openSave.
    const failing = new SessionLogDownloadController(async () => new Response('SQLite unsupported', { status: 501 }))
    await failing.saveZipToDocuments(SID, (source) => { opened.push(source) })
    expect(failing.store.getSnapshot().bySession[SID]?.status).toBe('error')
    expect(opened).toHaveLength(1)
  })

  it('exposes Markdown/ZIP options in HeaderAction menu and Markdown fallback inside error Dialog', async () => {
    const controller = new SessionLogDownloadController(async () => new Response('zip', { status: 200 }), vi.fn())
    const useSessionLogDownload = <T,>(selector: (state: ReturnType<typeof controller.store.getSnapshot>) => T): T =>
      useSyncExternalStore(listener => controller.store.subscribe(listener), () => selector(controller.store.getSnapshot()))
    const request = vi.fn(async () => {})
    const dismiss = vi.fn((id: SessionId) => { controller.dismiss(id) })
    const downloadMarkdown = vi.fn()
    const saveMarkdownToDocuments = vi.fn()
    const saveZipToDocuments = vi.fn(async () => {})

    const props: SessionLogDownloadDialogProps = {
      sessionId: SID,
      useSessionLogDownload,
      useCanSaveToDocuments: <S,>(s: (v: boolean) => S) => s(true),
      request,
      dismiss,
      downloadMarkdown,
      saveMarkdownToDocuments,
      saveZipToDocuments,
      t: (key: keyof typeof en) => en[key],
    } as never

    const view = render(<SessionLogDownloadHeaderAction {...props} />)
    fireEvent.click(view.getByRole('button', { name: en['menu.trigger'] }))
    fireEvent.click(view.getByRole('menuitem', { name: en['menu.downloadMarkdown'] }))
    expect(downloadMarkdown).toHaveBeenCalledWith(SID)

    fireEvent.click(view.getByRole('button', { name: en['menu.trigger'] }))
    fireEvent.click(view.getByRole('menuitem', { name: en['menu.saveMarkdown'] }))
    expect(saveMarkdownToDocuments).toHaveBeenCalledWith(SID)

    fireEvent.click(view.getByRole('button', { name: en['menu.trigger'] }))
    fireEvent.click(view.getByRole('menuitem', { name: en['menu.saveZip'] }))
    expect(saveZipToDocuments).toHaveBeenCalledWith(SID)

    // Dialog error state surfaces Markdown export fallback buttons.
    view.unmount()
    const dialogView = render(<SessionLogDownloadDialog {...props} />)
    act(() => {
      controller.store.set({ bySession: { [SID]: { open: true, status: 'error', error: 'HTTP 501' } } })
    })
    fireEvent.click(await dialogView.findByRole('button', { name: en['dialog.exportMarkdown'] }))
    await waitFor(() => { expect(downloadMarkdown).toHaveBeenCalledTimes(2) })
    expect(dismiss).toHaveBeenCalledWith(SID)

    act(() => {
      controller.store.set({ bySession: { [SID]: { open: true, status: 'error', error: 'HTTP 501' } } })
    })
    fireEvent.click(await dialogView.findByRole('button', { name: en['dialog.saveMarkdown'] }))
    expect(saveMarkdownToDocuments).toHaveBeenCalledTimes(2)
    expect(dismiss).toHaveBeenCalledTimes(2)
  })

  it('triggers Session log export and closes the menu from WorkspaceMenuItem', () => {
    const request = vi.fn(async () => {})
    const setMenuOpen = vi.fn()
    const view = render(
      <SessionLogExportWorkspaceMenuItem
        sessionId={SID}
        useMenuOpenState={() => [true, setMenuOpen] as const}
        request={request}
        t={makeTranslate(en)}
      />,
    )
    fireEvent.click(view.getByRole('menuitem', { name: en['button.mobile'] }))
    expect(setMenuOpen).toHaveBeenCalledWith(false)
    expect(request).toHaveBeenCalledWith(SID)
  })
})
