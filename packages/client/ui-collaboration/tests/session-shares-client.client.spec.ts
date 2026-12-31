// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clientSessionKey } from '@deepseek-ai/dsh-client-runtime/client'
import {
  activeShareSummaryFor,
  createBrowserSessionSharesTransport,
  formatLocalizedShareCountdown,
  SessionShareRequestError,
  SessionSharesClient,
  sharedSessionUrl,
  type ExternalShareContext,
  type SessionSharesTransport,
  type SessionShareSummaryEntry,
  type SessionShareView,
} from '../src/client/session-shares-client.ts'
import {
  NODE_ID, NOW, policy, RUNTIME_ID, sampleShare, SESSION_ID, SHARE_ID, shareSnapshot, t,
} from './session-share-fixtures.client.ts'

const HOUR = 3_600_000
const signal = new AbortController().signal

const summaryEntry: SessionShareSummaryEntry = {
  count: 1,
  mode: 'rw',
  soonestExpiresAt: new Date(NOW + HOUR).toISOString(),
  latestExpiresAt: new Date(NOW + HOUR).toISOString(),
  hasGuest: true,
  canRevokeAll: true,
  hasNamedUser: false,
}

const shareContext: ExternalShareContext = {
  shareId: SHARE_ID,
  sessionId: SESSION_ID,
  mode: 'ro',
  audience: 'guest',
  expiresAt: new Date(NOW + HOUR).toISOString(),
  sharerDisplayName: '林工',
  actorDisplayName: '访客',
  runtimeId: RUNTIME_ID,
  nodeId: NODE_ID,
  nodeName: 'mac-mini',
  runtimeKind: 'user',
}

/** Every optional grant field the Gateway may return. */
const fullShare: SessionShareView = sampleShare({
  runtimeKind: 'project',
  projectId: 5,
  projectName: '业务空间',
  audience: 'user',
  targetUserId: 9,
  targetUsername: 'peer',
  targetDisplayName: '外部成员',
  label: '联调',
  revokedAt: new Date(NOW).toISOString(),
  revokeReason: 'manual',
  lastAccessedAt: new Date(NOW).toISOString(),
  active: false,
})

interface SentRequest {
  readonly url: string
  readonly init: RequestInit | undefined
}

/** Transport over a scripted fetch that answers every request with `respond()` and records what was sent. */
function scriptedTransport(respond: () => Response, shareId: string | null = null) {
  const sent: SentRequest[] = []
  const fetcher: typeof fetch = async (input, init) => {
    sent.push({ url: input instanceof Request ? input.url : String(input), init })
    return respond()
  }
  return { sent, transport: createBrowserSessionSharesTransport({ fetcher, shareId, redirectHome: vi.fn() }) }
}

/** Copy `value` with one field replaced by a value of a type no field accepts. */
function corrupt(value: object, field: string): Record<string, unknown> {
  return { ...value, [field]: null }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject })
  return { promise, resolve, reject }
}

function fakeTransport(overrides: Partial<SessionSharesTransport> = {}): SessionSharesTransport {
  return {
    shareId: null,
    loadSummary: async () => ({ policy, sessions: { [SESSION_ID]: summaryEntry } }),
    loadIncoming: async () => [sampleShare()],
    loadForSession: async () => ({ canCreate: true, policy, items: [] }),
    createShare: async () => ({ share: sampleShare(), token: 'dshs_tok', sharePath: '/s/dshs_tok' }),
    revokeAll: async () => 1,
    revokeShare: async () => sampleShare({ active: false }),
    listUsers: async () => [],
    loadShareContext: async () => ({ status: 'active', context: shareContext }),
    leaveShare: async () => {},
    redirectHome: vi.fn(),
    ...overrides,
  }
}

const clients: SessionSharesClient[] = []
/** Create a store whose timers are released by `afterEach` even when the test fails. */
function createClient(overrides: Partial<SessionSharesTransport> = {}): SessionSharesClient {
  const client = new SessionSharesClient(fakeTransport(overrides))
  clients.push(client)
  return client
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})

