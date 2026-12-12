import { parseConversationSessionIdentity } from '../../src/session-identity.ts'
import { parseConversationArchiveId } from '../../src/archive-identity.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearAdminProjectDisplayCache } from './project-display-cache.ts'
import {
  applyArchiveAction,
  AdminRequestError,
  getOwnerProjectDisplays, getProject, listProjects, renameProject, deleteProject, type Project,
  getArchive,
  getArchiveStatus,
  getDesktopDetail,
  listArchives,
  previewEmptyDrafts,
  trashEmptyDrafts,
  deleteUser,
  getProjectModelAccess,
  getProjectUsage,
  getUsageHealth,
  listUsageContributors,
  listUsageOverview,
  listAudit,
  listModelRegistrations,
  listModelProviders,
  listUsers,
  patchUser,
  saveModelProvider,
  setMember,
  setAllProjectModelAccess,
  setProjectModelAccess,
  setQuota,
} from './api.ts'

afterEach(() => {
  clearAdminProjectDisplayCache()
  vi.unstubAllGlobals()
})

function jsonOk(body: unknown = {}, status = 200) {
  return status === 204 ? new Response(null, { status }) : Response.json(body, { status })
}

describe('admin api URLs', () => {
  it('sends both desktop history bounds even when one list is exhausted', async () => {
    const request = vi.fn().mockResolvedValue(jsonOk({ grants: [], queue: [] }))
    vi.stubGlobal('fetch', request)
    await getDesktopDetail('office', 'seat/1', { beforeFencing: 0, beforePosition: 3 })
    expect(request.mock.calls[0]![0]).toBe('/admin/api/desktops/detail?node=office&desktop=seat%2F1&beforeFencing=0&beforePosition=3')
  })
  it('retains the Gateway code independently of localized computer failure copy', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: 'node-service/busy' }, { status: 409 })))
    await expect(listUsers()).rejects.toMatchObject({
      name: 'AdminRequestError', status: 409, code: 'node-service/busy',
    })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: 'Readable failure', code: 'settings-conflict' }, { status: 409 })))
    await expect(listUsers()).rejects.toMatchObject({ message: 'Readable failure', code: 'settings-conflict' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: { code: 'DB_CHECKOUT_QUEUE_FULL', message: 'Database capacity reached' } }, { status: 503 })))
    await expect(listUsers()).rejects.toMatchObject({ message: 'Database capacity reached', code: 'DB_CHECKOUT_QUEUE_FULL' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: 'node-service/busy' }, { status: 409 })))
    await expect(listAudit()).rejects.toMatchObject({ code: 'node-service/busy' })
    expect(new AdminRequestError(409, 'node-access/revision-conflict').code).toBe('node-access/revision-conflict')
  })

  it('GETs /admin/api/users with same-origin credentials', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonOk([]))
    vi.stubGlobal('fetch', fetchMock)
    await listUsers()
    expect(fetchMock).toHaveBeenCalledWith('/admin/api/users', {
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
    })
  })

  it('PATCHes /admin/api/users/:id without a handwritten Origin', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonOk(undefined, 204))
    vi.stubGlobal('fetch', fetchMock)
    await patchUser(7, { status: 'disabled', autoReviewEligible: false })
    expect(fetchMock).toHaveBeenCalledWith('/admin/api/users/7', {
      method: 'PATCH',
      body: JSON.stringify({ status: 'disabled', autoReviewEligible: false }),
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
    })
    expect(fetchMock.mock.calls[0]?.[1]).not.toHaveProperty('headers', expect.objectContaining({ origin: expect.anything() }))
  })

  it('DELETEs /admin/api/users/:id with same-origin credentials', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonOk(undefined, 204))
    vi.stubGlobal('fetch', fetchMock)
    await deleteUser(7)
    expect(fetchMock).toHaveBeenCalledWith('/admin/api/users/7', {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
    })
  })

  it('PUTs member mode and GETs audit with actionPrefix', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonOk(undefined, 204))
      .mockResolvedValueOnce(jsonOk([]))
    vi.stubGlobal('fetch', fetchMock)
    await setMember(3, 9, 'rw')
    await listAudit({ userId: 9, actionPrefix: 'admin.', limit: 50, offset: 0 })
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/admin/api/projects/3/members/9')
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/admin/api/audit?userId=9&actionPrefix=admin.&limit=50&offset=0')
  })

  it('GETs project usage and PUTs an explicit project quota source', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonOk({ month: '2026-08' }))
      .mockResolvedValueOnce(jsonOk(undefined, 204))
    vi.stubGlobal('fetch', fetchMock)
    await getProjectUsage(3, '2026-08')
    await setQuota({
      subjectType: 'project',
      subjectId: '3',
      tokenLimit: 'inherit',
      companyCostMicrosLimit: 'inherit',
    })
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/admin/api/usage?projectId=3&month=2026-08')
    expect(fetchMock.mock.calls[1]).toEqual([
      '/admin/api/quotas',
      {
        method: 'PUT',
        body: JSON.stringify({
          subjectType: 'project',
          subjectId: '3',
          tokenLimit: 'inherit',
          companyCostMicrosLimit: 'inherit',
        }),
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
      },
    ])
  })

  it('GETs the usage overview and contributor report with the selected month', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonOk({ month: '2026-08', users: [] }))
      .mockResolvedValueOnce(jsonOk({ month: '2026-08', rows: [] }))
      .mockResolvedValueOnce(jsonOk({ month: '2026-08' }))
    vi.stubGlobal('fetch', fetchMock)
    await listUsageOverview('2026-08')
    await listUsageContributors(7, '2026-08')
    await getUsageHealth('2026-08')
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/admin/api/usage/overview?month=2026-08')
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/admin/api/usage/contributors?projectId=7&month=2026-08')
    expect(fetchMock.mock.calls[2]?.[0]).toBe('/admin/api/usage/health?month=2026-08')
  })

  it('GETs filtered personal model registration history', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonOk({ summary: {}, rows: [] }))
    vi.stubGlobal('fetch', fetchMock)
    await listModelRegistrations({ userId: 7, provider: 'custom', model: 'chat', action: 'model-created', limit: 25 })
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/admin/api/model-registrations?userId=7&provider=custom&model=chat&action=model-created&limit=25')
  })

  it('reads and writes organization providers and project model assignments', async () => {
    const provider = {
      provider: 'org-primary',
      displayName: 'Primary',
      driver: 'pi-ai' as const,
      protocol: 'openai-completions' as const,
      baseURL: 'https://api.example.com/v1',
      authMode: 'api-key' as const,
      status: 'draft' as const,
      credential: 'secret',
    }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonOk([]))
      .mockResolvedValueOnce(jsonOk(undefined, 204))
      .mockResolvedValueOnce(jsonOk({ effective: {}, overrides: [] }))
      .mockResolvedValueOnce(jsonOk(undefined, 204))
      .mockResolvedValueOnce(jsonOk(undefined, 204))
      .mockResolvedValueOnce(jsonOk(undefined, 204))
    vi.stubGlobal('fetch', fetchMock)
    await listModelProviders()
    await saveModelProvider(provider)
    await getProjectModelAccess(11)
    await setProjectModelAccess(11, 'org-primary', 'deepseek-chat', true)
    await setAllProjectModelAccess(11, true)
    await setAllProjectModelAccess(11, null)
    expect(fetchMock.mock.calls).toEqual([
      ['/admin/api/model-providers', {
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
      }],
      ['/admin/api/model-providers', {
        method: 'PUT',
        body: JSON.stringify(provider),
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
      }],
      ['/admin/api/project-model-access?projectId=11', {
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
      }],
      ['/admin/api/project-model-access', {
        method: 'PUT',
        body: JSON.stringify({ projectId: 11, provider: 'org-primary', model: 'deepseek-chat', allowed: true }),
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
      }],
      ['/admin/api/project-model-access', {
        method: 'PUT',
        body: JSON.stringify({ projectId: 11, all: true, allowed: true }),
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
      }],
      ['/admin/api/project-model-access', {
        method: 'PUT',
        body: JSON.stringify({ projectId: 11, all: true, allowed: null }),
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
      }],
    ])
  })

  it('throws Error from JSON error on !res.ok', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: 'cannot-remove-last-admin' }),
    }))
    await expect(patchUser(1, { status: 'disabled' })).rejects.toThrow('cannot-remove-last-admin')
  })

  it('rejects an oversized streamed response before parsing it', async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('x'.repeat(16 * 1024 * 1024 + 1)))
      },
      cancel() { cancelled = true },
    })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)))
    await expect(listUsers()).rejects.toThrow('Admin response is too large.')
    expect(cancelled).toBe(true)
  })
})

