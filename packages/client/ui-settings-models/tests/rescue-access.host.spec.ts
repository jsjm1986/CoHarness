/** Security invariants of the rescue-only endpoint after browser authentication. */
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { MODEL_LISTING_PROTOCOLS, supportsModelListing } from '@deepseek-ai/dsh-llm'
import { settingsNamespace, type SettingsDescriptor } from '@deepseek-ai/dsh-settings'
import { Context } from '@deepseek-ai/cordis'
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http'
import { afterEach, expect, it, vi, type TestContext } from 'vitest'
import { apply } from '../src/index.ts'
import { createRescueAccess, RESCUE_PATH } from '../src/rescue-access.ts'

const modelListing = { protocols: MODEL_LISTING_PROTOCOLS, supports: supportsModelListing }
const ref = 'COHARNESS_RESCUE_DEEPSEEK_API_KEY'
const route = 'rescue-deepseek-official'
const profile = {
  api: 'openai-completions', baseURL: 'https://api.deepseek.com', apiKeyEnv: ref,
  models: [{ id: 'flash', name: 'Flash' }, { id: 'pro' }],
}
const settings = { providers: { [route]: profile } }
const read = { op: 'read' }
const draft = { api: profile.api, baseURL: profile.baseURL, models: profile.models }
const save = (grant: string) => ({ op: 'save', id: route, profile: draft, key: 'test-only', grant })
const descriptor = (providers: object, revision: number) => ({
  ns: settingsNamespace('llm-pi-ai'), revision, schema: {}, user: { providers }, value: { providers },
  applies: 'live' as const, owner: 'deployment' as const, projectWrite: 'never' as const,
})

async function setup(test: TestContext) {
  const credentials = {
    reference: credentialRef,
    describe: vi.fn(async () => ({ configured: false, writable: true })),
    unset: vi.fn(async (_ref: string) => {}),
    set: vi.fn(async (_ref: string, _key: string) => {}),
  }
  const version = { current: 1 }
  const routes = vi.fn<() => object>(() => settings.providers)
  const mutate = vi.fn(async () => {})
  const discoverModels = vi.fn(async (_ns: string, _draft: object, _signal?: AbortSignal) => [{ id: 'alpha' }])
  const describe = vi.fn<() => SettingsDescriptor[]>(() => [descriptor(routes(), version.current)])
  const access = createRescueAccess(credentials, {
    describe, mutate, writable: true,
  }, { discoverModels, modelListing })
  const send = await listen(test, access.handle)
  test.onTestFinished(() => access.dispose())
  return { access, credentials, mutate, describe, routes, discoverModels, version, send, grant: async () => (await send(read)).data.grant }
}

async function listen(test: TestContext, handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) {
  const server = createServer((req, res) => { void handler(req, res) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  test.onTestFinished(async () => {
    await new Promise<void>(resolve => server.close(() => { resolve() }))
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Test server did not bind')
  const port = address.port
  const headers = {
    host: 'rescue.test', origin: 'https://rescue.test', cookie: 'signed=one', 'x-rescue-models': '1',
    'content-type': 'application/json', 'sec-fetch-site': 'same-origin',
  }
  function send(value: unknown, extra: Record<string, string> = {}, path = RESCUE_PATH, method = 'POST', signal?: AbortSignal) {
    return new Promise<{ status: number; data: { grant: string }; text: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method, signal, agent: false, headers: { ...headers, ...extra } }, (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => { text += chunk })
        res.on('end', () => {
          expect(res.headers['cache-control']).toContain('no-store')
          resolve({ status: res.statusCode!, data: JSON.parse(text) as { grant: string }, text })
        })
      })
      req.on('error', reject)
      req.end(typeof value === 'string' ? value : JSON.stringify(value))
    })
  }
  return send
}

afterEach(() => vi.restoreAllMocks())

it('leaves ordinary Web hosts without rescue model administration', () => {
  const ctx = new Context()
  const inject = vi.spyOn(ctx, 'inject')
  apply(ctx)
  apply(ctx, { rescueModels: false })
  expect(inject).not.toHaveBeenCalled()
})

