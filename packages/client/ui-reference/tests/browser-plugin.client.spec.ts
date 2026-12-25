/**
 * Web reference source coverage: Remote-backed file/session discovery,
 * session retention and initial-open gating, deterministic ordering and
 * labels, quoted-path suppression, pick projections, codec round-trip, and
 * registration lifecycle.
 */
import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import type {
  CandidateRequest, ClientSessionContext, InputTriggerCandidate, InputTriggerSource,
} from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { FileReferenceCandidate } from '@deepseek-ai/dsh-file-reference/types'
import type { SessionReferenceMentionCandidate } from '@deepseek-ai/dsh-session-reference/types'
import { apply, inject } from '../src/client/index.ts'
import { apply as nodeApply } from '../src/index.ts'

const sid = (value: string): SessionId => value as SessionId
const session: ClientSessionContext = { sessionId: sid('target') }
/** The target session's own workspace: candidates in it are the `sameWorkspace` rows. */
const HOME = '/Users/dev'
const CREATED_AT = 1_700_000_000_000
/** Three days after every fixture's createdAt, so age copy is one fixed bucket. */
const NOW = CREATED_AT + 3 * 86_400_000
/** The Host session list dates a row; only a session missing from it falls back to createdAt. */
const UPDATED_AT = NOW - 3_600_000

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})
afterEach(() => { vi.useRealTimers() })

type RemoteEnvelope<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string; details: object } }

type RemoteLookup<T> = (
  agentId: SessionId,
  query: string,
  signal?: AbortSignal,
) => Promise<RemoteEnvelope<T[]>>

function request(
  query: string,
  options: { quoted?: boolean; drilled?: boolean; signal?: AbortSignal } = {},
): CandidateRequest {
  return {
    query,
    quoted: options.quoted ?? false,
    position: 'inline',
    drilled: options.drilled ?? false,
    signal: options.signal ?? new AbortController().signal,
  }
}

interface ListedSummary {
  projectId?: number
  updatedAt: number
  origin?: 'subagent'
  parentId?: SessionId
}

interface OpenFixture {
  openState?: 'open' | 'error'
  openError?: { code: string; message: string; details: object } | null
  /** Resolves when the session's initial history open settles. */
  initialOpen?: () => Promise<unknown>
}

interface RetainedEntry {
  binding: object
  ready: Promise<unknown>
  counts: { total: number; bySource: Map<string, number> }
}

/**
 * Minimal `sessions` face: a shared binding exists while any owner or
 * operation retains it, `using` waits for the fixture's open promise before
 * running, and cancellation during that wait rejects with the abort reason.
 */
class FakeSessions {
  private readonly retained = new Map<SessionId, RetainedEntry>()
  private readonly listed: Record<string, ListedSummary> = {}

  add(id: SessionId, options: { summary?: ListedSummary | undefined; home?: string; open?: OpenFixture } = {}): void {
    const snapshot = { openState: options.open?.openState ?? 'open', openError: options.open?.openError ?? null }
    this.retained.set(id, {
      binding: {
        sessionId: id,
        session: { getSnapshot: () => snapshot },
        ...(options.home === undefined ? {} : {
          hostDescription: { getSnapshot: () => ({ home: options.home }), subscribe: () => () => {} },
        }),
      },
      ready: options.open?.initialOpen?.() ?? Promise.resolve(),
      counts: { total: 0, bySource: new Map() },
    })
    if (options.summary !== undefined) this.listed[id] = options.summary
  }

  binding(id: SessionId): object | undefined {
    const entry = this.retained.get(id)
    return entry !== undefined && entry.counts.total > 0 ? entry.binding : undefined
  }

  /** The long-lived owner whose release unbinds the session. */
  retainFor(id: SessionId): { release: () => void } {
    const entry = this.retained.get(id)
    if (entry === undefined) throw new Error(`session "${id}" was not added`)
    entry.counts.total += 1
    return { release: () => { entry.counts.total -= 1 } }
  }

