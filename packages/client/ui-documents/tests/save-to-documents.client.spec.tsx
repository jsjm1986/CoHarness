// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DeploymentContextSnapshot, SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { UserDocLocationPage } from '@deepseek-ai/dsh-userdoc'
import { UserDocHttpError, type UserDocDirectoryIdType, type UserDocDirectoryRef, type UserDocScope } from '../src/client/documents-client.ts'
import { en } from '../src/client/locales.ts'
import { SaveToDocumentsDialog } from '../src/client/SaveToDocumentsDialog.tsx'
import { isValidDocumentEntryName, SaveToDocumentsStore, type SaveToDocumentsDeps } from '../src/client/save-store.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const ROOT_DIR = '' as UserDocDirectoryIdType
const NODE_A = '11111111-1111-4111-8111-111111111111' as NonNullable<UserDocScope['nodeId']>
const NODE_B = '22222222-2222-4222-8222-222222222222' as NonNullable<UserDocScope['nodeId']>

const translate = makeTranslate(en)

type RawClient = ReturnType<NonNullable<SaveToDocumentsDeps['createClient']>>

type MockClient = {
  capabilities: ReturnType<typeof vi.fn<RawClient['capabilities']>>
  listDirectories: ReturnType<typeof vi.fn<RawClient['listDirectories']>>
  listScopeDirectories: ReturnType<typeof vi.fn<RawClient['listScopeDirectories']>>
  createDirectory: ReturnType<typeof vi.fn<RawClient['createDirectory']>>
  createScopeDirectory: ReturnType<typeof vi.fn<RawClient['createScopeDirectory']>>
  upload: ReturnType<typeof vi.fn<RawClient['upload']>>
  uploadToScope: ReturnType<typeof vi.fn<RawClient['uploadToScope']>>
}

function makeClient(overrides: Partial<MockClient> = {}): MockClient {
  return {
    capabilities: vi.fn<RawClient['capabilities']>(async () => ({
      version: 1 as const,
      current: { kind: 'personal' as const, label: 'Personal' },
      targets: [],
    })),
    listDirectories: vi.fn<RawClient['listDirectories']>(async () => ({
      directories: [{ directoryId: 'reports' as UserDocDirectoryIdType, path: '/docs/reports', name: 'reports', modifiedAt: 1 }],
    })),
    listScopeDirectories: vi.fn<RawClient['listScopeDirectories']>(async () => ({
      version: 1 as const,
      scope: { kind: 'personal' as const, label: 'Personal' },
      directories: [{ directoryId: 'design/2026' as UserDocDirectoryIdType, path: '/docs/design/2026', name: '2026', modifiedAt: 1 }],
    })),
    createDirectory: vi.fn<RawClient['createDirectory']>(async (parent, name) => ({
      directoryId: (parent ? `${String(parent)}/${name}` : name) as UserDocDirectoryIdType,
      path: `/docs/${name}`,
      name,
      modifiedAt: 2,
    })),
    createScopeDirectory: vi.fn<RawClient['createScopeDirectory']>(async (_scope, parent, name) => ({
      directoryId: (parent ? `${String(parent)}/${name}` : name) as UserDocDirectoryIdType,
      path: `/docs/${name}`,
      name,
      modifiedAt: 2,
    })),
    upload: vi.fn<RawClient['upload']>(async (file, _dir, _signal, onProgress) => {
      onProgress?.(5, 10, 'uploading')
      onProgress?.(10, 10, 'verifying')
      return { docId: 'd1' as never, path: '/docs/d1', name: file.name, bytes: file.size, mediaType: file.type, modifiedAt: 3 }
    }),
    uploadToScope: vi.fn<RawClient['uploadToScope']>(async (_scope, file, _dir, _signal, onProgress) => {
      onProgress?.(10, 10, 'uploading')
      onProgress?.(10, 10, 'verifying')
      return { docId: 'd2' as never, path: '/docs/d2', name: file.name, bytes: file.size, mediaType: file.type, modifiedAt: 3 }
    }),
    ...overrides,
  }
}

function makeStore(overrides: Partial<SaveToDocumentsDeps> = {}) {
  const client = makeClient()
  const onSaved = vi.fn()
  const deployment: DeploymentContextSnapshot = {
    phase: 'ready',
    showComputer: true,
    aggregateComputers: true,
  }
  const store = new SaveToDocumentsStore({
    connection: { privateResourceUrl: url => `${url}${url.includes('?') ? '&' : '?'}dshPrincipal=1` },
    getDeployment: () => deployment,
    createClient: () => client,
    readLocations: async () => undefined,
    readScope: async () => ({ scope: { kind: 'personal' }, available: true }),
    onSaved,
    labels: {
      personalScope: () => translate('save.scope.personal'),
      projectPending: id => translate('scope.projectPending', { id: String(id) }),
      rootFolder: () => translate('breadcrumb.root'),
      sourceUnavailable: () => translate('save.sourceUnavailable'),
    },
    ...overrides,
  })
  return { store, client, onSaved }
}

describe('isValidDocumentEntryName', () => {
  it('accepts normal filenames and rejects empty, traversal, separator, and control names', () => {
    expect(isValidDocumentEntryName('report.md')).toBe(true)
    expect(isValidDocumentEntryName('季度总结 2026.pdf')).toBe(true)
    expect(isValidDocumentEntryName('')).toBe(false)
    expect(isValidDocumentEntryName('   ')).toBe(false)
    expect(isValidDocumentEntryName('.')).toBe(false)
    expect(isValidDocumentEntryName('..')).toBe(false)
    expect(isValidDocumentEntryName('a/b.txt')).toBe(false)
    expect(isValidDocumentEntryName('a\\b.txt')).toBe(false)
    expect(isValidDocumentEntryName('a\nb.txt')).toBe(false)
    expect(isValidDocumentEntryName('a'.repeat(256))).toBe(false)
  })
})

