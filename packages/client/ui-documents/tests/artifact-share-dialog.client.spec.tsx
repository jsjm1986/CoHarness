// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { allowAllAccess, bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import * as primitives from '@deepseek-ai/dsh-client-ui-primitives'
import { ArtifactShareOverlay, type ArtifactRequest } from '../src/client/ArtifactShareDialog.tsx'
import type {} from '../src/client/index.ts'
import { en } from '../src/client/locales.ts'

const t = makeTranslate(en)
const workspace = {
  name: 'result.html',
  source: {
    runtimeId: '11111111-1111-4111-8111-111111111111', nodeId: undefined, scope: 'personal',
    file: { sessionId: 'work', path: 'out/result.html' },
  },
} satisfies ArtifactRequest
const project = {
  name: 'plan.pdf',
  source: {
    runtimeId: undefined, nodeId: '22222222-2222-4222-8222-222222222222', scope: 'project:42',
    file: { docId: 'team/plan.pdf' },
  },
} satisfies ArtifactRequest
const policy = { allowDownloads: true, allowGuestLinks: true, defaultTtlSeconds: 2700, maxTtlSeconds: 172800 }
const inspection = { policy, preview: true, items: [] }
const receipt = {
  id: '33333333-3333-4333-8333-333333333333', filename: project.name, revision: 3, following: false,
  ownLink: true, syncIssue: null, audience: 'members', downloadable: false, protected: false,
  expiresAt: '2031-02-01T00:00:00Z',
}
const path = '/a/fixture'
const address = new URL(path, location.origin).href
const accounts = [
  { id: 7, displayName: 'Publisher', username: 'self' },
  { id: 12, displayName: 'Reader', username: 'reader' },
]

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function show(selected: ArtifactRequest | null, ...responses: (Response | Promise<Response>)[]) {
  const request = vi.fn<typeof fetch>().mockRejectedValue(new Error('Unexpected request'))
  for (const response of responses) request.mockReturnValueOnce(Promise.resolve(response))
  vi.stubGlobal('fetch', request)
  const publication = createSnapshotStore<ArtifactRequest | null>(selected)
  const dismiss = vi.fn(() => { publication.set(null) })
  const unused = (): never => { throw new Error('Sharing should use only the selected source') }
  render(<ArtifactShareOverlay
    {...allowAllAccess} useSessions={unused} useWorkspaces={unused} usePanelInfo={unused}
    usePublication={bindSnapshotSelector(publication)} dismiss={dismiss}
    privateUrl={url => `${url}?dshPrincipal=7`} t={t}
  />)
  function post(index: number): unknown {
    const call = request.mock.calls[index]
    expect(call?.[0]).toBe('/account/api/artifact-shares?dshPrincipal=7')
    expect(call?.[1]).toMatchObject({
      method: 'POST', credentials: 'same-origin', redirect: 'error', headers: { 'content-type': 'application/json' },
    })
    const body = call?.[1]?.body
    if (typeof body !== 'string') throw new Error('Expected a JSON body')
    return JSON.parse(body)
  }
  return {
    request, post, dismiss,
    select: (next: ArtifactRequest | null) => { act(() => { publication.set(next) }) },
  }
}

function button(name: string) {
  return screen.getByRole('button', { name })
}

function choose(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
}

function moreOptions() {
  fireEvent.click(screen.getByText(en['share.options'], { exact: false }))
}