  async using(
    id: SessionId,
    options: { source: string; signal?: AbortSignal },
    operation: (reference: { sessionId: SessionId; binding: object; ready: Promise<unknown> }) => unknown,
  ): Promise<unknown> {
    const entry = this.retained.get(id)
    if (entry === undefined) throw new Error(`session "${id}" is not retained`)
    entry.counts.total += 1
    entry.counts.bySource.set(options.source, (entry.counts.bySource.get(options.source) ?? 0) + 1)
    const { signal } = options
    try {
      if (signal === undefined) {
        await entry.ready
      } else {
        await Promise.race([entry.ready, new Promise((_, reject) => {
          const abort = () => {
            reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)))
          }
          if (signal.aborted) abort()
          else signal.addEventListener('abort', abort, { once: true })
        })])
      }
      return await operation({ sessionId: id, binding: entry.binding, ready: entry.ready })
    } finally {
      entry.counts.total -= 1
      const left = (entry.counts.bySource.get(options.source) ?? 1) - 1
      if (left > 0) entry.counts.bySource.set(options.source, left)
      else entry.counts.bySource.delete(options.source)
    }
  }

  retainInfo(id: SessionId) {
    const entry = this.retained.get(id)
    return {
      getSnapshot: () => ({
        referenceCount: entry?.counts.total ?? 0,
        retainedBy: Object.fromEntries(entry?.counts.bySource ?? []),
      }),
    }
  }

  readonly list = {
    getSnapshot: () => ({ byId: this.listed as Record<SessionId, ListedSummary> }),
  }

  subagentAddress(id: SessionId) {
    const summary = this.listed[id]
    return summary?.origin === 'subagent' && summary.parentId !== undefined
      ? { parentSessionId: summary.parentId, childSessionId: id, mode: 'continuable' as const }
      : undefined
  }
}

async function bench(
  files: RemoteLookup<FileReferenceCandidate> = vi.fn(() => Promise.resolve({
    ok: true as const,
    value: [
      { path: 'src', kind: 'directory' as const },
      { path: 'docs/a b.md', kind: 'file' as const },
    ],
  })),
  sessions: RemoteLookup<SessionReferenceMentionCandidate> = vi.fn(() => Promise.resolve({
    ok: true as const,
    value: [{
      sessionId: sid('source'),
      label: 'Research',
      cwd: `${HOME}/project`,
      sameWorkspace: false,
      createdAt: CREATED_AT,
      mention: '@[Research](dsh-session:InNvdXJjZSI)',
    }],
  })),
  listed: Record<string, ListedSummary> = {},
  opening: OpenFixture = {},
): Promise<{
  ctx: Context
  fiber: ReturnType<Context['plugin']>
  source: InputTriggerSource
  sessions: FakeSessions
  owner: { release: () => void }
}> {
  const ctx = new Context()
  let source: InputTriggerSource | undefined
  ctx.provide('inputTriggers', {
    registerSource(candidate: InputTriggerSource) {
      source = candidate
      return () => { source = undefined }
    },
  })
  class RemoteService extends Service {
    constructor(serviceCtx: Context) {
      super(serviceCtx, 'remote')
    }
  }
  new RemoteService(ctx)
  ctx.provide('remote.fileReferences', { list: files })
  ctx.provide('remote.sessionReferenceResolver', { candidates: sessions })
  ctx.provide('locale', new LocaleRuntime(ctx))
  const store = new FakeSessions()
  ctx.provide('sessions', store)
  store.add(session.sessionId, { home: HOME, summary: listed[session.sessionId], open: opening })
  for (const [id, summary] of Object.entries(listed)) {
    if (id !== session.sessionId) store.add(sid(id), { summary })
  }
  const owner = store.retainFor(session.sessionId)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  if (source === undefined) throw new Error('reference source was not registered')
  return { ctx, fiber, source, sessions: store, owner }
}

