// @vitest-environment jsdom
/** Explicit account reads, proposal targets, and per-write owner decisions. */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { ChangeRequestSummary } from '@deepseek-ai/dsh-experimental-forge/types'
import { en } from '../src/client/locales.ts'
import { ReviewInbox, type ReviewActions } from '../src/client/ReviewInbox.tsx'
import type { StreamSnapshot } from '../src/client/source.ts'
import { WriteConfirmation } from '../src/client/WriteConfirmation.tsx'
import type { ForgeReviewFrame, ForgeWriteChannel, ForgeWriteFrame, ForgeWriteId } from '../src/types.ts'
import { snapshot } from './client-fixtures.client.ts'

afterEach(cleanup)
const t = makeTranslate(en)

function fixture() {
  const item: ChangeRequestSummary = {
    ...snapshot(4), author: null, viewerRequest: null, viewerReview: null,
    updatedAt: '2026-01-03T00:00:00Z', createdAt: '2026-01-01T00:00:00Z',
  }
  const { host, forge } = item.ref.repository
  const frame: ForgeReviewFrame = { reading: false, hosts: [{
    host, forge, viewer: 'reviewer', signIn: null, lists: {
      'review-requested': { items: [item], total: 1, fetchedAt: 1, failure: null },
    },
  }] }
  const open = vi.fn<ReviewActions['open']>(async function* (_query, signal) {
    yield frame
    if (!signal.aborted) await new Promise<true>((resolve) => { signal.addEventListener('abort', () => { resolve(true) }, { once: true }) })
  })
  const reviews: ReviewActions = {
    open, refresh: vi.fn(), attach: vi.fn(async () => true), stage: vi.fn(async () => true),
    description: async () => ({ ok: true, value: {
      body: '<b>Review</b>', labels: [], labelsTruncated: false, images: {}, imagesExpireAt: null, createdAt: item.createdAt,
    } }),
    activity: async () => ({ ok: true, value: { items: [], truncated: false, viewerCanComment: true } }),
    comment: vi.fn(async () => true),
  }
  const openLink = vi.fn()
  const mount = (actions = reviews) =>
    render(<ReviewInbox reviews={actions} repository={item.ref.repository} t={t} openLink={openLink} />)
  return { mount, open, item, reviews, openLink, frame }
}

it('opens only on demand, scopes the query, and keeps each action on the selected URL', async () => {
  const { open, item, reviews, mount } = fixture()
  const { host, name, owner } = item.ref.repository
  const view = mount()
  expect(open).not.toHaveBeenCalled()
  const toggle = view.getByRole('button', { name: en['inbox.title'] })
  fireEvent.click(toggle)
  await view.findByText(/Change 4/u)
  const first = open.mock.calls[0]![1]
  fireEvent.click(view.getByRole('checkbox', { name: en['inbox.repository'] }))
  const author = view.getByLabelText(en['inbox.author'])
  fireEvent.change(author, { target: { value: ' octo ' } })
  fireEvent.keyDown(author, { key: 'Enter' })
  expect(first.aborted).toBe(true)
  expect(open).toHaveBeenLastCalledWith({
    states: ['open'], author: 'octo', order: 'updated', repository: { host, name, owner },
  }, expect.any(AbortSignal))
  fireEvent.click(await view.findByRole('button', { name: en['inbox.attach'] }))
  expect(reviews.attach).toHaveBeenCalledExactlyOnceWith(item.url)
  fireEvent.click(view.getByRole('button', { name: en['inbox.staged'] }))
  await view.findByRole('button', { name: en['review.cancel'] })
  expect(reviews.stage).toHaveBeenCalledExactlyOnceWith(item.url)
  fireEvent.click(view.getByRole('button', { name: en['inbox.more'] }))
  expect((await view.findByText('<b>Review</b>')).textContent).toBe('<b>Review</b>')
  fireEvent.change(view.getByLabelText(en['review.comment']), { target: { value: 'Looks clear' } })
  fireEvent.click(view.getByRole('button', { name: en['review.addComment'] }))
  await waitFor(() => { expect(reviews.comment).toHaveBeenCalledExactlyOnceWith(item.url, 'Looks clear') })
  fireEvent.click(toggle)
  expect(open.mock.calls.at(-1)?.[1].aborted).toBe(true)
})