afterEach(() => {
  for (const client of clients.splice(0)) client.dispose()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

describe('share summary lookup and formatting', () => {
  it('hides indicators without a session, inside a share view, for an empty entry, and for another Runtime', () => {
    const snapshot = shareSnapshot()
    expect(activeShareSummaryFor(snapshot, undefined, RUNTIME_ID)).toBeUndefined()
    expect(activeShareSummaryFor({ ...snapshot, isShareView: true }, SESSION_ID, RUNTIME_ID)).toBeUndefined()
    expect(activeShareSummaryFor(
      shareSnapshot({ summaryBySession: { [SESSION_ID]: { ...summaryEntry, count: 0 } } }), SESSION_ID, RUNTIME_ID,
    )).toBeUndefined()

    const qualified = clientSessionKey({ kind: 'personal', runtimeId: RUNTIME_ID }, SESSION_ID)
    expect(activeShareSummaryFor(snapshot, qualified, RUNTIME_ID)?.count).toBe(1)
    expect(activeShareSummaryFor(snapshot, qualified)?.count).toBe(1)
    expect(activeShareSummaryFor(snapshot, qualified, 'another-runtime')).toBeUndefined()
  })

  it('addresses the personal target when a project grant names no project', () => {
    const target = (share: SessionShareView) => new URL(sharedSessionUrl(share), 'http://gateway').searchParams.get('dshTarget')
    expect(target(sampleShare({ runtimeKind: 'project' }))).toBe('personal')
    expect(target(sampleShare({ runtimeKind: 'project', projectId: 5 }))).toBe('project:5')
  })

  it.each([
    [0, '已到期'],
    [30_000, '不足 1 分钟'],
    [15 * 60_000, '15 分钟'],
    [2 * HOUR, '2 小时'],
    [2 * HOUR + 15 * 60_000, '2 小时 15 分钟'],
    [26 * HOUR, '1 天 2 小时'],
  ])('localizes %d ms of remaining time as %s', (remainingMs, expected) => {
    expect(formatLocalizedShareCountdown(new Date(NOW + remainingMs).toISOString(), NOW, t)).toBe(expected)
  })

  it('treats an unparseable expiry as expired', () => {
    expect(formatLocalizedShareCountdown('not-a-date', NOW, t)).toBe('已到期')
  })
})

describe('browser share transport', () => {
  it('takes the share id from the page URL and ignores a blank or missing one', () => {
    window.history.replaceState(null, '', `/?dshShare=${SHARE_ID}`)
    expect(createBrowserSessionSharesTransport().shareId).toBe(SHARE_ID)
    window.history.replaceState(null, '', '/?dshShare=%20')
    expect(createBrowserSessionSharesTransport().shareId).toBeNull()
    window.history.replaceState(null, '', '/')
    expect(createBrowserSessionSharesTransport().shareId).toBeNull()
  })

  it('has no share id and no navigation outside a browser', () => {
    vi.stubGlobal('window', undefined)
    const transport = createBrowserSessionSharesTransport()
    expect(transport.shareId).toBeNull()
    expect(() => { transport.redirectHome() }).not.toThrow()
  })

  it('navigates to the root page by default when leaving', () => {
    const assign = vi.fn()
    vi.stubGlobal('window', { location: { assign } })
    createBrowserSessionSharesTransport({ shareId: SHARE_ID }).redirectHome()
    expect(assign).toHaveBeenCalledExactlyOnceWith('/')
  })

  it('uses the global fetch when none is injected', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json([]))
    vi.stubGlobal('fetch', fetcher)
    expect(await createBrowserSessionSharesTransport({ shareId: null }).listUsers()).toEqual([])
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('/account/api/users', { credentials: 'same-origin' })
  })

  it.each([204, 404, 501, 503, 500])('reports no summary and no incoming shares on HTTP %d', async (status) => {
    const { transport } = scriptedTransport(() => new Response(null, { status }))
    expect(await transport.loadSummary(signal)).toBeNull()
    expect(await transport.loadIncoming(signal)).toBeNull()
  })

  it('rejects summary and incoming bodies that are not the expected JSON', async () => {
    for (const body of ['not json', '[]', '{}', JSON.stringify({ policy, sessions: [] }), JSON.stringify({ sessions: {} })]) {
      const { transport } = scriptedTransport(() => new Response(body))
      expect(await transport.loadSummary(signal)).toBeNull()
      expect(await transport.loadIncoming(signal)).toBeNull()
    }
  })

  it.each([
    'enabled', 'allowGuestLinks', 'allowPersonalShares', 'allowRwShares', 'maxTtlSeconds', 'defaultTtlSeconds',
  ])('rejects a policy with a malformed %s', async (field) => {
    const { transport } = scriptedTransport(() => Response.json({ policy: corrupt(policy, field), sessions: {}, items: [] }))
    expect(await transport.loadSummary(signal)).toBeNull()
    await expect(transport.loadForSession(SESSION_ID, signal)).rejects.toMatchObject({ status: 502, code: 'invalid-response' })
  })

  it('keeps the policy update timestamp', async () => {
    const dated = { ...policy, updatedAt: new Date(NOW).toISOString() }
    const { transport, sent } = scriptedTransport(() => Response.json({ policy: dated, sessions: {} }))
    expect(await transport.loadSummary(signal)).toEqual({ policy: dated, sessions: {} })
    expect(sent).toEqual([{ url: '/account/api/session-shares/summary', init: { credentials: 'same-origin', signal } }])
  })

  it.each([
    'count', 'mode', 'soonestExpiresAt', 'latestExpiresAt', 'hasGuest', 'hasNamedUser',
  ])('drops only the summary entry with a malformed %s', async (field) => {
    const { transport } = scriptedTransport(() => Response.json({
      policy,
      sessions: { valid: { ...summaryEntry, mode: 'ro' }, broken: corrupt(summaryEntry, field), scalar: 1 },
    }))
    expect((await transport.loadSummary(signal))?.sessions).toEqual({ valid: { ...summaryEntry, mode: 'ro' } })
  })

  it.each([
    'id', 'runtimeId', 'runtimeKind', 'nodeId', 'nodeName', 'sessionId', 'sharerUserId', 'sharerUsername',
    'sharerDisplayName', 'audience', 'mode', 'tokenPrefix', 'hasPasscode', 'expiresAt', 'createdAt', 'accessCount', 'active',
  ])('rejects a grant with a malformed %s from every endpoint', async (field) => {
    const broken = corrupt(sampleShare(), field)
    const { transport } = scriptedTransport(() => Response.json({
      canCreate: true, policy, items: [broken, fullShare], share: broken, token: 'dshs_tok', sharePath: '/s/dshs_tok',
    }))
    expect(await transport.loadIncoming(signal)).toEqual([fullShare])
    expect(await transport.loadForSession(SESSION_ID, signal)).toEqual({ canCreate: true, policy, items: [fullShare] })
    const invalid = { status: 502, code: 'invalid-response' }
    await expect(transport.createShare({ sessionId: SESSION_ID, audience: 'guest', mode: 'ro', ttlSeconds: 300 }))
      .rejects.toMatchObject(invalid)
    await expect(transport.revokeShare(SHARE_ID)).rejects.toMatchObject(invalid)
  })

  it('accepts a grant that omits every optional field', async () => {
    const { sessionTitle: _title, lastAccessorLabel: _label, canRevoke: _permission, ...minimal } = sampleShare()
    const { transport, sent } = scriptedTransport(() => Response.json({ items: [minimal] }))
    expect(await transport.loadIncoming(signal)).toEqual([minimal])
    expect(sent).toEqual([{ url: '/account/api/session-shares/incoming', init: { credentials: 'same-origin', signal } }])
  })

  it.each(['token', 'sharePath'])('rejects a creation receipt without a %s', async (field) => {
    const receipt = { share: sampleShare(), token: 'dshs_tok', sharePath: '/s/dshs_tok' }
    const { transport } = scriptedTransport(() => Response.json(corrupt(receipt, field)))
    await expect(transport.createShare({ sessionId: SESSION_ID, audience: 'guest', mode: 'ro', ttlSeconds: 300 }))
      .rejects.toMatchObject({ status: 502, code: 'invalid-response' })
  })

  it('posts creation and revocation requests and returns the parsed grants', async () => {
    const receipt = { share: fullShare, token: 'dshs_tok', sharePath: '/s/dshs_tok' }
    const { transport, sent } = scriptedTransport(() => Response.json(receipt))
    const input = { sessionId: SESSION_ID, audience: 'user', targetUserId: 9, mode: 'ro', ttlSeconds: 300 } as const
    expect(await transport.createShare(input)).toEqual(receipt)
    expect(await transport.revokeShare('id/with slash')).toEqual(fullShare)
    expect(sent).toEqual([
      {
        url: '/account/api/session-shares',
        init: {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input),
        },
      },
      {
        url: '/account/api/session-shares/id%2Fwith%20slash/revoke',
        init: { method: 'POST', credentials: 'same-origin' },
      },
    ])
  })

  it('raises the structured server error from every failing mutation and listing', async () => {
    const { transport } = scriptedTransport(() => Response.json({ error: 'forbidden', message: '无权限' }, { status: 403 }))
    const calls = [
      () => transport.loadForSession(SESSION_ID, signal),
      () => transport.createShare({ sessionId: SESSION_ID, audience: 'guest', mode: 'ro', ttlSeconds: 300 }),
      () => transport.revokeShare(SHARE_ID),
      () => transport.listUsers(),
    ]
    for (const call of calls) {
      const failure = await call().catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(SessionShareRequestError)
      expect(failure).toMatchObject({ name: 'SessionShareRequestError', status: 403, code: 'forbidden', message: '无权限' })
    }
  })

  it.each([
    ['a JSON body without error fields', '{}'],
    ['a scalar JSON body', '1'],
    ['a body that is not JSON', '<html>'],
  ])('derives the error code from the HTTP status for %s', async (_case, body) => {
    const { transport } = scriptedTransport(() => new Response(body, { status: 500 }))
    await expect(transport.revokeShare(SHARE_ID)).rejects.toMatchObject({ status: 500, code: 'http-500', message: 'http-500' })
  })

  it('drops malformed user records and reads a non-array listing as empty', async () => {
    const peer = { id: 9, username: 'peer', displayName: '外部成员' }
    const { transport } = scriptedTransport(() => Response.json([
      peer, corrupt(peer, 'id'), corrupt(peer, 'username'), corrupt(peer, 'displayName'), null,
    ]))
    expect(await transport.listUsers()).toEqual([peer])
    expect(await scriptedTransport(() => Response.json({ users: [peer] })).transport.listUsers()).toEqual([])
  })

  it('reports an error without any request when the page has no share id', async () => {
    const { transport, sent } = scriptedTransport(() => Response.json({}))
    expect(await transport.loadShareContext(signal)).toEqual({ status: 'error' })
    expect(sent).toEqual([])
  })

  it.each([
    [401, 'expired'], [403, 'expired'], [404, 'expired'], [410, 'expired'], [500, 'error'],
  ])('maps share context HTTP %d to %s', async (status, expected) => {
    const { transport } = scriptedTransport(() => new Response(null, { status }), SHARE_ID)
    expect(await transport.loadShareContext(signal)).toEqual({ status: expected })
  })

  it.each(['revoked', 'viewer-disabled', 'expired'])('preserves the %s reason when ending a verified share visit', async (reason) => {
    let active = true
    const { transport } = scriptedTransport(() => active
      ? Response.json({ share: shareContext })
      : Response.json({ error: 'share-unavailable', reason }, { status: 403 }), SHARE_ID)
    const client = createClient(transport)
    await expect(client.loadShareContext()).resolves.toEqual(shareContext)
    active = false
    await expect(client.loadShareContext()).resolves.toBeUndefined()
    expect(client.getSnapshot()).toMatchObject({ shareViewStatus: 'expired', denial: reason })
  })

  it('keeps the generic denial when the Gateway cannot identify the share', async () => {
    const { transport } = scriptedTransport(() => Response.json({ error: 'share-unavailable', reason: 'not-found' }, { status: 403 }), SHARE_ID)
    const client = createClient(transport)
    await client.loadShareContext()
    expect(client.getSnapshot().shareViewStatus).toBe('expired')
    expect(client.getSnapshot()).not.toHaveProperty('denial')
  })

  it('parses the share context with and without its optional fields', async () => {
    const full = {
      ...shareContext, mode: 'rw', audience: 'user', runtimeKind: 'project', sessionTitle: '线上故障排查', label: '联调',
      actorUserId: 9, projectId: 5, projectName: '业务空间',
    }
    for (const context of [shareContext, full]) {
      const { transport, sent } = scriptedTransport(() => Response.json({ share: context }), SHARE_ID)
      expect(await transport.loadShareContext(signal)).toEqual({ status: 'active', context })
      expect(sent).toEqual([{ url: `/share/api/context?dshShare=${SHARE_ID}`, init: { credentials: 'same-origin', signal } }])
    }
  })

  it.each([
    'shareId', 'sessionId', 'mode', 'audience', 'expiresAt', 'sharerDisplayName', 'actorDisplayName',
    'runtimeId', 'nodeId', 'nodeName', 'runtimeKind',
  ])('rejects a share context with a malformed %s', async (field) => {
    const { transport } = scriptedTransport(() => Response.json({ share: corrupt(shareContext, field) }), SHARE_ID)
    expect(await transport.loadShareContext(signal)).toEqual({ status: 'error' })
  })

  it.each(['not json', '{}'])('rejects the share context body %s', async (body) => {
    const { transport } = scriptedTransport(() => new Response(body), SHARE_ID)
    expect(await transport.loadShareContext(signal)).toEqual({ status: 'error' })
  })

  it('posts the leave request and tolerates a network failure', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => { throw new TypeError('offline') })
    const transport = createBrowserSessionSharesTransport({ fetcher, shareId: SHARE_ID })
    await expect(transport.leaveShare()).resolves.toBeUndefined()
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('/share/api/leave', { method: 'POST', credentials: 'same-origin' })
  })
})