describe('SaveToDocumentsStore', () => {
  it('saves a workspace file in standalone local mode, creates a folder, and publishes a toast', async () => {
    const fetcher = vi.fn(async () => new Response('# hello', {
      status: 200,
      headers: { 'content-type': 'text/markdown', 'content-disposition': 'attachment; filename="notes.md"' },
    }))
    const { store, client, onSaved } = makeStore({ fetcher })
    store.open({ kind: 'workspace-file', sessionId: 's1' as SessionId, path: 'docs/notes.md' })

    await waitFor(() => { expect(store.state.getSnapshot().loadingFolders).toBe(false) })
    expect(store.state.getSnapshot().scopes).toEqual([])
    expect(store.state.getSnapshot().fileName).toBe('notes.md')
    expect(store.state.getSnapshot().folders.map(f => f.label)).toEqual(['Root folder', 'reports'])

    // Inline folder creation (invalid name rejected first, then valid created & selected)
    store.setNewFolderOpen(true)
    store.setNewFolderName('bad/name')
    await store.createFolder()
    expect(store.state.getSnapshot().newFolderError).toBe(true)

    store.setNewFolderName('archive')
    client.listDirectories.mockResolvedValueOnce({
      directories: [
        { directoryId: 'reports' as UserDocDirectoryIdType, path: '/docs/reports', name: 'reports', modifiedAt: 1 },
        { directoryId: 'archive' as UserDocDirectoryIdType, path: '/docs/archive', name: 'archive', modifiedAt: 2 },
      ],
    })
    await store.createFolder()
    expect(client.createDirectory).toHaveBeenCalledWith(ROOT_DIR, 'archive', expect.any(AbortSignal))
    expect(store.state.getSnapshot().selectedDirectoryId).toBe('archive')

    // Invalid filename blocked, then renamed & submitted
    store.setFileName('bad/name.md')
    await store.submit()
    expect(store.state.getSnapshot().fileNameError).toBe(true)

    store.setFileName('summary.md')
    await store.submit()
    expect(fetcher).toHaveBeenCalledWith(
      'api/workspaceFiles.download?sessionId=s1&path=docs%2Fnotes.md&dshPrincipal=1',
      expect.objectContaining({ method: 'GET', credentials: 'same-origin', mode: 'same-origin', redirect: 'error' }),
    )
    expect(client.upload).toHaveBeenCalledWith(expect.any(File), 'archive', expect.any(AbortSignal), expect.any(Function))
    expect(store.state.getSnapshot().open).toBe(false)
    expect(store.toast.getSnapshot()).toMatchObject({ fileName: 'summary.md', destinationLabel: 'archive' })
    expect(onSaved).toHaveBeenCalledTimes(1)

    store.dismissToast()
    expect(store.toast.getSnapshot()).toBeNull()
    store.dispose()
  })

  it.each([[507, 'modal.upload.error.storage'], [403, 'modal.upload.error.denied']] as const)(
    'uses the shared localized upload message for a rejected save (%i)', async (status, key) => {
      const { store, client } = makeStore()
      client.upload.mockRejectedValueOnce(new UserDocHttpError(status, 'Server diagnostic'))
      store.open({ kind: 'text', fileName: 'report.txt', mediaType: 'text/plain', text: 'result' })
      await waitFor(() => { expect(store.state.getSnapshot().loadingFolders).toBe(false) })
      await store.submit()
      expect(store.state.getSnapshot()).toMatchObject({ open: true, saving: false, error: { key } })
      expect(client.upload).toHaveBeenCalledTimes(1)
    },
  )

  it('keeps the destination and retries a failed URL read without uploading the error body', async () => {
    const fetcher = vi.fn<NonNullable<SaveToDocumentsDeps['fetcher']>>()
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
      .mockResolvedValueOnce(new Response('report'))
    const { store, client, onSaved } = makeStore({ fetcher })
    store.open({ kind: 'url', fileName: 'report.txt', url: 'api/file?id=report' })
    await waitFor(() => { expect(store.state.getSnapshot().loadingFolders).toBe(false) })
    store.selectFolder('reports' as UserDocDirectoryIdType)
    await store.submit()
    expect(store.state.getSnapshot()).toMatchObject({
      open: true, saving: false, error: 'HTTP 503', progress: null, selectedDirectoryId: 'reports',
    })
    expect(client.upload).not.toHaveBeenCalled()
    expect(store.toast.getSnapshot()).toBeNull()
    expect(onSaved).not.toHaveBeenCalled()

    await store.submit()
    expect(client.upload).toHaveBeenCalledExactlyOnceWith(expect.any(File), 'reports', expect.any(AbortSignal), expect.any(Function))
    expect(store.toast.getSnapshot()).toMatchObject({ fileName: 'report.txt', destinationLabel: 'reports' })
    expect(onSaved).toHaveBeenCalledOnce()
    store.dispose()
  })

  it('keeps the save dialog open when a workspace read fails or returns inline content', async () => {
    const fetcher = vi.fn<NonNullable<SaveToDocumentsDeps['fetcher']>>()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(new Response('preview', { headers: { 'content-disposition': 'inline; filename="attachment.txt"' } }))
    const { store, client } = makeStore({ fetcher })
    store.open({ kind: 'workspace-file', sessionId: 's1' as SessionId, path: 'report.txt' })
    await waitFor(() => { expect(store.state.getSnapshot().loadingFolders).toBe(false) })
    for (let attempt = 0; attempt < 2; attempt++) {
      await store.submit()
      expect(store.state.getSnapshot()).toMatchObject({ open: true, error: translate('save.sourceUnavailable') })
    }
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(client.upload).not.toHaveBeenCalled()
    store.dispose()
  })

  it('resolves multi-computer Gateway locations, defaults read-only projects to Personal, and uploads to selected scope', async () => {
    const client = makeClient()
    const readProjectNames = vi.fn(async () => new Map([[42, 'Apollo']]))
    const { store } = makeStore({
      createClient: () => client,
      readLocations: async () => ({
        nextCursor: null,
        items: [
          { name: 'Personal', nodeName: 'Mac Mini', mode: 'rw', scope: { kind: 'personal', nodeId: NODE_A, nodeName: 'Mac Mini' } },
          { name: 'ReadOnlyProj', nodeName: 'Mac Mini', mode: 'ro', scope: { kind: 'project', projectId: 7, nodeId: NODE_A, nodeName: 'Mac Mini' } },
          { name: 'Project #42', nodeName: 'Ubuntu', mode: 'rw', metadataOnNode: true, scope: { kind: 'project', projectId: 42, nodeId: NODE_B, nodeName: 'Ubuntu' } },
        ],
      }),
      readProjectNames,
      readScope: async () => ({ scope: { kind: 'project', projectId: 7, projectName: 'ReadOnlyProj', mode: 'ro', nodeId: NODE_A }, available: true }),
    })

    store.open({ kind: 'text', fileName: 'plan.md', mediaType: 'text/markdown', text: '# Plan' })
    await waitFor(() => { expect(store.state.getSnapshot().loadingFolders).toBe(false) })

    const snap = store.state.getSnapshot()
    expect(snap.readOnlyFallback).toBe(true)
    expect(snap.scopes).toHaveLength(2)
    expect(snap.scopes[1]?.label).toBe('Apollo')
    expect(snap.selectedScopeKey).toBe(`personal:${NODE_A}`)

    // Switch to project scope and create scoped folder
    store.selectScope(`project:42:${NODE_B}`)
    await waitFor(() => { expect(client.listScopeDirectories).toHaveBeenCalledTimes(2) })
    store.setNewFolderOpen(true)
    store.setNewFolderName('plans')
    await store.createFolder()
    expect(client.createScopeDirectory).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'project', projectId: 42 }),
      ROOT_DIR,
      'plans',
      expect.any(AbortSignal),
    )

    await store.submit()
    expect(client.uploadToScope).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'project', projectId: 42 }),
      expect.any(File),
      expect.any(String),
      expect.any(AbortSignal),
      expect.any(Function),
    )
    expect(store.toast.getSnapshot()?.destinationLabel).toContain('Apollo')
  })

  it('supports capabilities fallback, blob/url sources, folder retry, cancel, and error states', async () => {
    const client = makeClient({
      capabilities: vi.fn(async () => ({
        version: 1 as const,
        current: { kind: 'project' as const, label: 'Team' },
        targets: [
          { scope: { kind: 'personal' as const }, label: 'Personal', canRead: true, canWrite: true },
          { scope: { kind: 'project' as const, projectId: 9 }, label: 'Team', canRead: true, canWrite: true },
          { scope: { kind: 'project' as const, projectId: 10 }, label: 'RO', canRead: true, canWrite: false },
        ],
      })),
    })
    const fetcher = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } }))
    const { store } = makeStore({
      createClient: () => client,
      readScope: async () => ({ scope: { kind: 'project', projectId: 9, projectName: 'Team', mode: 'rw' }, available: true }),
      fetcher,
    })

    // Folder load failure & retry
    client.listScopeDirectories.mockRejectedValueOnce(new Error('offline'))
    store.open({ kind: 'blob', fileName: 'shot.png', mediaType: 'image/png', loadBytes: async () => new Uint8Array([9, 8]) })
    await waitFor(() => { expect(store.state.getSnapshot().foldersError).toBe(true) })
    expect(store.state.getSnapshot().selectedScopeKey).toBe('project:9:')

    store.retryFolders()
    await waitFor(() => { expect(store.state.getSnapshot().foldersError).toBe(false) })
    store.selectFolder('design/2026' as UserDocDirectoryIdType)

    // Cancel in-flight save
    const pendingUpload = Promise.withResolvers<never>()
    client.uploadToScope.mockImplementationOnce((_s, _f, _d, signal) => new Promise((_res, rej) => {
      signal?.addEventListener('abort', () => { rej(new DOMException('aborted', 'AbortError')) })
      void pendingUpload.promise.catch(rej)
    }))
    const saving = store.submit()
    await waitFor(() => { expect(store.state.getSnapshot().saving).toBe(true) })
    store.cancelSave()
    await saving
    expect(store.state.getSnapshot().saving).toBe(false)
    expect(store.state.getSnapshot().open).toBe(true)

    // Upload error keeps dialog open with error banner
    client.uploadToScope.mockRejectedValueOnce(new Error('storage full'))
    await store.submit()
    expect(store.state.getSnapshot().error).toBe('storage full')

    // URL source succeeds
    store.open({ kind: 'url', fileName: 'pic.png', url: 'api/file?path=pic.png' })
    await waitFor(() => { expect(store.state.getSnapshot().loadingFolders).toBe(false) })
    await store.submit()
    expect(fetcher).toHaveBeenCalledWith('api/file?path=pic.png&dshPrincipal=1', expect.any(Object))
    expect(store.state.getSnapshot().open).toBe(false)
  })

  it('reports noWritableScope when Gateway locations contain only read-only spaces', async () => {
    const { store } = makeStore({
      readLocations: async () => ({
        nextCursor: null,
        items: [{ name: 'ReadOnly', nodeName: 'Mac', mode: 'ro', scope: { kind: 'project', projectId: 1, nodeId: NODE_A, nodeName: 'Mac' } }],
      }),
    })
    store.open({ kind: 'text', fileName: '   ', mediaType: 'text/markdown', text: 'hi' })
    await waitFor(() => { expect(store.state.getSnapshot().loadingScopes).toBe(false) })
    expect(store.state.getSnapshot().fileName).toBe('document')
    expect(store.state.getSnapshot().noWritableScope).toBe(true)
    await store.submit()
    expect(store.state.getSnapshot().open).toBe(true)
    store.close()
    expect(store.state.getSnapshot().open).toBe(false)
  })

  it('handles edge cases: default client, non-Error throws, stale loads, metadata fallback, and fetch failures', async () => {
    const client = makeClient({
      capabilities: vi.fn(async () => { throw new Error('caps failed') }),
      createDirectory: vi.fn(async () => { throw 'create failed' }),
      upload: vi.fn(async (file, _dir, _sig, onProgress) => {
        onProgress?.(0, 0, 'uploading')
        return { docId: 'd3' as never, path: '/docs/d3', name: file.name, bytes: file.size, mediaType: file.type, modifiedAt: 3 }
      }),
    })
    const fetcher = vi.fn<NonNullable<SaveToDocumentsDeps['fetcher']>>()
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response('<html>wait</html>', { status: 200, headers: { 'content-type': 'text/html' } }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1]), { status: 200 }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1]), { status: 200 }))

    // Default createClient/readLocations/readScope wiring + no privateResourceUrl
    const { store: local } = makeStore({
      connection: {},
      createClient: () => client,
      readLocations: async () => { throw new Error('down') },
      readScope: async () => { throw new Error('down') },
      fetcher,
      getDeployment: () => ({ phase: 'ready', showComputer: false, aggregateComputers: false, context: { entry: { nodeId: NODE_A } } } as DeploymentContextSnapshot),
    })

    // Open and immediately close cancels stale scope load
    local.open({ kind: 'workspace-file', sessionId: 's1' as SessionId, path: 'a.bin', suggestedName: 'custom.bin' })
    local.close()

    // Reopen -> falls back to local folders despite locations/scope/capabilities failures
    local.open({ kind: 'workspace-file', sessionId: 's1' as SessionId, path: 'a.bin' })
    await waitFor(() => { expect(local.state.getSnapshot().loadingFolders).toBe(false) })

    // Guarded no-ops on selectScope
    local.selectScope('missing')

    // createFolder failure records non-Error string; concurrent createFolder ignored
    local.setNewFolderOpen(true)
    local.setNewFolderName('errdir')
    await local.createFolder()
    expect(local.state.getSnapshot().error).toBe('create failed')

    // Workspace download HTTP 503 and non-attachment HTML error
    await local.submit()
    expect(local.state.getSnapshot().error).toBe(translate('save.sourceUnavailable'))
    await local.submit()
    expect(local.state.getSnapshot().error).toBe(translate('save.sourceUnavailable'))

    // External https URL with explicit mediaType & relative URL without privateResourceUrl & empty blob type
    local.open({ kind: 'url', fileName: 'ext.png', url: 'https://cdn.example/ext.png', mediaType: 'image/png' })
    await waitFor(() => { expect(local.state.getSnapshot().loadingFolders).toBe(false) })
    await local.submit()
    expect(local.state.getSnapshot().open).toBe(false)

    local.open({ kind: 'url', fileName: 'rel.bin', url: 'api/file?id=1' })
    await waitFor(() => { expect(local.state.getSnapshot().loadingFolders).toBe(false) })
    await local.submit()
    expect(fetcher).toHaveBeenLastCalledWith('api/file?id=1', expect.any(Object))

    // Multi-computer metadataOnNode fallback when readProjectNames throws + non-metadata project + node filtering
    const gwClient = makeClient()
    const { store: gw } = makeStore({
      createClient: () => gwClient,
      getDeployment: () => ({
        phase: 'ready', showComputer: false, aggregateComputers: false,
        context: { entry: { nodeId: NODE_A } },
      } as DeploymentContextSnapshot),
      readLocations: async () => ({
        nextCursor: null,
        items: [
          { name: 'DirectProj', nodeName: 'Mac', mode: 'rw', scope: { kind: 'project', projectId: 5, nodeId: NODE_A } },
          { name: 'Pending', nodeName: 'Mac', mode: 'rw', metadataOnNode: true, scope: { kind: 'project', projectId: 6, nodeId: NODE_A } },
          { name: 'OtherNode', nodeName: 'Win', mode: 'rw', scope: { kind: 'personal', nodeId: NODE_B } },
        ],
      }),
      readProjectNames: async () => { throw new Error('timeout') },
      readScope: async () => ({ scope: { kind: 'personal' }, available: true }),
    })
    gw.open({ kind: 'text', fileName: 'm.md', mediaType: 'text/markdown', text: 'hi' })
    await waitFor(() => { expect(gw.state.getSnapshot().loadingFolders).toBe(false) })
    expect(gw.state.getSnapshot().scopes.map(s => s.label)).toEqual(['DirectProj', 'Project #6'])
    // Select same scope is a no-op
    gw.selectScope(`project:5:${NODE_A}`)

    // Cancel after upload resolves before commit (race guard) + default deps instantiation
    const deferredUpload = Promise.withResolvers<never>()
    const raceClient = makeClient({
      upload: vi.fn(() => deferredUpload.promise),
      createDirectory: vi.fn(() => new Promise<UserDocDirectoryRef>(() => {})),
    })
    const { store: race } = makeStore({ createClient: () => raceClient })
    race.open({ kind: 'text', fileName: 'r.txt', mediaType: 'text/plain', text: 'x' })
    await waitFor(() => { expect(race.state.getSnapshot().loadingFolders).toBe(false) })
    // Concurrent createFolder guard
    race.setNewFolderOpen(true)
    race.setNewFolderName('busy')
    void race.createFolder()
    await race.createFolder()
    race.close()

    // Submit resolves after cancelSave -> race guard returns cleanly; unmatched folder falls back to root label
    const lateUpload = Promise.withResolvers<Awaited<ReturnType<RawClient['upload']>>>()
    const lateClient = makeClient({ upload: vi.fn(() => lateUpload.promise) })
    const { store: late } = makeStore({ createClient: () => lateClient })
    late.open({ kind: 'text', fileName: 'l.txt', mediaType: 'text/plain', text: 'x' })
    await waitFor(() => { expect(late.state.getSnapshot().loadingFolders).toBe(false) })
    const submitting = late.submit()
    await waitFor(() => { expect(late.state.getSnapshot().saving).toBe(true) })
    late.cancelSave()
    lateUpload.resolve({ docId: 'd' as never, path: '/d', name: 'l.txt', bytes: 1, mediaType: 'text/plain', modifiedAt: 1 })
    await submitting

    lateClient.upload.mockResolvedValueOnce({ docId: 'd2' as never, path: '/d2', name: 'l.txt', bytes: 1, mediaType: 'text/plain', modifiedAt: 1 })
    late.selectFolder('ghost-dir' as UserDocDirectoryIdType)
    await late.submit()
    expect(late.toast.getSnapshot()?.destinationLabel).toBe('Root folder')

    // Current project with matching vs unmatched nodeId in pickDefaultScope
    const matchScope = makeStore({
      readLocations: async () => ({
        nextCursor: null,
        items: [{ name: 'P8', nodeName: 'M', mode: 'rw', scope: { kind: 'project', projectId: 8, nodeId: NODE_A } }],
      }),
      readScope: async () => ({ scope: { kind: 'project', projectId: 8, projectName: 'P8', mode: 'rw', nodeId: NODE_A }, available: true }),
    })
    matchScope.store.open({ kind: 'text', fileName: 'p8.txt', mediaType: 'text/plain', text: 'x' })
    await waitFor(() => { expect(matchScope.store.state.getSnapshot().loadingFolders).toBe(false) })
    expect(matchScope.store.state.getSnapshot().selectedScopeKey).toBe(`project:8:${NODE_A}`)

    const missScope = makeStore({
      readLocations: async () => ({
        nextCursor: null,
        items: [{ name: 'P8', nodeName: 'M', mode: 'rw', scope: { kind: 'project', projectId: 8, nodeId: NODE_B } }],
      }),
      readScope: async () => ({ scope: { kind: 'project', projectId: 8, projectName: 'P8', mode: 'rw', nodeId: NODE_A }, available: true }),
    })
    missScope.store.open({ kind: 'text', fileName: 'p8.txt', mediaType: 'text/plain', text: 'x' })
    await waitFor(() => { expect(missScope.store.state.getSnapshot().loadingFolders).toBe(false) })
    expect(missScope.store.state.getSnapshot().selectedScopeKey).toBe(`project:8:${NODE_B}`)

    // Unmatched current project falls back to first scope; capabilities enabled with no writable scopes falls back to local
    const capsEmptyClient = makeClient({
      capabilities: vi.fn(async () => ({
        version: 1 as const,
        current: { kind: 'project' as const, label: 'RO' },
        targets: [{ scope: { kind: 'project' as const, projectId: 1 }, label: 'RO', canRead: true, canWrite: false }],
      })),
    })
    const { store: capsEmpty } = makeStore({
      createClient: () => capsEmptyClient,
      readScope: async () => ({ scope: { kind: 'project', projectId: 99, projectName: 'Gone', mode: 'rw', nodeId: NODE_A }, available: true }),
    })
    capsEmpty.open({ kind: 'text', fileName: 'e.txt', mediaType: 'text/plain', text: 'x' })
    await waitFor(() => { expect(capsEmpty.state.getSnapshot().loadingFolders).toBe(false) })
    expect(capsEmpty.state.getSnapshot().scopes).toEqual([])

    // Stale guards during readProjectNames, capabilities, listDirectories resolve & reject
    const pendingNames = Promise.withResolvers<Map<number, string>>()
    const { store: staleNames } = makeStore({
      readLocations: async () => ({
        nextCursor: null,
        items: [{ name: 'P', nodeName: 'M', mode: 'rw', metadataOnNode: true, scope: { kind: 'project', projectId: 8, nodeId: NODE_A } }],
      }),
      readProjectNames: () => pendingNames.promise,
      readScope: async () => ({ scope: { kind: 'project', projectId: 99, projectName: 'Other', mode: 'rw', nodeId: NODE_A }, available: true }),
    })
    staleNames.open({ kind: 'text', fileName: 'n.txt', mediaType: 'text/plain', text: 'x' })
    await waitFor(() => { expect(staleNames.state.getSnapshot().loadingScopes).toBe(true) })
    staleNames.close()
    pendingNames.resolve(new Map([[8, 'Resolved']]))
    await Promise.resolve()

    const pendingCaps = Promise.withResolvers<Awaited<ReturnType<RawClient['capabilities']>>>()
    const pendingDirs = Promise.withResolvers<Awaited<ReturnType<RawClient['listDirectories']>>>()
    const pendingDirsFail = Promise.withResolvers<Awaited<ReturnType<RawClient['listDirectories']>>>()
    const staleClient = makeClient({
      capabilities: vi.fn(() => pendingCaps.promise),
      listDirectories: vi.fn()
        .mockImplementationOnce(() => pendingDirs.promise)
        .mockImplementationOnce(() => pendingDirsFail.promise),
    })
    const { store: staleCaps } = makeStore({ createClient: () => staleClient })
    staleCaps.open({ kind: 'text', fileName: 'c.txt', mediaType: 'text/plain', text: 'x' })
    await waitFor(() => { expect(staleClient.capabilities).toHaveBeenCalledTimes(1) })
    staleCaps.close()
    pendingCaps.resolve({ version: 1, current: { kind: 'personal', label: 'Personal' }, targets: [] })
    await Promise.resolve()

    staleClient.capabilities.mockResolvedValue({
      version: 1,
      current: { kind: 'personal', label: 'Personal' },
      targets: [],
    })
    staleCaps.open({ kind: 'text', fileName: 'd1.txt', mediaType: 'text/plain', text: 'x' })
    await waitFor(() => { expect(staleClient.listDirectories).toHaveBeenCalledTimes(1) })
    staleCaps.close()
    pendingDirs.resolve({ directories: [] })
    await Promise.resolve()

    staleCaps.open({ kind: 'text', fileName: 'd2.txt', mediaType: 'text/plain', text: 'x' })
    await waitFor(() => { expect(staleClient.listDirectories).toHaveBeenCalledTimes(2) })
    staleCaps.close()
    pendingDirsFail.reject(new Error('late err'))
    await Promise.resolve()

    // Exercise default readLocations / readScope / readProjectNames / createClient via stubbed global fetch
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.includes('/account/api/document-locations')) {
        return Response.json({
          items: [{ name: 'P', nodeName: 'M', mode: 'rw', metadataOnNode: true, scope: { kind: 'project', projectId: 3, nodeId: NODE_A } }],
          nextCursor: null,
        })
      }
      if (url.includes('/account/api/project-metadata')) {
        return Response.json({ items: [{ nodeId: NODE_A, projectId: 3, name: 'RealProj' }] })
      }
      if (url.includes('/account/api/context')) return Response.json({ scope: { kind: 'personal' } })
      return Response.json({ version: 1, scope: { kind: 'project', projectId: 3, nodeId: NODE_A }, directories: [] })
    }))
    const bare = new SaveToDocumentsStore({
      connection: {},
      getDeployment: () => ({ phase: 'ready', showComputer: false, aggregateComputers: true }),
      labels: { personalScope: () => 'P', projectPending: id => `#${String(id)}`, rootFolder: () => 'R', sourceUnavailable: () => 'Unavailable' },
    })
    bare.open({ kind: 'text', fileName: 'b.txt', mediaType: 'text/plain', text: 'x' })
    await waitFor(() => { expect(bare.state.getSnapshot().loadingFolders).toBe(false) })
    expect(bare.state.getSnapshot().scopes[0]?.label).toBe('RealProj')
    bare.dispose()
    vi.unstubAllGlobals()
  })
})