describe('archive response identities', () => {
  const archiveId = parseConversationArchiveId('22000000-0000-4000-8000-000000000022')!
  const otherId = parseConversationArchiveId('22000000-0000-4000-8000-000000000023')!
  it('continues the same archive and sequence floor without increasing the page size', async () => {
    const fetch = vi.fn().mockResolvedValue(jsonOk({ record: { archiveId }, hasMore: false }))
    vi.stubGlobal('fetch', fetch)
    await getArchive(archiveId, 3, 2, 'next-page')
    expect(fetch.mock.calls[0]![0]).toBe(`/admin/api/archives/records/${archiveId}?fromSeq=3&limit=2&cursor=next-page`)
  })
  it('uses the versioned archive record routes and the selected opaque identity', async () => {
    const row = { archiveId, rootSessionId: 'same-root' }
    const fetch = vi.fn().mockResolvedValueOnce(jsonOk([row])).mockResolvedValueOnce(jsonOk({ record: row })).mockResolvedValueOnce(jsonOk(row))
      .mockResolvedValueOnce(jsonOk({ action: 'trash', results: [{ archiveId, ok: true }] }))
    vi.stubGlobal('fetch', fetch)
    expect((await listArchives())[0]?.archiveId).toBe(archiveId)
    expect((await getArchive(archiveId)).record.archiveId).toBe(archiveId)
    expect((await getArchiveStatus(archiveId)).archiveId).toBe(archiveId)
    await applyArchiveAction('trash', [archiveId])
    expect(fetch.mock.calls.map(call => call[0])).toEqual(['/admin/api/archives/records', `/admin/api/archives/records/${archiveId}?fromSeq=0&limit=200`, `/admin/api/archives/records/${archiveId}/status`, '/admin/api/archives/records/actions'])
    expect(JSON.parse(fetch.mock.calls[3]![1].body)).toMatchObject({ action: 'trash', archiveIds: [archiveId] })
  })
  it('refuses a legacy response that omits archive identity', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonOk([{ rootSessionId: 'same-root' }])))
    await expect(listArchives()).rejects.toThrow('invalid archive identity')
  })
  it('refuses status or detail belonging to a different archive even when the Host ID matches', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(jsonOk({ archiveId: otherId, rootSessionId: 'same-root' }))
      .mockResolvedValueOnce(jsonOk({ record: { archiveId: otherId, rootSessionId: 'same-root' } })))
    await expect(getArchiveStatus(archiveId)).rejects.toThrow('invalid archive identity')
    await expect(getArchive(archiveId)).rejects.toThrow('invalid archive identity')
  })
  it('refuses an action receipt for another archive', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonOk({ action: 'purge', results: [{ archiveId: otherId, ok: true }] })))
    await expect(applyArchiveAction('purge', [archiveId])).rejects.toThrow('invalid archive action response')
  })
})