it('registers only the scoped route and page flag, then retires both with the plugin', async (test) => {
  const ctx = new Context()
  const remove = vi.fn(async () => {})
  const handlePrefix = vi.fn((_path: string, _handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) => remove)
  ctx.provide('connection', { http: { handlePrefix } } as never)
  const describe = vi.fn(() => [descriptor(settings.providers, 1)])
  ctx.provide('credentials', { reference: credentialRef, describe: async () => ({ configured: false, writable: true }) } as never)
  ctx.provide('settings', { describe, writable: true } as never)
  ctx.provide('llm', { modelListing } as never)
  ctx.provide('webServer', {} as never)
  const fiber = ctx.plugin({ apply }, { rescueModels: true })
  await fiber.await()
  expect(handlePrefix).toHaveBeenCalledWith(RESCUE_PATH, expect.any(Function), { authority: 'trusted-host' })
  const send = await listen(test, handlePrefix.mock.calls[0]![1])
  expect(await send(read)).toMatchObject({ status: 200, data: { protocols: MODEL_LISTING_PROTOCOLS } })
  expect(describe).toHaveBeenCalledWith({ redactSecrets: true })
  const table: never[] = []
  ctx.emit('webserver/index-inject', table)
  expect(table).toEqual([{ kind: 'global', name: '__DSH_RESCUE_MODELS__', value: true }])
  await fiber.dispose()
  expect(remove).toHaveBeenCalledOnce()
  const empty: never[] = []
  ctx.emit('webserver/index-inject', empty)
  expect(empty).toEqual([])
})

it('limits access to same-origin HTTPS browser posts to the exact path', async (test) => {
  const { send, credentials } = await setup(test)
  for (const headers of [
    { host: '' }, { origin: 'http://rescue.test' }, { cookie: '' }, { authorization: 'Bearer test' },
    { 'x-rescue-models': '' }, { 'sec-fetch-site': 'same-site' }, { 'content-type': 'text/plain' },
  ] as Record<string, string>[]) expect((await send(read, headers)).status).toBe(403)
  expect((await send('', {}, RESCUE_PATH, 'GET')).status).toBe(403)
  expect((await send(read, {}, RESCUE_PATH + '?ref=test')).status).toBe(403)
  expect((await send(read, {}, RESCUE_PATH + '?dshTarget=project%3A1')).status).toBe(403)
  expect(credentials.describe).not.toHaveBeenCalled()
  expect((await send(read, {}, RESCUE_PATH + '?dshTarget=personal')).status).toBe(200)
})

it('starts without a preselected provider and keeps ordinary settings private', async (test) => {
  const { send, routes } = await setup(test)
  routes.mockReturnValue({ other: { ...profile, apiKeyEnv: 'UNRELATED' } })
  const empty = await send(read)
  expect(empty.status).toBe(200)
  expect(empty.data).toMatchObject({ providers: [], writable: true, revision: 1 })
  expect(empty.text).not.toContain('UNRELATED')
  routes.mockReturnValue({ ...settings.providers, other: { ...profile } })
  expect((await send(read)).data).toMatchObject({ providers: [] })
  routes.mockReturnValue({ [route]: { ...profile, baseURL: 'https://elsewhere.example' } })
  expect((await send(read)).data).toMatchObject({ providers: [] })
})

it('rejects malformed input and arbitrary provider, credential and settings edits', async (test) => {
  const { send, grant, credentials, mutate, discoverModels } = await setup(test)
  const token = await grant()
  const update = save(token)
  for (const input of ['{', null, [], 'x'.repeat(262145), { ...read, ref }, { op: 'delete' }, { ...update, key: 'bad key' },
    { ...update, key: null }, { ...update, grant: null }, { ...update, ref: 'OTHER' }, { ...update, id: 'ordinary' },
    { ...update, profile }, { ...update, profile: { ...draft, headers: { x: 'v' } } },
    ...[{ baseURL: 'https://user:pw@host.test' }, { baseURL: 'https://api.test?x=y' }, { baseURL: 'http://remote.test' },
      { api: 'other' }, { displayName: 1 }, { models: null }, { models: [] }, { models: [{}] }, { models: [null] }, { models: [{ id: 'x', headers: {} }] },
      { models: [{ id: 'x' }, { id: 'x' }] }].map(patch => ({ ...update, profile: { ...draft, ...patch } })),
    { op: 'discover', grant: token, draft: { ...draft, apiKeyEnv: ref } },
  ]) expect((await send(input)).status).toBe(400)
  expect(credentials.set).not.toHaveBeenCalled()
  expect(mutate).not.toHaveBeenCalled()
  expect(discoverModels).not.toHaveBeenCalled()
})

