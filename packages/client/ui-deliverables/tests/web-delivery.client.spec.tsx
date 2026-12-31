// @vitest-environment jsdom
import type { ComponentProps } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSnapshotStore, type SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { DownloadToast, type DownloadFeedback } from '../src/client/DownloadToast.tsx'
import { Deliverables } from '../src/client/Deliverables.tsx'
import { PresentedFileCard } from '../src/client/PresentedFileCard.tsx'
import { ProducedFiles } from '../src/client/ProducedFiles.tsx'
import { ReviewTab } from '../src/client/ReviewTab.tsx'
import { createReviewStore } from '../src/client/review-store.ts'
import { changesReviewAddress, changesSummaryUrl, changesDiffUrl } from '../src/changes.ts'
import { en } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t = makeTranslate(en)

it('announces the download handoff as a status and a subsequent denial as an alert', () => {
  const notice = createSnapshotStore<DownloadFeedback | null>(null)
  const props: Partial<ComponentProps<typeof DownloadToast>> = { useDownload: bindSnapshotSelector(notice), dismiss: vi.fn(), t }
  render(<DownloadToast {...props as ComponentProps<typeof DownloadToast>} />)
  expect(screen.queryByRole('status')).toBeNull()
  act(() => { notice.set({ id: 1, message: 'download.started' }) })
  expect(screen.getByRole('status').textContent).toContain(en['download.started'])
  act(() => { notice.set({ id: 2, message: 'download.denied' }) })
  expect(screen.queryByRole('status')).toBeNull()
  expect(screen.getByRole('alert').textContent).toContain(en['download.denied'])
  act(() => { notice.set(null) })
  expect(screen.queryByRole('alert')).toBeNull()
})

