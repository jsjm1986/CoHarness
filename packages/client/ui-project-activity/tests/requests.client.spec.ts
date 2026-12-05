/** Account routes retain an explicit Runtime through reads, pagination and generation. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionRuntimeTarget } from '@deepseek-ai/dsh-client-runtime/client'
import { fetchActivity, fetchProgress, generateProgress } from '../src/client/feed.ts'
import { requestUrl } from './fetch-input.ts'

const target = { kind: 'project', projectId: 9,
  runtimeId: '10000000-0000-4000-8000-000000000009' as NonNullable<SessionRuntimeTarget['runtimeId']> } satisfies SessionRuntimeTarget
afterEach(() => { vi.restoreAllMocks() })

describe('project activity account requests', () => {
  it('preserves the exact project allocation and opaque pagination cursor', async () => {
    const signal = new AbortController().signal
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ items: [], nextBefore: 'next' }))
    await expect(fetchActivity('opaque+/%cursor', signal, target, 8)).resolves.toEqual({ items: [], nextBefore: 'next' })
    const [request, options] = (fetcher.mock.calls[0] ?? [])
    const query = new URL(requestUrl(request), 'http://dsh.internal').searchParams
    expect(query.get('before')).toBe('opaque+/%cursor')
    expect(query.get('limit')).toBe('50')
    expect(query.get('member')).toBe('8')
    expect(query.get('dshRuntime')).toBe(target.runtimeId)
    expect(query.get('dshTarget')).toBe('project:9')
    expect(options).toEqual({ credentials: 'same-origin', signal })
  })

  it('reads a roster from the first page independently of the contributors in it', async () => {
    const roster = [{ userId: 8, label: 'Zhou' }]
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ items: [], members: roster }))
      .mockResolvedValueOnce(Response.json({ items: [], members: [null] }))
    const signal = new AbortController().signal
    await expect(fetchActivity(undefined, signal, target)).resolves.toEqual({ items: [], members: roster })
    await expect(fetchActivity(undefined, signal, target)).rejects.toThrow('invalid roster')
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('keeps standalone reads unqualified and sends personal allocations explicitly', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ items: [] }))
    await expect(fetchActivity(undefined, new AbortController().signal, undefined)).resolves.toEqual({ items: [] })
    expect(fetcher.mock.calls[0]?.[0]).toBe('/account/api/activity?limit=50')
    await fetchActivity(undefined, new AbortController().signal, { kind: 'personal', runtimeId: target.runtimeId })
    expect(new URL(requestUrl((fetcher.mock.calls[1] ?? [])[0]), 'http://dsh.internal').searchParams.get('dshTarget')).toBe('personal')
  })

  it.each([403, 503])('reports a refused activity read with HTTP %s', async (status) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status }))
    await expect(fetchActivity(undefined, new AbortController().signal, target)).rejects.toThrow(String(status))
  })

  it('rejects an activity page without an item array and omits a non-string cursor', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ items: null }))
      .mockResolvedValueOnce(Response.json({ items: [], nextBefore: null }))
    await expect(fetchActivity(undefined, new AbortController().signal, target)).rejects.toThrow('invalid page')
    await expect(fetchActivity(undefined, new AbortController().signal, target)).resolves.toEqual({ items: [] })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('accepts anchored messages and unanchored answers and rejects malformed feed rows before navigation', async () => {
    const row = { kind: 'message', sessionId: 'conversation', conversationTitle: null, actorUserId: 8, actorLabel: 'Zhou',
      occurredAt: '2026-10-17T10:00:00Z', seq: 0, text: 'Update' }
    const answer = { ...row, kind: 'answer', conversationTitle: 'Named', seq: null, questionText: 'Choose', outcome: { choice: 1 } }
    const signal = new AbortController().signal
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ items: [row, answer] }))
    await expect(fetchActivity(undefined, signal, target)).resolves.toEqual({ items: [row, answer] })
    for (const items of [[null], [{ ...row, kind: 'other' }], [{ ...row, sessionId: '' }], [{ ...row, sessionId: 1 }],
      [{ ...row, actorLabel: 8 }], [{ ...row, actorUserId: 0 }], [{ ...row, actorUserId: 1.1 }], [{ ...row, actorUserId: '8' }],
      [{ ...row, conversationTitle: {} }], [{ ...row, occurredAt: 'invalid' }], [{ ...row, seq: -1 }], [{ ...row, text: [] }],
      [{ ...answer, questionText: {} }]]) {
      fetcher.mockResolvedValueOnce(Response.json({ items }))
      await expect(fetchActivity(undefined, signal, target)).rejects.toThrow('invalid page')
    }
    fetcher.mockResolvedValueOnce(Response.json(null))
    await expect(fetchActivity(undefined, signal, target)).rejects.toThrow('invalid page')
  })

  it('validates journal status, dates, sections and source citations before publishing the page', async () => {
    const date = '2026-10-17T10:00:00Z'
    const citation = { text: 'Shipped', actor: 'Zhou', sessionId: 'conversation', sessionTitle: 'Work',
      runtimeId: target.runtimeId, seq: 0 }
    const sections = { decided: [], done: [citation], doing: [{ text: 'Preparing' }], blocked: [] }
    const current = { id: 'summary', kind: 'current', generatedAt: date, activityCount: 3, content: { summary: 'Week', sections } }
    const period = { ...current, id: 'week', kind: 'period', periodKey: '2026-W42', periodStart: date,
      periodEnd: date, spansWeeks: true, model: 'digest', content: { sections } }
    const status = { enabled: true, pending: 0, generating: false, canGenerate: true, lastRunAt: date, lastError: 'Recovered' }
    const page = { enabled: true, current, periods: [period], status }
    const signal = new AbortController().signal
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(page))
    await expect(fetchProgress(signal, target)).resolves.toEqual(page)
    const invalidEntries = [null, { ...current, id: 2 }, { ...current, kind: 'other' }, { ...current, activityCount: -1 },
      { ...current, generatedAt: false }, { ...current, periodStart: 0 }, { ...period, periodEnd: 'yesterday' },
      { ...period, periodKey: 7 }, { ...period, model: [] }, { ...period, spansWeeks: 'yes' },
      { ...current, content: null }, { ...current, content: { sections: null } },
      { ...current, content: { summary: {}, sections } }, { ...current, content: { sections: { ...sections, blocked: null } } },
      ...[null, { text: 3 }, { ...citation, seq: -1 }, { ...citation, actor: [] }, { ...citation, sessionId: 3 },
        { ...citation, sessionTitle: {} }, { ...citation, runtimeId: 42 }, { ...citation, runtimeId: 'different-route' }]
        .map(item => ({ ...current, content: { sections: { ...sections, done: [item] } } }))]
    for (const body of [null, { ...page, enabled: 1 }, { ...page, current: null }, { ...page, periods: null },
      { ...page, status: null }, ...invalidEntries.map(entry => ({ ...page, periods: [entry] })),
      ...[{ enabled: 1 }, { pending: -1 }, { generating: 1 }, { canGenerate: 0 }, { lastError: {} }, { lastRunAt: 'missing' }]
        .map(fields => ({ ...page, status: { ...status, ...fields } }))]) {
      fetcher.mockResolvedValueOnce(Response.json(body))
      await expect(fetchProgress(signal, target)).rejects.toThrow('invalid page')
    }
  })

  it.each([400, 404])('presents an unavailable journal for HTTP %s', async (status) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status }))
    await expect(fetchProgress(new AbortController().signal, target)).resolves.toEqual({ enabled: false, periods: [],
      status: { enabled: false, pending: 0, generating: false, canGenerate: false } })
  })

  it('qualifies the journal read and keeps transport refusal visible', async () => {
    const page = { enabled: true, periods: [], status: { enabled: true, pending: 0, generating: false, canGenerate: true } }
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(page))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
    await expect(fetchProgress(new AbortController().signal, target)).resolves.toEqual(page)
    expect(new URL(requestUrl((fetcher.mock.calls[0] ?? [])[0]), 'http://dsh.internal').searchParams.get('dshRuntime')).toBe(target.runtimeId)
    await expect(fetchProgress(new AbortController().signal, target)).rejects.toThrow('503')
  })

  it('posts generation to the same allocation and propagates refusal', async () => {
    const signal = new AbortController().signal
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ started: false, reason: 'generating' }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ started: false }))
    await expect(generateProgress(target, signal)).resolves.toEqual({ started: false, reason: 'generating' })
    const [request, options] = (fetcher.mock.calls[0] ?? [])
    const query = new URL(requestUrl(request), 'http://dsh.internal').searchParams
    expect(query.get('dshRuntime')).toBe(target.runtimeId)
    expect(query.get('dshTarget')).toBe('project:9')
    expect(options).toEqual({ method: 'POST', credentials: 'same-origin', signal })
    await expect(generateProgress(target, signal)).rejects.toThrow('403')
    await expect(generateProgress(target, signal)).rejects.toThrow('invalid generation result')
  })
})