describe('Runtime-qualified empty-draft maintenance', () => {
  const runtimeId = '33000000-0000-4000-8000-000000000033'
  it('submits the reviewed Runtime and original Host id with the confirmed cutoff', async () => {
    const session = parseConversationSessionIdentity({ rootSessionId: 'same-host', runtimeId })!
    const fetchMock = vi.fn().mockResolvedValue(jsonOk({ trashed: [session] }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await trashEmptyDrafts([session], 42)).toEqual({ trashed: [session] })
    expect(fetchMock).toHaveBeenCalledWith('/admin/api/archives/empty-drafts/trash', {
      credentials: 'same-origin', method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [session], cutoff: 42 }),
    })
  })
  it.each([undefined, 'same-host', 'invalid-uuid'])('refuses an unqualified preview Runtime %s', async identity => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonOk({ cutoff: 42, candidates: [{ rootSessionId: 'same-host', runtime: { kind: 'user', id: 7, runtimeId: identity } }] })))
    await expect(previewEmptyDrafts()).rejects.toThrow('invalid empty-draft identity')
  })
  it('canonicalizes the Runtime id from the preview response', async () => {
    const value = runtimeId.toUpperCase()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonOk({ cutoff: 42, candidates: [{ rootSessionId: 'same-host', runtime: { kind: 'user', id: 7, runtimeId: value } }] })))
    expect((await previewEmptyDrafts()).candidates[0]!.runtime.runtimeId).toBe(runtimeId)
  })
})