it('probes through pi-ai, scopes stored keys to the same URL and protocol and masks upstream errors', async (test) => {
  const { send, grant, discoverModels } = await setup(test)
  const probe = { api: profile.api, baseURL: profile.baseURL, provider: route }
  const token = await grant()
  const request = (patch: object) => send({ op: 'discover', grant: token, draft: { ...probe, ...patch } })
  expect((await request({ provider: 'other' })).status).toBe(403)
  expect((await request({})).data).toEqual({ models: [{ id: 'alpha' }] })
  expect(discoverModels).toHaveBeenLastCalledWith('llm-pi-ai', probe, expect.any(AbortSignal))
  for (const patch of [{ baseURL: 'https://new.example' }, { api: 'openai-responses' }]) {
    expect((await request(patch)).status).toBe(200)
    expect(discoverModels).toHaveBeenLastCalledWith('llm-pi-ai',
      { api: profile.api, baseURL: profile.baseURL, ...patch }, expect.any(AbortSignal))
  }
  discoverModels.mockRejectedValueOnce(new Error('upstream rejected private token'))
  expect(await request({ apiKey: 'draft-key' })).toMatchObject({ status: 502, text: '{}' })
})

it('publishes only the selected models, refuses stale and replayed saves and retires the replaced key', async (test) => {
  const { send, grant, credentials, mutate } = await setup(test)
  const first = await send(read)
  expect(first.text).not.toContain(ref)
  expect(first.data).toMatchObject({ providers: [{ id: route, profile: draft, configured: false, writable: true }] })
  expect(first.data.grant).toHaveLength(43)
  const other = await grant()
  const body = save(first.data.grant)
  expect((await send(body, { cookie: 'signed=two' })).status).toBe(403)
  expect((await send(body)).data).toEqual({ saved: true })
  const generated = credentials.set.mock.calls[0]![0]
  expect(generated).toMatch(/^COHARNESS_RESCUE_[A-F0-9]{32}_API_KEY$/)
  expect(mutate).toHaveBeenCalledWith('llm-pi-ai', [
    { op: 'set', path: ['providers', route], value: { ...profile, apiKeyEnv: generated } },
  ], 1)
  expect(credentials.unset).toHaveBeenCalledWith(ref)
  expect((await send(body)).status).toBe(403)
  expect((await send(save(other))).status).toBe(403)
  credentials.describe.mockResolvedValue({ writable: false, configured: true })
  expect((await send(save(await grant()))).status).toBe(403)
  expect(credentials.set).toHaveBeenCalledOnce()
})

it('does not redirect a stored key or overwrite a provider created by another tab', async (test) => {
  const { send, grant, credentials, mutate, version } = await setup(test)
  const token = await grant()
  const body = save(token)
  expect((await send({ ...body, op: 'create' })).status).toBe(409)
  expect((await send({ ...body, key: undefined, profile: { ...draft, baseURL: 'https://new.example/v1' } })).status).toBe(422)
  version.current++
  expect((await send(body)).status).toBe(409)
  expect(mutate).not.toHaveBeenCalled()
  expect(credentials.set).not.toHaveBeenCalled()
  mutate.mockRejectedValueOnce(new Error('sensitive'))
  expect(await send(save(await grant()))).toMatchObject({ status: 500, text: '{}' })
  expect(credentials.unset).toHaveBeenCalledWith(credentials.set.mock.calls[0]![0])
  expect(credentials.unset).not.toHaveBeenCalledWith(ref)
  expect((await send({ op: 'remove', id: route, grant: await grant() })).status).toBe(200)
  expect(mutate).toHaveBeenLastCalledWith('llm-pi-ai', [{ op: 'unset', path: ['providers', route] }], 2)
  expect(credentials.unset).toHaveBeenLastCalledWith(ref)
})

it('expires authorizations and bounds unattended forms', async (test) => {
  const { send, grant } = await setup(test)
  const expired = await grant()
  const now = Date.now()
  vi.spyOn(Date, 'now').mockReturnValue(now + 600001)
  expect((await send(save(expired))).status).toBe(403)
  const oldest = await grant()
  for (let i = 0; i < 128; ++i) await grant()
  expect((await send(save(oldest))).status).toBe(403)
})

it('rejects reads across a save, drains on teardown and masks storage failures', async (test) => {
  const { send, grant, credentials, access } = await setup(test)
  const body = save(await grant())
  const started = Promise.withResolvers<undefined>()
  const pending = Promise.withResolvers<undefined>()
  const reading = Promise.withResolvers<undefined>()
  const stale = Promise.withResolvers<{ writable: boolean; configured: boolean }>()
  credentials.describe.mockImplementationOnce(() => { reading.resolve(undefined); return stale.promise })
  const earlier = send(read)
  await reading.promise
  credentials.set.mockImplementationOnce(() => { started.resolve(undefined); return pending.promise })
  const saving = send(body)
  await started.promise
  stale.resolve({ configured: false, writable: true })
  expect((await earlier).status).toBe(409)
  expect((await send(body)).status).toBe(409)
  const dispose = access.dispose()
  expect((await send(read)).status).toBe(503)
  pending.reject(new Error(body.key))
  await dispose
  expect(await saving).toMatchObject({ status: 500, text: '{}' })
})

