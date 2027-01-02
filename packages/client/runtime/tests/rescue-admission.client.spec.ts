import { afterEach, expect, it, vi } from 'vitest'
import type { RequestPayload } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { Session } from '../src/client/sessions/session.ts'
import { rescueAdmission } from '../src/client/rescue-admission.ts'
import { promptInputProof } from '../src/client/prompt-recovery.ts'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { ApiTransportError } from '@deepseek-ai/dsh-host-apiproxy/client'
import { SessionRuntime } from '../src/client/sessions/service.ts'
import { createTestSessionRuntimePool } from './session-pool-fixture.client.ts'
import { FakeApiClient, err, fakeRemote, ok } from './fake-api.client.ts'

afterEach(() => { vi.unstubAllGlobals() })

const scope = 'a'.repeat(64)
const text = 'check the retained task once'

function fixture() {
  const values = new Map<string, string>()
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  })
  const api = new FakeApiClient()
  const sent: RequestPayload<'session.prompt'>[] = []
  const open = (identity = scope) => new Session('independent' as SessionId, api, fakeRemote(), {
    admission: () => rescueAdmission(api, 1000, identity),
  })
  const send = (session: Session, draft = text) => {
    const echo = session.beginSubmission({ mode: 'queue', text: draft, images: [] })
    return session.prompt([{ type: 'text', text: draft }], 'queue', undefined, echo.requestId)
  }
  api.sessions.prompt = (payload) => {
    sent.push(payload)
    if (sent.length === 1) throw new TypeError('reply disconnected')
    return Promise.resolve(ok({ accepted: true as const }))
  }
  return { api, sent, open, send, values }
}

it('confirms a lost response from the independent Host and permits a later intentional identical message', async () => {
  const { api, open, send, sent, values } = fixture()
  api.sessions.promptStatus = ({ requestId }) => Promise.resolve(ok({
    state: 'accepted' as const, inputProof: promptInputProof(requestId, sent[0]!),
  }))
  const s = open()
  expect((await send(s)).ok).toBe(true)
  expect(sent).toHaveLength(1)
  expect(sent[0]?.durable).toBe(true)
  expect(values.size).toBe(0)
  expect((await send(s)).ok).toBe(true)
  expect(sent).toHaveLength(2)
  expect(sent[1]?.requestId).not.toBe(sent[0]?.requestId)
  s.dispose()
})

it('keeps only a proof across recreation and blocks a changed operator or input before reusing the original id', async () => {
  const { open, send, sent, values } = fixture()
  const first = open()
  expect((await send(first)).ok).toBe(false)
  expect(sent).toHaveLength(1)
  expect(values.size).toBe(1)
  expect([...values.values()][0]).not.toContain(text)
  first.dispose()
  const changed = open('b'.repeat(64))
  expect((await send(changed)).ok).toBe(false)
  changed.dispose()
  const current = open()
  expect((await send(current, 'another task')).ok).toBe(false)
  expect(sent).toHaveLength(1)
  expect((await send(current)).ok).toBe(true)
  expect(sent).toHaveLength(2)
  expect(sent[1]).toEqual(sent[0])
  expect(values.size).toBe(0)
  current.dispose()
})

it('does not resubmit when the receipt proof differs or cannot be read', async () => {
  const { open, api, send, sent } = fixture()
  const s = open()
  api.sessions.promptStatus = () => Promise.resolve(ok({ state: 'accepted' as const, inputProof: '0'.repeat(64) }))
  expect((await send(s)).ok).toBe(false)
  api.sessions.promptStatus = () => Promise.reject(new Error('offline'))
  expect((await send(s)).ok).toBe(false)
  expect(sent).toHaveLength(1)
  s.dispose()
})

it('refuses dispatch without receipt storage while a normal Web session remains out of scope', async () => {
  const { api, open, sent, send } = fixture()
  expect(rescueAdmission(api, 1000, undefined)).toBeUndefined()
  vi.stubGlobal('sessionStorage', undefined)
  const s = open()
  expect((await send(s)).ok).toBe(false)
  expect(sent).toHaveLength(0)
  s.dispose()
})

it('selects rescue on the default personal pool entry without a managed account', async () => {
  const { api } = fixture()
  const ctx = new Context()
  await ctx.plugin(() => {}).await()
  const handle: ConnectionHandle = {
    api, isLoopback: true, interactions: 'none',
    metadataTiming: { requestTimeoutMs: 1000, retryAfterMs: 10 },
    hostDescription: { getSnapshot: () => undefined, subscribe: () => () => {} },
    state: { getSnapshot: () => undefined, subscribe: () => () => {} },
    rpc: { call: () => Promise.reject(new Error('Unexpected RPC')) },
    reconnect: () => {},
    start: () => ({ stop: () => {} }),
  }
  ctx.provide('connection', handle)
  const id = 'pooled' as SessionId
  api.onList = () => Promise.resolve(ok({ items: [{ sessionId: id, updatedAt: 1, running: false, blank: true }] }))
  const base = new SessionRuntime(ctx, api, fakeRemote(api), undefined, { provideService: false, persistSelection: false })
  createTestSessionRuntimePool(ctx, base, handle, fakeRemote(api))
  await base.refresh()
  const reference = base.retain(id, { source: 'workbench' })
  try {
    await reference.ready
    expect(reference.binding.session.hasDurableAdmission?.()).toBe(false)
    vi.stubGlobal('__DSH_RESCUE_RECEIPTS__', scope)
    expect(reference.binding.session.hasDurableAdmission?.()).toBe(true)
  } finally {
    reference.release()
    await ctx.fiber.dispose()
  }
})