describe('SessionSharesClient clock', () => {
  it('advances the sharer clock only while a countdown is visible', async () => {
    const client = createClient()
    const listener = vi.fn()
    client.subscribe(listener)
    vi.advanceTimersByTime(30_000)
    expect(listener).not.toHaveBeenCalled()
    expect(client.getSnapshot().now).toBe(NOW)

    await client.loadSummary()
    listener.mockClear()
    vi.advanceTimersByTime(30_000)
    expect(listener).toHaveBeenCalledOnce()
    expect(client.getSnapshot().now).toBe(NOW + 60_000)
  })

  it('advances the clock for incoming shares alone', async () => {
    const client = createClient()
    await client.loadIncoming()
    vi.advanceTimersByTime(30_000)
    expect(client.getSnapshot().now).toBe(NOW + 30_000)
  })

  it('expires the external view locally when its deadline passes', async () => {
    const context = { ...shareContext, expiresAt: new Date(NOW + 7_000).toISOString() }
    const client = createClient({ shareId: SHARE_ID, loadShareContext: async () => ({ status: 'active', context }) })
    await client.loadShareContext()
    vi.advanceTimersByTime(5_000)
    expect(client.getSnapshot()).toMatchObject({ shareViewStatus: 'active', now: NOW + 5_000 })
    vi.advanceTimersByTime(5_000)
    expect(client.getSnapshot()).toMatchObject({ shareViewStatus: 'expired', now: NOW + 10_000 })
    vi.advanceTimersByTime(5_000)
    expect(client.getSnapshot()).toMatchObject({ shareViewStatus: 'expired', now: NOW + 15_000 })
  })

  it('revalidates an active external view every minute and stops after revocation', async () => {
    const loadShareContext = vi.fn<SessionSharesTransport['loadShareContext']>()
      .mockResolvedValueOnce({ status: 'active', context: shareContext })
      .mockResolvedValue({ status: 'expired' })
    const client = createClient({ shareId: SHARE_ID, loadShareContext })
    await client.loadShareContext()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(loadShareContext).toHaveBeenCalledTimes(2)
    expect(client.getSnapshot().shareViewStatus).toBe('expired')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(loadShareContext).toHaveBeenCalledTimes(2)
  })
})

