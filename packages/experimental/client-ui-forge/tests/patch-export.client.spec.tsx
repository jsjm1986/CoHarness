// @vitest-environment jsdom
/** Pure unified-patch serialization and ChangesTab export/save toolbar actions. */
import { useSyncExternalStore } from 'react'
import { cleanup, fireEvent, render, within } from '@testing-library/react'
import { createSnapshotStore, type SaveToDocumentsSource } from '@deepseek-ai/dsh-client-runtime/client'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { PaneId, SidebarRightTabActions, SidebarRightTabInfo, TabId } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import './fonts-dom.client.ts'
import type { ForgeDiffFile, ForgeLocalDiff } from '../src/types.ts'
import { CHANGES_KIND, changesAddress } from '../src/client/changes-address.ts'
import { formatForgeDiffPatch } from '../src/client/patch-export.ts'
import { createChangesStore } from '../src/client/changes-store.ts'
import { ChangesTab, type ChangesTabProps } from '../src/client/ChangesTab.tsx'
import { ReviewQueue } from '../src/client/review-queue.ts'
import { ViewedFiles } from '../src/client/viewed-files.ts'
import { en } from '../src/client/locales.ts'
import type { PanelSnapshot } from '../src/client/source.ts'
import { ready } from './client-fixtures.client.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function makeFile(path: string, overrides: Partial<ForgeDiffFile> = {}): ForgeDiffFile {
  return {
    path,
    previousPath: null,
    status: 'modified',
    binary: false,
    oversized: false,
    untracked: false,
    submodule: false,
    layer: 'implementation',
    digest: 'digest',
    additions: 0,
    deletions: 0,
    hunks: [],
    ...overrides,
  }
}