describe('publishing a file', () => {
  it('pins the inspected workspace file, validates a guest code and offers manual copy when the clipboard fails', async () => {
    const copy = vi.spyOn(primitives, 'writeClipboard').mockRejectedValueOnce(new Error('Clipboard unavailable')).mockResolvedValue(true)
    const { request, select, post } = show(null, Response.json(inspection), Response.json({ path }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(request).not.toHaveBeenCalled()
    select(workspace)
    expect(screen.getByRole('status').textContent).toBe(en['share.loading'])
    fireEvent.click(button(en['modal.close']))
    expect(await screen.findByText(en['share.fixed'])).toBeDefined()
    expect(post(0)).toEqual({ action: 'inspect', ...workspace })
    expect(screen.getByRole('dialog', { name: en['share.title'] }).textContent).toContain(workspace.name)
    expect(screen.getByRole('dialog').textContent).toContain(en['share.registration'])
    expect(screen.getByRole('dialog').textContent).toContain(en['share.html'])
    expect(screen.queryByRole('option', { name: en['share.members'] })).toBeNull()
    fireEvent.click(screen.getByRole('switch', { name: en['share.follow'] }))
    expect(screen.getByRole('dialog').textContent).toContain(en['share.pathHint'])
    moreOptions()
    const duration = screen.getByRole('combobox', { name: en['share.duration'] })
    expect(within(duration).getAllByRole('option').map(option => option.textContent))
      .toEqual(['5 min', '30 min', '45 min', '1 hr', t('share.days', { n: '1' }), '2 days'])
    fireEvent.change(duration, { target: { value: '86400' } })
    fireEvent.click(screen.getByRole('switch', { name: en['share.download'] }))
    choose(en['share.code'], 'abc')
    expect(button(en['share.create']).hasAttribute('disabled')).toBe(true)
    choose(en['share.code'], 'abcd')
    fireEvent.click(button(en['share.create']))
    await screen.findByText(en['share.manual'])
    expect(post(1)).toEqual({
      action: 'create', source: workspace.source, audience: 'guest', passcode: 'abcd',
      ttlSeconds: 86400, downloadable: true, follow: true,
    })
    expect(copy).toHaveBeenCalledExactlyOnceWith(address)
    const link = screen.getByRole<HTMLInputElement>('textbox', { name: en['share.copy'] })
    expect(link.readOnly).toBe(true)
    expect(link.value).toBe(address)
    expect(screen.getByRole('link', { name: en['share.open'] }).getAttribute('href')).toBe(address)
    fireEvent.focus(link)
    expect([link.selectionStart, link.selectionEnd]).toEqual([0, address.length])
    fireEvent.click(button(en['share.copy']))
    await screen.findByText(en['share.copied'])
    expect(copy).toHaveBeenCalledTimes(2)
    expect(copy).toHaveBeenLastCalledWith(address)
    fireEvent.click(button(en['share.done']))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('defaults project documents to members and omits the path warning and guest code', async () => {
    const { post } = show(project, Response.json(inspection), Response.json({ path }))
    await screen.findByText(en['share.fixed'])
    expect(screen.getByDisplayValue(en['share.members'])).toBeDefined()
    fireEvent.click(screen.getByRole('switch', { name: en['share.follow'] }))
    const dialog = screen.getByRole('dialog')
    expect(dialog.textContent).toContain(en['share.liveHint'])
    expect(dialog.textContent).toContain(en['share.refreshHint'])
    expect(dialog.textContent).not.toContain(en['share.pathHint'])
    choose(en['share.who'], 'guest')
    moreOptions()
    choose(en['share.code'], 'guest-only')
    choose(en['share.who'], 'members')
    expect(screen.queryByLabelText(en['share.code'])).toBeNull()
    fireEvent.click(button(en['share.create']))
    await screen.findByRole('link')
    expect(post(1)).toEqual({
      action: 'create', source: project.source, audience: 'members', ttlSeconds: 2700, downloadable: false, follow: true,
    })
  })

  it('requires a different account and includes the original when a preview is unavailable', async () => {
    const file = { name: 'archive.zip', source: { ...workspace.source, file: { sessionId: 'work', path: 'archive.zip' } } }
    const { request, post } = show(file,
      Response.json({ policy: { ...policy, allowGuestLinks: false }, preview: false, items: [] }),
      Response.json(accounts), Response.json({ path }))
    await screen.findByRole('option', { name: 'Reader (@reader)' })
    expect(request.mock.calls[1]).toEqual(['/account/api/users?dshPrincipal=7', expect.objectContaining({ credentials: 'same-origin' })])
    expect(screen.queryByRole('option', { name: 'Publisher (@self)' })).toBeNull()
    expect(screen.queryByRole('option', { name: en['share.guest'] })).toBeNull()
    expect(screen.getByText(en['share.downloadOnly'])).toBeDefined()
    expect(button(en['share.create']).hasAttribute('disabled')).toBe(true)
    choose(en['share.recipient'], '12')
    fireEvent.click(button(en['share.create']))
    await screen.findByRole('link')
    expect(post(2)).toEqual({
      action: 'create', source: file.source, audience: 'user', recipientId: 12,
      ttlSeconds: 2700, downloadable: true, follow: false,
    })
  })

  it.each([true, false])('enforces a download ban when preview support is %s', async (preview) => {
    const { request } = show({ source: project.source },
      Response.json({ policy: { ...policy, allowDownloads: false }, items: [], preview }))
    await screen.findByText(en['share.noDownloads'])
    choose(en['share.who'], 'guest')
    expect(screen.getByRole('dialog').textContent).not.toContain(en['share.html'])
    moreOptions()
    expect(screen.queryByRole('switch', { name: en['share.download'] })).toBeNull()
    expect(button(en['share.create']).hasAttribute('disabled')).toBe(!preview)
    fireEvent.click(button(en['modal.cancel']))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(request).toHaveBeenCalledOnce()
  })
})

describe('managing shared links', () => {
  it('lists without a source, allows freezing only an owned link, and confirms revocation by filename', async () => {
    const owned = { ...receipt, following: true, syncIssue: 'retry' }
    const other = {
      ...receipt, id: '44444444-4444-4444-8444-444444444444', filename: 'other.txt', revision: 6,
      ownLink: false, following: true, audience: 'user', recipient: 'reader', downloadable: true,
    }
    const { post, request } = show({}, Response.json({ items: [owned, other] }),
      Response.json({ revision: 3 }), Response.json({ action: 'revoke', id: other.id }))
    await screen.findByText(en['share.retry'])
    expect(post(0)).toEqual({ action: 'list' })
    const dialog = screen.getByRole('dialog', { name: en['share.manage'] })
    expect(dialog.textContent).toContain('@reader · ' + en['share.download'])
    expect(dialog.textContent).toContain(en['share.members'] + ' · ' + en['share.status'])
    expect(screen.queryByRole('button', { name: en['share.newLink'] })).toBeNull()
    expect(screen.queryByRole('button', { name: en['share.update'] })).toBeNull()
    fireEvent.click(screen.getByRole('switch', { name: en['share.follow'], checked: true }))
    expect(screen.getByText(project.name)).toBeDefined()
    expect(screen.getByText(en['share.confirmFreeze'])).toBeDefined()
    fireEvent.click(button(en['share.freeze']))
    await screen.findByText(t('share.frozen', { n: '3' }))
    expect(post(1)).toEqual({ action: 'freeze', id: owned.id, revision: 3, follow: false })
    expect(screen.queryByText(en['share.retry'])).toBeNull()
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.getByText(en['share.follow'])).toBeDefined()

    const revokeOther = () => { fireEvent.click(screen.getAllByRole('button', { name: en['share.revoke'] })[1]!) }
    revokeOther()
    expect(screen.getByText(other.filename)).toBeDefined()
    expect(screen.getByText(en['share.confirmRevoke'])).toBeDefined()
    fireEvent.click(button(en['modal.cancel']))
    expect(request).toHaveBeenCalledTimes(2)
    revokeOther()
    fireEvent.click(button(en['share.revoke']))
    await screen.findByText(en['share.revoked'])
    expect(post(2)).toEqual({ action: 'revoke', id: other.id, revision: 6, follow: false })
    expect(dialog.textContent).toContain(project.name)
    expect(dialog.textContent).not.toContain(other.filename)
    fireEvent.click(button(en['modal.close']))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps another link intact while updating the selected version and enabling automatic updates', async () => {
    const guest = { ...receipt, audience: 'guest', protected: true, syncIssue: 'missing' }
    const live = { ...receipt, id: '55555555-5555-4555-8555-555555555555', following: true, revision: 9 }
    const { post } = show(project, Response.json({ ...inspection, items: [guest, live] }),
      Response.json({ revision: 4 }), Response.json({ revision: 5 }))
    await screen.findByText(en['share.old'])
    expect(screen.getByText(en['share.missing'])).toBeDefined()
    expect(screen.getByRole('dialog').textContent).toContain(en['share.guest'] + ' · ' + en['share.protected'])
    fireEvent.click(button(en['share.newLink']))
    fireEvent.click(screen.getByRole('switch', { name: en['share.follow'] }))
    fireEvent.click(button(en['modal.cancel']))
    fireEvent.click(button(en['share.newLink']))
    expect(screen.getByRole('switch', { name: en['share.follow'] }).getAttribute('aria-checked')).toBe('false')
    fireEvent.click(button(en['modal.cancel']))

    fireEvent.click(button(en['share.update']))
    expect(screen.getByText(en['share.confirmUpdate'])).toBeDefined()
    fireEvent.click(button(en['share.update']))
    await screen.findByText(t('share.updated', { n: '4' }))
    expect(post(1)).toEqual({ action: 'update', source: project.source, id: guest.id, revision: 3, follow: false })
    expect(screen.queryByText(en['share.missing'])).toBeNull()
    fireEvent.click(screen.getByRole('switch', { name: en['share.follow'], checked: false }))
    expect(screen.getByRole('dialog').textContent).toContain(en['share.liveHint'])
    fireEvent.click(button(en['share.enable']))
    await screen.findByText(t('share.enabled', { n: '5' }))
    expect(post(2)).toEqual({ action: 'update', source: project.source, id: guest.id, revision: 4, follow: true })
    expect(screen.getAllByRole('switch', { checked: true })).toHaveLength(2)
    expect(screen.getByText(t('share.version', { n: '5' }))).toBeDefined()
    expect(screen.getByText(t('share.version', { n: '9' }))).toBeDefined()
    expect(screen.queryByRole('button', { name: en['share.update'] })).toBeNull()
  })

  it('preserves the known revision if absent from the reply and offers creation after the last revocation', async () => {
    const { post } = show(project, Response.json({ ...inspection, items: [receipt] }),
      Response.json({ action: 'update' }), Response.json({ action: 'revoke' }))
    await screen.findByText(en['share.old'])
    fireEvent.click(button(en['share.update']))
    fireEvent.click(button(en['share.update']))
    await screen.findByText(t('share.version', { n: '3' }))
    fireEvent.click(button(en['share.revoke']))
    fireEvent.click(button(en['share.revoke']))
    await screen.findByText(en['share.none'])
    expect(post(2)).toEqual({ action: 'revoke', id: receipt.id, source: project.source, revision: 3, follow: false })
    fireEvent.click(button(en['share.create']))
    expect(screen.getByText(en['share.fixed'])).toBeDefined()
    expect(screen.queryByText(en['share.revoked'])).toBeNull()
  })

  it('shows an empty manager without create controls when the list has no items', async () => {
    show({}, Response.json({}))
    await screen.findByText(en['share.none'])
    expect(screen.queryByRole('button', { name: en['share.create'] })).toBeNull()
  })
})

describe('failed and interrupted requests', () => {
  it.each([
    { error: 'not-publisher', status: 403 },
    { error: 'disabled', status: 403 },
    { error: 'account-changed', status: 409 },
  ])('blocks creation when inspection reports $error', async ({ error, status }) => {
    show(workspace, Response.json({ error }, { status }))
    expect((await screen.findByRole('alert')).textContent).toBe(en['share.blocked'])
    expect(screen.queryByText(en['share.none'])).toBeNull()
    expect(screen.queryByRole('button', { name: en['share.create'] })).toBeNull()
  })

  it.each([
    { error: 'source-unavailable', status: 409, message: en['share.unavailable'] },
    { error: 'too-large', status: 413, message: en['share.large'] },
    { error: 'download-disabled', status: 403, message: en['share.noDownloads'] },
    { error: 'quota', status: 409, message: en['share.quota'] },
    { error: 'invalid-request', status: 400, message: en['share.failed'] },
  ])('explains $error and preserves the draft after failed creation', async ({ error, status, message }) => {
    show(workspace, Response.json(inspection), Response.json({ error }, { status }))
    await screen.findByText(en['share.fixed'])
    moreOptions()
    fireEvent.click(screen.getByRole('switch', { name: en['share.download'] }))
    choose(en['share.code'], 'draft')
    fireEvent.click(button(en['share.create']))
    expect((await screen.findByRole('alert')).textContent).toBe(message)
    expect(screen.getByLabelText<HTMLInputElement>(en['share.code']).value).toBe('draft')
    expect(button(en['share.create']).hasAttribute('disabled')).toBe(false)
    expect(screen.queryByRole('link')).toBeNull()
  })

  it.each([
    { action: en['share.update'], error: 'stale', status: 409 },
    { action: en['share.revoke'], error: 'unavailable', status: 404 },
  ])('retains the original link after a refused $action', async ({ action, error, status }) => {
    show(project, Response.json({ ...inspection, items: [receipt] }), Response.json({ error }, { status }))
    await screen.findByText(en['share.old'])
    fireEvent.click(button(action))
    fireEvent.click(button(action))
    expect((await screen.findByRole('alert')).textContent).toBe(en['share.stale'])
    fireEvent.click(button(en['modal.cancel']))
    expect(screen.getByText(t('share.version', { n: '3' }))).toBeDefined()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('ignores repeated submit and cancel callbacks while creation is pending', async () => {
    const controls = vi.spyOn(primitives, 'Button')
    const creation = Promise.withResolvers<Response>()
    const { request, dismiss } = show(workspace, Response.json(inspection), creation.promise)
    await screen.findByText(en['share.fixed'])
    fireEvent.click(button(en['share.create']))
    for (const name of [en['share.working'], en['modal.cancel']]) {
      expect(button(name).hasAttribute('disabled')).toBe(true)
      // Native disabled buttons suppress clicks. Replay an activation at the callback itself.
      const activate = controls.mock.calls.findLast(([props]) => props.children === name)?.[0].onClick
      if (!activate) throw new Error(`Missing action: ${name}`)
      const queued = render(<button onClick={activate}>Queued activation</button>)
      fireEvent.click(queued.getByText('Queued activation'))
      queued.unmount()
    }
    expect(request).toHaveBeenCalledTimes(2)
    expect(dismiss).not.toHaveBeenCalled()
    await act(async () => { creation.resolve(Response.json({ path })) })
    expect(screen.getByRole('link').getAttribute('href')).toBe(address)
  })

  it('keeps the form open without copying when creation returns no path', async () => {
    const copy = vi.spyOn(primitives, 'writeClipboard')
    show(workspace, Response.json(inspection), Response.json({ id: receipt.id }))
    await screen.findByText(en['share.fixed'])
    fireEvent.click(button(en['share.create']))
    await screen.findByRole('button', { name: en['share.create'] })
    expect(copy).not.toHaveBeenCalled()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('ignores obsolete account lists and reports a failure only for the current lookup', async () => {
    const success = Promise.withResolvers<Response>()
    const failure = Promise.withResolvers<Response>()
    const { request } = show(workspace, Response.json(inspection), success.promise, failure.promise, new Response(null, { status: 503 }))
    await screen.findByText(en['share.fixed'])
    choose(en['share.who'], 'user')
    choose(en['share.who'], 'guest')
    choose(en['share.who'], 'user')
    expect(request.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
    await act(async () => { success.resolve(Response.json(accounts)) })
    expect(screen.queryByRole('option', { name: 'Reader (@reader)' })).toBeNull()
    choose(en['share.who'], 'guest')
    expect(request.mock.calls[2]?.[1]?.signal?.aborted).toBe(true)
    await act(async () => { failure.reject(new Error('late failure')) })
    expect(screen.queryByRole('alert')).toBeNull()
    choose(en['share.who'], 'user')
    expect((await screen.findByRole('alert')).textContent).toBe(en['share.failed'])
    expect(button(en['share.create']).hasAttribute('disabled')).toBe(true)
  })

  it.each(['resolve', 'reject'])('discards late inspection and creation results on file switches (%s)', async (outcome) => {
    const inspect = Promise.withResolvers<Response>()
    const create = Promise.withResolvers<Response>()
    const copy = vi.spyOn(primitives, 'writeClipboard')
    const { request, select } = show(project, inspect.promise, Response.json(inspection), create.promise, Response.json(inspection))
    select(workspace)
    await screen.findByText(en['share.fixed'])
    expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    await act(async () => {
      if (outcome === 'resolve') inspect.resolve(Response.json({ ...inspection, items: [receipt] }))
      else inspect.reject(new Error('disabled'))
    })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText(project.name)).toBeNull()
    moreOptions()
    choose(en['share.code'], 'draft')
    fireEvent.click(button(en['share.create']))
    expect(button(en['share.working']).hasAttribute('disabled')).toBe(true)
    select(project)
    expect(request.mock.calls[2]?.[1]?.signal?.aborted).toBe(true)
    await screen.findByText(en['share.fixed'])
    await act(async () => {
      if (outcome === 'resolve') create.resolve(Response.json({ path }))
      else create.reject(new Error('quota'))
    })
    expect(copy).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('link')).toBeNull()
    choose(en['share.who'], 'guest')
    moreOptions()
    expect(screen.getByLabelText<HTMLInputElement>(en['share.code']).value).toBe('')
  })
})