describe('SessionSharesClient loading', () => {
  it('marks the summary and inbox loaded without data when the server offers none', async () => {
    const client = createClient({ loadSummary: async () => null, loadIncoming: async () => null })
    await client.loadSummary()
    await client.loadIncoming()
    expect(client.getSnapshot()).toMatchObject({
      summaryLoaded: true, summaryBySession: {}, incomingLoaded: true, incomingShares: [],
    })
    expect(client.getSnapshot().policy).toBeUndefined()
  })

  it('keeps earlier data when a refresh fails', async () => {
    const client = createClient({
      loadSummary: vi.fn<SessionSharesTransport['loadSummary']>()
        .mockResolvedValueOnce({ policy, sessions: { [SESSION_ID]: summaryEntry } })
        .mockRejectedValueOnce(new TypeError('offline')),
      loadIncoming: vi.fn<SessionSharesTransport['loadIncoming']>()
        .mockResolvedValueOnce([sampleShare()])
        .mockRejectedValueOnce(new TypeError('offline')),
    })
    await client.loadSummary()
    await client.loadIncoming()
    const before = client.getSnapshot()
    await client.loadSummary()
    await client.loadIncoming()
    expect(client.getSnapshot()).toEqual(before)
  })

  it('settles the loading flags when the first load fails', async () => {
    const fail = async (): Promise<never> => { throw new TypeError('offline') }
    const client = createClient({ loadSummary: fail, loadIncoming: fail })
    await client.loadSummary()
    await client.loadIncoming()
    expect(client.getSnapshot()).toMatchObject({ summaryLoaded: true, incomingLoaded: true })
  })

  it('aborts a superseded request and ignores its late result', async () => {
    const stale = deferred<readonly SessionShareView[] | null>()
    const signals: AbortSignal[] = []
    const client = createClient({
      loadIncoming: (requestSignal) => {
        signals.push(requestSignal)
        return signals.length === 1 ? stale.promise : Promise.resolve([sampleShare({ id: 'fresh' })])
      },
    })
    const first = client.loadIncoming()
    await client.loadIncoming()
    expect(signals.map(entry => entry.aborted)).toEqual([true, false])
    stale.resolve([sampleShare({ id: 'stale' })])
    await first
    expect(client.getSnapshot().incomingShares.map(share => share.id)).toEqual(['fresh'])
  })

  it.each(['resolve', 'reject'] as const)('publishes nothing when disposed before in-flight requests %s', async (outcome) => {
    const summary = deferred<null>()
    const incoming = deferred<null>()
    const context = deferred<{ status: 'expired' }>()
    const signals: AbortSignal[] = []
    const sharer = createClient({
      loadSummary: (requestSignal) => { signals.push(requestSignal); return summary.promise },
      loadIncoming: (requestSignal) => { signals.push(requestSignal); return incoming.promise },
    })
    const guest = createClient({
      shareId: SHARE_ID,
      loadShareContext: (requestSignal) => { signals.push(requestSignal); return context.promise },
    })
    const before = [sharer.getSnapshot(), guest.getSnapshot()]
    const pending = [sharer.loadSummary(), sharer.loadIncoming(), guest.loadShareContext()]
    sharer.dispose()
    guest.dispose()
    expect(signals.map(entry => entry.aborted)).toEqual([true, true, true])
    if (outcome === 'resolve') {
      summary.resolve(null)
      incoming.resolve(null)
      context.resolve({ status: 'expired' })
    } else {
      for (const request of [summary, incoming, context]) request.reject(new TypeError('aborted'))
    }
    expect(await Promise.all(pending)).toEqual([undefined, undefined, undefined])
    expect(sharer.getSnapshot()).toBe(before[0])
    expect(guest.getSnapshot()).toBe(before[1])
  })

  it('sends no request that does not belong to the current view or a live store', async () => {
    const loadSummary = vi.fn<SessionSharesTransport['loadSummary']>()
    const loadIncoming = vi.fn<SessionSharesTransport['loadIncoming']>()
    const loadShareContext = vi.fn<SessionSharesTransport['loadShareContext']>()
    const requests = { loadSummary, loadIncoming, loadShareContext }
    const guest = createClient({ ...requests, shareId: SHARE_ID })
    await guest.loadSummary()
    await guest.loadIncoming()
    const sharer = createClient(requests)
    expect(await sharer.loadShareContext()).toBeUndefined()
    sharer.dispose()
    await sharer.loadSummary()
    await sharer.loadIncoming()
    for (const request of Object.values(requests)) expect(request).not.toHaveBeenCalled()
  })

  it('reports a context that is already past its deadline as expired', async () => {
    const context = { ...shareContext, expiresAt: new Date(NOW).toISOString() }
    const client = createClient({ shareId: SHARE_ID, loadShareContext: async () => ({ status: 'active', context }) })
    expect(await client.loadShareContext()).toBeUndefined()
    expect(client.getSnapshot()).toMatchObject({ shareViewStatus: 'expired', shareContext: context })
  })

  it('shows an error when the first context load fails but survives a failed revalidation', async () => {
    const loadShareContext = vi.fn<SessionSharesTransport['loadShareContext']>()
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce({ status: 'active', context: shareContext })
      .mockRejectedValueOnce(new TypeError('offline'))
    const client = createClient({ shareId: SHARE_ID, loadShareContext })
    expect(await client.loadShareContext()).toBeUndefined()
    expect(client.getSnapshot().shareViewStatus).toBe('error')
    expect(await client.loadShareContext()).toEqual(shareContext)
    expect(await client.loadShareContext()).toBeUndefined()
    expect(client.getSnapshot()).toMatchObject({ shareViewStatus: 'error', shareContext })
  })
})

