/** Real standalone Web rescue behavior with a local Messages upstream and no managed Gateway. */
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FiberState } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import { connectDefaultWeb, webGet, webRequest, withDefaultWeb } from './default-web-process.ts'

const overlay = fileURLToPath(new URL('../../../../config/examples/steward-rescue/cordis.patch.yml', import.meta.url))

it('authenticates, runs a terminal and a direct model request, and restores local history without a Gateway or database', async (test) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-steward-rescue-'))
  test.onTestFinished(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home'), workspace = join(root, 'workspace'), patch = join(root, 'upstream.patch.yml')
  await mkdir(home)
  await mkdir(workspace)
  let listings = 0
  const key = 'rescue-keyless-fixture'
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  let calls = 0
  let imageRequest: { model: string; mediaType: string; thinking: unknown } | undefined
  const server = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { body += chunk })
    request.once('end', () => {
      if (request.headers['x-api-key'] !== key) {
        response.writeHead(401).end()
        return
      }
      if (request.method === 'GET' && request.url?.startsWith('/v1/models')) {
        listings++
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: [{ id: 'fixture-alpha' }, { id: 'fixture-beta' }], has_more: false }))
        return
      }
      calls++
      const sent = JSON.parse(body) as {
        model: string
        thinking?: unknown
        messages: { role: string; content: string | { type: string; source?: { media_type: string; data: string } }[] }[]
      }
      // Title generation can race the prompt. Check the thinking setting on the request carrying the image.
      for (const message of sent.messages) {
        if (message.role !== 'user' || !Array.isArray(message.content)) continue
        const image = message.content.find(block => block.type === 'image')?.source
        if (image && Buffer.from(image.data, 'base64').toString('ascii', 8, 12) === 'WEBP') {
          imageRequest = { model: sent.model, mediaType: image.media_type, thinking: sent.thinking }
        }
      }
      const events = [
        { type: 'message_start', message: { id: 'rescue-response', role: 'assistant', type: 'message', content: [], model: 'fixture-beta', usage: { input_tokens: 3, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'rescue-ready' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ]
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
    })
  })
  test.onTestFinished(() => new Promise<void>((resolve, reject) => {
    server.close((error) => { if (error) reject(error); else resolve() })
    server.closeAllConnections()
  }))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Rescue test upstream did not bind')
  const authorities = ['192.0.2.10:19099', '192.0.2.10:19100', 'rescue.example.test']
  await writeFile(patch, JSON.stringify([
    { id: 'connection', config: { trustedHosts: authorities } },
  ]))
  const sessionId = SessionId('standalone-rescue-session')
  const options = { home, patches: [overlay, patch] }
  // The mock returns the same text for title generation. Only a settled reply proves the turn ran.
  const message: unknown = expect.objectContaining({ role: 'assistant', content: [{ type: 'text', text: 'rescue-ready' }] })
  const data: unknown = expect.objectContaining({ message })
  const event: unknown = expect.objectContaining({ type: 'assistant/message', data })
  const records: unknown = expect.arrayContaining([expect.objectContaining({ event })])
  const replyHistory = { ok: true, value: { records } }
  const receipt = await withDefaultWeb(test, async ({ url, request }) => {
    const anonymous = await webGet(new URL('/api/host.describe', url), test.signal)
    expect(anonymous.status).toBe(401)
    const cookies: string[] = []
    for (const host of authorities) {
      const exchange = await webGet(url, test.signal, { host })
      expect(exchange.status).toBe(303)
      expect(exchange.headers.location).toBe('./')
      const cookie = exchange.headers['set-cookie']?.[0]?.split(';', 1)[0]
      if (cookie === undefined) throw new Error('Rescue entry did not issue its own cookie')
      cookies.push(cookie)
    }
    expect(new Set(cookies.map(cookie => cookie.split('=', 1)[0])).size).toBe(authorities.length)
    for (const host of authorities) {
      expect((await webGet(new URL('/', url), test.signal, { host, cookie: cookies.join('; ') })).status).toBe(200)
    }
    expect((await webGet(new URL('/', url), test.signal, { host: authorities[0]!, cookie: cookies[1]! })).status).toBe(401)
    expect((await webGet(new URL('/api/host.describe', url), test.signal,
      { host: authorities[0]!, cookie: cookies[0]!, origin: 'https://untrusted.example.test' })).status).toBe(403)
    expect((await webGet(url, test.signal, { host: 'unconfigured.example.test' })).status).toBe(403)
    const { post, rpc } = await connectDefaultWeb(url, test.signal)
    const host = authorities[2]!
    const headers = { host, origin: 'https://' + host, 'content-type': 'application/json', 'x-rescue-models': '1' }
    const send = (body: object, cookie = cookies[2]!, path = '/api/rescue-models') =>
      webRequest(new URL(path, url), test.signal, { method: 'POST', headers: { ...headers, cookie }, body: JSON.stringify(body) })
    const page = await webGet(new URL('/', url), test.signal, { host, cookie: cookies[2]! })
    expect(page.text).toContain('__DSH_RESCUE_MODELS__')
    expect((await send({ op: 'read' }, '')).status).toBe(401)
    expect((await send({ op: 'read' }, cookies[0])).status).toBe(401)
    for (const method of ['settings.describe', 'credentials.describe', 'credentials.set']) {
      const denied = await send({ type: 'client-request', rpcId: 'restricted', method, payload: {} }, cookies[2], '/api/' + method)
      expect(denied.status, method).toBe(403)
    }
    const initial = await send({ op: 'read' })
    expect(initial.status, initial.text).toBe(200)
    const form = JSON.parse(initial.text) as { grant: string }
    expect(form).toMatchObject({ providers: [], writable: true })
    expect(form.grant).toHaveLength(43)
    expect(JSON.stringify(await post('llm.models', {}))).not.toContain('deepseek-official')
    const draft = { api: 'anthropic-messages', baseURL: `http://127.0.0.1:${address.port}` }
    const listed = await send({ op: 'discover', draft: { ...draft, apiKey: key }, grant: form.grant })
    expect(listed.status, listed.text).toBe(200)
    const choices = (JSON.parse(listed.text) as { models: { id: string }[] }).models
    expect(choices.map(item => item.id)).toEqual(['fixture-alpha', 'fixture-beta'])
    expect((await send({ op: 'read' })).text).not.toContain('fixture-beta')
    const selected = { id: choices[1]!.id, input: ['text', 'image'], reasoningEfforts: { off: null, high: 'high' } }
    const save = { op: 'create', id: 'rescue-example', profile: { ...draft, models: [selected] }, key, grant: form.grant }
    expect((await send({ ...save, ref: 'UNRELATED' })).status).toBe(400)
    const saved = await send(save)
    expect(saved.status, saved.text).toBe(200)
    expect(JSON.parse(saved.text)).toEqual({ saved: true })
    expect((await send(save)).status).toBe(403)
    const current = await send({ op: 'read' })
    expect(current.text).not.toContain(key)
    expect(current.text).not.toContain('COHARNESS_RESCUE_')
    const configured = JSON.parse(current.text) as { grant: string }
    expect(configured).toMatchObject({ providers: [{ id: save.id, configured: true, profile: save.profile }] })
    expect((await send({ op: 'discover', grant: configured.grant, draft: { ...draft, provider: save.id } })).status).toBe(200)
    expect(listings).toBe(2)
    const catalog = await post('llm.models', {})
    if (!catalog.ok) throw new Error('Unable to load rescue models')
    const group = catalog.value.groups.find(group => group.id === save.id)
    expect(group?.models).toMatchObject([{ id: 'fixture-beta', inputModalities: ['text', 'image'] }])
    const efforts = group?.models[0]?.reasoning?.efforts.map(effort => effort.id)
    expect(efforts).toEqual(['off', 'high'])
    const roster = await request('roster')
    const forbidden = new Set(['hmr', 'client-hmr', 'plugin-manager', 'plugin-manager-catalog', 'ui-plugin-manager', 'userdoc-gateway'])
    expect(roster.entries.filter(entry => forbidden.has(entry.id) && entry.state === FiberState.ACTIVE)).toEqual([])
    expect(roster.modules.some(file => /gateway-(runtime|execution)/u.test(file))).toBe(false)
    expect(await post('session.create', { sessionId, cwd: workspace })).toMatchObject({ ok: true })
    expect(await post('session.selectModel', {
      sessionId, provider: save.id, model: selected.id, reasoningEffort: 'high',
    })).toMatchObject({ ok: true })
    const terminal = await rpc('terminal/create', { agentId: sessionId, request: { id: 'rescue-terminal', cols: 80, rows: 24 } })
    expect(terminal, JSON.stringify(terminal)).toMatchObject({ ok: true })
    expect(await rpc('terminal/close', { agentId: sessionId, id: 'rescue-terminal' })).toMatchObject({ ok: true })
    expect(await rpc('terminal/list', { sessionId })).toEqual({ ok: true, value: [] })
    expect(await post('session.prompt', { sessionId, mode: 'queue', content: [
      { type: 'image', mediaType: 'image/png', data: png, name: 'rescue.png' },
      { type: 'text', text: 'Report rescue readiness.' },
    ] })).toMatchObject({ ok: true })
    await expect.poll(() => post('session.history', { sessionId }), { timeout: test.task.timeout }).toMatchObject(replyHistory)
    return { anonymousStatus: anonymous.status, disabledServicesActive: [], terminalClosed: true, modelReply: 'rescue-ready',
      rescueModels: { discovered: choices.map(item => item.id), selected: selected.id, configured: true,
        inputs: group?.models[0]?.inputModalities, efforts, imageRequest,
        generalSettingsBlocked: true, grantReplayBlocked: true },
      independentEntries: { count: authorities.length, cookieNamesDistinct: true, crossAuthorityCookieRejected: true,
        crossOriginRequestRejected: true, unknownHostRejected: true } }
  }, options)
  await withDefaultWeb(test, async ({ url }) => {
    const { post } = await connectDefaultWeb(url, test.signal)
    expect(await post('session.history', { sessionId })).toMatchObject(replyHistory)
    const after = await post('llm.models', {})
    if (!after.ok) throw new Error('Unable to reload rescue models')
    expect(after.value.groups.find(group => group.id === 'rescue-example')?.models).toMatchObject([{
      id: 'fixture-beta', inputModalities: ['text', 'image'], reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] },
    }])
  }, options)
  expect(calls).toBeGreaterThan(0)
  const expected: unknown = JSON.parse(await readFile(new URL('./expected/steward-rescue.json', import.meta.url), 'utf8'))
  expect({ ...receipt, localHistoryRestored: true, directUpstreamUsed: true }).toEqual(expected)
})