describe('apply', () => {
  it('asks the destination resolver for the exact dragged Session, rechecking access after the lookup', async () => {
    const listed = { target: { updatedAt: 1, projectId: 7 }, source: { updatedAt: 2, projectId: 7 } }
    const { ctx } = await bench(undefined, undefined, listed)
    const request = { source: sid('source'), target: session.sessionId, signal: new AbortController().signal }
    await expect(ctx.bail('conversation/reference-session', request)).resolves.toEqual({
      label: 'Research', mention: '@[Research](dsh-session:InNvdXJjZSI)',
    })
    const pending = ctx.bail('conversation/reference-session', request)
    listed.source.projectId = 8
    await expect(pending).resolves.toBeUndefined()
    await expect(ctx.bail('conversation/reference-session', request)).resolves.toBeUndefined()
  })

  it('declares its services and releases the @ reference registration on disposal', async () => {
    expect(inject).toEqual([
      'inputTriggers', 'locale', 'sessions', 'remote', 'remote.fileReferences',
      'remote.sessionReferenceResolver',
    ])
    const { fiber } = await bench()
    let registered: InputTriggerSource | undefined
    const ctx = new Context()
    ctx.provide('inputTriggers', {
      registerSource(source: InputTriggerSource) {
        registered = source
        return () => { registered = undefined }
      },
    })
    class RemoteService extends Service {
      constructor(serviceCtx: Context) {
        super(serviceCtx, 'remote')
      }
    }
    new RemoteService(ctx)
    ctx.provide('remote.fileReferences', { list: () => Promise.resolve({ ok: true, value: [] }) })
    ctx.provide('remote.sessionReferenceResolver', { candidates: () => Promise.resolve({ ok: true, value: [] }) })
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('sessions', { list: { getSnapshot: () => ({ byId: {} }) } })
    const ownFiber = ctx.plugin({ inject: [...inject], apply })
    await ownFiber.await()
    expect(registered).toMatchObject({ trigger: '@', name: 'reference', showGroupTitle: false })
    await ownFiber.dispose()
    expect(registered).toBeUndefined()
    await fiber.dispose()
  })

  it('the node half applies without host-side behavior', () => {
    expect(() => { nodeApply() }).not.toThrow()
  })
})