describe('SessionSharesClient commands', () => {
  it('opens no management dialog inside an external share view', () => {
    const client = createClient({ shareId: SHARE_ID })
    client.openDialog(SESSION_ID, '线上故障排查')
    expect(client.getSnapshot().dialogTarget).toBeNull()
  })

  it('publishes nothing for a redundant close or a stale toast id', () => {
    const client = createClient()
    client.showToast('第一条')
    const stale = client.getSnapshot().toast
    client.showToast('第二条', 'error')
    const listener = vi.fn()
    client.subscribe(listener)
    client.closeDialog()
    client.dismissToast(stale?.id ?? 0)
    expect(listener).not.toHaveBeenCalled()
    expect(stale).toMatchObject({ text: '第一条', tone: 'success' })
    expect(client.getSnapshot().toast).toMatchObject({ text: '第二条', tone: 'error' })
  })

  it('ignores commands after disposal, which may run twice', () => {
    const client = createClient()
    client.openDialog(SESSION_ID, '线上故障排查')
    client.showToast('保留')
    const before = client.getSnapshot()
    client.dispose()
    client.dispose()
    expect(vi.getTimerCount()).toBe(0)
    client.closeDialog()
    client.openDialog(SESSION_ID, '另一个')
    client.showToast('忽略')
    client.dismissToast(before.toast?.id ?? 0)
    expect(client.getSnapshot()).toBe(before)
  })

  it('stops notifying an unsubscribed listener', () => {
    const client = createClient()
    const listener = vi.fn()
    const unsubscribe = client.subscribe(listener)
    client.showToast('一')
    unsubscribe()
    client.showToast('二')
    expect(listener).toHaveBeenCalledOnce()
  })

  it('passes the session key and signal through and lists recipients', async () => {
    const loadForSession = vi.fn(async () => ({ canCreate: true, policy, items: [sampleShare()] }))
    const users = [{ id: 9, username: 'peer', displayName: '外部成员' }]
    const client = createClient({ loadForSession, listUsers: async () => users })
    const qualified = clientSessionKey({ kind: 'personal', runtimeId: RUNTIME_ID }, SESSION_ID)
    expect((await client.listForSession(qualified, signal)).items).toHaveLength(1)
    expect(loadForSession).toHaveBeenCalledExactlyOnceWith(qualified, signal)
    expect(await client.listUsers()).toEqual(users)
  })

  it('revokes the server snapshot and refreshes the summary', async () => {
    const revokeAll = vi.fn(async () => 2)
    const loadSummary = vi.fn(async () => ({ policy, sessions: {} }))
    const client = createClient({ revokeAll, loadSummary })
    expect(await client.revokeAllForSession(SESSION_ID)).toBe(2)
    expect(revokeAll).toHaveBeenCalledExactlyOnceWith(SESSION_ID)
    expect(loadSummary).toHaveBeenCalledOnce()
  })

  it('reloads the counts after a failed bulk revocation', async () => {
    const failure = new SessionShareRequestError(403, 'forbidden')
    const loadSummary = vi.fn(async () => null)
    const client = createClient({ revokeAll: async () => { throw failure }, loadSummary })
    await expect(client.revokeAllForSession(SESSION_ID)).rejects.toBe(failure)
    expect(loadSummary).toHaveBeenCalledOnce()
  })

  it('propagates a revocation failure without refreshing the summary', async () => {
    const loadSummary = vi.fn(async () => null)
    const failure = new SessionShareRequestError(403, 'forbidden')
    const client = createClient({ revokeShare: async () => { throw failure }, loadSummary })
    await expect(client.revokeShare(SHARE_ID)).rejects.toBe(failure)
    expect(loadSummary).not.toHaveBeenCalled()
  })
})