describe('SaveToDocumentsDialog', () => {
  it('renders filename input, space & folder pickers, inline new folder, progress bar, and toast action', () => {
    const onSubmit = vi.fn()
    const onClose = vi.fn()
    const onFileNameChange = vi.fn()
    const onSelectScope = vi.fn()
    const onSelectFolder = vi.fn()
    const onToggleNewFolder = vi.fn()
    const onNewFolderNameChange = vi.fn()
    const onCreateFolder = vi.fn()
    const onRetryFolders = vi.fn()
    const onCancelSave = vi.fn()
    const onDismissToast = vi.fn()
    const onOpenDocuments = vi.fn()

    const baseState = {
      open: true,
      source: { kind: 'text' as const, fileName: 'doc.md', mediaType: 'text/markdown', text: 'hi' },
      fileName: 'doc.md',
      fileNameError: false,
      loadingScopes: false,
      moreScopes: false,
      scopePageFailed: false,
      scopes: [
        { key: 'p', kind: 'personal' as const, label: 'Personal Documents', description: 'Mac Mini', scope: { kind: 'personal' as const } },
        { key: 'p2', kind: 'project' as const, label: 'Alpha', scope: { kind: 'project' as const, projectId: 1 } },
      ],
      selectedScopeKey: 'p',
      readOnlyFallback: true,
      noWritableScope: false,
      loadingFolders: false,
      foldersError: false,
      folders: [
        { id: ROOT_DIR, label: 'Root' },
        { id: 'reports' as UserDocDirectoryIdType, label: 'reports' },
      ],
      selectedDirectoryId: ROOT_DIR,
      newFolderOpen: false,
      newFolderName: '',
      newFolderError: false,
      creatingFolder: false,
      saving: false,
      progress: null,
      error: null,
    }

    const { rerender } = render(
      <SaveToDocumentsDialog
        state={baseState}
        toast={{ seq: 1, fileName: 'doc.md', destinationLabel: 'Personal Documents / Root' }}
        t={translate}
        onClose={onClose}
        onFileNameChange={onFileNameChange}
        onSelectScope={onSelectScope}
        onSelectFolder={onSelectFolder}
        onToggleNewFolder={onToggleNewFolder}
        onNewFolderNameChange={onNewFolderNameChange}
        onCreateFolder={onCreateFolder}
        onLoadMoreScopes={vi.fn()}
        onRetryFolders={onRetryFolders}
        onSubmit={onSubmit}
        onCancelSave={onCancelSave}
        onDismissToast={onDismissToast}
        onOpenDocuments={onOpenDocuments}
      />,
    )

    expect(screen.getByText('Save to My Documents')).toBeTruthy()
    expect(screen.getByText(translate('save.scope.readOnlyFallback'))).toBeTruthy()

    const nameInput = screen.getByLabelText('File name')
    fireEvent.change(nameInput, { target: { value: 'renamed.md' } })
    expect(onFileNameChange).toHaveBeenCalledWith('renamed.md')
    fireEvent.keyDown(nameInput, { key: 'a' })
    fireEvent.keyDown(nameInput, { key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByText('Alpha'))
    expect(onSelectScope).toHaveBeenCalledWith('p2')

    fireEvent.click(screen.getByText('reports'))
    expect(onSelectFolder).toHaveBeenCalledWith('reports')

    fireEvent.click(screen.getByText('New folder'))
    expect(onToggleNewFolder).toHaveBeenCalledWith(true)

    fireEvent.click(screen.getByText('View Documents'))
    expect(onDismissToast).toHaveBeenCalledTimes(1)
    expect(onOpenDocuments).toHaveBeenCalledTimes(1)

    // Inline new folder keyboard & cancel interactions
    rerender(
      <SaveToDocumentsDialog
        state={{
          ...baseState,
          scopes: [],
          selectedScopeKey: null,
          fileNameError: true,
          newFolderOpen: true,
          newFolderName: '2026',
          newFolderError: true,
        }}
        toast={null}
        t={translate}
        onClose={onClose}
        onFileNameChange={onFileNameChange}
        onSelectScope={onSelectScope}
        onSelectFolder={onSelectFolder}
        onToggleNewFolder={onToggleNewFolder}
        onNewFolderNameChange={onNewFolderNameChange}
        onCreateFolder={onCreateFolder}
        onLoadMoreScopes={vi.fn()}
        onRetryFolders={onRetryFolders}
        onSubmit={onSubmit}
        onCancelSave={onCancelSave}
        onDismissToast={onDismissToast}
        onOpenDocuments={onOpenDocuments}
      />,
    )
    const folderInput = screen.getByLabelText('Enter folder name')
    fireEvent.change(folderInput, { target: { value: 'Q4' } })
    expect(onNewFolderNameChange).toHaveBeenCalledWith('Q4')
    fireEvent.keyDown(folderInput, { key: 'Enter' })
    expect(onCreateFolder).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(folderInput, { key: 'Escape' })
    expect(onToggleNewFolder).toHaveBeenCalledWith(false)
    fireEvent.keyDown(folderInput, { key: 'x' })
    fireEvent.click(screen.getAllByText('Cancel')[0]!)
    expect(onToggleNewFolder).toHaveBeenCalledWith(false)

    // Loading folders, folder error + retry, reading-source, verifying, uploading progress
    for (const [extraState, expectedText] of [
      [{ error: { key: 'modal.upload.error.storage' } }, translate('save.failed', { message: translate('modal.upload.error.storage') })],
      [{ loadingFolders: true, selectedScopeKey: null }, 'Loading folders…'],
      [{ foldersError: true }, 'Could not load destination folders. Try again.'],
      [{ noWritableScope: true }, 'No writable document space is available.'],
      [{ saving: true, progress: { stage: 'reading-source' as const, percent: 0 } }, 'Reading source file…'],
      [{ saving: true, progress: { stage: 'verifying' as const, percent: 100 } }, 'Verifying saved document…'],
      [{ saving: true, progress: { stage: 'uploading' as const, percent: 45 }, error: 'network error' }, 'Saving · 45%'],
    ] as const) {
      rerender(
        <SaveToDocumentsDialog
          state={{ ...baseState, ...extraState }}
          toast={null}
          t={translate}
          onClose={onClose}
          onFileNameChange={onFileNameChange}
          onSelectScope={onSelectScope}
          onSelectFolder={onSelectFolder}
          onToggleNewFolder={onToggleNewFolder}
          onNewFolderNameChange={onNewFolderNameChange}
          onCreateFolder={onCreateFolder}
          onLoadMoreScopes={vi.fn()}
          onRetryFolders={onRetryFolders}
          onSubmit={onSubmit}
          onCancelSave={onCancelSave}
          onDismissToast={onDismissToast}
          onOpenDocuments={onOpenDocuments}
        />,
      )
      expect(screen.getByText(expectedText)).toBeTruthy()
    }
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('45')
    fireEvent.click(screen.getAllByText('Cancel').at(-1)!)
    expect(onCancelSave).toHaveBeenCalledTimes(1)
  })
})

it.each(['resolve', 'reject'] as const)('keeps the next upload destination when a previous folder request ends in %s', async (outcome) => {
  const deferred = Promise.withResolvers<UserDocDirectoryRef>()
  const client = makeClient({ createDirectory: vi.fn(() => deferred.promise) })
  const { store } = makeStore({ createClient: () => client })
  const open = async (fileName: string) => {
    store.open({ kind: 'text', fileName, mediaType: 'text/plain', text: 'hello' })
    await waitFor(() => { expect(store.state.getSnapshot().loadingFolders).toBe(false) })
  }
  await open('initial.txt')
  store.setNewFolderName('old')
  const pending = store.createFolder()
  store.close()
  await open('second.txt')
  store.selectFolder('reports' as UserDocDirectoryIdType)
  client.listDirectories.mockResolvedValueOnce({
    directories: [{ directoryId: 'old' as UserDocDirectoryIdType, name: 'old', path: '/docs/old', modifiedAt: 1 }],
  })
  if (outcome === 'resolve') deferred.resolve({ directoryId: 'old' as UserDocDirectoryIdType, name: 'old', path: '/docs/old', modifiedAt: 1 })
  else deferred.reject(new Error('old directory unavailable'))
  await pending
  expect(store.state.getSnapshot().error).toBeNull()
  await store.submit()
  expect(client.upload.mock.calls[0]?.[0].name).toBe('second.txt')
  store.dispose()
  expect(client.upload.mock.calls[0]?.[1]).toBe('reports')
})

it('save dialog can find the only writable destination on page two', async () => {
  const readLocations = vi
    .fn()
    .mockResolvedValueOnce({
      nextCursor: 'two',
      items: [
        {
          name: 'ro',
          nodeName: 'A',
          mode: 'ro',
          scope: { kind: 'project', projectId: 7, nodeId: NODE_A, nodeName: 'A' },
        },
      ],
    })
    .mockResolvedValueOnce({
      nextCursor: null,
      items: [
        {
          name: 'rw',
          nodeName: 'B',
          mode: 'rw',
          scope: { kind: 'project', projectId: 8, nodeId: NODE_B, nodeName: 'B' },
        },
      ],
    })
  const { store } = makeStore({ readLocations })
  store.open({ kind: 'text', fileName: 'second.txt', mediaType: 'text/plain', text: 'hello' })
  await waitFor(() => { expect(store.state.getSnapshot().loadingScopes).toBe(false) })
  expect(readLocations).toHaveBeenLastCalledWith(expect.any(AbortSignal), 'two')
  expect(store.state.getSnapshot().scopes.map(option => option.label)).toEqual(['rw'])
  const empty = store.state.getSnapshot().noWritableScope
  store.dispose()
  expect(empty).toBe(false)
})

it.each(['network', 'repeated cursor'])('blocks writes until a writable destination is known after a %s failure', async (failure) => {
  const first: UserDocLocationPage = { items: [], nextCursor: 'two' }
  const retry = Promise.withResolvers<UserDocLocationPage>()
  const readLocations = vi.fn<NonNullable<SaveToDocumentsDeps['readLocations']>>().mockResolvedValueOnce(first)
  if (failure === 'network') readLocations.mockRejectedValueOnce(new Error('offline'))
  else readLocations.mockResolvedValueOnce(first)
  readLocations.mockReturnValueOnce(retry.promise)
  const { store, client } = makeStore({ readLocations })
  try {
    store.open({ kind: 'text', fileName: 'team.txt', mediaType: 'text/plain', text: 'test' })
    await waitFor(() => { expect(store.state.getSnapshot().scopePageFailed).toBe(true) })
    const view = () => (
      <SaveToDocumentsDialog
        state={store.state.getSnapshot()} toast={null} t={translate}
        onLoadMoreScopes={() => { store.loadMoreScopes() }} onClose={vi.fn()} onFileNameChange={vi.fn()}
        onSelectScope={vi.fn()} onSelectFolder={vi.fn()} onToggleNewFolder={vi.fn()} onNewFolderNameChange={vi.fn()}
        onCreateFolder={vi.fn()} onRetryFolders={vi.fn()} onSubmit={vi.fn()} onCancelSave={vi.fn()}
        onDismissToast={vi.fn()} onOpenDocuments={vi.fn()}
      />
    )
    const { rerender } = render(view())
    const save = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Save' })
    expect(screen.getByText(translate('save.scope.loadFailed'))).toBeTruthy()
    expect(save().disabled).toBe(true)
    store.setNewFolderName('team')
    await store.createFolder()
    await store.submit()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    store.loadMoreScopes()
    rerender(view())
    expect(screen.queryByText('New folder')).toBeNull()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'More document locations' }).disabled).toBe(true)
    await store.createFolder()
    await store.submit()
    expect(client.createDirectory).not.toHaveBeenCalled()
    expect(client.upload).not.toHaveBeenCalled()
    expect(readLocations).toHaveBeenCalledTimes(3)
    expect(readLocations).toHaveBeenLastCalledWith(expect.any(AbortSignal), 'two')
    retry.resolve({
      items: [{ mode: 'rw', name: 'mine', nodeName: 'A', scope: { kind: 'personal', nodeId: NODE_A } }],
      nextCursor: 'three',
    })
    await waitFor(() => { expect(store.state.getSnapshot().loadingFolders).toBe(false) })
    rerender(view())
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'More document locations' }).disabled).toBe(false)
    expect(save().disabled).toBe(false)
    expect(screen.getByText('New folder')).toBeTruthy()
  } finally {
    store.dispose()
  }
})