it('does not release a request id after a server cancellation with uncertain dispatch', async () => {
  const { open, send, api, values } = fixture()
  const s = open()
  api.sessions.prompt = () => Promise.resolve(err({ code: 'cancelled', message: 'lost', details: {} }))
  expect((await send(s)).ok).toBe(false)
  expect(values.size).toBe(1)
  s.dispose()
})

it('allows editing after a first dispatch was refused before admission', async () => {
  const { open, send, api, values } = fixture()
  const s = open()
  api.sessions.prompt = () => Promise.reject(new ApiTransportError(413, '/api/session.prompt'))
  expect((await send(s)).ok).toBe(false)
  expect(values.size).toBe(0)
  api.sessions.prompt = () => Promise.resolve(err({ code: 'bad-request', message: 'invalid', details: { issues: [] } }))
  expect((await send(s, 'smaller')).ok).toBe(false)
  expect(values.size).toBe(0)
  api.sessions.prompt = () => Promise.resolve(ok({ accepted: true as const }))
  expect((await send(s, 'changed')).ok).toBe(true)
  s.dispose()
})

it('does not erase an uncertain first submission when a later replay is too large', async () => {
  const { open, send, api, values } = fixture()
  const s = open()
  expect((await send(s)).ok).toBe(false)
  const original = [...values.values()]
  expect(original).toHaveLength(1)
  api.sessions.prompt = () => Promise.reject(new ApiTransportError(413, '/api/session.prompt'))
  expect((await send(s)).ok).toBe(false)
  expect([...values.values()]).toEqual(original)
  s.dispose()
})

function rotationRefusal() {
  return Object.assign(new ApiTransportError(403, '/api/session.prompt'), { rescuePromptNotDispatched: true })
}

it('releases only a first prompt refused before dispatch and waits for a new intentional send after rotation', async () => {
  const { open, send, api, values } = fixture()
  const before = open()
  const prompt = vi.fn<typeof api.sessions.prompt>().mockRejectedValueOnce(rotationRefusal())
  api.sessions.prompt = prompt
  expect((await send(before)).ok).toBe(false)
  expect(values.size).toBe(0)
  before.dispose()
  const after = open('b'.repeat(64))
  expect(prompt).toHaveBeenCalledTimes(1)
  prompt.mockResolvedValueOnce(ok({ accepted: true as const }))
  expect((await send(after)).ok).toBe(true)
  expect(prompt).toHaveBeenCalledTimes(2)
  expect(prompt.mock.calls[0]![0].requestId).not.toBe(prompt.mock.calls[1]![0].requestId)
  expect(values.size).toBe(0)
  after.dispose()
})

it('preserves the original proof when rotation refuses a replay', async () => {
  const { open, send, api, values } = fixture()
  const before = open()
  expect((await send(before)).ok).toBe(false)
  const saved = [...values.values()]
  expect(saved).toHaveLength(1)
  const replay = vi.fn<typeof api.sessions.prompt>().mockRejectedValue(rotationRefusal())
  api.sessions.prompt = replay
  expect((await send(before)).ok).toBe(false)
  expect(replay).toHaveBeenCalledTimes(1)
  before.dispose()
  const after = open('b'.repeat(64))
  expect((await send(after)).ok).toBe(false)
  expect(replay).toHaveBeenCalledTimes(1)
  expect([...values.values()]).toEqual(saved)
  after.dispose()
})

it.each([401, 403])('preserves an ambiguous HTTP %i even if a later status request fails', async (status) => {
  const { open, send, api, values } = fixture()
  const before = open()
  api.sessions.prompt = () => Promise.reject(new ApiTransportError(status, '/api/session.prompt'))
  api.sessions.promptStatus = () => Promise.reject(new ApiTransportError(403, '/api/session.promptStatus'))
  expect((await send(before)).ok).toBe(false)
  const saved = [...values.values()]
  expect(saved).toHaveLength(1)
  before.dispose()
  const after = open('b'.repeat(64))
  expect((await send(after)).ok).toBe(false)
  expect([...values.values()]).toEqual(saved)
  after.dispose()
})

it('retains the proof if cancellation wins the race with a refusal', async () => {
  const { open, api, values } = fixture()
  const controller = new AbortController()
  const s = open()
  const echo = s.beginSubmission({ mode: 'queue', text, images: [] })
  api.sessions.prompt = () => {
    controller.abort()
    return Promise.reject(rotationRefusal())
  }
  expect((await s.prompt([{ type: 'text', text }], 'queue', controller.signal, echo.requestId)).ok).toBe(false)
  expect(controller.signal.aborted).toBe(true)
  expect(values.size).toBe(1)
  s.dispose()
})