describe('candidates', () => {
  it('waits for initial history before both lookups and releases its reference after they settle', async () => {
    const opened = Promise.withResolvers<undefined>()
    const response = Promise.withResolvers<RemoteEnvelope<FileReferenceCandidate[]>>()
    const files = vi.fn(() => response.promise)
    const lookup = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const b = await bench(files, lookup, {}, { initialOpen: () => opened.promise })
    try {
      const pending = b.source.candidates(session, request(''))
      expect(b.sessions.retainInfo(session.sessionId).getSnapshot().retainedBy.referenceCandidates).toBe(1)
      expect(files).not.toHaveBeenCalled()
      expect(lookup).not.toHaveBeenCalled()
      opened.resolve(undefined)
      await vi.waitFor(() => { expect(files).toHaveBeenCalledOnce() })
      expect(lookup).toHaveBeenCalledOnce()
      expect(b.sessions.retainInfo(session.sessionId).getSnapshot().referenceCount).toBe(2)
      response.resolve({ ok: true, value: [] })
      await expect(pending).resolves.toEqual([])
      expect(b.sessions.retainInfo(session.sessionId).getSnapshot().referenceCount).toBe(1)
    } finally {
      opened.resolve(undefined)
      response.resolve({ ok: true, value: [] })
    }
  })

  it.each([true, false])('refuses an unsuccessful history open (reported error: %s)', async (reported) => {
    const error = { code: 'gateway/internal', message: 'history unavailable', details: {} }
    const files = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const lookup = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const b = await bench(files, lookup, {}, { openState: 'error', openError: reported ? error : null })
    await expect(b.source.candidates(session, request(''))).rejects.toThrow(reported ? 'history unavailable' : 'is not open')
    expect(files).not.toHaveBeenCalled()
    expect(lookup).not.toHaveBeenCalled()
    expect(b.sessions.retainInfo(session.sessionId).getSnapshot().referenceCount).toBe(1)
  })

  it('does not reopen a released Session for candidates', async () => {
    const b = await bench()
    b.owner.release()
    await expect(b.source.candidates(session, request(''))).rejects.toThrow('require a retained session')
    expect(b.sessions.binding(session.sessionId)).toBeUndefined()
  })

  it('cancels a query waiting for history without starting either lookup', async () => {
    const opened = Promise.withResolvers<undefined>()
    const controller = new AbortController()
    const files = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const lookup = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const b = await bench(files, lookup, {}, { initialOpen: () => opened.promise })
    try {
      const pending = b.source.candidates(session, request('', { signal: controller.signal }))
      const reason = new Error('query cancelled')
      const rejected = expect(pending).rejects.toBe(reason)
      controller.abort(reason)
      await rejected
      expect(files).not.toHaveBeenCalled()
      expect(lookup).not.toHaveBeenCalled()
      expect(b.sessions.retainInfo(session.sessionId).getSnapshot().referenceCount).toBe(1)
    } finally {
      opened.resolve(undefined)
    }
  })

  it('starts both Remote lookups together and renders files before sessions with stable labels', async () => {
    let releaseFiles!: () => void
    let releaseSessions!: () => void
    const files = vi.fn(() => new Promise<{
      ok: true
      value: { path: string; kind: 'file' | 'directory' }[]
    }>((resolve) => {
      releaseFiles = () => {
        resolve({
          ok: true,
          value: [
            { path: 'src', kind: 'directory' },
            { path: 'docs/a b.md', kind: 'file' },
          ],
        })
      }
    }))
    const sessions = vi.fn(() => new Promise<{
      ok: true
      value: {
        sessionId: SessionId
        label: string
        cwd: string
        sameWorkspace: boolean
        createdAt: number
        mention: string
      }[]
    }>((resolve) => {
      releaseSessions = () => {
        resolve({
          ok: true,
          value: [{
            sessionId: sid('source'),
            label: 'Research',
            cwd: `${HOME}/project`,
            sameWorkspace: false,
            createdAt: CREATED_AT,
            mention: '@[Research](dsh-session:InNvdXJjZSI)',
          }],
        })
      }
    }))
    const { source } = await bench(files, sessions, { source: { updatedAt: UPDATED_AT } })
    const pending = source.candidates(session, request('re'))
    await vi.waitFor(() => { expect(files).toHaveBeenCalledTimes(1) })
    expect(sessions).toHaveBeenCalledTimes(1)
    releaseSessions()
    releaseFiles()
    await expect(pending).resolves.toEqual([
      {
        name: 'src/',
        icon: 'folder',
        section: 'Files & folders',
        value: JSON.stringify({ kind: 'file', fileKind: 'directory', label: 'src', mention: '@src/' }),
        drill: true,
      },
      expect.objectContaining({
        name: 'a b.md',
        description: 'docs',
        icon: 'file',
        section: 'Files & folders',
      }),
      expect.objectContaining({
        name: 'Research',
        description: '~/project · 1h',
        icon: 'session',
        section: 'Sessions',
      }),
    ])
  })

  it('suppresses sessions for an open quoted path and degrades each failed domain independently', async () => {
    const files = vi.fn()
      .mockResolvedValueOnce({
        ok: true as const,
        value: [{ path: 'README.md', kind: 'file' as const }],
      })
      .mockResolvedValueOnce({
        ok: false as const,
        error: { code: 'internal', message: 'file scan failed', details: {} },
      })
    const sessions = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{
        sessionId: sid('source'),
        label: 'Research',
        cwd: `${HOME}/project`,
        sameWorkspace: false,
        createdAt: CREATED_AT,
        mention: '@[Research](dsh-session:InNvdXJjZSI)',
      }],
    }))
    const { source } = await bench(files, sessions)
    const quoted = await source.candidates(session, request('READ', { quoted: true }))
    expect(quoted).toEqual([expect.objectContaining({ name: 'README.md', icon: 'file' })])
    expect(source.onPick({
      candidate: quoted[0]!,
      session,
      position: 'inline',
      via: 'menu',
      action: 'pick',
      span: { start: 0, end: 6, draftRev: 1 },
    })).toEqual({
      insert: {
        source: 'reference',
        ref: '@"README.md"',
        label: 'README.md',
        appearance: 'file',
        clipboardText: '@"README.md"',
      },
    })
    expect(sessions).not.toHaveBeenCalled()
    await expect(source.candidates(session, request('research'))).resolves.toEqual([
      expect.objectContaining({ name: 'Research', icon: 'session' }),
    ])
  })

  it('drops a completed result when the query signal was superseded', async () => {
    const controller = new AbortController()
    const gate = Promise.withResolvers<RemoteEnvelope<FileReferenceCandidate[]>>()
    const files = vi.fn(() => gate.promise)
    const { source } = await bench(files)
    const pending = source.candidates(session, request('', { signal: controller.signal }))
    await vi.waitFor(() => { expect(files).toHaveBeenCalledOnce() })
    controller.abort()
    gate.resolve({ ok: true, value: [] })
    await expect(pending).resolves.toEqual([])
  })

  it('treats Remote failures as empty domains and filters paths that cannot be mentioned', async () => {
    const files = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{ path: 'bad\nname', kind: 'file' as const }],
    }))
    const sessions = vi.fn()
      .mockResolvedValueOnce({
        ok: false as const,
        error: { code: 'internal', message: 'session lookup failed', details: {} },
      })
      .mockResolvedValueOnce({
        ok: false as const,
        error: { code: 'internal', message: 'session lookup failed', details: {} },
      })
    const { source } = await bench(files, sessions)
    await expect(source.candidates(session, request('bad'))).resolves.toEqual([])

    files.mockResolvedValueOnce({
      ok: false as const,
      error: { code: 'internal', message: 'file lookup failed', details: {} },
    } as never)
    await expect(source.candidates(session, request('bad'))).resolves.toEqual([])
  })

  it('labels a session without a cwd and still dates it', async () => {
    const files = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const sessions = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{
        sessionId: sid('same'),
        label: 'same',
        sameWorkspace: false,
        createdAt: CREATED_AT,
        mention: '@[same](dsh-session:InNhbWUi)',
      }],
    }))
    const { source } = await bench(files, sessions)
    await expect(source.candidates(session, request('same'))).resolves.toEqual([
      expect.objectContaining({
        name: 'same',
        description: '(no cwd) · 3d',
      }),
    ])
  })

  it('falls back to the candidate createdAt for a session the Host list does not carry', async () => {
    const files = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const sessions = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{
        sessionId: sid('unlisted'),
        label: 'Unlisted run',
        cwd: `${HOME}/project`,
        sameWorkspace: true,
        createdAt: CREATED_AT,
        mention: '@[Unlisted run](dsh-session:InVubGlzdGVkIg)',
      }],
    }))
    // A row absent from the list has no durable activity time to read.
    const { source } = await bench(files, sessions, { other: { updatedAt: UPDATED_AT } })
    await expect(source.candidates(session, request('unlisted'))).resolves.toEqual([
      expect.objectContaining({ name: 'Unlisted run', description: '3d' }),
    ])
  })

  it('uses current Session titles and groups direct subagents above ordinary Sessions', async () => {
    const files = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const sessions = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [
        {
          sessionId: sid('ordinary'),
          label: 'Ordinary title',
          displayTitle: 'Ordinary title',
          cwd: `${HOME}/project`,
          sameWorkspace: true,
          createdAt: CREATED_AT,
          mention: '@[Ordinary title](dsh-session:Im9yZGluYXJ5Ig)',
        },
        {
          sessionId: sid('worker'),
          label: 'Investigate startup',
          displayTitle: 'researcher',
          cwd: `${HOME}/project`,
          sameWorkspace: true,
          createdAt: CREATED_AT,
          mention: '@[researcher](dsh-session:IndvcmtlciI)',
        },
      ],
    }))
    const { source } = await bench(files, sessions, {
      worker: { updatedAt: UPDATED_AT, origin: 'subagent', parentId: session.sessionId },
      ordinary: { updatedAt: UPDATED_AT },
    })
    const candidates = await source.candidates(session, request('worker'))
    expect(candidates.map(candidate => ({ name: candidate.name, section: candidate.section }))).toEqual([
      { name: 'researcher', section: 'Subagents' },
      { name: 'Ordinary title', section: 'Sessions' },
    ])
    const [candidate] = candidates
    expect(source.onPick({
      candidate: candidate!,
      session,
      position: 'inline',
      via: 'menu',
      action: 'pick',
      span: { start: 0, end: 7, draftRev: 1 },
    })).toEqual({
      insert: {
        source: 'reference',
        ref: '@[researcher](dsh-session:IndvcmtlciI)',
        label: 'researcher',
        appearance: 'session',
        clipboardText: '@[researcher](dsh-session:IndvcmtlciI)',
      },
    })
  })

  it('reads a session opened moments ago as the present, not a zero distance', async () => {
    const files = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const sessions = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{
        sessionId: sid('just-now'),
        label: 'Just now',
        cwd: `${HOME}/project`,
        sameWorkspace: true,
        createdAt: NOW - 1_000,
        mention: '@[Just now](dsh-session:Imp1c3Qtbm93Ig)',
      }],
    }))
    const { source } = await bench(files, sessions, { 'just-now': { updatedAt: NOW - 1_000 } })
    await expect(source.candidates(session, request('just'))).resolves.toEqual([
      expect.objectContaining({ name: 'Just now', description: 'now' }),
    ])
  })

  it('dates a session in the current workspace without repeating that workspace', async () => {
    const files = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const sessions = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{
        sessionId: sid('sibling'),
        label: 'Sibling run',
        cwd: `${HOME}/project`,
        sameWorkspace: true,
        createdAt: CREATED_AT,
        mention: '@[Sibling run](dsh-session:InNpYmxpbmdyIg)',
      }],
    }))
    const { source } = await bench(files, sessions)
    await expect(source.candidates(session, request('sib'))).resolves.toEqual([
      expect.objectContaining({ name: 'Sibling run', description: '3d' }),
    ])
  })
})