it('filters cached entries locally, changes the host query only on submission and opens the selected link', async () => {
  const { mount, open, openLink, reviews, item } = fixture()
  const view = mount()
  fireEvent.click(view.getByRole('button', { name: en['inbox.title'] }))
  fireEvent.click(await view.findByText(/Change 4/u))
  expect(openLink).toHaveBeenCalledExactlyOnceWith(item.url)
  const search = view.getByLabelText(en['inbox.search'])
  fireEvent.change(search, { target: { value: 'absent' } })
  expect(view.queryByText(/Change 4/u)).toBeNull()
  fireEvent.change(search, { target: { value: ' CHANGE 4 ' } })
  expect(view.getByText(/Change 4/u)).toBeTruthy()
  fireEvent.change(view.getByRole('combobox', { name: en['inbox.title'] }), { target: { value: 'authored' } })
  expect(view.getByText(en['inbox.empty'])).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: en.refresh }))
  expect(reviews.refresh).toHaveBeenCalledOnce()
  const author = view.getByLabelText(en['inbox.author'])
  fireEvent.change(author, { target: { value: ' octo ' } })
  fireEvent.keyDown(author, { key: 'a' })
  fireEvent.keyDown(author, { key: 'Enter', isComposing: true })
  expect(open).toHaveBeenCalledOnce()
  fireEvent.blur(author)
  fireEvent.change(view.getByLabelText(t('change.stateAria', { state: 'open' })), { target: { value: 'merged' } })
  fireEvent.change(view.getByLabelText(en['inbox.latest']), { target: { value: 'oldest' } })
  expect(open).toHaveBeenLastCalledWith({
    states: ['merged'], author: 'octo', order: 'oldest', repository: null,
  }, expect.any(AbortSignal))
  await view.findByText(en['inbox.empty'])
})

it('retries a closed review stream and discards late account data after collapse', async () => {
  const { mount, open, frame } = fixture()
  const late = Promise.withResolvers<ForgeReviewFrame>()
  open.mockImplementationOnce(() => { throw new Error('offline') })
  open.mockImplementationOnce(async function* () { yield await late.promise })
  const view = mount()
  const toggle = view.getByRole('button', { name: en['inbox.title'] })
  fireEvent.click(toggle)
  expect(await view.findByText(en['toast.refreshFailed'])).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: en.retry }))
  expect(open).toHaveBeenCalledTimes(2)
  fireEvent.click(toggle)
  expect(open.mock.calls[1]![1].aborted).toBe(true)
  await act(async () => { late.resolve(frame) })
  expect(view.queryByText(/Change 4/u)).toBeNull()
  fireEvent.click(toggle)
  expect(await view.findByText(/Change 4/u)).toBeTruthy()
})

it('distinguishes no hosts from sign-in problems and host failures without a sign-in command', async () => {
  const { mount, open } = fixture()
  const next = Promise.withResolvers<ForgeReviewFrame>()
  open.mockImplementationOnce(async function* (_query, signal) {
    yield { hosts: [], reading: false }
    yield await next.promise
    if (!signal.aborted) await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => { resolve() }, { once: true })
    })
  })
  const view = mount()
  fireEvent.click(view.getByRole('button', { name: en['inbox.title'] }))
  await view.findByText(en['inbox.empty'])
  await act(async () => {
    next.resolve({ reading: false, hosts: ['one', 'two'].map(host => ({
      forge: 'gitlab', host, viewer: null, signIn: host === 'one' ? 'glab auth login' : null,
      lists: { 'review-requested': {
        items: null, total: 0, fetchedAt: null, failure: { code: 'unauthenticated', message: 'login required' },
      } },
    })) })
  })
  expect(view.getAllByRole('status')).toHaveLength(2)
  expect(view.getByText('glab auth login')).toBeTruthy()
  expect(view.queryByText(en['inbox.empty'])).toBeNull()
})

it('keeps an unaccepted draft, cancels staging and renders text from a partially available discussion', async () => {
  const { mount, item, reviews } = fixture()
  const stage = vi.fn<ReviewActions['stage']>().mockResolvedValueOnce(false).mockResolvedValue(true)
  const actor = { login: 'author', avatarUrl: null, bot: false }
  const at = item.createdAt
  const view = mount({
    ...reviews, stage, comment: async () => false,
    description: async () => ({ ok: false, error: new RemoteError('forgePanel/review-failed', 'gone', {}) }),
    activity: async () => ({ ok: true, value: {
      truncated: false, viewerCanComment: true, items: [
        { kind: 'merged', actor, at },
        { kind: 'comment', actor, at, body: '', url: null },
        { kind: 'comment', actor, at, body: '<b>Plain text</b>', url: null },
        { kind: 'comment', actor: null, at, body: 'Former user', url: null },
      ],
    } }),
  })
  fireEvent.click(view.getByRole('button', { name: en['inbox.title'] }))
  const select = await view.findByRole('button', { name: en['inbox.staged'] })
  await act(async () => { fireEvent.click(select) })
  expect(view.queryByRole('button', { name: en['review.cancel'] })).toBeNull()
  await act(async () => { fireEvent.click(select) })
  await act(async () => { fireEvent.click(view.getByRole('button', { name: en['review.cancel'] })) })
  expect(stage.mock.calls).toEqual([[item.url], [item.url], [null]])
  const more = view.getByRole('button', { name: en['inbox.more'] })
  fireEvent.click(more)
  expect(await view.findByRole('alert')).toBeTruthy()
  expect(view.getByText('author')).toBeTruthy()
  expect(view.getByText('<b>Plain text</b>')).toBeTruthy()
  expect(view.getByText('Former user')).toBeTruthy()
  fireEvent.change(view.getByLabelText(en['review.comment']), { target: { value: 'keep me' } })
  await act(async () => { fireEvent.click(view.getByRole('button', { name: en['review.addComment'] })) })
  expect(view.getByDisplayValue('keep me')).toBeTruthy()
  fireEvent.click(more)
  expect(view.queryByRole('alert')).toBeNull()
})