it('revokes 101 grants with one runtime-qualified request, independent of list pagination', async () => {
  const { sent, transport } = scriptedTransport(() => Response.json({ revokedCount: 101 }))
  const qualified = clientSessionKey({ kind: 'personal', runtimeId: RUNTIME_ID }, SESSION_ID)
  expect(await transport.revokeAll(qualified)).toBe(101)
  expect(sent).toHaveLength(1)
  expect(sent[0]?.init?.method).toBe('DELETE')
  expect(sent[0]?.url).toContain(SESSION_ID)
  expect(sent[0]?.url).toContain(RUNTIME_ID)
})

it.each([() => new Response(null, { status: 403 }), () => Response.json({ revokedCount: -1 })])(
  'rejects failed or malformed bulk revocations', async (respond) => {
    await expect(scriptedTransport(respond).transport.revokeAll(SESSION_ID)).rejects.toThrow()
  },
)

it('revalidates the share after a transient 503', async () => {
  let count = 0
  const { transport } = scriptedTransport(
    () => (++count === 2 ? new Response(null, { status: 503 }) : Response.json({ share: shareContext })),
    SHARE_ID,
  )
  const client = createClient(transport)
  await client.loadShareContext()
  expect(client.getSnapshot().shareViewStatus).toBe('active')
  await vi.advanceTimersByTimeAsync(60_000)
  expect(client.getSnapshot().shareViewStatus).toBe('error')
  await vi.advanceTimersByTimeAsync(60_000)
  expect(count).toBe(3)
  expect(client.getSnapshot().shareViewStatus).toBe('active')
})