describe('directory header', () => {
  it('publishes no header for a query the user typed', async () => {
    const { source } = await bench()
    expect(source.header?.(session, { query: 'src/module1/', quoted: false, drilled: false })).toBeUndefined()
  })

  it('publishes no header until a drilled query names a directory', async () => {
    const { source } = await bench()
    expect(source.header?.(session, { query: 'src', quoted: false, drilled: true })).toBeUndefined()
  })

  it('trails the workspace root down to the directory being listed', async () => {
    const { source } = await bench()
    expect(source.header?.(session, { query: 'src/module1/ind', quoted: false, drilled: true })).toEqual([
      { label: 'Workspace', value: JSON.stringify({ kind: 'file', fileKind: 'directory', label: 'Workspace', mention: '@' }) },
      { label: 'src', value: JSON.stringify({ kind: 'file', fileKind: 'directory', label: 'src', mention: '@src/' }) },
      {
        label: 'module1',
        value: JSON.stringify({ kind: 'file', fileKind: 'directory', label: 'module1', mention: '@src/module1/' }),
        current: true,
      },
    ])
  })

  it('keeps an absolute directory on breadcrumb navigation', async () => {
    const { source } = await bench()
    const crumbs = source.header?.(session, { query: '/project/src/', quoted: false, drilled: true })
    expect(crumbs?.map(crumb => (JSON.parse(crumb.value) as { mention: string }).mention))
      .toEqual(['@', '@/project/', '@/project/src/'])
  })

  it('keeps an open quote across every crumb of a quoted descent', async () => {
    const { source } = await bench()
    const crumbs = source.header?.(session, { query: 'my dir/sub/', quoted: true, drilled: true })
    expect(crumbs?.map(crumb => JSON.parse(crumb.value) as { mention: string }).map(value => value.mention))
      .toEqual(['@"', '@"my dir/', '@"my dir/sub/'])
  })

  it('publishes no header when a segment cannot be written back as mention text', async () => {
    const { source } = await bench()
    expect(source.header?.(session, { query: 'ok/weird/', quoted: false, drilled: true })).toBeUndefined()
  })

  it('returns to a crumb through the same drill outcome a folder row uses', async () => {
    const { source } = await bench()
    const crumbs = source.header?.(session, { query: 'src/module1/', quoted: false, drilled: true })
    expect(source.onPick({
      candidate: { name: 'src', value: crumbs?.[1]?.value ?? '' },
      session,
      position: 'inline',
      via: 'menu',
      action: 'drill',
      span: { start: 0, end: 13, draftRev: 1 },
    })).toEqual({ text: '@src/', continue: true })
  })

  it('drops the row location a drilled listing already shows in its header', async () => {
    const files = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{ path: 'src/module1/index.html', kind: 'file' as const }],
    }))
    const sessions = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const { source } = await bench(files, sessions)
    await expect(source.candidates(session, request('src/module1/', { drilled: true }))).resolves.toEqual([
      expect.objectContaining({ name: 'index.html', icon: 'file' }),
    ])
    const [row] = await source.candidates(session, request('src/module1/', { drilled: true }))
    expect(row).not.toHaveProperty('description')
  })
})

