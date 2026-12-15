/** Tab-local directory caches, expansion preferences, and refresh settings. */
import { describe, expect, it } from 'vitest'
import { createFilesStore } from '../src/client/store.ts'
import type { DirLevel } from '../src/client/store.ts'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

const ROOT = '/work/app'
const TAB = 'tab-1' as TabId

const LEVEL: DirLevel = {
  entries: [{ name: 'src', type: 'directory', path: 'src', version: 'v1' }, { name: 'README.md', type: 'file', path: 'README.md', version: 'v1', bytes: 12 }],
  truncated: false,
}

describe('createFilesStore', () => {
  it('mints an independent instance per call', () => {
    const first = createFilesStore().create()
    const second = createFilesStore().create()
    first.actions.start(TAB, ROOT)
    expect(second.getSnapshot().byTab[TAB]).toBeUndefined()
  })

  it('seeds a tab at its root with the root expanded and nothing loaded', () => {
    const store = createFilesStore().create()
    const { actions } = store
    const getSnapshot = (): ReturnType<typeof store.getSnapshot> => store.getSnapshot()
    actions.start(TAB, ROOT)
    expect(getSnapshot().byTab[TAB]).toEqual({ root: ROOT, levels: {}, expanded: [ROOT], scrollTop: 0, autoRefresh: true })
  })

  it('shows a failed initial listing and replaces it with a successful retry', () => {
    const store = createFilesStore().create()
    const { actions } = store
    const getSnapshot = (): ReturnType<typeof store.getSnapshot> => store.getSnapshot()
    actions.start(TAB, ROOT)
    actions.loading(TAB, ROOT)
    expect(getSnapshot().byTab[TAB]!.levels[ROOT]).toEqual({ kind: 'loading' })
    const failure = { code: 'workspace-file/not-found' as const, message: 'gone', details: { sessionId: 's-test' as SessionId, path: ROOT   } }
    actions.failed(TAB, ROOT, failure)
    expect(getSnapshot().byTab[TAB]!.levels[ROOT]).toEqual({ kind: 'failed', failure })
    actions.loading(TAB, ROOT)
    expect(getSnapshot().byTab[TAB]!.levels[ROOT]).toEqual({ kind: 'loading' })
    actions.loaded(TAB, ROOT, LEVEL)
    expect(getSnapshot().byTab[TAB]!.levels[ROOT]).toEqual({ kind: 'ready', level: LEVEL })
  })

  it('retains a loaded level during refresh and beside a refresh failure', () => {
    const store = createFilesStore().create()
    const { actions } = store
    actions.start(TAB, ROOT)
    actions.loaded(TAB, ROOT, LEVEL)
    const cached = store.getSnapshot().byTab[TAB]!.levels[ROOT]
    actions.loading(TAB, ROOT)
    expect(store.getSnapshot().byTab[TAB]!.levels[ROOT]).toBe(cached)
    const failure = { code: 'workspace-file/not-found' as const, message: 'gone', details: { sessionId: 's-test' as SessionId, path: ROOT   } }
    actions.failed(TAB, ROOT, failure)
    expect(store.getSnapshot().byTab[TAB]!.levels[ROOT]).toEqual({ kind: 'ready', level: LEVEL, failure })
    actions.loaded(TAB, ROOT, LEVEL)
    expect(store.getSnapshot().byTab[TAB]!.levels[ROOT]).toEqual({ kind: 'ready', level: LEVEL })
  })

  it('keeps unchanged refreshes out of the published tree while retaining entry freshness', () => {
    const store = createFilesStore().create()
    store.actions.start(TAB, ROOT)
    store.actions.loaded(TAB, ROOT, LEVEL)
    const before = store.getSnapshot()
    let publications = 0
    const stop = store.subscribe(() => { publications++ })
    try {
      for (let update = 0; update < 20; update++) {
        store.actions.loaded(TAB, ROOT, { entries: LEVEL.entries.map(entry => ({ ...entry })), truncated: false })
      }
      expect(store.getSnapshot()).toBe(before)
      expect(publications).toBe(0)
      store.actions.loaded(TAB, ROOT, {
        entries: LEVEL.entries.map(entry => entry.type === 'file' ? { ...entry, version: 'v2' } : { ...entry }),
        truncated: false,
      })
      expect(store.getSnapshot()).not.toBe(before)
      expect(publications).toBe(1)
      expect(store.getSnapshot().byTab[TAB]!.levels[ROOT]).toMatchObject({ level: {
        entries: [LEVEL.entries[0], { ...LEVEL.entries[1], version: 'v2' }],
      } })
    } finally { stop() }
  })

  it.each(['name', 'path', 'type', 'bytes', 'version', 'truncated', 'order', 'removed'] as const)(
    'publishes a refreshed directory when %s changes', (field) => {
      const store = createFilesStore().create()
      store.actions.start(TAB, ROOT)
      store.actions.loaded(TAB, ROOT, LEVEL)
      const before = store.getSnapshot()
      const entries = LEVEL.entries.map(entry => ({ ...entry }))
      if (field === 'order') entries.reverse()
      else if (field === 'removed') entries.pop()
      else if (field !== 'truncated') {
        const entry = entries[1]!
        if (field === 'type') entry.type = 'directory'
        else if (field === 'bytes') entry.bytes = 24
        else entry[field] = 'changed'
      }
      const level = { entries, truncated: field === 'truncated' }
      store.actions.loaded(TAB, ROOT, level)
      expect(store.getSnapshot()).not.toBe(before)
      expect(store.getSnapshot().byTab[TAB]!.levels[ROOT]).toEqual({ kind: 'ready', level })
    },
  )

  it('toggles a directory in and out of the expanded set without touching its level', () => {
    const store = createFilesStore().create()
    const { actions } = store
    const getSnapshot = (): ReturnType<typeof store.getSnapshot> => store.getSnapshot()
    const child = `${ROOT}/src`
    actions.start(TAB, ROOT)
    actions.loaded(TAB, child, LEVEL)
    actions.toggled(TAB, child)
    expect(getSnapshot().byTab[TAB]!.expanded).toEqual([ROOT, child])
    actions.toggled(TAB, child)
    expect(getSnapshot().byTab[TAB]!.expanded).toEqual([ROOT])
    expect(getSnapshot().byTab[TAB]!.levels[child]).toEqual({ kind: 'ready', level: LEVEL })
  })

  it('reset drops levels while keeping expansion, scroll, and the automatic setting', () => {
    const store = createFilesStore().create()
    const { actions } = store
    const getSnapshot = (): ReturnType<typeof store.getSnapshot> => store.getSnapshot()
    const child = `${ROOT}/src`
    actions.start(TAB, ROOT)
    actions.loaded(TAB, ROOT, LEVEL)
    actions.toggled(TAB, child)
    actions.loaded(TAB, child, LEVEL)
    actions.scrolled(TAB, 120)
    actions.autoRefresh(TAB, false)
    actions.reset(TAB)
    expect(getSnapshot().byTab[TAB]).toEqual({ root: ROOT, levels: {}, expanded: [ROOT, child], scrollTop: 120, autoRefresh: false })
  })

  it('keeps the automatic setting independent for each tab', () => {
    const store = createFilesStore().create()
    const other = 'tab-2' as TabId
    store.actions.start(TAB, ROOT)
    store.actions.start(other, ROOT)
    store.actions.autoRefresh(TAB, false)
    expect(store.getSnapshot().byTab[TAB]!.autoRefresh).toBe(false)
    expect(store.getSnapshot().byTab[other]!.autoRefresh).toBe(true)
    store.actions.autoRefresh(TAB, true)
    expect(store.getSnapshot().byTab[TAB]!.autoRefresh).toBe(true)
  })

  it.each(['removed', 'file'] as const)('drops cached descendants and expansion when a directory is %s', (replacement) => {
    const store = createFilesStore().create()
    const { actions } = store
    const child = `${ROOT}/src`
    const grandchild = `${child}/nested`
    const sibling = `${ROOT}/src-other`
    actions.start(TAB, ROOT)
    actions.loaded(TAB, ROOT, { entries: [
      { name: 'src', type: 'directory', path: 'src', version: 'v1' }, { name: 'src-other', type: 'directory', path: 'src-other', version: 'v1' },
    ], truncated: false })
    for (const path of [child, grandchild, sibling]) {
      actions.toggled(TAB, path)
      actions.loaded(TAB, path, LEVEL)
    }
    actions.loaded(TAB, ROOT, { entries: [], truncated: true })
    expect(store.getSnapshot().byTab[TAB]!.expanded).toEqual([ROOT, child, grandchild, sibling])
    expect(Object.keys(store.getSnapshot().byTab[TAB]!.levels)).toEqual([ROOT, child, grandchild, sibling])
    actions.loaded(TAB, ROOT, { entries: replacement === 'file'
      ? [{ name: 'src', type: 'file', path: 'src', version: 'v1' }, { name: 'src-other', type: 'directory', path: 'src-other', version: 'v1' }]
      : [{ name: 'src-other', type: 'directory', path: 'src-other', version: 'v1' }], truncated: replacement === 'file' })
    const state = store.getSnapshot().byTab[TAB]!
    expect(state.expanded).toEqual([ROOT, sibling])
    expect(Object.keys(state.levels)).toEqual([ROOT, sibling])
    expect(state.levels[sibling]).toEqual({ kind: 'ready', level: LEVEL })
  })

  it('remembers where the body is scrolled to', () => {
    const store = createFilesStore().create()
    const { actions } = store
    actions.start(TAB, ROOT)
    actions.scrolled(TAB, 120)
    expect(store.getSnapshot().byTab[TAB]!.scrollTop).toBe(120)
  })

  it('refuses to write a level for a tab that was never started', () => {
    const { actions } = createFilesStore().create()
    expect(() => { actions.loading('tab-nowhere' as TabId, ROOT) }).toThrow('no tree for tab "tab-nowhere"')
  })

  it('forget removes exactly the tab that went away', () => {
    const store = createFilesStore().create()
    const { actions } = store
    const getSnapshot = (): ReturnType<typeof store.getSnapshot> => store.getSnapshot()
    actions.start(TAB, ROOT)
    actions.start('tab-2' as TabId, ROOT)
    actions.forget(TAB)
    expect(Object.keys(getSnapshot().byTab)).toEqual(['tab-2'])
  })
})