it('expires during revalidation and ignores a late response even if it reports an active grant', async () => {
  const recheck = deferred<{ status: 'active'; context: ExternalShareContext }>()
  const loadShareContext = vi.fn()
    .mockResolvedValueOnce({ status: 'active', context: { ...shareContext, expiresAt: new Date(NOW + 65_000).toISOString() } })
    .mockReturnValue(recheck.promise)
  const client = createClient({ shareId: SHARE_ID, loadShareContext })
  await client.loadShareContext()
  await vi.advanceTimersByTimeAsync(65_000)
  recheck.resolve({ status: 'active', context: shareContext })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(client.getSnapshot().shareViewStatus).toBe('expired')
  expect(loadShareContext).toHaveBeenCalledTimes(2)
})

it('keeps external permissions separate from account changes and ignores superseded revalidation', async () => {
  const prior = deferred<{ status: 'active'; context: ExternalShareContext }>()
  const loadShareContext = vi.fn().mockReturnValueOnce(prior.promise).mockResolvedValue({ status: 'expired' })
  const client = createClient({ shareId: SHARE_ID, loadShareContext })
  const first = client.loadShareContext()
  client.resetAccount(false)
  await client.loadShareContext()
  prior.resolve({ status: 'active', context: shareContext })
  expect(await first).toBeUndefined()
  expect(client.getSnapshot()).toMatchObject({ isShareView: true, shareViewStatus: 'expired' })
})

