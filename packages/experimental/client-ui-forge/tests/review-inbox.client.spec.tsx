// @vitest-environment jsdom
/** Explicit account reads, proposal targets, and per-write owner decisions. */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { ChangeRequestSummary } from '@deepseek-ai/dsh-experimental-forge/types'
import { en } from '../src/client/locales.ts'
import { ReviewInbox, type ReviewActions } from '../src/client/ReviewInbox.tsx'
import type { StreamSnapshot } from '../src/client/source.ts'
import { WriteConfirmation } from '../src/client/WriteConfirmation.tsx'
import type { ForgeWriteChannel, ForgeWriteFrame, ForgeWriteId } from '../src/types.ts'
import { snapshot } from './client-fixtures.client.ts'

afterEach(cleanup)
const t = makeTranslate(en)

it('opens only on demand, scopes the query, and keeps each action on the selected URL', async () => {
  const item: ChangeRequestSummary = {
    ...snapshot(4), author: null, viewerRequest: null, viewerReview: null,
    updatedAt: '2026-01-03T00:00:00Z', createdAt: '2026-01-01T00:00:00Z',
  }
  const { host, name, owner, forge } = item.ref.repository
  const open = vi.fn<ReviewActions['open']>(async function* (_query, signal) {
    yield { reading: false, hosts: [{
      host, forge, viewer: 'reviewer', signIn: null, lists: {
        'review-requested': { items: [item], total: 1, fetchedAt: 1, failure: null },
      },
    }] }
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
  const view = render(<ReviewInbox reviews={reviews} repository={item.ref.repository} t={t} openLink={vi.fn()} />)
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
  expect(answer).toHaveBeenCalledExactlyOnceWith('first', true)
  act(() => { store.set(state('second')) })
  fireEvent.keyDown(document, { key: 'Escape' })
  await waitFor(() => { expect(answer).toHaveBeenLastCalledWith('second', false) })
})
