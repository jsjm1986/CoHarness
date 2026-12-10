/** Real standalone Web rescue behavior with a local Messages upstream and no managed Gateway. */
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FiberState } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import { connectDefaultWeb, webGet, withDefaultWeb } from './default-web-process.ts'

const overlay = fileURLToPath(new URL('../../../../config/examples/steward-rescue/cordis.patch.yml', import.meta.url))

it('authenticates, runs a terminal and a direct model request, and restores local history without a Gateway or database', async (test) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-steward-rescue-'))
  test.onTestFinished(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home'), workspace = join(root, 'workspace'), patch = join(root, 'upstream.patch.yml')
  await mkdir(home)
  await mkdir(workspace)
  let calls = 0
  const server = createServer((request, response) => {
    request.resume()
    request.once('end', () => {
      calls++
      const events = [
        { type: 'message_start', message: { id: 'rescue-response', model: 'deepseek-v4-pro', usage: { input_tokens: 3, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'rescue-ready' } },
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
    { id: 'llm-deepseek', config: { baseURL: `http://127.0.0.1:${address.port}`, thinking: 'disabled' } },
    { id: 'connection', config: { trustedHosts: authorities } },
  ]))
  const sessionId = SessionId('standalone-rescue-session')
  const options = { home, patches: [overlay, patch] }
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
    const roster = await request('roster')
    const forbidden = new Set(['hmr', 'client-hmr', 'plugin-manager', 'plugin-manager-catalog', 'ui-plugin-manager', 'userdoc-gateway'])
    expect(roster.entries.filter(entry => forbidden.has(entry.id) && entry.state === FiberState.ACTIVE)).toEqual([])
    expect(roster.modules.some(file => /gateway-(runtime|execution)/u.test(file))).toBe(false)
    expect(await post('session.create', { sessionId, cwd: workspace })).toMatchObject({ ok: true })
    expect(await post('session.selectModel', { sessionId, provider: 'deepseek-official', model: 'deepseek-v4-pro' })).toMatchObject({ ok: true })
    const terminal = await rpc('terminal/create', { agentId: sessionId, request: { id: 'rescue-terminal', cols: 80, rows: 24 } })
    expect(terminal, JSON.stringify(terminal)).toMatchObject({ ok: true })
    expect(await rpc('terminal/close', { agentId: sessionId, id: 'rescue-terminal' })).toMatchObject({ ok: true })
    expect(await rpc('terminal/list', { sessionId })).toEqual({ ok: true, value: [] })
    expect(await post('session.prompt', { sessionId, mode: 'queue', content: [{ type: 'text', text: 'Report rescue readiness.' }] })).toMatchObject({ ok: true })
    await expect.poll(async () => JSON.stringify(await post('session.history', { sessionId })).includes('rescue-ready'), { timeout: test.task.timeout }).toBe(true)
    return { anonymousStatus: anonymous.status, disabledServicesActive: [], terminalClosed: true, modelReply: 'rescue-ready',
      independentEntries: { count: authorities.length, cookieNamesDistinct: true, crossAuthorityCookieRejected: true,
        crossOriginRequestRejected: true, unknownHostRejected: true } }
  }, options)
  await withDefaultWeb(test, async ({ url }) => {
    const { post } = await connectDefaultWeb(url, test.signal)
    expect(JSON.stringify(await post('session.history', { sessionId }))).toContain('rescue-ready')
  }, options)
  expect(calls).toBeGreaterThan(0)
  const expected: unknown = JSON.parse(await readFile(new URL('./expected/steward-rescue.json', import.meta.url), 'utf8'))
  expect({ ...receipt, localHistoryRestored: true, directUpstreamUsed: true }).toEqual(expected)
})