describe('forge remote patch export', () => {
  it('formats added, deleted, renamed, and modified files into a unified patch and skips empty hunks', () => {
    const empty = formatForgeDiffPatch([makeFile('assets/logo.png', { binary: true })])
    expect(empty).toBe('')

    const patch = formatForgeDiffPatch([
      makeFile('src/new.ts', {
        status: 'added',
        hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: ['+export const x = 1'] }],
      }),
      makeFile('docs/old.txt', {
        status: 'deleted',
        hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 0, lines: ['-bye'] }],
      }),
      makeFile('lib/b.ts', {
        status: 'renamed',
        previousPath: 'lib/a.ts',
        hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-old', '+new'] }],
      }),
    ])
    expect(patch).toContain('--- /dev/null\n+++ b/src/new.ts')
    expect(patch).toContain('--- a/docs/old.txt\n+++ /dev/null')
    expect(patch).toContain('diff --git a/lib/a.ts b/lib/b.ts\n--- a/lib/a.ts\n+++ b/lib/b.ts')
    expect(patch.endsWith('\n')).toBe(true)
  })

  it('triggers patch download and Save to My Documents from ChangesTab toolbar', async () => {
    const SESSION = SessionId('s1')
    const contentId = changesAddress({ sessionId: SESSION, source: { kind: 'local' } })
    const diff: ForgeLocalDiff = {
      base: 'origin/main',
      omitted: 0,
      files: [
        makeFile('src/app.ts', {
          additions: 1,
          deletions: 1,
          hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }],
        }),
      ],
    }
    const panel = createSnapshotStore<PanelSnapshot>({
      state: ready({ local: { base: 'origin/main', files: [{ path: 'src/app.ts', additions: 1, deletions: 1, binary: false }] } }),
      disconnected: false,
    })
    const navigation = createSnapshotStore<SidebarRightTabInfo['tab']['navigation']>({
      address: contentId, params: undefined, revision: 1,
    })
    const activePanel = bindSnapshotSelector<PanelSnapshot | undefined>(panel)
    function usePanel(key: string): PanelSnapshot | undefined
    function usePanel<S>(key: string, select: (value: PanelSnapshot | undefined) => S, equal?: (left: S, right: S) => boolean): S
    function usePanel<S>(_key: string, select?: (value: PanelSnapshot | undefined) => S,
      equal?: (left: S, right: S) => boolean): S | PanelSnapshot | undefined {
      return select === undefined ? activePanel(value => value) : activePanel(select, equal)
    }
    const store = createChangesStore().create()
    const useStore = <S,>(select: (state: ReturnType<typeof store.getSnapshot>) => S): S =>
      select(useSyncExternalStore(listener => store.subscribe(listener), () => store.getSnapshot()))
    const canSave = createSnapshotStore(true)
    const saved: SaveToDocumentsSource[] = []
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:forge-patch')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const tabActions: SidebarRightTabActions = {
      bindCommands: vi.fn(() => vi.fn()),
      openResource: vi.fn(),
      openTab: vi.fn(),
      close: vi.fn(),
      setPanelMode: vi.fn(),
    }
    const aborter = new AbortController()
    const props: ChangesTabProps = {
      useTabInfo: () => ({
        sidebar: { expanded: true, fullscreen: false },
        panel: { id: 'pane-1' as PaneId },
        tab: {
          id: 'tab-1' as TabId,
          kind: CHANGES_KIND,
          contentId,
          title: 'Changes',
          visible: true,
          navigation: navigation.getSnapshot(),
          signal: aborter.signal,
          actions: tabActions,
        },
      }),
      sessionId: SESSION,
      useStore,
      actions: store.actions,
      usePanel,
      useCanSaveToDocuments: bindSnapshotSelector(canSave),
      saveToDocuments: (source: SaveToDocumentsSource) => { saved.push(source) },
      localWrite: vi.fn(),
      reconnect: vi.fn(),
      localDiff: vi.fn(async () => ({ ok: true as const, value: diff })),
      diffBases: vi.fn(async () => ({
        ok: true as const,
        value: { automatic: { name: 'origin/main', worktree: false }, remote: [], local: [] },
      })),
      localText: vi.fn(async () => ({ ok: true as const, value: 'b\n' })),
      changeRequestDiff: vi.fn(async () => ({
        ok: true as const,
        value: { headSha: 'a'.repeat(40), files: [], localAhead: 0, fileUrls: {} },
      })),
      changeRequestText: vi.fn(async () => ({ ok: true as const, value: 'b\n' })),
      localCommits: vi.fn(async () => ({ ok: true as const, value: { headSha: 'a'.repeat(40), truncated: false, commits: [] } })),
      changeRequestCommits: vi.fn(async () => ({ ok: true as const, value: { headSha: 'a'.repeat(40), truncated: false, commits: [] } })),
      changeRequestViewed: vi.fn(async () => ({ ok: true as const, value: null })),
      setFileViewed: vi.fn(async () => ({ ok: true as const, value: undefined })),
      openLink: vi.fn(),
      copyPath: vi.fn(),
      reviewQueue: vi.fn(() => new ReviewQueue('test-review')),
      submitReview: vi.fn(async () => ({ ok: true as const, value: { ok: true as const, url: 'https://example.invalid/pr/1' } })),
      addReviewToInput: vi.fn(() => true),
      addThreadToInput: vi.fn(() => true),
      changeRequestReview: vi.fn(async () => ({
        ok: false as const,
        error: new RemoteError('forgePanel/review-unsupported', 'no review reads', {}),
      })),
      changeRequestReviewWrite: vi.fn(async () => ({ ok: true as const, value: { ok: true as const } })),
      createChangeRequest: vi.fn(),
      report: vi.fn(),
      viewedFiles: new ViewedFiles(SESSION),
      t: makeTranslate(en),
    }

    const view = render(<ChangesTab {...props} />)
    const downloadBtn = await within(view.container).findByRole('button', { name: en['diff.exportPatch'] })
    fireEvent.click(downloadBtn)
    expect(createObjectURL).toHaveBeenCalledOnce()
    expect(click).toHaveBeenCalledOnce()

    const saveBtn = within(view.container).getByRole('button', { name: en['diff.savePatch'] })
    fireEvent.click(saveBtn)
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({ kind: 'text', mediaType: 'text/x-diff; charset=utf-8' })
  })
})
