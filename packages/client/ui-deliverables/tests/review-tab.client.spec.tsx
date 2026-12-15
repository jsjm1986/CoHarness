// @vitest-environment jsdom
/** The review tab type: its addresses, its store, the row pairing of the split view, and the states its body draws. */
import { useSyncExternalStore } from 'react'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionListState } from '@deepseek-ai/dsh-client-runtime/client'
import type { PaneId, TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { SidebarRightNavigationParams, SidebarRightTabActions, SidebarRightTabNavigation } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { workspaceResourceAddress } from '@deepseek-ai/dsh-client-runtime/client'
import type { WorkspaceDiffHunk } from '@deepseek-ai/dsh-workspace-changes/types'
import {
  changesDiffUrl, changesReviewAddress, changesSummaryUrl, parseChangesReviewAddress, type ChangesDiff, type ChangesSummary,
} from '../src/changes.ts'
import { ChangesDiffStore } from '../src/client/changes-diff.ts'
import { ChangesSummaryStore } from '../src/client/changes-summary.ts'
import { PresentedOpenController } from '../src/client/present-open.ts'
import {
  ReviewTab, type ReviewInjected, type ReviewTabProps,
} from '../src/client/ReviewTab.tsx'
import {
  hunkRows, MAX_RENDERED_LINES, renderedHunks, splitRows,
} from '../src/client/FileDiff.tsx'
import { changesReviewDefinition } from '../src/client/review-definition.ts'
import { createReviewStore } from '../src/client/review-store.ts'
import { en, zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const SESSION = SessionId('viewed')
const TAB = 'tab-1' as TabId
const COORDINATES = { sessionId: SESSION, seq: 5, turn: 2 }
const ADDRESS = changesReviewAddress(COORDINATES)
const SUMMARY_URL = changesSummaryUrl(SESSION, 5)

const summary: ChangesSummary = {
  turn: 2, total: 4, added: 4, deleted: 2,
  files: [
    { path: 'src/app/main.ts', display: 'src/app/main.ts', added: 3, deleted: 1 },
    { path: 'out/big.bin', display: 'out/big.bin', added: 0, deleted: 0, oversized: true },
    { path: 'notes.txt', display: 'notes.txt', added: 1, deleted: 1 },
    { path: 'logo.png', display: 'logo.png', added: 0, deleted: 0, binary: true },
  ],
}

const text: ChangesDiff = {
  kind: 'text', path: 'src/app/main.ts', display: 'src/app/main.ts', before: true, after: true, coarse: false,
  hunks: [
    { oldStart: 1, oldLines: 3, newStart: 1, newLines: 4, lines: [' a', '-b', '+B', '+c', ' d'] },
    { oldStart: 10, oldLines: 1, newStart: 11, newLines: 1, lines: ['-x', '+y'] },
    { oldStart: 20, oldLines: 1, newStart: 22, newLines: 0, lines: ['-z'] },
  ],
}

/** Test-local selector hook over a framework-neutral store instance. */
function hookOf<T>(inst: { subscribe: (fn: () => void) => () => void; getSnapshot: () => T }) {
  return function useSelector<S>(sel: (s: T) => S): S {
    return sel(useSyncExternalStore(inst.subscribe, inst.getSnapshot))
  }
}

describe('review addresses', () => {
  it('round-trips coordinates and titles the tab by the turn', () => {
    expect(ADDRESS).toBe('dsh-resource://changes-review/session/viewed/5/2')
    expect(parseChangesReviewAddress(ADDRESS)).toEqual(COORDINATES)
    const definition = changesReviewDefinition(makeTranslate(zh))
    expect(definition).toMatchObject({ kind: 'changes-review', priority: 'builtin', patterns: ['dsh-resource://changes-review/**'] })
    expect(definition.canOpen?.(ADDRESS)).toBe(true)
    expect(definition.title(ADDRESS)).toBe('第 2 轮改动')
    expect(definition.resourceSession?.(ADDRESS)).toBe(SESSION)
    expect(definition.resourceSession?.('invalid')).toBeUndefined()
    for (const bad of [
      'dsh-resource://file/session/viewed/a.ts', 'dsh-resource://changes-review/session/viewed/5',
      'dsh-resource://changes-review/session//5/2', 'dsh-resource://changes-review/session/viewed/x/2',
      'dsh-resource://changes-review/session/viewed/5/0', 'dsh-resource://changes-review/session/%E0%A4%A/5/2',
    ]) {
      expect(parseChangesReviewAddress(bad)).toBeUndefined()
      expect(definition.canOpen?.(bad)).toBe(false)
      expect(definition.title(bad)).toBe(bad)
    }
  })
})

describe('review store', () => {
  it('seeds a tab on its first navigation, applies later ones, toggles views, and forgets', () => {
    const store = createReviewStore().create()
    store.actions.navigated(TAB, 1, 2)
    expect(store.getSnapshot().byTab[TAB]).toEqual({ index: 2, split: false, wrap: false, navigated: 1 })
    store.actions.toggledSplit(TAB)
    store.actions.toggledWrap(TAB)
    store.actions.selected(TAB, 0)
    store.actions.navigated(TAB, 2, 1)
    expect(store.getSnapshot().byTab[TAB]).toEqual({ index: 1, split: true, wrap: true, navigated: 2 })
    store.actions.forget(TAB)
    expect(store.getSnapshot().byTab[TAB]).toBeUndefined()
    expect(() => { store.actions.selected(TAB, 0) }).toThrow('no review state')
  })
})

describe('hunk rows', () => {
  it('numbers unified rows on the side they belong to and pairs deletions with additions for the split view', () => {
    expect(hunkRows(text.hunks[0]!)).toEqual([
      { kind: 'context', old: 1, new: 1, text: 'a' },
      { kind: 'del', old: 2, new: undefined, text: 'b' },
      { kind: 'add', old: undefined, new: 2, text: 'B' },
      { kind: 'add', old: undefined, new: 3, text: 'c' },
      { kind: 'context', old: 3, new: 4, text: 'd' },
    ])
    expect(splitRows(text.hunks[0]!)).toEqual([
      { left: { no: 1, text: 'a', kind: 'context' }, right: { no: 1, text: 'a', kind: 'context' } },
      { left: { no: 2, text: 'b', kind: 'del' }, right: { no: 2, text: 'B', kind: 'add' } },
      { right: { no: 3, text: 'c', kind: 'add' } },
      { left: { no: 3, text: 'd', kind: 'context' }, right: { no: 4, text: 'd', kind: 'context' } },
    ])
    // A trailing run of deletions with no additions ends the hunk on the left alone.
    expect(splitRows({ oldStart: 1, oldLines: 2, newStart: 1, newLines: 0, lines: ['-p', '-q'] })).toEqual([
      { left: { no: 1, text: 'p', kind: 'del' } }, { left: { no: 2, text: 'q', kind: 'del' } },
    ])
  })

  it('cuts the drawn hunks at the rendered-line cap', () => {
    const long = (count: number): string[] => Array.from({ length: count }, (_, at) => `+line ${at}`)
    const whole: WorkspaceDiffHunk = {
      oldStart: 1, oldLines: 0, newStart: 1, newLines: MAX_RENDERED_LINES + 2, lines: long(MAX_RENDERED_LINES + 2),
    }
    const cut = renderedHunks([whole])
    expect(cut.truncated).toBe(true)
    expect(cut.hunks[0]!.lines).toHaveLength(MAX_RENDERED_LINES)
    const small: WorkspaceDiffHunk = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }
    expect(renderedHunks([small, small])).toEqual({ hunks: [small, small], truncated: false })
    const two = renderedHunks([{ ...whole, lines: long(MAX_RENDERED_LINES) }, small])
    expect(two.hunks).toHaveLength(1)
    expect(two.truncated).toBe(true)
  })
})

describe('ReviewTab', () => {
  function mount(options: {
    summaries?: ChangesSummaryStore
    loadSummary?: ReviewInjected['loadChangesSummary']
    diffs?: ChangesDiffStore
    controller?: PresentedOpenController
    locale?: typeof en
    params?: unknown
    revision?: number
    address?: string
    cwd?: string | undefined
  } = {}) {
    const summaries = options.summaries ?? new ChangesSummaryStore((url, signal) => fetch(url, { signal }))
    const diffs = options.diffs ?? new ChangesDiffStore((url, signal) => fetch(url, { signal }))
    const controller = options.controller ?? new PresentedOpenController(() => ({ name: '', available: false, fileManager: null }), async () => {}, async () => [])
    const store = createReviewStore().create()
    const aborter = new AbortController()
    const openResourceMock = vi.fn<SidebarRightTabActions['openResource']>()
    const tabActions: SidebarRightTabActions = {
      bindCommands: vi.fn(() => () => {}),
      openResource: openResourceMock,
      openTab: vi.fn<SidebarRightTabActions['openTab']>(),
      setPanelMode: vi.fn<SidebarRightTabActions['setPanelMode']>(),
      close: vi.fn<SidebarRightTabActions['close']>(),
    }
    const injected = {
      loadChangesSummary: vi.fn<ReviewInjected['loadChangesSummary']>(options.loadSummary ?? (() => Promise.resolve())),
      loadChangesDiff: vi.fn<ReviewInjected['loadChangesDiff']>(() => Promise.resolve()),
      reloadPresentedHost: vi.fn<ReviewInjected['reloadPresentedHost']>(() => Promise.resolve()),
      loadPresentedApps: vi.fn<ReviewInjected['loadPresentedApps']>(),
      openChanged: vi.fn<ReviewInjected['openChanged']>(() => Promise.resolve()),
    }
    const sessions = { byId: { [SESSION]: { cwd: options.cwd ?? '/work/app' } } } as unknown as SessionListState
    const navigation: SidebarRightTabNavigation = {
      address: options.address ?? ADDRESS,
      params: options.params as SidebarRightNavigationParams,
      revision: options.revision ?? 1,
    }
    const runtime: ReviewTabProps = {
      useTabInfo: () => ({
        sidebar: { expanded: true, fullscreen: false }, panel: { id: 'pane-1' as PaneId },
        tab: { id: TAB, kind: 'changes-review', contentId: options.address ?? ADDRESS, title: 'Review', visible: true, navigation, signal: aborter.signal, actions: tabActions },
      }),
      sessionId: SESSION,
      useSession: () => { throw new Error('unused') },
      useSessions: <T,>(select: (state: SessionListState) => T): T => select(sessions),
      useWorkspaces: () => { throw new Error('unused') },
      usePanelInfo: () => { throw new Error('unused') },
      useRemoteAccess: () => true,
      useProjection: () => undefined,
      useInput: () => { throw new Error('unused') },
      inputActions: {
        setDraft: () => {}, addImages: () => true, removeImage: () => {},
        pruneImages: () => {}, addDocuments: () => true, removeDocument: () => {},
        pruneDocuments: () => {}, captureInsertion: () => ({ start: 0, end: 0, draftRev: 0 }),
        insertText: () => false, submit: () => {},
      },
      useStore: hookOf(store),
      actions: store.actions,
      useChangesSummary: hookOf(summaries.state),
      useChangesDiff: hookOf(diffs.state),
      usePresentedOpen: hookOf(controller.state),
      usePresentedHost: hookOf(controller.host),
      usePresentedApps: hookOf(controller.apps),
      t: makeTranslate(options.locale ?? en),
      ...injected,
    }
    const view = render(<ReviewTab {...runtime} />)
    return {
      view, injected, tabActions, openResourceMock, store, aborter, summaries, diffs, controller,
      rerender: () => { view.rerender(<ReviewTab {...runtime} />) },
    }
  }

  it.each(['transport', 'host'])('retries a failed summary on demand and restores the navigated file (%s)', async (failure) => {
    const read = vi.fn(async () => Response.json(summary))
    if (failure === 'transport') read.mockRejectedValueOnce(new Error('temporarily unavailable'))
    else read.mockResolvedValueOnce(new Response(null, { status: 500 }))
    const summaries = new ChangesSummaryStore(read)
    const { view, rerender, injected } = mount({ summaries, loadSummary: summaries.load.bind(summaries), params: { index: 2 } })
    const retry = await view.findByRole('button', { name: en['presented.retry'] })
    expect(view.getByRole('alert').textContent).toContain(en['diff.error'])
    expect(view.queryByText(en['diff.missing'])).toBeNull()
    rerender()
    expect(read).toHaveBeenCalledTimes(1)
    fireEvent.click(retry)
    const selector = await view.findByRole('button', { name: en['review.selectFile'] })
    expect(selector.getAttribute('data-review-file')).toBe('notes.txt')
    expect(injected.loadChangesSummary).toHaveBeenLastCalledWith(SESSION, 5)
    expect(injected.loadChangesDiff).toHaveBeenCalledWith(SESSION, 5, 2)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('retries a missing summary in a restored review tab only on request', async () => {
    const read = vi.fn(async () => Response.json(summary))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
    const summaries = new ChangesSummaryStore(read)
    const { view, rerender } = mount({ summaries, loadSummary: summaries.load.bind(summaries), params: { index: 2 } })
    expect(await view.findByText(en['diff.missing'])).toBeTruthy()
    rerender()
    expect(read).toHaveBeenCalledTimes(1)
    fireEvent.click(view.getByRole('button', { name: en['presented.retry'] }))
    const selector = await view.findByRole('button', { name: en['review.selectFile'] })
    expect(selector.getAttribute('data-review-file')).toBe('notes.txt')
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('reads the summary, opens on the navigated file, and switches files through the selector', () => {
    const summaries = new ChangesSummaryStore((url, signal) => fetch(url, { signal }))
    const diffs = new ChangesDiffStore((url, signal) => fetch(url, { signal }))
    const { view, injected, store } = mount({ summaries, diffs, params: { index: 2 } })
    expect(injected.loadChangesSummary).toHaveBeenCalledWith('viewed', 5)
    expect(injected.reloadPresentedHost).toHaveBeenCalledTimes(1)
    expect(view.container.querySelector('[data-changes-review]')?.getAttribute('data-review-state')).toBe('loading')
    expect(view.getByText('Review · turn 2')).toBeTruthy()
    act(() => { summaries.state.set({ [SUMMARY_URL]: summary }) })
    expect(store.getSnapshot().byTab[TAB]).toMatchObject({ index: 2, navigated: 1 })
    const selector = view.getByRole('button', { name: en['review.selectFile'] })
    expect(selector.getAttribute('data-review-file')).toBe('notes.txt')
    expect(injected.loadChangesDiff).toHaveBeenLastCalledWith('viewed', 5, 2)
    expect(view.getAllByText('+1')).toHaveLength(1)
    fireEvent.click(selector)
    expect(selector.getAttribute('aria-expanded')).toBe('true')
    // Escape closes the selector without changing the file.
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(view.getByRole('button', { name: en['review.selectFile'] }).getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(view.getByRole('button', { name: en['review.selectFile'] }))
    const items = view.getAllByRole('menuitem')
    expect(items.map(item => item.textContent)).toEqual([
      'src/app/main.ts+3-1', 'out/big.bin' + en['changes.oversized'], 'notes.txt+1-1', 'logo.png' + en['changes.binary'],
    ])
    fireEvent.click(items[0]!)
    expect(store.getSnapshot().byTab[TAB]?.index).toBe(0)
    expect(view.getByRole('button', { name: en['review.selectFile'] }).getAttribute('data-review-file')).toBe('src/app/main.ts')
    expect(injected.loadChangesDiff).toHaveBeenLastCalledWith('viewed', 5, 0)
    act(() => { diffs.state.set({ [changesDiffUrl(SESSION, 5, 0)]: text }) })
    const lines = [...view.container.querySelectorAll('[data-diff-line]')]
    expect(lines.map(line => line.getAttribute('data-diff-line'))).toEqual(['context', 'del', 'add', 'add', 'context', 'del', 'add', 'del'])
    expect(lines[1]?.textContent).toBe('2-b')
    expect(lines[4]?.textContent).toBe('34 d')
    expect(view.container.querySelector('[data-review-view]')?.getAttribute('data-review-view')).toBe('unified')
  })

  it('draws the split view and wraps lines on request, and keeps both choices in the tab store', () => {
    const summaries = new ChangesSummaryStore((url, signal) => fetch(url, { signal }))
    summaries.state.set({ [SUMMARY_URL]: summary })
    const diffs = new ChangesDiffStore((url, signal) => fetch(url, { signal }))
    diffs.state.set({ [changesDiffUrl(SESSION, 5, 0)]: text })
    const { view, store } = mount({ summaries, diffs })
    expect(store.getSnapshot().byTab[TAB]?.index).toBe(0)
    fireEvent.click(view.getByRole('button', { name: en['review.splitAria'] }))
    expect(store.getSnapshot().byTab[TAB]?.split).toBe(true)
    const body = view.container.querySelector('[data-review-view]')
    expect(body?.getAttribute('data-review-view')).toBe('split')
    expect(body?.hasAttribute('data-review-wrap')).toBe(false)
    // Without wrapping each side is its own column, so a long line scrolls within its side.
    const side = (name: string) => [...view.container.querySelectorAll(`[data-diff-side="${name}"] [data-diff-line]`)]
    expect(side('left').map(line => line.getAttribute('data-diff-line'))).toEqual(['context', 'del', 'add', 'context', 'del', 'del'])
    expect(side('left').map(line => line.textContent)).toEqual(['1a', '2b', '', '3d', '10x', '20z'])
    expect(side('right').map(line => line.textContent)).toEqual(['1a', '2B', '3c', '4d', '11y', ''])
    // The two sides scroll sideways together, whichever side the reader drags.
    const [left, right] = ['left', 'right'].map(name => view.container.querySelector(`[data-diff-side="${name}"]`) as HTMLDivElement)
    fireEvent.scroll(left!, { target: { scrollLeft: 40 } })
    expect(right!.scrollLeft).toBe(40)
    fireEvent.scroll(right!, { target: { scrollLeft: 15 } })
    expect(left!.scrollLeft).toBe(15)
    fireEvent.scroll(right!, { target: { scrollLeft: 15 } })
    expect(left!.scrollLeft).toBe(15)
    expect(view.getByRole('button', { name: en['review.splitAria'] }).getAttribute('aria-pressed')).toBe('true')
    // Wrapped lines vary in height, so both sides share one row per pair.
    fireEvent.click(view.getByRole('button', { name: en['review.wrapAria'] }))
    expect(view.container.querySelector('[data-review-view]')?.hasAttribute('data-review-wrap')).toBe(true)
    expect(view.container.querySelectorAll('[data-diff-side]')).toHaveLength(0)
    const rows = [...view.container.querySelectorAll('[data-diff-line]')]
    expect(rows.map(row => row.getAttribute('data-diff-line'))).toEqual(['context', 'del', 'add', 'context', 'del', 'del'])
    expect(rows[1]?.textContent).toBe('2b2B')
    expect(rows[2]?.textContent).toBe('3c')
    expect(rows[5]?.textContent).toBe('20z')
    expect(store.getSnapshot().byTab[TAB]).toMatchObject({ split: true, wrap: true })
  })

  it('opens the whole file in the sidebar and the native open only with a desktop', () => {
    const summaries = new ChangesSummaryStore((url, signal) => fetch(url, { signal }))
    summaries.state.set({ [SUMMARY_URL]: summary })
    const controller = new PresentedOpenController(() => ({ name: '', available: false, fileManager: null }), async () => {}, async () => [])
    controller.host.set({ name: 'desktop', available: true, fileManager: 'finder' })
    const { view, injected, openResourceMock } = mount({ summaries, controller, params: { index: 1 } })
    expect(injected.reloadPresentedHost).not.toHaveBeenCalled()
    fireEvent.click(view.getByRole('button', { name: 'Open out/big.bin in sidebar' }))
    expect(openResourceMock).toHaveBeenCalledWith(workspaceResourceAddress(SESSION, 'out/big.bin'))
    fireEvent.click(view.getByRole('button', { name: 'Open a copy of out/big.bin in the default app' }))
    expect(injected.openChanged).toHaveBeenCalledWith('viewed', 5, 1, 'open', 'out/big.bin')
    act(() => { controller.state.set({ '/api/changes.open?sessionId=viewed&seq=5&index=1': 'opening' }) })
    expect((view.getByRole('button', { name: 'Open a copy of out/big.bin in the default app' }) as HTMLButtonElement).disabled).toBe(true)
    act(() => { controller.state.set({ '/api/changes.open?sessionId=viewed&seq=5&index=1': 'error' }) })
    expect(view.getByRole('button', { name: 'Open a copy of out/big.bin in the default app' }).hasAttribute('data-error')).toBe(true)
    act(() => { controller.state.set({ '/api/changes.open?sessionId=viewed&seq=5&index=1': 'nativeUnavailable' }) })
    expect(view.queryByRole('button', { name: 'Open a copy of out/big.bin in the default app' })).toBeNull()
    expect(view.queryByRole('button', { name: 'More file actions for out/big.bin' })).toBeNull()
    act(() => {
      controller.state.set({})
      controller.host.set({ name: 'server', available: false, fileManager: null })
    })
    expect(view.queryByRole('button', { name: 'Open a copy of out/big.bin in the default app' })).toBeNull()
    expect(view.queryByRole('button', { name: 'More file actions for out/big.bin' })).toBeNull()
    expect(view.getByText(en['changes.oversized'])).toBeTruthy()
  })

  it('opens with a registered application or reveals through the same chooser as deliveries', () => {
    const summaries = new ChangesSummaryStore((url, signal) => fetch(url, { signal }))
    summaries.state.set({ [SUMMARY_URL]: summary })
    const controller = new PresentedOpenController(() => ({ name: '', available: false, fileManager: null }), async () => {}, async () => [])
    controller.host.set({ name: 'desktop', available: true, fileManager: 'finder' })
    controller.apps.set({
      '/api/changes.open?sessionId=viewed&seq=5&index=1': {
        applications: [
          { id: 'com.editor.zed', name: 'Zed', default: false, icon: null },
          { id: 'com.apple.TextEdit', name: 'TextEdit', default: true, icon: null },
        ],
        loading: false, failed: false,
      },
    })
    const { view, injected } = mount({ summaries, controller, params: { index: 1 } })
    const chooser = view.getByRole('button', { name: 'More file actions for out/big.bin' })
    fireEvent.click(chooser)
    expect(injected.loadPresentedApps).toHaveBeenCalledWith('/api/changes.open?sessionId=viewed&seq=5&index=1', 'out/big.bin')
    const items = view.getAllByRole('menuitem')
    expect(items.map(item => item.textContent)).toEqual([
      en['presented.defaultApp'], 'Open a copy in Zed', 'Open a copy in TextEdit (default)', en['presented.finder'],
    ])
    fireEvent.click(view.getByRole('menuitem', { name: 'Open a copy in Zed' }))
    expect(injected.openChanged).toHaveBeenCalledWith('viewed', 5, 1, 'open', 'out/big.bin', 'com.editor.zed')
    expect(view.queryByRole('menu')).toBeNull()
    // The footer offers the Host's file manager; the first row stays the OS default.
    fireEvent.click(view.getByRole('button', { name: 'More file actions for out/big.bin' }))
    fireEvent.click(view.getByRole('menuitem', { name: 'Show original in Finder' }))
    expect(injected.openChanged).toHaveBeenLastCalledWith('viewed', 5, 1, 'reveal', 'out/big.bin', undefined)
    fireEvent.click(view.getByRole('button', { name: 'More file actions for out/big.bin' }))
    fireEvent.click(view.getByRole('menuitem', { name: 'Open a copy in the default app' }))
    expect(injected.openChanged).toHaveBeenLastCalledWith('viewed', 5, 1, 'open', 'out/big.bin', undefined)
    expect(injected.loadPresentedApps).toHaveBeenCalledTimes(3)
    // An in-flight gesture closes the chooser and disables both controls.
    fireEvent.click(view.getByRole('button', { name: 'More file actions for out/big.bin' }))
    expect(view.getByRole('menu')).toBeTruthy()
    act(() => { controller.state.set({ '/api/changes.open?sessionId=viewed&seq=5&index=1': 'revealing' }) })
    expect(view.queryByRole('menu')).toBeNull()
    expect((view.getByRole('button', { name: 'More file actions for out/big.bin' }) as HTMLButtonElement).disabled).toBe(true)
    expect((view.getByRole('button', { name: 'Open a copy of out/big.bin in the default app' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('re-reads associations on each chooser open and shows their transient states', () => {
    const summaries = new ChangesSummaryStore((url, signal) => fetch(url, { signal }))
    summaries.state.set({ [SUMMARY_URL]: summary })
    const controller = new PresentedOpenController(() => ({ name: '', available: false, fileManager: null }), async () => {}, async () => [])
    controller.host.set({ name: 'desktop', available: true, fileManager: 'explorer' })
    const { view, injected } = mount({ summaries, controller, params: { index: 1 } })
    fireEvent.click(view.getByRole('button', { name: 'More file actions for out/big.bin' }))
    // No read published yet: only the default-open row and the reveal footer.
    expect(view.getAllByRole('menuitem').map(item => item.textContent)).toEqual([
      en['presented.defaultApp'], en['presented.explorer'],
    ])
    act(() => {
      controller.apps.set({
        '/api/changes.open?sessionId=viewed&seq=5&index=1': { applications: [], loading: true, failed: false },
      })
    })
    expect(view.getByText(en['presented.appsLoading'])).toBeTruthy()
    act(() => {
      controller.apps.set({
        '/api/changes.open?sessionId=viewed&seq=5&index=1': { applications: [], loading: false, failed: true },
      })
    })
    expect(view.getByText(en['presented.appsError'])).toBeTruthy()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(view.queryByRole('menu')).toBeNull()
    fireEvent.click(view.getByRole('button', { name: 'More file actions for out/big.bin' }))
    expect(injected.loadPresentedApps).toHaveBeenCalledTimes(2)
    expect(view.getByText(en['presented.appsError'])).toBeTruthy()
  })

  it('states the summary and comparison that stand in for hunks, and retries a failed read', () => {
    const summaries = new ChangesSummaryStore((url, signal) => fetch(url, { signal }))
    summaries.state.set({ [SUMMARY_URL]: 'missing' })
    const missing = mount({ summaries, locale: zh })
    expect(missing.view.getByText(zh['diff.missing'])).toBeTruthy()
    expect(missing.view.getByText('第 2 轮改动')).toBeTruthy()
    missing.view.unmount()
    summaries.state.set({ [SUMMARY_URL]: summary })
    const diffs = new ChangesDiffStore((url, signal) => fetch(url, { signal }))
    const { view, injected } = mount({ summaries, diffs, locale: zh })
    const url = changesDiffUrl(SESSION, 5, 0)
    expect(view.getByRole('status').textContent).toBe(zh['diff.loading'])
    act(() => { diffs.state.set({ [url]: 'error' }) })
    fireEvent.click(view.getByRole('button', { name: zh['presented.retry'] }))
    expect(injected.loadChangesDiff).toHaveBeenCalledTimes(2)
    act(() => { diffs.state.set({ [url]: 'missing' }) })
    expect(view.getByText(zh['diff.missing'])).toBeTruthy()
    act(() => { diffs.state.set({ [url]: { kind: 'binary', path: 'p', display: 'p' } }) })
    expect(view.getByText(zh['diff.binary'])).toBeTruthy()
    act(() => { diffs.state.set({ [url]: { kind: 'oversized', path: 'p', display: 'p' } }) })
    expect(view.getByText(zh['diff.oversized'])).toBeTruthy()
    act(() => { diffs.state.set({ [url]: { ...text, before: false, coarse: true } }) })
    expect(view.getByText(zh['diff.created'])).toBeTruthy()
    expect(view.container.querySelector('[data-diff-coarse]')?.textContent).toBe(zh['diff.coarse'])
    act(() => { diffs.state.set({ [url]: { ...text, after: false } }) })
    expect(view.getByText(zh['diff.deleted'])).toBeTruthy()
    act(() => { diffs.state.set({ [url]: { ...text, hunks: [] } }) })
    expect(view.getByText(zh['diff.unchanged'])).toBeTruthy()
    const long = Array.from({ length: MAX_RENDERED_LINES + 1 }, (_, at) => `+line ${at}`)
    act(() => {
      diffs.state.set({ [url]: { ...text, hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: long.length, lines: long }] } })
    })
    expect(view.container.querySelectorAll('[data-diff-line]')).toHaveLength(MAX_RENDERED_LINES)
    expect(view.container.querySelector('[data-diff-truncated]')?.textContent).toBe(`只显示前 ${MAX_RENDERED_LINES} 行`)
  })

  it('falls back to the first file for an index the summary does not list, and forgets its state with the tab', () => {
    const summaries = new ChangesSummaryStore((url, signal) => fetch(url, { signal }))
    summaries.state.set({ [SUMMARY_URL]: summary })
    const { view, store, aborter, injected } = mount({ summaries, params: { index: 9 } })
    expect(view.getByRole('button', { name: en['review.selectFile'] }).getAttribute('data-review-file')).toBe('src/app/main.ts')
    expect(injected.loadChangesDiff).toHaveBeenLastCalledWith('viewed', 5, 0)
    expect(store.getSnapshot().byTab[TAB]).toBeDefined()
    aborter.abort()
    expect(store.getSnapshot().byTab[TAB]).toBeUndefined()
  })

  it('refuses an address it did not mint', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(() => mount({ address: 'dsh-resource://file/session/viewed/a.ts' })).toThrow('not a review address')
    error.mockRestore()
  })
})
