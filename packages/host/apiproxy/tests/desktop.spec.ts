/** Interactive desktop methods through real fetch parsing and response validation. */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopApi } from '../src/desktop.ts'
import { RpcId } from '../src/api/rpc.ts'
import type { ApiProxy, RpcError } from '../src/api/index.ts'
import { toFetchHandler } from '../src/fetch/handler.ts'
import { InProcessApiClient } from '../src/fetch/client.ts'
import ComputerUseRegistry, { type ComputerUseAuthorization } from '@deepseek-ai/dsh-computer-use'
import { ComputerUseProviderName } from '@deepseek-ai/dsh-computer-use/brand'

async function fixture() {
  const ctx = new Context(), id = SessionId('pane'), agent = { id } as Agent
  const value = {
    rootSessionId: SessionId('root'), nodeId: 'node', desktop: 'screen', userId: 3, eligible: true, confirmed: false,
    occupancy: { available: true, inUse: false, heldByThisSession: false, queued: 0 }, idleTtlMs: 1_800_000,
  }
  const read = vi.fn(async () => value), set = vi.fn(async () => ({ ...value, confirmed: true }))
  const forbidden: RpcError = { code: 'collaboration-forbidden', message: 'denied', details: { action: 'write', reason: 'forbidden', sessionId: id } }
  const authorize = vi.fn(async (): Promise<{ authority: undefined } | { error: RpcError }> => ({ authority: undefined }))
  const resolve = vi.fn(async (): Promise<{ agent: Agent } | { error: RpcError }> => ({ agent }))
  const agentsGet = vi.fn((want: SessionId) => want === id ? agent : undefined)
  ctx.provide('agents', { get: agentsGet } as never)
  ctx.provide('computerUseAuthorization', { run: async (_execution, operation) => operation(new AbortController().signal), confirmation: { read, set } } satisfies ComputerUseAuthorization)
  let api!: ReturnType<typeof createDesktopApi>
  const fiber = ctx.plugin((inner: Context) => { api = createDesktopApi(inner, { authorize, agent: resolve, signal: signal => signal }) })
  await fiber
  onTestFinished(async () => { await fiber.dispose() })
  const handler = toFetchHandler({ desktop: api } as ApiProxy), client = new InProcessApiClient(handler)
  return { ctx, fiber, api, handler, client, id, agent, value, read, set, authorize, resolve, agentsGet, forbidden }
}

it.each(['headless', 'disabled'] as const)('reports %s availability through the wire and refuses confirmation before the policy', async (unavailableReason) => {
  const f = await fixture()
  await f.ctx.plugin(ComputerUseRegistry)
  const dispose = f.ctx.computerUse.register(ComputerUseProviderName('native'), { unavailableReason })
  onTestFinished(async () => { await dispose(); await f.ctx.fiber.dispose() })
  expect((await f.client.desktop.status({ sessionId: f.id })).result).toEqual({ ok: true, value: { unavailableReason } })
  const saved = await f.client.desktop.confirm({ sessionId: f.id, rootSessionId: f.value.rootSessionId, nodeId: 'node', desktop: 'screen', confirmed: true })
  expect(saved.result).toMatchObject({ ok: false, error: { code: 'desktop-unavailable', details: { reason: unavailableReason } } })
  expect(f.read).not.toHaveBeenCalled()
  expect(f.set).not.toHaveBeenCalled()
  f.authorize.mockResolvedValue({ error: f.forbidden })
  expect((await f.client.desktop.status({ sessionId: f.id })).result).toEqual({ ok: false, error: f.forbidden })
})

it.each(['headless', 'disabled'] as const)('reports %s without installing a desktop registry or consent policy', async (unavailableReason) => {
  const f = await fixture()
  f.ctx.set('computerUseAuthorization', { run: async (_execution, operation) => operation(new AbortController().signal) })
  f.ctx.provide('computerUseEnvironment', { unavailableReason })
  onTestFinished(async () => { await f.ctx.fiber.dispose() })
  expect(f.ctx.get('computerUse')).toBeUndefined()
  expect((await f.client.desktop.status({ sessionId: f.id })).result).toEqual({ ok: true, value: { unavailableReason } })
  const target = { sessionId: f.id, rootSessionId: f.value.rootSessionId, nodeId: 'node', desktop: 'screen', confirmed: true }
  expect((await f.client.desktop.confirm(target)).result).toMatchObject({ ok: false, error: { code: 'desktop-unavailable', details: { reason: unavailableReason } } })
  expect(f.read).not.toHaveBeenCalled()
  expect(f.set).not.toHaveBeenCalled()
  f.authorize.mockResolvedValue({ error: f.forbidden })
  expect((await f.client.desktop.status({ sessionId: f.id })).result).toEqual({ ok: false, error: f.forbidden })
})

it('keeps a configured external desktop available despite a headless local environment', async () => {
  const f = await fixture()
  f.ctx.provide('computerUseEnvironment', { unavailableReason: 'headless' })
  await f.ctx.plugin(ComputerUseRegistry)
  f.ctx.computerUse.register(ComputerUseProviderName('remote'))
  onTestFinished(async () => { await f.ctx.fiber.dispose() })
  expect((await f.client.desktop.status({ sessionId: f.id })).result).toEqual({ ok: true, value: f.value })
  expect(f.read).toHaveBeenCalledOnce()
})

