// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { MemoryEntry } from '@deepseek-ai/dsh-memory/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { MemoryTab, type MemoryTabProps } from '../src/client/MemoryTab.tsx'
import type { MemorySnapshot } from '../src/client/memory-source.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)
const messages: Readonly<Record<string, string>> = en

function mount(overrides: Partial<MemoryTabProps> = {}, workspace = false) {
  const entry: MemoryEntry = {
    scope: { kind: 'personal' }, key: 'keyboard-entry' as MemoryEntry['key'], kind: 'guidance',
    summary: 'A searchable summary', content: 'Full memory content', revision: 'revision-1' as MemoryEntry['revision'],
    created: { source: 'member', at: '2026-01-01T12:00:00Z' },
    updated: { source: 'member', at: '2026-01-01T12:00:00Z' },
  }
  const workspaceScope = { kind: 'workspace' as const, directory: '/work' }
  const source = createSnapshotStore<MemorySnapshot>({
    status: 'ready', enabled: true, scopes: [{ scope: { kind: 'personal' }, writable: true, entries: 1 },
      ...workspace ? [{ scope: workspaceScope, writable: true, entries: 1 }] : []],
    selected: 'personal', entries: [entry], entriesFailed: false, settled: true,
  })
  const props: MemoryTabProps = {
    t: key => messages[key] ?? key,
    useMemory: select => select(useSyncExternalStore(subscriber => source.subscribe(subscriber), () => source.getSnapshot())),
    useSessions: select => select({ phase: 'ready', state: 'idle', error: null, current: undefined, currentAddress: undefined,
      ids: [], byId: {}, archivedById: {}, subagentsByParent: {}, jobsBySession: {}, observedJobs: {} }),
    useWorkspaces: select => select({ phase: 'ready', state: 'idle', error: null, items: [], archivedSessionIds: [],
      pinnedSessionIds: [], baselinesReady: true, recentWorkspaceId: undefined }),
    select: (selected) => {
      source.set({ ...source.getSnapshot(), selected, entries: [selected === 'personal' ? entry : { ...entry, scope: workspaceScope }] })
    },
    refresh: vi.fn(), save: vi.fn(), remove: vi.fn(), sourceKey: id => id, openSource: vi.fn(),
    ...overrides,
  }
  return { ...render(<MemoryTab {...props} />), entry, source }
}