describe('pick and codec', () => {
  const pick = (source: InputTriggerSource, candidate: InputTriggerCandidate, action: 'pick' | 'drill' = 'pick') => source.onPick({
    candidate,
    session,
    position: 'inline',
    via: 'menu',
    action,
    span: { start: 0, end: 1, draftRev: 1 },
  })

  it('closes a quoted directory on pick and keeps it open for descent', async () => {
    const { source } = await bench(async () => ({ ok: true as const, value: [{ path: 'my dir', kind: 'directory' as const }] }))
    const [directory] = await source.candidates(session, request('my'))
    expect(pick(source, directory!, 'drill')).toEqual({ text: '@"my dir/', continue: true })
    expect(pick(source, directory!)).toMatchObject({ insert: {
      ref: '@"my dir/"', clipboardText: '@"my dir/"', appearance: 'folder',
    } })
  })

  it('settles folders as atomic references and drills them explicitly', async () => {
    const { source } = await bench()
    const [directory, file] = await source.candidates(session, request(''))
    expect(directory?.drill).toBe(true)
    expect(file?.drill).toBeUndefined()
    expect(pick(source, directory!)).toEqual({
      insert: {
        source: 'reference',
        ref: '@src/',
        label: 'src/',
        appearance: 'folder',
        clipboardText: '@src/',
      },
    })
    expect(pick(source, directory!, 'drill')).toEqual({ text: '@src/', continue: true })
    expect(pick(source, file!)).toEqual({
      insert: {
        source: 'reference',
        ref: '@"docs/a b.md"',
        label: 'a b.md',
        appearance: 'file',
        clipboardText: '@"docs/a b.md"',
      },
    })
    const [quotedDirectory] = await source.candidates(session, request('', { quoted: true }))
    expect(pick(source, quotedDirectory!, 'drill')).toEqual({ text: '@"src/', continue: true })
  })

  it('inserts sessions as atomic chips whose clipboard and model forms are canonical mentions', async () => {
    const { source } = await bench()
    const candidates = await source.candidates(session, request(''))
    const candidate = candidates.find(item => item.name === 'Research')!
    const mention = '@[Research](dsh-session:InNvdXJjZSI)'
    expect(pick(source, candidate)).toEqual({
      insert: {
        source: 'reference',
        ref: mention,
        label: 'Research',
        appearance: 'session',
        clipboardText: mention,
      },
    })
    expect(source.codec?.clipboardText(mention)).toBe(mention)
    await expect(source.codec?.serialize(mention, new AbortController().signal)).resolves.toBe(mention)
  })

  it('ignores candidates that do not carry a source-owned value', async () => {
    const { source } = await bench()
    expect(pick(source, { name: 'foreign candidate' })).toBeUndefined()
  })
})