it('loads only a bounded owner page for the selected Admin computer and refuses mixed allocations', async () => {
  const nodeId = '20000000-0000-4000-8000-000000000001' as NonNullable<Project['nodeId']>
  const runtimeId = '10000000-0000-4000-8000-000000000001' as NonNullable<Project['runtimeId']>
  const row: Project = { id: 9, metadataOnNode: true, runtimeId, nodeId, name: 'unverified', path: '/unverified', memberCount: 1 }
  const display = { projectId: row.id, runtimeId, nodeId, name: 'From Ubuntu', rootPath: '/srv/ubuntu' }
  const fetch = vi.fn().mockResolvedValueOnce(jsonOk([row]))
  vi.stubGlobal('fetch', fetch)
  vi.stubGlobal('location', new URL(`https://harness.invalid/admin/computers/${nodeId}/projects`))
  const page = await listProjects(undefined, 'directory')
  expect(page[0]).toMatchObject({ id: 9, name: '#9', path: '' })
  expect(fetch).toHaveBeenCalledTimes(1)
  const other = '30000000-0000-4000-8000-000000000001' as NonNullable<Project['nodeId']>
  await expect(getOwnerProjectDisplays([{ ...row, nodeId: other }])).rejects.toThrow()
  await expect(getOwnerProjectDisplays(Array.from({ length: 33 }, (_, i) => ({ ...row, id: i + 1 })))).rejects.toThrow()
  expect(fetch).toHaveBeenCalledTimes(1)
  fetch.mockResolvedValueOnce(jsonOk({ items: [display] }))
  expect((await getOwnerProjectDisplays(page)).get(9)).toEqual({ name: display.name, path: display.rootPath })
  expect(fetch.mock.calls[1]![0]).toBe(`/admin/api/project-metadata?dshNode=${nodeId}&ids=9`)
  fetch.mockResolvedValueOnce(jsonOk({ ...row, members: [{ userId: 7 }] }))
  await expect(getProject(9, 'members')).resolves.toMatchObject({ id: 9, name: '#9', path: '', members: [{ userId: 7 }] })
  expect(String(fetch.mock.calls[2]![0])).toContain('/admin/api/projects/9?display=directory')
  for (const items of [[], [display, display], [{ ...display, nodeId: other }], [{ ...display, runtimeId: other }], [{ ...display, projectId: 8 }]]) {
    fetch.mockResolvedValueOnce(jsonOk({ items }))
    await expect(getOwnerProjectDisplays(page)).rejects.toThrow()
  }
})

it('hydrates previously verified Admin project displays on repeat directory reads while leaving live refresh pending', async () => {
  const nodeId = '20000000-0000-4000-8000-000000000001' as NonNullable<Project['nodeId']>
  const runtimeId = '10000000-0000-4000-8000-000000000001' as NonNullable<Project['runtimeId']>
  const row: Project = { id: 9, metadataOnNode: true, runtimeId, nodeId, name: 'unverified', path: '/unverified', memberCount: 1 }
  const display = { projectId: row.id, runtimeId, nodeId, name: 'From Ubuntu', rootPath: '/srv/ubuntu' }
  const fetch = vi.fn()
    .mockResolvedValueOnce(jsonOk([row]))
    .mockResolvedValueOnce(jsonOk({ items: [display] }))
    .mockResolvedValueOnce(jsonOk([row]))
    .mockResolvedValueOnce(jsonOk(undefined, 204))
    .mockResolvedValueOnce(jsonOk([row]))
    .mockResolvedValueOnce(jsonOk(undefined, 204))
  vi.stubGlobal('fetch', fetch)
  vi.stubGlobal('location', new URL(`https://harness.invalid/admin/computers/${nodeId}/projects`))

  const first = await listProjects(undefined, 'directory')
  expect(first[0]).toMatchObject({ id: 9, name: '#9', path: '' })
  await getOwnerProjectDisplays(first)

  // Repeat directory read pre-fills verified display without setting ownerDisplayLoaded.
  const second = await listProjects(undefined, 'directory')
  expect(second[0]).toMatchObject({ id: 9, name: 'From Ubuntu', path: '/srv/ubuntu' })
  expect(second[0]!.ownerDisplayLoaded).toBeUndefined()

  // Renaming evicts the cached display immediately.
  await renameProject(9, 'Renamed')
  const afterRename = await listProjects(undefined, 'directory')
  expect(afterRename[0]).toMatchObject({ id: 9, name: '#9', path: '' })

  await deleteProject(9)
})