it('routes exact pane and expected target through the real fetch carrier', async () => {
  const f = await fixture()
  expect((await f.client.desktop.status({ sessionId: f.id })).result).toEqual({ ok: true, value: f.value })
  expect((await f.client.desktop.confirm({ sessionId: f.id, ...f.value, confirmed: true })).result.ok).toBe(false)
  const target = { sessionId: f.id, rootSessionId: f.value.rootSessionId, nodeId: 'node', desktop: 'screen', confirmed: true }
  expect((await f.client.desktop.confirm(target)).result).toEqual({ ok: true, value: { ...f.value, confirmed: true } })
  expect(f.set).toHaveBeenCalledWith(f.agent, target, true, expect.any(AbortSignal))
  expect(f.authorize).toHaveBeenCalledWith(f.id, undefined)
})

it.each([
  { method: 'desktop.status', field: 'userId', extra: { userId: 99 } },
  { method: 'desktop.status', field: 'desktop', extra: { desktop: 'screen' } },
  { method: 'desktop.confirm', field: 'confirmed', extra: { rootSessionId: 'root', nodeId: 'node', desktop: 'screen', confirmed: 'yes' } },
])('reports a $field field error in a complete $method request', async ({ method, field, extra }) => {
  const f = await fixture()
  const payload = { sessionId: f.id, ...extra }
  const response = await f.handler.fetch('http://host/api/' + method, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', method, rpcId: 'field-check', payload }),
  })
  const issue = method === 'desktop.confirm' ? { path: [field] } : { keys: [field] }
  expect(await response.json()).toMatchObject({
    rpcId: 'field-check',
    result: { ok: false, error: { code: 'bad-request', message: 'invalid payload for ' + method, details: { issues: [issue] } } },
  })
  expect(f.authorize).not.toHaveBeenCalled()
  expect(f.read).not.toHaveBeenCalled()
  expect(f.set).not.toHaveBeenCalled()
})

it('refuses a private or read-only Session before resolving an Agent or reading confirmation', async () => {
  const f = await fixture()
  f.authorize.mockResolvedValue({ error: f.forbidden })
  expect((await f.client.desktop.status({ sessionId: f.id })).result).toEqual({ ok: false, error: f.forbidden })
  expect(f.resolve).not.toHaveBeenCalled()
  expect(f.read).not.toHaveBeenCalled()
})

it('refuses missing Sessions and authority revoked during the read', async () => {
  const f = await fixture()
  f.resolve.mockResolvedValueOnce({ error: { code: 'session-not-found', message: 'missing', details: { sessionId: f.id } } })
  expect((await f.client.desktop.confirm({ sessionId: f.id, rootSessionId: f.value.rootSessionId, nodeId: 'node', desktop: 'screen', confirmed: true })).result.ok).toBe(false)
  f.authorize.mockResolvedValueOnce({ authority: undefined }).mockResolvedValueOnce({ error: f.forbidden })
  expect((await f.client.desktop.status({ sessionId: f.id })).result).toEqual({ ok: false, error: f.forbidden })
})

it('skips cold Session resolution when a confirmation is cancelled during authorization', async () => {
  const f = await fixture()
  const cancelled = new AbortController()
  f.authorize.mockImplementationOnce(async () => {
    cancelled.abort()
    return { authority: undefined }
  })
  const payload = { sessionId: f.id, rootSessionId: f.value.rootSessionId, nodeId: 'node', desktop: 'screen', confirmed: true }
  const response = await f.api.confirm({ rpcId: RpcId('cancel'), payload }, cancelled.signal)
  expect(response.result).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  expect(f.resolve).not.toHaveBeenCalled()
  expect(f.set).not.toHaveBeenCalled()
})

it('reports no consent for a Session without a live Agent instead of resuming one', async () => {
  const f = await fixture()
  f.agentsGet.mockReturnValue(undefined)
  expect((await f.client.desktop.status({ sessionId: f.id })).result).toEqual({ ok: true, value: null })
  expect(f.resolve).not.toHaveBeenCalled()
  expect(f.read).not.toHaveBeenCalled()
})

it('reports unconfigured consent and refuses saves through the same public methods', async () => {
  const f = await fixture()
  f.ctx.set('computerUseAuthorization', { run: async (_execution, operation) => operation(new AbortController().signal) })
  expect((await f.client.desktop.status({ sessionId: f.id })).result).toEqual({ ok: true, value: null })
  expect((await f.client.desktop.confirm({ sessionId: f.id, rootSessionId: f.value.rootSessionId, nodeId: 'node', desktop: 'screen', confirmed: true })).result.ok).toBe(false)
})