it('ignores a page fetched for a previously closed save dialog', async () => {
  const stale = Promise.withResolvers<UserDocLocationPage>()
  const readLocations = vi.fn<NonNullable<SaveToDocumentsDeps['readLocations']>>()
    .mockResolvedValueOnce({ items: [], nextCursor: 'two' })
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValueOnce(undefined)
  const { store } = makeStore({ readLocations })
  try {
    store.open({ kind: 'text', fileName: 'old.txt', mediaType: 'text/plain', text: 'a' })
    await waitFor(() => { expect(readLocations).toHaveBeenCalledTimes(2) })
    store.close()
    store.open({ kind: 'text', fileName: 'new.txt', mediaType: 'text/plain', text: 'b' })
    await waitFor(() => { expect(store.state.getSnapshot().loadingFolders).toBe(false) })
    expect(readLocations).toHaveBeenLastCalledWith(expect.any(AbortSignal), undefined)
    const current = store.state.getSnapshot()
    await act(async () => { stale.resolve({ items: [], nextCursor: null }) })
    expect(store.state.getSnapshot()).toBe(current)
  } finally {
    store.dispose()
  }
})

it('retains the selected folder across a failed continuation and retry', async () => {
  const personal = { mode: 'rw', name: 'mine', nodeName: 'A', scope: { kind: 'personal', nodeId: NODE_A, nodeName: 'A' } }
  const project = { mode: 'rw', name: 'reports', nodeName: 'B', scope: { kind: 'project', projectId: 8, nodeId: NODE_B, nodeName: 'B' } }
  const readLocations = vi.fn()
    .mockResolvedValueOnce({ nextCursor: 'more', items: [personal] })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ nextCursor: null, items: [project] })
  const { store } = makeStore({ readLocations })
  try {
    store.open({ kind: 'text', fileName: 'note.txt', mediaType: 'text/plain', text: 'test' })
    await waitFor(() => { expect(store.state.getSnapshot().loadingFolders).toBe(false) })
    const key = store.state.getSnapshot().selectedScopeKey
    store.selectFolder('reports' as UserDocDirectoryIdType)
    store.loadMoreScopes()
    await waitFor(() => { expect(store.state.getSnapshot().scopePageFailed).toBe(true) })
    expect(store.state.getSnapshot().noWritableScope).toBe(false)
    store.loadMoreScopes()
    await waitFor(() => { expect(store.state.getSnapshot().scopes).toHaveLength(2) })
    expect(readLocations).toHaveBeenLastCalledWith(expect.any(AbortSignal), 'more')
    expect(store.state.getSnapshot()).toMatchObject({
      selectedScopeKey: key, selectedDirectoryId: 'reports', scopePageFailed: false, moreScopes: false,
    })
  } finally {
    store.dispose()
  }
})