it('keeps deployment routes private and reports unavailable or unreadable settings', async (test) => {
  const { send, describe, credentials } = await setup(test)
  describe.mockReturnValueOnce([])
  expect((await send(read)).status).toBe(503)
  describe.mockReturnValueOnce([{ ...descriptor({}, 1), user: {}, value: {} }])
  expect((await send(read)).data).toMatchObject({ providers: [] })
  describe.mockReturnValueOnce([{ ...descriptor(settings.providers, 1), base: settings }])
  expect((await send(read)).data).toMatchObject({ providers: [] })
  expect(credentials.describe).not.toHaveBeenCalled()
  credentials.describe.mockRejectedValueOnce(new Error('storage diagnostic'))
  expect(await send(read)).toMatchObject({ status: 500, text: '{}' })
})

it('creates an independent provider and preserves tuning only on edits to the same endpoint', async (test) => {
  const { send, grant, credentials, mutate, routes } = await setup(test)
  const id = 'rescue-example'
  const next = { ...draft, displayName: 'Example', baseURL: 'https://models.example/v1' }
  const token = await grant()
  expect((await send({ op: 'remove', id, grant: token })).status).toBe(409)
  expect((await send({ ...save(token), op: 'create', id, profile: next })).status).toBe(200)
  const apiKeyEnv = credentials.set.mock.calls[0]![0]
  expect(mutate).toHaveBeenCalledWith('llm-pi-ai', [
    { op: 'set', path: ['providers', id], value: { ...next, apiKeyEnv } },
  ], 1)
  const compat = { supportsDeveloperRole: false }
  const existing = { ...next, apiKeyEnv, models: [{ id: 'flash', compat }] }
  routes.mockReturnValue({ [id]: existing })
  const update = { op: 'save', id, profile: { ...next, models: [{ id: 'flash' }] } }
  expect((await send({ ...update, grant: await grant() })).status).toBe(200)
  expect(mutate).toHaveBeenLastCalledWith('llm-pi-ai', [
    { op: 'set', path: ['providers', id], value: existing },
  ], 1)
  mutate.mockRejectedValueOnce(new Error('edit conflict'))
  expect((await send({ ...update, grant: await grant() })).status).toBe(500)
  expect(credentials.set).toHaveBeenCalledOnce()
  expect(credentials.unset).not.toHaveBeenCalled()
  expect((await send({ ...save(await grant()), id })).status).toBe(200)
  expect(mutate).toHaveBeenLastCalledWith('llm-pi-ai', [
    { op: 'set', path: ['providers', id], value: { ...draft, apiKeyEnv: credentials.set.mock.calls[1]![0] } },
  ], 1)
  expect(credentials.unset).toHaveBeenCalledWith(apiKeyEnv)
})

it('stops discovery when the browser disconnects before saving a provider', async (test) => {
  const { send, grant, discoverModels } = await setup(test)
  const started = Promise.withResolvers<AbortSignal>()
  const cancelled = Promise.withResolvers<undefined>()
  discoverModels.mockImplementationOnce(async (_ns, _draft, signal) => {
    if (!signal) throw new Error('Expected an abort signal')
    started.resolve(signal)
    signal.addEventListener('abort', () => { cancelled.resolve(undefined) }, { once: true })
    await cancelled.promise
    throw new Error('probe cancelled')
  })
  const controller = new AbortController()
  const response = send({ op: 'discover', draft: { api: draft.api, baseURL: draft.baseURL }, grant: await grant() },
    {}, RESCUE_PATH, 'POST', controller.signal)
  const signal = await started.promise
  controller.abort()
  await expect(response).rejects.toMatchObject({ name: 'AbortError' })
  await cancelled.promise
  expect(signal.aborted).toBe(true)
})

it('does not issue a grant when the service closes during a read', async (test) => {
  const { send, access, credentials } = await setup(test)
  const started = Promise.withResolvers<undefined>()
  const result = Promise.withResolvers<{ configured: boolean; writable: boolean }>()
  credentials.describe.mockImplementationOnce(() => { started.resolve(undefined); return result.promise })
  const pending = send(read)
  await started.promise
  await access.dispose()
  result.resolve({ configured: true, writable: true })
  expect(await pending).toMatchObject({ status: 503, text: '{}' })
})