it('awaits cancelled confirmation work during policy disposal and suppresses late results', async () => {
  const f = await fixture(), entered = Promise.withResolvers<undefined>(), finish = Promise.withResolvers<undefined>()
  f.read.mockImplementationOnce(async () => { entered.resolve(undefined); await finish.promise; return f.value })
  const result = f.api.status({ rpcId: RpcId('r'), payload: { sessionId: f.id } })
  await entered.promise
  const closing = f.fiber.dispose()
  finish.resolve(undefined)
  expect((await result).result).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  await closing
})

it('rejects caller cancellation and failed consent reads', async () => {
  const f = await fixture()
  expect((await f.api.status({ rpcId: RpcId('r'), payload: { sessionId: f.id } }, AbortSignal.abort())).result.ok).toBe(false)
  f.read.mockRejectedValueOnce(new Error('denied'))
  expect((await f.client.desktop.status({ sessionId: f.id })).result).toMatchObject({ ok: false, error: { code: 'internal' } })
})

it('omits unavailable previews and clears the withdrawing operator’s selection on revocation', async () => {
  const f = await fixture()
  await f.ctx.plugin(ComputerUseRegistry)
  const read = vi.fn(async () => undefined), clear = vi.fn()
  const dispose = f.ctx.computerUse.register(ComputerUseProviderName('preview'), { preview: { read, clear } })
  onTestFinished(async () => { await dispose(); await f.ctx.fiber.dispose() })
  const user = { ...f.value, confirmed: true }
  f.read.mockResolvedValue(user)
  expect((await f.client.desktop.status({ sessionId: f.id, capturePreview: true })).result)
    .toEqual({ ok: true, value: user })
  expect(read).toHaveBeenCalledExactlyOnceWith(f.agent, user, {}, expect.any(AbortSignal))
  expect(clear).not.toHaveBeenCalled()
  f.set.mockResolvedValue(f.value)
  const target = { sessionId: f.id, rootSessionId: user.rootSessionId, nodeId: user.nodeId, desktop: user.desktop, confirmed: false }
  expect((await f.client.desktop.confirm(target)).result).toEqual({ ok: true, value: f.value })
  expect(clear).toHaveBeenCalledExactlyOnceWith(f.agent, user.userId)
})

it('strips frames on reads and rechecks the interactive operator after authorized capture', async () => {
  const f = await fixture()
  await f.ctx.plugin(ComputerUseRegistry)
  const frame = { id: 'frame-2', mediaType: 'image/webp' as const, data: 'YWJj', capturedAt: 1, app: 'Viewer' }
  const read = vi.fn(async () => ({ intervalMs: 500, frame })), clear = vi.fn()
  f.ctx.computerUse.register(ComputerUseProviderName('preview'), { preview: { read, clear } })
  const payload = { sessionId: f.id, capturePreview: true as const, afterFrame: 'frame-1' }
  expect((await f.client.desktop.status(payload)).result).toEqual({ ok: true, value: f.value })
  expect(read).not.toHaveBeenCalled()
  const user = { ...f.value, confirmed: true }
  f.read.mockResolvedValue(user)
  expect((await f.client.desktop.status({ sessionId: f.id })).result)
    .toEqual({ ok: true, value: { ...user, preview: { intervalMs: 500 } } })
  read.mockResolvedValueOnce({ frame } as never)
  expect((await f.client.desktop.status({ sessionId: f.id })).result).toEqual({ ok: true, value: { ...user, preview: {} } })
  expect((await f.client.desktop.status(payload)).result)
    .toEqual({ ok: true, value: { ...user, preview: { intervalMs: 500, frame } } })
  expect(read).toHaveBeenLastCalledWith(f.agent, user, { after: 'frame-1' }, expect.any(AbortSignal))
  f.read.mockResolvedValueOnce(user).mockResolvedValueOnce({ ...user, confirmed: false })
  expect((await f.client.desktop.status(payload)).result.ok).toBe(false)
  expect(clear).toHaveBeenLastCalledWith(f.agent, user.userId)
  f.read.mockResolvedValueOnce(user).mockResolvedValueOnce({ ...user, userId: 4 })
  expect((await f.client.desktop.status(payload)).result.ok).toBe(false)
  f.authorize.mockResolvedValueOnce({ error: f.forbidden })
  expect((await f.client.desktop.status(payload)).result).toEqual({ ok: false, error: f.forbidden })
})

it('reports the live phase to the reading account and omits it outside a desktop workflow', async () => {
  const f = await fixture()
  const activity = vi.fn<NonNullable<ComputerUseAuthorization['activity']>>(() => ({ phase: 'waiting', position: 2 }))
  f.ctx.set('computerUseAuthorization', { run: async (_execution, operation) => operation(new AbortController().signal),
    confirmation: { read: f.read, set: f.set }, activity } satisfies ComputerUseAuthorization)
  expect((await f.client.desktop.status({ sessionId: f.id })).result)
    .toEqual({ ok: true, value: { ...f.value, activity: { phase: 'waiting', position: 2 } } })
  expect(activity).toHaveBeenCalledWith(f.agent, 3)
  activity.mockReturnValue(undefined)
  expect((await f.client.desktop.status({ sessionId: f.id })).result).toEqual({ ok: true, value: f.value })
})