describe('Memory tab accessible controls', () => {
  it('starts New with empty fields when leaving an edit', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: /keyboard-entry/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit memory' }))
    fireEvent.click(screen.getByRole('button', { name: 'New' }))
    for (const name of ['Key', 'Summary', 'Content']) {
      const input = screen.getByRole<HTMLInputElement>('textbox', { name })
      expect(input.disabled).toBe(false)
      expect(input.value).toBe('')
    }
  })

  it.each(['listed', 'archived', 'other runtime'] as const)('checks the source session in its own runtime when %s', (state) => {
    const id = 'source' as SessionId
    const key = 'runtime/source' as SessionId
    const openSource = vi.fn()
    const { entry, source } = mount({
      sourceKey: sessionId => `runtime/${sessionId}` as SessionId,
      openSource,
      useSessions: select => select({ phase: 'ready', state: 'idle', error: null, current: undefined, currentAddress: undefined,
        ids: state === 'other runtime' ? [id] : [key], byId: {}, archivedById: {}, subagentsByParent: {}, jobsBySession: {}, observedJobs: {} }),
      useWorkspaces: select => select({ phase: 'ready', state: 'idle', error: null, items: [],
        archivedSessionIds: state === 'archived' ? [key] : [], pinnedSessionIds: [], baselinesReady: true, recentWorkspaceId: undefined }),
    })
    act(() => {
      source.set({ ...source.getSnapshot(), entries: [{ ...entry, updated: { ...entry.updated, source: 'agent', sessionId: id } }] })
    })
    fireEvent.click(screen.getByRole('button', { name: /keyboard-entry/ }))
    const link = screen.getByRole<HTMLButtonElement>('button', { name: en['entry.openSession'] })
    expect(link.disabled).toBe(state !== 'listed')
    fireEvent.click(link)
    if (state === 'listed') expect(openSource).toHaveBeenCalledExactlyOnceWith(id)
    else expect(openSource).not.toHaveBeenCalled()
  })

  it.each(['catalog', 'list'] as const)('keeps the last read searchable after a failed %s refresh', (read) => {
    const { source } = mount()
    const loaded = source.getSnapshot()
    act(() => { source.set({ ...loaded, status: read === 'catalog' ? 'error' : 'ready', entriesFailed: read === 'list' }) })
    expect(screen.getByRole('alert').textContent).toBe(en['list.failed'])
    const search = screen.getByRole('textbox', { name: en['search.placeholder'] })
    fireEvent.change(search, { target: { value: 'missing' } })
    expect(screen.getByText(en['list.noMatches'])).toBeTruthy()
    fireEvent.change(search, { target: { value: 'Full memory' } })
    fireEvent.click(screen.getByRole('button', { name: /keyboard-entry/ }))
    expect(screen.getByText('Full memory content')).toBeTruthy()
    act(() => { source.set(loaded) })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each(['save', 'delete'] as const)('keeps draft edits and requires review of a refreshed revision before %s', async (operation) => {
    const write = vi.fn<MemoryTabProps['save']>().mockResolvedValueOnce({ ok: true, value: { ok: false, code: 'memory_stale' } })
    const remove = vi.fn<MemoryTabProps['remove']>()
    const refresh = vi.fn()
    const { entry, source } = mount({ save: write, remove, refresh })
    const updated = { ...entry, revision: 'revision-2' as MemoryEntry['revision'], summary: 'Revised summary', content: 'Revised content' }
    write.mockResolvedValueOnce({ ok: true, value: { ok: true, operation: 'update', entry: { ...updated, content: 'Local draft' } } })
    remove.mockResolvedValueOnce({ ok: true, value: { ok: true, operation: 'delete', entry: updated } })
    refresh.mockImplementation(() => { source.set({ ...source.getSnapshot(), entries: [updated] }) })
    fireEvent.click(screen.getByRole('button', { name: /keyboard-entry/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit memory' }))
    const draft = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Content' })
    fireEvent.change(draft, { target: { value: 'Local draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText(en['refusal.memory_stale'])
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: entry.revision }))
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(screen.getByText(updated.content)).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true)
    expect(draft.value).toBe('Local draft')
    expect(write).toHaveBeenCalledTimes(1)
    expect(remove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: en['editor.keepDraft'] }))
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Summary' }).value).toBe(updated.summary)
    expect(draft.value).toBe('Local draft')
    if (operation === 'delete') {
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
      expect(remove).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
      expect(remove).toHaveBeenCalledExactlyOnceWith({ scope: entry.scope, key: entry.key, expectedRevision: updated.revision })
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect(write).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: updated.revision, content: 'Local draft' }))
    }
    await waitFor(() => { expect(screen.queryByRole('textbox', { name: 'Content' })).toBeNull() })
  })

  it('keeps the deletion confirmation cancellable when a background update precedes the refusal', async () => {
    const remove = vi.fn<MemoryTabProps['remove']>().mockResolvedValue({ ok: true, value: { ok: false, code: 'memory_stale' } })
    const { entry, source } = mount({ remove })
    fireEvent.click(screen.getByRole('button', { name: /keyboard-entry/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit memory' }))
    const summary = screen.getByRole<HTMLInputElement>('textbox', { name: 'Summary' })
    fireEvent.change(summary, { target: { value: 'Draft summary' } })
    const latest = { ...entry, revision: 'revision-2' as MemoryEntry['revision'], content: 'New content' }
    act(() => { source.set({ ...source.getSnapshot(), entries: [latest] }) })
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await screen.findByText(en['refusal.memory_stale'])
    expect(remove).toHaveBeenCalledExactlyOnceWith({ scope: entry.scope, key: entry.key, expectedRevision: entry.revision })
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Delete' }).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText(en['editor.confirmDelete'])).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en['editor.keepDraft'] }))
    expect(summary.value).toBe('Draft summary')
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Content' }).value).toBe(latest.content)
    expect(remove).toHaveBeenCalledTimes(1)
  })

  it('distinguishes matching workspace names without changing their selection keys', () => {
    const { source } = mount()
    const loaded = source.getSnapshot()
    const scopes = ['/one/reports', '/two/reports', '/one/design'].map(directory => ({
      scope: { kind: 'workspace' as const, directory }, writable: true, entries: 1,
    }))
    act(() => { source.set({ ...loaded, scopes: [...loaded.scopes, ...scopes] }) })
    expect(screen.getByRole('option', { name: /\/one\/reports/ })).toHaveProperty('value', 'workspace::/one/reports')
    expect(screen.getByRole('option', { name: /\/two\/reports/ })).toHaveProperty('value', 'workspace::/two/reports')
    expect(screen.getByRole('option', { name: /design/ }).textContent).not.toContain('/one/')
  })


  it('requires fresh confirmation when a timeline entry changes revision', () => {
    const remove = vi.fn<MemoryTabProps['remove']>()
    const { entry, source } = mount({ remove })
    fireEvent.click(screen.getByRole('button', { name: /keyboard-entry/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    act(() => { source.set({ ...source.getSnapshot(), entries: [{ ...entry }] }) })
    expect(screen.getByText(en['editor.confirmDelete'])).toBeTruthy()
    const newer = { ...entry, revision: 'revision-2' as MemoryEntry['revision'], content: 'Revised' }
    act(() => { source.set({ ...source.getSnapshot(), entries: [newer] }) })
    expect(screen.queryByText(en['editor.confirmDelete'])).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(remove).not.toHaveBeenCalled()
    expect(screen.getByText(en['editor.confirmDelete'])).toBeTruthy()
  })


  it('clears a successful timeline deletion and focuses search after the row disappears', async () => {
    const receipt = Promise.withResolvers<Awaited<ReturnType<MemoryTabProps['remove']>>>()
    const { entry, source } = mount({ remove: () => receipt.promise })
    const loaded = source.getSnapshot()
    fireEvent.click(screen.getByRole('button', { name: /keyboard-entry/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    const confirm = screen.getByRole('button', { name: 'Delete' })
    confirm.focus()
    fireEvent.click(confirm)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: en['editor.deleting'] }).disabled).toBe(true)
    act(() => { source.set({ ...loaded, entries: [] }) })
    await act(async () => { receipt.resolve({ ok: true, value: { ok: true, operation: 'delete', entry } }) })
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: en['search.placeholder'] }))
    act(() => { source.set(loaded) })
    fireEvent.click(screen.getByRole('button', { name: /keyboard-entry/, expanded: false }))
    expect(screen.queryByText(en['editor.confirmDelete'])).toBeNull()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Delete' }).disabled).toBe(false)
  })

  it('leaves focus on the control the member moved to while deleting', async () => {
    const receipt = Promise.withResolvers<Awaited<ReturnType<MemoryTabProps['remove']>>>()
    const { entry } = mount({ remove: () => receipt.promise })
    fireEvent.click(screen.getByRole('button', { name: /keyboard-entry/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    const refresh = screen.getByRole('button', { name: 'Refresh' })
    refresh.focus()
    await act(async () => { receipt.resolve({ ok: true, value: { ok: true, operation: 'delete', entry } }) })
    expect(document.activeElement).toBe(refresh)
  })

  it('keeps a pending timeline deletion and its refusal with their original scope', async () => {
    const receipt = Promise.withResolvers<Awaited<ReturnType<MemoryTabProps['remove']>>>()
    mount({ remove: () => receipt.promise }, true)
    const oldRow = screen.getByRole('button', { name: /keyboard-entry/ })
    fireEvent.click(oldRow)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.change(screen.getByRole('combobox', { name: en['scope.switch'] }), { target: { value: 'workspace::/work' } })
    const nextRow = screen.getByRole('button', { name: /keyboard-entry/ })
    expect(nextRow.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(nextRow)
    const nextDelete = screen.getByRole<HTMLButtonElement>('button', { name: 'Delete' })
    expect(nextDelete.disabled).toBe(false)
    fireEvent.click(nextDelete)
    await act(async () => { receipt.resolve({ ok: true, value: { ok: false, code: 'memory_stale' } }) })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText(en['editor.confirmDelete'])).toBeTruthy()
  })

  it.each(['save', 'delete'] as const)('keeps a new draft when the previous editor’s %s settles', async (operation) => {
    const receipt = Promise.withResolvers<Awaited<ReturnType<MemoryTabProps['save']>>>()
    const write = vi.fn(() => receipt.promise)
    const { entry } = mount({ save: write, remove: write })
    fireEvent.click(screen.getByRole('button', { name: /keyboard-entry/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit memory' }))
    if (operation === 'delete') fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(screen.getByRole('button', { name: operation === 'save' ? 'Save' : 'Delete' }))
    expect(write).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'New' }))
    const draft = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Content' })
    expect(draft.value).toBe('')
    expect(draft.disabled).toBe(false)
    fireEvent.change(draft, { target: { value: 'New draft content' } })
    await act(async () => { receipt.resolve({ ok: true, value: { ok: true, operation: operation === 'save' ? 'update' : 'delete', entry } }) })
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Content' }).value).toBe('New draft content')
    expect(write).toHaveBeenCalledTimes(1)
  })

  it.each(['cancel', 'collapse'] as const)('%s discards a deletion confirmation and its refusal without deleting again', async (dismiss) => {
    const remove = vi.fn<MemoryTabProps['remove']>(async () => ({ ok: true, value: { ok: false, code: 'memory_stale' } }))
    mount({ remove })
    const disclosure = screen.getByRole('button', { name: /keyboard-entry/ })
    fireEvent.click(disclosure)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(remove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(en['refusal.memory_stale']) })
    if (dismiss === 'cancel') {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(document.activeElement).toBe(disclosure)
    } else {
      fireEvent.click(disclosure)
      fireEvent.click(disclosure)
    }
    expect(screen.queryByText(en['editor.confirmDelete'])).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('Full memory content')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(screen.getByText(en['editor.confirmDelete'])).toBeTruthy()
    expect(remove).toHaveBeenCalledTimes(1)
  })

  it('keeps the editor and its unsaved changes when deletion is cancelled', () => {
    const remove = vi.fn()
    mount({ remove })
    fireEvent.click(screen.getByRole('button', { name: /keyboard-entry/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit memory' }))
    const content = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Content' })
    fireEvent.change(content, { target: { value: 'Unsaved edit' } })
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText(en['editor.confirmDelete'])).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Delete' }))
    expect(content.value).toBe('Unsaved edit')
    expect(remove).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy()
  })

  it.each(['timeline', 'editor'] as const)('%s keeps a refused deletion visible and reports its revision conflict', async (surface) => {
    const remove = vi.fn<MemoryTabProps['remove']>(async () => ({ ok: true, value: { ok: false, code: 'memory_stale' } }))
    mount({ remove })
    fireEvent.click(screen.getByRole('button', { name: /keyboard-entry/ }))
    if (surface === 'editor') fireEvent.click(screen.getByRole('button', { name: 'Edit memory' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(remove).not.toHaveBeenCalled()
    expect(screen.getByText(en['editor.confirmDelete'])).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(en['refusal.memory_stale']) })
    expect(remove).toHaveBeenCalledTimes(1)
    if (surface === 'editor') expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Content' }).value).toBe('Full memory content')
    else expect(screen.getByText('Full memory content')).toBeTruthy()
  })

  it.each(['timeline', 'editor'] as const)('%s contains a rejected delete request and permits retry', async (surface) => {
    const remove = vi.fn<MemoryTabProps['remove']>().mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ok: true, value: { ok: false, code: 'memory_not_found' } })
    mount({ remove })
    fireEvent.click(screen.getByRole('button', { name: /keyboard-entry/ }))
    if (surface === 'editor') fireEvent.click(screen.getByRole('button', { name: 'Edit memory' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(remove).not.toHaveBeenCalled()
    expect(screen.getByText(en['editor.confirmDelete'])).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(en['editor.deleteFailed']) })
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(en['refusal.memory_not_found']) })
    expect(remove).toHaveBeenCalledTimes(2)
  })

  it('exposes a focusable entry disclosure with its expanded state', () => {
    mount()
    const disclosure = screen.getByRole('button', { name: /keyboard-entry/, expanded: false })
    disclosure.focus()
    expect(document.activeElement).toBe(disclosure)
    expect(disclosure.tagName).toBe('BUTTON')
    expect(screen.queryByText('Full memory content')).toBeNull()
    fireEvent.click(disclosure)
    expect(disclosure.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('Full memory content')).toBeTruthy()
    fireEvent.click(disclosure)
    expect(disclosure.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('Full memory content')).toBeNull()
  })

  it('labels search and every editor field and describes key and summary hints', () => {
    mount()
    expect(screen.getByRole('textbox', { name: 'Search memory' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'New' }))
    expect(screen.getByRole('combobox', { name: 'Kind' })).toBeTruthy()
    expect(screen.getByRole('textbox', { name: 'Content' })).toBeTruthy()
    for (const [name, hint] of [['Key', en['editor.keyHint']], ['Summary', en['editor.summaryHint']]] as const) {
      const field = screen.getByRole('textbox', { name })
      const description = field.getAttribute('aria-describedby')
      expect(description).not.toBeNull()
      expect(document.getElementById(description!)?.textContent).toBe(hint)
    }
  })

  it('downloads and saves single entries and exports the entire scope as Markdown, JSON, or My Documents', () => {
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:memory-export')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const saveToDocuments = vi.fn()
    mount({
      useCanSaveToDocuments: <S,>(select: (v: boolean) => S) => select(true),
      saveToDocuments,
    })

    // Single entry actions
    fireEvent.click(screen.getByRole('button', { name: /keyboard-entry/ }))
    fireEvent.click(screen.getByRole('button', { name: en['entry.download'] }))
    expect(click).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: en['entry.saveToDocuments'] }))
    expect(saveToDocuments).toHaveBeenCalledTimes(1)
    expect(saveToDocuments.mock.calls[0]?.[0]).toMatchObject({
      kind: 'text',
      fileName: 'keyboard-entry.md',
      mediaType: 'text/markdown; charset=utf-8',
    })

    // Scope export menu: Markdown, JSON, Save to My Documents
    fireEvent.click(screen.getByRole('button', { name: en['toolbar.export'] }))
    fireEvent.click(screen.getByRole('menuitem', { name: en['export.markdown'] }))
    expect(click).toHaveBeenCalledTimes(2)

    fireEvent.click(screen.getByRole('button', { name: en['toolbar.export'] }))
    fireEvent.click(screen.getByRole('menuitem', { name: en['export.json'] }))
    expect(click).toHaveBeenCalledTimes(3)
    expect(createObjectURL).toHaveBeenCalledTimes(3)

    fireEvent.click(screen.getByRole('button', { name: en['toolbar.export'] }))
    fireEvent.click(screen.getByRole('menuitem', { name: en['export.saveToDocuments'] }))
    expect(saveToDocuments).toHaveBeenCalledTimes(2)
    expect(saveToDocuments.mock.calls[1]?.[0]).toMatchObject({
      kind: 'text',
      mediaType: 'text/markdown; charset=utf-8',
    })
    vi.restoreAllMocks()
  })
})