it('never revokes a guest cookie or redirects from a regular conversation', async () => {
  const leaveShare = vi.fn(async () => {})
  const redirectHome = vi.fn()
  await createClient({ leaveShare, redirectHome }).leaveShare()
  expect(leaveShare).not.toHaveBeenCalled()
  expect(redirectHome).not.toHaveBeenCalled()
})

it('stops automatic and manual retries once the recipient leaves', async () => {
  const loadShareContext = vi.fn().mockResolvedValue({ status: 'error' })
  const leaveShare = vi.fn(async () => {})
  const redirectHome = vi.fn()
  const client = createClient({ shareId: SHARE_ID, loadShareContext, leaveShare, redirectHome })
  await client.loadShareContext()
  await Promise.all([client.leaveShare(), client.leaveShare()])
  expect(leaveShare).toHaveBeenCalledOnce()
  expect(redirectHome).toHaveBeenCalledOnce()
  await client.loadShareContext()
  await vi.advanceTimersByTimeAsync(120_000)
  expect(loadShareContext).toHaveBeenCalledTimes(1)
})

it('keeps a replacement summary in flight after a cancelled read finishes', async () => {
  const stale = deferred<null>()
  const latest = deferred<{ policy: typeof policy; sessions: Record<string, SessionShareSummaryEntry> }>()
  const loadSummary = vi.fn().mockReturnValueOnce(stale.promise).mockReturnValueOnce(latest.promise)
  const client = createClient({ loadSummary })
  const first = client.loadSummary()
  const second = client.loadSummary()
  stale.resolve(null)
  await first
  client.refreshVisibleSummary()
  expect(loadSummary).toHaveBeenCalledTimes(2)
  latest.resolve({ policy, sessions: { [SESSION_ID]: summaryEntry } })
  await second
  expect(client.getSnapshot().summaryBySession[SESSION_ID]).toEqual(summaryEntry)
})

it('drops pending results and stops refreshing on account invalidation', async () => {
  const stale = deferred<{ policy: typeof policy; sessions: Record<string, SessionShareSummaryEntry> }>()
  const loadSummary = vi.fn().mockReturnValueOnce(stale.promise).mockResolvedValue(null)
  const client = createClient({ loadSummary })
  const read = client.loadSummary()
  client.refreshVisibleSummary()
  client.resetAccount(false)
  stale.resolve({ policy, sessions: { [SESSION_ID]: summaryEntry } })
  await read
  await vi.advanceTimersByTimeAsync(120_000)
  client.refreshVisibleSummary()
  expect(client.getSnapshot()).toMatchObject({ summaryBySession: {}, summaryLoaded: false })
  expect(loadSummary).toHaveBeenCalledTimes(1)
  client.resetAccount(true)
  client.refreshVisibleSummary()
  expect(loadSummary).toHaveBeenCalledTimes(2)
})

it('refreshes mixed grants on the first clock tick after the earliest expiry, between periodic reads', async () => {
  const mixed = { ...summaryEntry, count: 2, soonestExpiresAt: new Date(NOW + 325_000).toISOString() }
  const last = { ...summaryEntry, mode: 'ro' as const }
  const loadSummary = vi.fn(async () => ({
    policy, sessions: { [SESSION_ID]: Date.now() < NOW + 325_000 ? mixed : last },
  }))
  const client = createClient({ loadSummary })
  await client.loadSummary()
  await vi.advanceTimersByTimeAsync(300_000)
  expect(activeShareSummaryFor(client.getSnapshot(), SESSION_ID)).toMatchObject({ count: 2, mode: 'rw' })
  loadSummary.mockClear()
  await vi.advanceTimersByTimeAsync(30_000)
  expect(loadSummary).toHaveBeenCalledTimes(1)
  expect(activeShareSummaryFor(client.getSnapshot(), SESSION_ID)).toMatchObject({ count: 1, mode: 'ro' })
})