it('ignores a closed discussion resolving or rejecting after the next discussion opens', async () => {
  const { mount, reviews } = fixture()
  const first = Promise.withResolvers<Awaited<ReturnType<ReviewActions['activity']>>>()
  const second = Promise.withResolvers<Awaited<ReturnType<ReviewActions['activity']>>>()
  const activity = vi.fn<ReviewActions['activity']>()
    .mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ ok: false, error: new RemoteError('forgePanel/review-failed', 'gone', {}) })
  const view = mount({ ...reviews, activity })
  fireEvent.click(view.getByRole('button', { name: en['inbox.title'] }))
  const more = await view.findByRole('button', { name: en['inbox.more'] })
  for (const index of [0, 1]) {
    fireEvent.click(more)
    fireEvent.click(more)
    expect(activity.mock.calls[index]![1].aborted).toBe(true)
  }
  fireEvent.click(more)
  await view.findByRole('alert')
  fireEvent.click(more)
  fireEvent.click(more)
  await view.findByText('<b>Review</b>')
  await act(async () => {
    first.resolve({ ok: true, value: { truncated: false, items: [], viewerCanComment: true } })
    second.reject(new Error('stale'))
  })
  expect(view.queryByLabelText(en['review.comment'])).toBeNull()
  expect(view.getByRole('alert')).toBeTruthy()
})

it('allows exactly the displayed request and treats dismissal of a new request as refusal', async () => {
  const proposal = {
    host: 'review.example.test', account: 'author', accountId: 7, args: ['--method', 'POST', 'projects/1/notes'],
    body: '{"body":"Please rebase."}', url: 'https://review.example.test/org/tool/-/merge_requests/3',
  }
  const state = (id: string): StreamSnapshot<ForgeWriteFrame | null> => ({
    state: { channel: 'one' as ForgeWriteChannel, prompt: { ...proposal, id: id as ForgeWriteId } }, disconnected: false,
  })
  const store = createSnapshotStore(state('first'))
  const answer = vi.fn(async () => true)
  const view = render(<WriteConfirmation usePrompt={bindSnapshotSelector(store)} answer={answer} t={t} />)
  const dialog = view.getByRole('dialog')
  expect(dialog.textContent).toContain(proposal.body)
  expect(dialog.textContent).toContain(proposal.url)
  const allow = view.getByRole('button', { name: en['write.allow'] })
  fireEvent.click(allow)
  fireEvent.click(allow)
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(answer).toHaveBeenCalledExactlyOnceWith('first', true)
  act(() => { store.set(state('second')) })
  fireEvent.keyDown(document, { key: 'Escape' })
  await waitFor(() => { expect(answer).toHaveBeenLastCalledWith('second', false) })
})

it('shows only a live write, allowing retry after non-delivery or a disconnected answer', async () => {
  const store = createSnapshotStore<StreamSnapshot<ForgeWriteFrame | null>>({ state: null, disconnected: false })
  const answer = vi.fn<(id: ForgeWriteId, allow: boolean) => Promise<boolean>>()
    .mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('disconnected')).mockResolvedValue(true)
  const view = render(<WriteConfirmation usePrompt={bindSnapshotSelector(store)} answer={answer} t={t} />)
  expect(view.queryByRole('dialog')).toBeNull()
  act(() => { store.set({
    state: { channel: 'one' as ForgeWriteChannel, prompt: {
      id: 'without-body' as ForgeWriteId, host: 'review.example.test', account: 'author', accountId: 7,
      args: ['-X', 'DELETE', 'projects/1/notes/2'], body: null, url: 'https://review.example.test/org/tool/-/merge_requests/3',
    } },
    disconnected: false,
  }) })
  expect(view.queryByText(en['write.body'])).toBeNull()
  const allow = view.getByRole('button', { name: en['write.allow'] })
  for (const delivery of [false, false, true]) {
    await act(async () => { fireEvent.click(allow) })
    expect(allow).toHaveProperty('disabled', delivery)
  }
  expect(answer.mock.calls).toEqual(Array(3).fill(['without-body', true]))
  act(() => { store.set({ state: null, disconnected: true }) })
  expect(view.queryByRole('dialog')).toBeNull()
})