describe('PresentedFileCard remote Web menu', () => {
  it('enables the dropdown on remote hosts with Download, Save to My Documents, and Copy path', () => {
    const onDownload = vi.fn()
    const onSaveToDocuments = vi.fn()
    const onCopyPath = vi.fn()
    const onLoadApps = vi.fn()
    render(
      <PresentedFileCard
        file={{ path: 'reports/q4.pdf', seq: 1, index: 0 }}
        cwd="/workspace"
        phase={undefined}
        apps={undefined}
        host={{ name: '', available: false, fileManager: null }}
        onPreview={vi.fn()}
        onLoadApps={onLoadApps}
        onAction={vi.fn()}
        onDownload={onDownload}
        onSaveToDocuments={onSaveToDocuments}
        onCopyPath={onCopyPath}
        t={t}
      />,
    )

    const toggle = screen.getByRole('button', { name: t('presented.more', { name: 'reports/q4.pdf' }) })
    expect((toggle as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(toggle)
    expect(onLoadApps).not.toHaveBeenCalled()

    fireEvent.click(screen.getByText(en['presented.download']))
    expect(onDownload).toHaveBeenCalledTimes(1)

    fireEvent.click(toggle)
    fireEvent.click(screen.getByText(en['presented.saveToDocuments']))
    expect(onSaveToDocuments).toHaveBeenCalledTimes(1)

    fireEvent.click(toggle)
    fireEvent.click(screen.getByText(en['presented.copyPath']))
    expect(onCopyPath).toHaveBeenCalledTimes(1)
  })

  it('forwards Download, Save to My Documents, and Copy path from Deliverables to PresentedFileCard', () => {
    const sessionId = 's-deliv' as SessionId
    const downloadPresented = vi.fn()
    const sharePresented = vi.fn()
    const savePresentedToDocuments = vi.fn()
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const openStore = createSnapshotStore({})
    const hostStore = createSnapshotStore({ name: '', available: false, fileManager: null })
    const appsStore = createSnapshotStore({})
    const summaryStore = createSnapshotStore({})
    const diffStore = createSnapshotStore({})
    render(
      <Deliverables
        sessionId={sessionId}
        matched={{ changes: null, presented: [{ seq: 2, index: 0, path: 'out/report.md' }] }}
        openFile={vi.fn()}
        openChangesReview={vi.fn()}
        useShowCodeDiff={((sel: (v: boolean) => unknown) => sel(false)) as never}
        useSessions={((sel: (s: unknown) => unknown) => sel({ byId: { [sessionId]: { cwd: '/w' } } })) as never}
        usePresentedOpen={((sel: (s: unknown) => unknown) => sel(openStore.getSnapshot())) as never}
        usePresentedHost={((sel: (s: unknown) => unknown) => sel(hostStore.getSnapshot())) as never}
        usePresentedApps={((sel: (s: unknown) => unknown) => sel(appsStore.getSnapshot())) as never}
        useChangesSummary={((sel: (s: unknown) => unknown) => sel(summaryStore.getSnapshot())) as never}
        useChangesDiff={((sel: (s: unknown) => unknown) => sel(diffStore.getSnapshot())) as never}
        loadChangesSummary={vi.fn(async () => {})}
        loadChangesDiff={vi.fn(async () => {})}
        reloadPresentedHost={vi.fn(async () => {})}
        loadPresentedApps={vi.fn()}
        openPresented={vi.fn(async () => {})}
        openChanged={vi.fn(async () => {})}
        downloadPresented={downloadPresented}
        sharePresented={sharePresented}
        savePresentedToDocuments={savePresentedToDocuments}
        t={t}
      />,
    )
    const toggle = screen.getByRole('button', { name: t('presented.more', { name: 'out/report.md' }) })
    fireEvent.click(toggle)
    fireEvent.click(screen.getByText(en['presented.download']))
    expect(downloadPresented).toHaveBeenCalledWith('out/report.md')
    fireEvent.click(toggle)
    fireEvent.click(screen.getByText(en['presented.share']))
    expect(sharePresented).toHaveBeenCalledExactlyOnceWith('out/report.md')
    fireEvent.click(toggle)
    fireEvent.click(screen.getByText(en['presented.saveToDocuments']))
    expect(savePresentedToDocuments).toHaveBeenCalledWith('out/report.md')
    fireEvent.click(toggle)
    fireEvent.click(screen.getByText(en['presented.copyPath']))
    expect(writeText).toHaveBeenCalledWith('out/report.md')
  })
})

describe('ProducedFiles remote Web file-tree action', () => {
  it('offers View in file tree instead of Show in folder when host is remote or managed', () => {
    const openWorkspaceFiles = vi.fn()
    const openFile = vi.fn()
    const hostDesc = createSnapshotStore({ canOpenPath: true, executionAuthorityRequired: true })
    const showDiff = createSnapshotStore(false)
    render(
      <ProducedFiles
        isLoopback={true}
        openWorkspaceFiles={openWorkspaceFiles}
        openFile={openFile}
        useHostDescription={((sel: (s: unknown) => unknown) => sel(hostDesc.getSnapshot())) as never}
        useShowCodeDiff={((sel: (s: unknown) => unknown) => sel(showDiff.getSnapshot())) as never}
        turn={{
          turn: 1,
          data: new Map([['deliverables', { produced: [{ seq: 1, path: 'a.ts' }, { seq: 2, path: 'b.ts' }] }]]),
        } as never}
        seq={3}
        t={t}
      />,
    )
    fireEvent.click(screen.getByText(en['produced.viewInFiles']))
    expect(openWorkspaceFiles).toHaveBeenCalledTimes(1)
    expect(openFile).not.toHaveBeenCalled()
  })
})

describe('ReviewTab remote Web export controls', () => {
  it('downloads current file, opens Save to My Documents, and exports unified .diff', () => {
    const sessionId = 's1' as SessionId
    const address = changesReviewAddress({ sessionId, seq: 3, turn: 1 })
    const summaryStore = createSnapshotStore({
      [changesSummaryUrl(sessionId, 3)]: {
        turn: 1,
        files: [{ path: 'src/app.ts', display: 'src/app.ts', added: 1, deleted: 1, status: 'modified' as const }],
      },
    })
    const diffStore = createSnapshotStore({
      [changesDiffUrl(sessionId, 3, 0)]: {
        kind: 'text' as const,
        path: 'src/app.ts',
        display: 'src/app.ts',
        status: 'modified' as const,
        hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-old', '+new'] }],
      },
    })
    const openStore = createSnapshotStore({})
    const hostStore = createSnapshotStore({ name: '', available: false, fileManager: null })
    const appsStore = createSnapshotStore({})
    const reviewStore = createReviewStore().create('s1')
    const downloadChanged = vi.fn()
    const saveChangedToDocuments = vi.fn()
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:diff-1')
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    render(
      <ReviewTab
        sessionId={sessionId}
        useSession={(() => ({})) as never}
        useProjection={() => undefined}
        useInput={(() => ({})) as never}
        inputActions={{} as never}
        useWorkspaces={(() => ({})) as never}
        useRemoteAccess={() => true}
        usePanelInfo={(() => ({})) as never}
        useTabInfo={(() => ({
          sidebar: { expanded: true, fullscreen: false },
          panel: { id: 'p1' },
          tab: {
            id: 't1', kind: 'changes-review', contentId: address, title: 'Review', visible: true,
            navigation: { address, revision: 1 },
            signal: new AbortController().signal,
            actions: { openResource: vi.fn() },
          },
        })) as never}
        useSessions={((sel: (s: unknown) => unknown) => sel({ byId: { [sessionId]: { cwd: '/w' } } })) as never}
        useStore={((sel: (s: unknown) => unknown) => sel(reviewStore.getSnapshot())) as never}
        actions={reviewStore.actions}
        useChangesSummary={((sel: (s: unknown) => unknown) => sel(summaryStore.getSnapshot())) as never}
        useChangesDiff={((sel: (s: unknown) => unknown) => sel(diffStore.getSnapshot())) as never}
        usePresentedOpen={((sel: (s: unknown) => unknown) => sel(openStore.getSnapshot())) as never}
        usePresentedHost={((sel: (s: unknown) => unknown) => sel(hostStore.getSnapshot())) as never}
        usePresentedApps={((sel: (s: unknown) => unknown) => sel(appsStore.getSnapshot())) as never}
        loadChangesSummary={vi.fn(async () => {})}
        loadChangesDiff={vi.fn(async () => {})}
        reloadPresentedHost={vi.fn(async () => {})}
        loadPresentedApps={vi.fn()}
        openChanged={vi.fn(async () => {})}
        downloadChanged={downloadChanged}
        saveChangedToDocuments={saveChangedToDocuments}
        t={t}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: en['review.downloadFile'] }))
    expect(downloadChanged).toHaveBeenCalledWith('src/app.ts')

    fireEvent.click(screen.getByRole('button', { name: en['review.saveToDocuments'] }))
    expect(saveChangedToDocuments).toHaveBeenCalledWith('src/app.ts')

    fireEvent.click(screen.getByRole('button', { name: en['review.downloadDiff'] }))
    expect(createUrl).toHaveBeenCalledTimes(1)
    expect(click).toHaveBeenCalledTimes(1)
  })
})
