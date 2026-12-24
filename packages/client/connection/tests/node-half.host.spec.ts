/** Node half: registers the /api prefix route bridging to the api gateway. */
import { EventEmitter, once } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import { PassThrough, Readable } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { MessageId } from '@deepseek-ai/dsh-llm/brand'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { ApiProxy, HistoryEntry } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { RpcId, type ClientRequest } from '@deepseek-ai/dsh-host-apiproxy/api'
import { requestInteractions } from '@deepseek-ai/dsh-host-apiproxy/api/request-scope'
import type { IndexInjection, WebServer, WebRoute, WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import {
  API_PATH,
  apply,
  HostConnectionService,
  HOST_EVENTS_PATH,
  inject,
  MUX_EVENTS_PATH,
  Config,
  type ConnectionConfig,
  type HostConnectionHandle,
} from '../src/index.ts'
import { provideBrowserCredentials } from './browser-credentials.ts'

/** Structural webServer fake recording both route registries. */
function fakeHttpServer(
  routes: WebRoute[],
  upgrades: WebUpgradeRoute[],
  host = '127.0.0.1',
  protocol: WebServer['protocol'] = 'http:',
): Pick<WebServer, 'register' | 'registerUpgrade' | 'tapIndex' | 'port' | 'host' | 'protocol'> {
  return {
    host,
    protocol,
    register(route) {
      if (routes.some(candidate => candidate.kind === route.kind && candidate.path === route.path)) {
        throw new Error(`duplicate route ${route.path}`)
      }
      routes.push(route)
      return () => { routes.splice(routes.indexOf(route), 1) }
    },
    registerUpgrade(route) {
      upgrades.push(route)
      return () => { upgrades.splice(upgrades.indexOf(route), 1) }
    },
    tapIndex: () => () => {},
    port: 0,
  }
}

/** Bodyless GET carrying the given headers (enough for the trust fence + bridge). */
function fakeRequest(headers: Record<string, string>, url = `${API_PATH}/session.list`): IncomingMessage {
  const request = Readable.from([]) as unknown as IncomingMessage
  Object.assign(request, { url, method: 'GET', headers })
  return request
}

/** JSON POST carrying a complete client-request envelope. */
function fakePost(headers: Record<string, string>, url: string, body: unknown): IncomingMessage {
  const request = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage
  Object.assign(request, { url, method: 'POST', headers: { 'content-type': 'application/json', ...headers } })
  return request
}

/** Raw POST for malformed-body and media-type boundary cases. */
function fakeRawPost(headers: Record<string, string>, url: string, body: string): IncomingMessage {
  const request = Readable.from([Buffer.from(body)]) as unknown as IncomingMessage
  Object.assign(request, { url, method: 'POST', headers })
  return request
}

/** Response recorder compatible with both the fence's short-circuit and the bridge. */
function fakeResponse(): {
  response: ServerResponse
  state: { status?: number; headers?: Record<string, string>; body?: unknown }
} {
  const state: { status?: number; headers?: Record<string, string>; body?: unknown } = {}
  const chunks: Buffer[] = []
  const response = Object.assign(new EventEmitter(), {
    writableEnded: false,
    writeHead(value: number, headers?: Record<string, string>) {
      state.status = value
      if (headers !== undefined) state.headers = headers
      return this
    },
    write(value: string | Uint8Array) { chunks.push(Buffer.from(value)); return true },
    end(this: { writableEnded: boolean }, value?: unknown) {
      if (typeof value === 'string' || value instanceof Uint8Array) chunks.push(Buffer.from(value))
      else if (value !== undefined) throw new TypeError('fake response only accepts string or Uint8Array bodies')
      if (chunks.length > 0) state.body = Buffer.concat(chunks).toString()
      this.writableEnded = true
      return this
    },
  }) as unknown as ServerResponse
  return { response, state }
}

async function mounted(
  config?: ConnectionConfig,
  apiProxy: ApiProxy = {} as unknown as ApiProxy,
  bindHost = '127.0.0.1',
  protocol: WebServer['protocol'] = 'http:',
): Promise<{
  ctx: Context
  routes: WebRoute[]
  upgrades: WebUpgradeRoute[]
  connection: HostConnectionHandle
  dispose: () => Promise<void>
}> {
  const ctx = new Context()
  const routes: WebRoute[] = []
  const upgrades: WebUpgradeRoute[] = []
  provideBrowserCredentials(ctx)
  ctx.provide('webServer', fakeHttpServer(routes, upgrades, bindHost, protocol) as WebServer)
  ctx.provide('apiProxy', apiProxy)
  const fiber = ctx.plugin({ inject: [...inject], apply }, config)
  await fiber.await()
  return {
    ctx,
    routes,
    upgrades,
    connection: ctx.get('connection') as HostConnectionHandle,
    dispose: () => fiber.dispose(),
  }
}

/** Exchange a service's process token for one authority-bound Cookie header. */
function browserCookie(connection: HostConnectionHandle, authority: string): string {
  const url = new URL(connection.authenticatedUrl(`http://${authority}`))
  const exchanged = fakeResponse()
  connection.authorizeIndex(
    fakeRequest({ host: authority }, `${url.pathname}${url.search}`),
    exchanged.response,
  )
  const setCookie = exchanged.state.headers?.['set-cookie']
  if (setCookie === undefined) throw new Error('browser token exchange did not set a cookie')
  return setCookie.split(';', 1)[0]!
}

describe('connection node half', () => {
  it('keeps the root launch URL across Connection reload and cookie key rotation', async () => {
    const installed = await mounted()
    const { ctx } = installed
    const host = '127.0.0.1:3080'
    const base = 'http://' + host
    try {
      const issued = new URL(installed.connection.authenticatedUrl(base))
      const firstCookie = browserCookie(installed.connection, host)
      await installed.dispose()
      await ctx.credentials.deleteRecord(credentialKey('client-connection', 'browser-session'))
      await ctx.plugin({ inject: [...inject], apply }).await()
      const reloaded = ctx.get('connection') as HostConnectionHandle
      expect(reloaded.authenticatedUrl(base)).toBe(issued.href)
      const declined = fakeResponse()
      expect(reloaded.authorizeIndex(fakeRequest({ host, cookie: firstCookie }, '/'), declined.response)).toBe(false)
      expect(declined.state.status).toBe(401)
      const exchanged = fakeResponse()
      expect(reloaded.authorizeIndex(fakeRequest({ host }, issued.pathname + issued.search), exchanged.response)).toBe(false)
      expect(exchanged.state.status).toBe(303)
      const renewed = browserCookie(reloaded, host)
      expect(reloaded.authorizeIndex(fakeRequest({ host, cookie: renewed }, '/'), fakeResponse().response)).toBe(true)
    } finally { await ctx.fiber.dispose() }
  })

  it('keeps its transport until a consumer that is still cleaning up has finished', async () => {
    const { ctx, dispose } = await mounted()
    const started = Promise.withResolvers<undefined>()
    const finish = Promise.withResolvers<undefined>()
    let withdrawn = false
    try {
      const consumer = await ctx.plugin({ inject: ['connection'], apply: (scope: Context) => {
        scope.effect(() => async () => { started.resolve(undefined); await finish.promise })
      } })
      const consumerGone = consumer.dispose()
      await started.promise
      const providerGone = dispose().then(() => { withdrawn = true })
      await setImmediate()
      expect(withdrawn).toBe(false)
      finish.resolve(undefined)
      await Promise.all([consumerGone, providerGone])
      expect(withdrawn).toBe(true)
    } finally { finish.resolve(undefined); await ctx.fiber.dispose() }
  })

  it.each([false, true])('publishes the project tail cache permission only on explicit opt-in (%s)', async (enabled) => {
    const host = await mounted(enabled ? { allowProjectLocalTailCache: true } : undefined)
    try {
      const rows: IndexInjection[] = []
      host.ctx.emit('webserver/index-inject', rows)
      expect(rows.some(row => row.kind === 'global' && row.name === '__DSH_PROJECT_TAIL_CACHE__' && row.value === true)).toBe(enabled)
    } finally {
      await host.dispose()
    }
  })

  it('keeps the browser unary default and rejects invalid deployment deadlines', async () => {
    expect(Config({})).toMatchObject({ rpcTimeoutMs: 30_000 })
    expect(Config({ rpcTimeoutMs: 120_000 })).toMatchObject({ rpcTimeoutMs: 120_000 })
    for (const rpcTimeoutMs of [0, 1.5, MAX_TIMER_DELAY_MS + 1]) expect(() => Config({ rpcTimeoutMs })).toThrow()
    const ctx = new Context()
    try { await expect(apply(ctx, { rpcTimeoutMs: 0 })).rejects.toThrow('rpcTimeoutMs') }
    finally { await ctx.fiber.dispose() }
  })

  it('validates downlink compression before negotiating a client connection', () => {
    expect(Config({})).toMatchObject({ websocketCompression: { thresholdBytes: 1024, level: 3 } })
    expect(Config({ websocketCompression: false })).toMatchObject({ websocketCompression: false })
    expect(() => Config({ websocketCompression: { thresholdBytes: -1, level: 1 } })).toThrow()
    expect(() => Config({ websocketCompression: { thresholdBytes: 4096, level: 10 } })).toThrow()
  })

  it('validates the WebSocket heartbeat interval', () => {
    expect(Config({})).toMatchObject({ websocketHeartbeatIntervalMs: 30_000 })
    expect(Config({ websocketHeartbeatIntervalMs: MAX_TIMER_DELAY_MS }))
      .toMatchObject({ websocketHeartbeatIntervalMs: MAX_TIMER_DELAY_MS })
    for (const value of [0, 1.5, MAX_TIMER_DELAY_MS + 1]) {
      expect(() => Config({ websocketHeartbeatIntervalMs: value })).toThrow()
    }
  })

  it('fails loud when the carrier cap cannot hold the configured image batch', async () => {
    const ctx = new Context()
    const routes: WebRoute[] = []
    provideBrowserCredentials(ctx)
    ctx.provide('webServer', fakeHttpServer(routes, []) as WebServer)
    ctx.provide('attachments', {
      imageLimits: { maxMessageImageBytes: 20 * 1024 * 1024 },
    } as AttachmentStore)
    ctx.provide('apiProxy', {} as ApiProxy)
    await expect(apply(ctx, { maxRequestBodyBytes: 1024 }))
      .rejects.toThrow(/must be at least .* aggregate image limit/)
    expect(routes).toHaveLength(0)
  })

  it('keeps the default carrier cap compatible with the shipped image aggregate', async () => {
    const ctx = new Context()
    const routes: WebRoute[] = []
    provideBrowserCredentials(ctx)
    ctx.provide('webServer', fakeHttpServer(routes, []) as WebServer)
    ctx.provide('attachments', {
      imageLimits: { maxMessageImageBytes: 200 * 1024 * 1024 },
    } as AttachmentStore)
    ctx.provide('apiProxy', {} as ApiProxy)
    const fiber = ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    expect(routes).toHaveLength(1)
    await fiber.dispose()
  })

  it('fails the load on a trustedHosts entry that is not a bare authority', async () => {
    const routes: WebRoute[] = []
    const upgrades: WebUpgradeRoute[] = []
    const ctx = new Context()
    provideBrowserCredentials(ctx)
    ctx.provide('webServer', fakeHttpServer(routes, upgrades) as WebServer)
    ctx.provide('apiProxy', {} as unknown as ApiProxy)
    const fiber = ctx.plugin({ inject: [...inject], apply }, { trustedHosts: ['harness.internal/path'] })
    await expect(fiber).rejects.toThrow(/not a bare host\[:port\] authority/)
    expect(routes).toHaveLength(0)
    expect(upgrades).toHaveLength(0)
  })

  it('reports allowsRemoteAuthorities from validated trustedHosts only', async () => {
    const cases: { trustedHosts: string[]; expected: boolean }[] = [
      { trustedHosts: ['127.0.0.1', 'localhost', '[::1]'], expected: false },
      { trustedHosts: ['harness.example'], expected: true },
      { trustedHosts: ['127.0.0.1', 'harness.example'], expected: true },
    ]
    for (const { trustedHosts, expected } of cases) {
      const deployment = await mounted({ trustedHosts })
      try {
        expect(deployment.connection.allowsRemoteAuthorities, trustedHosts.join(',')).toBe(expected)
      } finally {
        await deployment.dispose()
      }
    }
  })

  it('accepts the bind address of the mounted web carrier port-lessly', async () => {
    const { connection, dispose } = await mounted({ trustedHosts: ['harness.example'] }, undefined, '10.1.2.3')
    try {
      const bound = browserCookie(connection, '10.1.2.3:3080')
      expect(connection.requestRejection(fakeRequest({ host: '10.1.2.3:3080', cookie: bound }))).toBeUndefined()
    } finally {
      await dispose()
    }
  })

  it('registers one HTTP route plus one upgrade route per downlink and removes all three with the fiber', async () => {
    const { routes, upgrades, dispose } = await mounted()
    expect(routes).toHaveLength(1)
    expect(routes[0]).toMatchObject({ kind: 'prefix', path: API_PATH })
    expect(upgrades.map(route => route.path)).toEqual([MUX_EVENTS_PATH, HOST_EVENTS_PATH])
    await dispose()
    expect(routes).toHaveLength(0)
    expect(upgrades).toHaveLength(0)
  })

  it('requires WebSocket upgrade for network GETs to either event path', async () => {
    const { routes, connection, dispose } = await mounted()
    for (const path of [MUX_EVENTS_PATH, HOST_EVENTS_PATH]) {
      const { response, state } = fakeResponse()
      await routes[0]!.handler(fakeRequest({
        host: '127.0.0.1:3080', cookie: browserCookie(connection, '127.0.0.1:3080'),
      }, path), response)
      expect(state.status).toBe(426)
      expect(state.body).toBe('upgrade required')
    }
    await dispose()
  })

  it('uses the TLS default port for markerless exact-authority grants', async () => {
    const { connection, dispose } = await mounted({ trustedHosts: ['tls.example:443', 'plain.example:80'] }, undefined, '127.0.0.1', 'https:')
    try {
      expect(connection.requestRejection(fakeRequest({ host: 'tls.example' }))).toBe(401)
      expect(connection.requestRejection(fakeRequest({ host: 'plain.example' }))).toBe(403)
      expect(connection.requestRejection(fakeRequest({ host: 'tls.example:444' }))).toBe(403)
    } finally {
      await dispose()
    }
  })

  it('marks the minted browser cookie Secure from the mounted listener protocol', async () => {
    for (const [protocol, secure] of [['http:', false], ['https:', true]] as const) {
      const { connection, dispose } = await mounted(undefined, undefined, '127.0.0.1', protocol)
      try {
        const url = new URL(connection.authenticatedUrl('http://127.0.0.1:3080'))
        const exchanged = fakeResponse()
        connection.authorizeIndex(
          fakeRequest({ host: '127.0.0.1:3080', 'x-forwarded-proto': secure ? 'http' : 'https' }, `${url.pathname}${url.search}`),
          exchanged.response,
        )
        const setCookie = exchanged.state.headers?.['set-cookie']
        expect(setCookie?.endsWith('; Secure'), protocol).toBe(secure)
        if (setCookie === undefined) throw new Error('browser token exchange did not set a cookie')
        expect(connection.requestRejection(fakeRequest({
          host: '127.0.0.1:3080',
          cookie: setCookie.split(';', 1)[0]!,
        }))).toBeUndefined()
      } finally {
        await dispose()
      }
    }
  })

  it('admits a launch-token operator credential and binds its interaction scope', async () => {
    const { ctx, connection, dispose } = await mounted()
    try {
      const token = new URL(connection.authenticatedUrl('http://127.0.0.1:3080')).searchParams.get('token')!
      // The same process credential the index redeems admits a programmatic
      // client directly: query form and Bearer form are equivalent.
      expect(connection.requestRejection(fakeRequest(
        { host: '127.0.0.1:3080' }, `${API_PATH}/session.list?token=${token}`,
      ))).toBeUndefined()
      expect(connection.requestRejection(fakeRequest(
        { host: '127.0.0.1:3080', authorization: `Bearer ${token}` },
      ))).toBeUndefined()
      // A mismatched credential refuses before the cookie fallback — even a
      // request that also carries a valid cookie fails rather than launder.
      const cookie = browserCookie(connection, '127.0.0.1:3080')
      expect(connection.requestRejection(fakeRequest(
        { host: '127.0.0.1:3080' }, `${API_PATH}/session.list?token=bad-token`,
      ))).toBe(401)
      expect(connection.requestRejection(fakeRequest(
        { host: '127.0.0.1:3080', cookie: cookie }, `${API_PATH}/session.list?token=bad-token`,
      ))).toBe(401)

      // The request waterfall binds the admitted mode before dispatch:
      // operator credentials default to 'none', an explicit declaration wins,
      // and cookie-only traffic keeps its historical 'answer'.
      const observed: string[] = []
      ctx.on('connection/request', (_request, next) => {
        observed.push(requestInteractions(ctx))
        return next()
      })
      const boundary = (url: string, cookieHeader?: string): {
        kind: 'http'
        headers: Record<string, string>
        pathname: string
        url: string
      } => ({
        kind: 'http',
        headers: { host: '127.0.0.1:3080', ...cookieHeader === undefined ? {} : { cookie: cookieHeader } },
        pathname: '/api/session.list',
        url,
      })
      await ctx.waterfall('connection/request', boundary(`${API_PATH}/session.list?token=${token}`), async () => {})
      await ctx.waterfall('connection/request', boundary(`${API_PATH}/session.list?token=${token}&interactions=answer`), async () => {})
      await ctx.waterfall('connection/request', boundary(`${API_PATH}/session.list`, cookie), async () => {})
      expect(observed).toEqual(['none', 'answer', 'answer'])
    } finally {
      await dispose()
    }
  })

  it('rejects an untrusted WebSocket upgrade before protocol negotiation', async () => {
    const { upgrades, dispose } = await mounted()
    const socket = new PassThrough()
    const chunks: Buffer[] = []
    socket.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    const ended = once(socket, 'end')
    await upgrades[0]!.handler(fakeRequest({
      host: 'harness.example', origin: 'http://harness.example', 'sec-fetch-site': 'same-origin',
    }, MUX_EVENTS_PATH), socket, Buffer.alloc(0))
    await ended
    expect(Buffer.concat(chunks).toString()).toContain('HTTP/1.1 403 Forbidden')
    await dispose()
  })

  it('refuses an untrusted Host on any /api path before the bridge runs', async () => {
    const { routes, dispose } = await mounted()
    const { response, state } = fakeResponse()
    await routes[0]!.handler(fakeRequest({
      host: 'harness.example', origin: 'http://harness.example', 'sec-fetch-site': 'same-origin',
    }), response)
    expect(state.status).toBe(403)
    expect(state.body).toBe('forbidden')
    await dispose()
  })

  it('pins privileged methods to loopback even for a declared trusted authority', async () => {
    const { routes, connection, dispose } = await mounted({ trustedHosts: ['harness.example'] })
    const cookie = browserCookie(connection, 'harness.example')
    // The privileged set: native dialogs plus the whole settings/credential
    // configuration plane, reads included, plus the one method that makes the
    // host fetch a caller-chosen URL. The same declared authority reaches
    // ordinary reads (carrier-level 404 from the empty proxy proves the fence
    // passed), but each privileged method stays loopback-only and 403s.
    for (const method of [
      'host.pickDirectory', 'host.openPath',
      'settings.describe', 'settings.openDocument', 'settings.update', 'settings.replace', 'settings.mutate',
      'credentials.describe', 'credentials.set', 'credentials.unset',
      'llm.discoverModels',
      // Model discovery probes provider endpoints from the host on both
      // carriers, so the Remote path carries the same pin.
      'llm/discoverModels',
      // A composition names the plugins a session runs: reading one is
      // reconnaissance, and copy/delete/openDocument manage the roster and
      // drive the host desktop.
      'agentPresets/read', 'agentPresets/copy', 'agentPresets/deletePreset', 'agentPreset.openDocument',
    ]) {
      const denied = fakeResponse()
      await routes[0]!.handler(
        fakeRequest({ host: 'harness.example', cookie }, `${API_PATH}/${method}`),
        denied.response,
      )
      expect(denied.state.status).toBe(403)
      expect(denied.state.body).toBe('forbidden')
    }
    const read = fakeResponse()
    await routes[0]!.handler(fakeRequest({ host: 'harness.example', cookie }), read.response)
    expect(read.state.status).not.toBe(403)
    await dispose()
  })

  it('passes loopback and declared-authority requests through to the bridge', async () => {
    const { routes, connection, dispose } =
      await mounted({ trustedHosts: ['harness.example:3080', '192.168.1.5'] })
    // Loopback, no browser markers (curl shape): the fence passes; the carrier
    // answers 404 for a GET unary path — proof the bridge ran.
    const loopback = fakeResponse()
    await routes[0]!.handler(fakeRequest({
      host: '127.0.0.1:3080', cookie: browserCookie(connection, '127.0.0.1:3080'),
    }), loopback.response)
    expect(loopback.state.status).toBe(404)
    // An all-interfaces composition derives port-less LAN IP literals, which
    // pass markerless curl on any port.
    const lan = fakeResponse()
    await routes[0]!.handler(fakeRequest({
      host: '192.168.1.5:3080', cookie: browserCookie(connection, '192.168.1.5:3080'),
    }), lan.response)
    expect(lan.state.status).toBe(404)
    // Declared public authority, same-origin browser shape.
    const declared = fakeResponse()
    await routes[0]!.handler(fakeRequest({
      host: 'harness.example:3080',
      origin: 'http://harness.example:3080',
      'sec-fetch-site': 'same-origin',
      cookie: browserCookie(connection, 'harness.example:3080'),
    }), declared.response)
    expect(declared.state.status).toBe(404)
    await dispose()
  })

  it('dispatches a disposable streaming HTTP subtree after the shared trust fence', async () => {
    const ctx = new Context()
    const routes: WebRoute[] = []
    provideBrowserCredentials(ctx)
    ctx.provide('webServer', fakeHttpServer(routes, []) as WebServer)
    const fiber = ctx.plugin({ inject: [...inject], apply }, { trustedHosts: ['harness.example'] })
    await fiber.await()
    const connection = ctx.get('connection') as HostConnectionHandle
    const calls: string[] = []
    const remove = connection.http.handlePrefix('/api/documents', (req, res) => {
      calls.push(req.url ?? '')
      res.writeHead(201)
      res.end('streamed')
    }, { authority: 'trusted-host' })

    const accepted = fakeResponse()
    await routes[0]!.handler(fakeRequest({
      host: 'harness.example',
      origin: 'http://harness.example',
      'sec-fetch-site': 'same-origin',
      cookie: browserCookie(connection, 'harness.example'),
    }, '/api/documents/content'), accepted.response)
    expect(accepted.state).toMatchObject({ status: 201, body: 'streamed' })
    expect(calls).toEqual(['/api/documents/content'])

    await remove()
    const after = fakeResponse()
    await routes[0]!.handler(fakeRequest({
      host: '127.0.0.1:3080', cookie: browserCookie(connection, '127.0.0.1:3080'),
    }, '/api/documents'), after.response)
    expect(after.state.status).toBe(404)
    await fiber.dispose()
  })

  it('applies loopback authority and rejects duplicate streaming prefixes', async () => {
    const ctx = new Context()
    const routes: WebRoute[] = []
    provideBrowserCredentials(ctx)
    ctx.provide('webServer', fakeHttpServer(routes, []) as WebServer)
    const fiber = ctx.plugin({ inject: [...inject], apply }, { trustedHosts: ['harness.example'] })
    await fiber.await()
    const connection = ctx.get('connection') as HostConnectionHandle
    connection.http.handlePrefix('/api/documents', (_req, res) => { res.writeHead(204); res.end() }, { authority: 'loopback' })
    expect(() => connection.http.handlePrefix('/api/documents', () => {}, { authority: 'trusted-host' }))
      .toThrow(/already registered/)

    const denied = fakeResponse()
    await routes[0]!.handler(fakeRequest({ host: 'harness.example' }, '/api/documents'), denied.response)
    expect(denied.state).toMatchObject({ status: 403, body: 'forbidden' })
    const accepted = fakeResponse()
    await routes[0]!.handler(fakeRequest({ host: '127.0.0.1:3080' }, '/api/documents'), accepted.response)
    expect(accepted.state.status).toBe(204)
    await fiber.dispose()
  })

  it('validates streaming prefixes and dispatches the longest matching prefix', async () => {
    const ctx = new Context()
    const routes: WebRoute[] = []
    provideBrowserCredentials(ctx)
    ctx.provide('webServer', fakeHttpServer(routes, []) as WebServer)
    const fiber = ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    const connection = ctx.get('connection') as HostConnectionService
    const calls: string[] = []
    connection.http.handlePrefix('/api/documents', () => { calls.push('documents') }, { authority: 'trusted-host' })
    connection.http.handlePrefix('/api/documents/content', () => { calls.push('content') }, { authority: 'trusted-host' })
    expect(() => connection.http.handlePrefix('/documents', () => {}, { authority: 'trusted-host' }))
      .toThrow(/invalid streaming HTTP prefix/)

    const matched = await connection.dispatchHttp(
      fakeRequest({ host: '127.0.0.1' }, '/api/documents/content/file'),
      fakeResponse().response,
    )
    const missingUrl = fakeRequest({ host: '127.0.0.1' })
    delete missingUrl.url

    expect(matched).toBe(true)
    expect(calls).toEqual(['content'])
    await expect(connection.dispatchHttp(missingUrl, fakeResponse().response)).resolves.toBe(false)
    await fiber.dispose()
  })

  it.each([undefined, false, true])('forwards runtime and unary timing only when enabled (%s)', async (serverTiming) => {
    const apiProxy = {
      sessions: {
        async list(request: Parameters<ApiProxy['sessions']['list']>[0]) {
          return { rpcId: request.rpcId, result: { ok: true as const, value: { items: [] } } }
        },
      },
    } as unknown as ApiProxy
    const { routes, connection, dispose } = await mounted(serverTiming === undefined ? {} : { serverTiming }, apiProxy)
    try {
      const result = fakeResponse()
      await routes[0]!.handler(fakePost({
        host: '127.0.0.1:3080', cookie: browserCookie(connection, '127.0.0.1:3080'),
      }, '/api/session.list', {
        type: 'client-request', rpcId: 'timed-list', method: 'session.list', payload: {},
      }), result.response)
      expect(result.state.status).toBe(200)
      if (serverTiming === true) {
        expect(result.state.headers?.['server-timing'])
          .toMatch(/^dsh_rpc;dur=\d+\.\d{2}, dsh_conn;dur=\d+\.\d{2}$/)
      } else {
        expect(result.state.headers?.['server-timing']).toBeUndefined()
      }
      expect(JSON.parse(String(result.state.body))).toEqual({
        type: 'server-response', rpcId: 'timed-list', result: { ok: true, value: { items: [] } },
      })
    } finally { await dispose() }
  })

  it('applies historyPageTargetBytes to physical session.history responses', async () => {
    const page = {
      events: ['oldest', 'middle', 'newest'].map((text, seq) => ({
        event: {
          type: 'user/message' as const,
          seq,
          time: 1000 + seq,
          data: { content: [{ type: 'text' as const, text }], source: { kind: 'user' as const } },
          surfaceOp: 'append' as const,
        },
      })),
      hasMore: false,
    }
    const apiProxy = {
      sessions: {
        async history(request: Parameters<ApiProxy['sessions']['history']>[0]) {
          return { rpcId: request.rpcId, result: { ok: true as const, value: page } }
        },
      },
    } as unknown as ApiProxy
    const { routes, connection, dispose } = await mounted({ historyPageTargetBytes: 1 }, apiProxy)
    const request: ClientRequest = {
      type: 'client-request',
      rpcId: RpcId('history-target'),
      method: 'session.history',
      payload: { sessionId: 'scripted-history' },
    }
    const result = fakeResponse()

    await routes[0]!.handler(
      fakePost({
        host: '127.0.0.1:3080', cookie: browserCookie(connection, '127.0.0.1:3080'),
      }, '/api/session.history', request),
      result.response,
    )

    const value = (JSON.parse(String(result.state.body)) as {
      result: {
        ok: true
        value: {
          records: Array<{ event?: { seq: number } }>
          hasMore: boolean
        }
      }
    }).result.value
    expect(value).not.toHaveProperty('events')
    expect(value.records.map(record => record.event?.seq)).toEqual([2])
    expect(value.hasMore).toBe(true)
    await dispose()
  })

  it('round-trips omittedSpans on physical session.history responses', async () => {
    const page = {
      events: [{
        event: {
          type: 'assistant/message',
          seq: SessionSeq(10),
          time: 1010,
          data: {
            stream: [],
            turn: 1,
            step: 1,
            message: {
              id: MessageId('00000000-0000-4000-8000-000000000010'),
              role: 'assistant',
              content: [{ type: 'text', text: 'done' }],
              source: { kind: 'model', provider: 'fixture', model: 'test' },
            },
          },
          surfaceOp: 'append',
        },
      } satisfies HistoryEntry],
      hasMore: false,
      omittedSpans: [{ startSeq: 2, endSeq: 9 }],
    }
    const apiProxy = {
      sessions: {
        async history(request: Parameters<ApiProxy['sessions']['history']>[0]) {
          expect(request.payload.detail).toBe('conversation')
          return { rpcId: request.rpcId, result: { ok: true as const, value: page } }
        },
      },
    } as unknown as ApiProxy
    const { routes, connection, dispose } = await mounted({}, apiProxy)
    const request: ClientRequest = {
      type: 'client-request',
      rpcId: RpcId('history-spans'),
      method: 'session.history',
      payload: { sessionId: 'scripted-history', detail: 'conversation' },
    }
    const result = fakeResponse()
    await routes[0]!.handler(
      fakePost({
        host: '127.0.0.1:3080', cookie: browserCookie(connection, '127.0.0.1:3080'),
      }, '/api/session.history', request),
      result.response,
    )
    const value = (JSON.parse(String(result.state.body)) as {
      result: {
        ok: true
        value: {
          records: unknown[]
          omittedSpans?: { startSeq: number; endSeq: number }[]
        }
      }
    }).result.value
    expect(value).not.toHaveProperty('events')
    expect(value.omittedSpans).toEqual([{ startSeq: 2, endSeq: 9 }])
    await dispose()
  })

  it('provides a disposable dedicated RPC channel without requiring apiProxy', async () => {
    const ctx = new Context()
    const routes: WebRoute[] = []
    provideBrowserCredentials(ctx)
    ctx.provide('webServer', fakeHttpServer(routes, []) as WebServer)
    const fiber = ctx.plugin({ inject: [...inject], apply }, { maxRequestBodyBytes: 1024 })
    await fiber.await()
    expect(routes).toHaveLength(1)
    expect(routes[0]).toMatchObject({ kind: 'prefix', path: API_PATH })

    const connection = ctx.get('connection') as HostConnectionHandle
    const calls: unknown[] = []
    const remove = connection.rpc.handle('/rpc', async (endpoint, payload) => {
      calls.push({ endpoint, payload })
      return { ok: true, value: { accepted: true } }
    }, { authority: 'trusted-host' })
    const route = routes.find(candidate => candidate.path === '/rpc')
    expect(route).toBeDefined()

    const request: ClientRequest = {
      type: 'client-request',
      rpcId: RpcId('rpc-dedicated'),
      method: 'goals/create',
      payload: { args: { agentId: 'agent-1' } },
    }
    const result = fakeResponse()
    await route!.handler(fakePost({
      host: '127.0.0.1:3080', cookie: browserCookie(connection, '127.0.0.1:3080'),
    }, '/rpc/goals/create', request), result.response)
    expect(result.state.status).toBe(200)
    expect(JSON.parse(String(result.state.body))).toEqual({
      type: 'server-response',
      rpcId: 'rpc-dedicated',
      result: { ok: true, value: { accepted: true } },
    })
    const oversized = fakeResponse()
    await route!.handler(fakePost({
      host: '127.0.0.1:3080', cookie: browserCookie(connection, '127.0.0.1:3080'),
    }, '/rpc/goals/create', { ...request, payload: { text: 'x'.repeat(1024) } }), oversized.response)
    expect(oversized.state.status).toBe(413)
    expect(calls).toEqual([{
      endpoint: 'goals/create',
      payload: { args: { agentId: 'agent-1' } },
    }])

    expect(() => connection.rpc.handle('/rpc', async () => ({ ok: true, value: null }), {
      authority: 'trusted-host',
    })).toThrow(/duplicate route/)
    await remove()
    expect(routes.map(candidate => candidate.path)).toEqual([API_PATH])
    await fiber.dispose()
    expect(routes).toHaveLength(0)
  })

  it('dispatches claimed /api endpoints before the API Proxy fallback and withdraws the claim', async () => {
    const ctx = new Context()
    const routes: WebRoute[] = []
    provideBrowserCredentials(ctx)
    ctx.provide('webServer', fakeHttpServer(routes, []) as WebServer)
    ctx.provide('apiProxy', {} as unknown as ApiProxy)
    const fiber = ctx.plugin({ inject: [...inject], apply }, { trustedHosts: ['harness.example'] })
    await fiber.await()
    const connection = ctx.get('connection') as HostConnectionHandle
    const calls: unknown[] = []
    const remove = connection.rpc.intercept(
      '/api',
      endpoint => endpoint === 'goals/create',
      async (endpoint, payload) => {
        calls.push({ endpoint, payload })
        return { ok: true, value: { accepted: true } }
      },
      { authority: 'trusted-host' },
    )
    expect(() => connection.rpc.intercept(
      '/api',
      () => true,
      async () => ({ ok: true, value: null }),
      { authority: 'trusted-host' },
    )).toThrow('already has an interceptor')
    expect(() => connection.rpc.intercept(
      '/rpc' as '/api',
      () => true,
      async () => ({ ok: true, value: null }),
      { authority: 'trusted-host' },
    )).toThrow('invalid shared RPC channel')
    const route = routes.find(candidate => candidate.path === API_PATH)!
    const request: ClientRequest = {
      type: 'client-request',
      rpcId: RpcId('rpc-shared'),
      method: 'goals/create',
      payload: { args: { agentId: 'agent-1' } },
    }

    const claimed = fakeResponse()
    const cookie = browserCookie(connection, '127.0.0.1:3080')
    await route.handler(fakePost(
      { host: '127.0.0.1:3080', cookie },
      '/api/goals/create',
      request,
    ), claimed.response)
    expect(JSON.parse(String(claimed.state.body))).toEqual({
      type: 'server-response',
      rpcId: 'rpc-shared',
      result: { ok: true, value: { accepted: true } },
    })
    expect(calls).toEqual([{
      endpoint: 'goals/create',
      payload: { args: { agentId: 'agent-1' } },
    }])

    const denied = fakeResponse()
    await route.handler(fakePost({ host: 'other.example' }, '/api/goals/create', request), denied.response)
    expect(denied.state).toMatchObject({ status: 403, body: 'forbidden' })
    expect(calls).toHaveLength(1)

    const unclaimed = fakeResponse()
    await route.handler(fakeRequest(
      { host: '127.0.0.1:3080', cookie },
      '/api/session.list',
    ), unclaimed.response)
    expect(unclaimed.state.status).toBe(404)

    await remove()
    const withdrawn = fakeResponse()
    await route.handler(fakePost(
      { host: '127.0.0.1:3080', cookie },
      '/api/goals/create',
      request,
    ), withdrawn.response)
    expect(withdrawn.state.status).toBe(404)
    expect(calls).toHaveLength(1)

    const removeLoopback = connection.rpc.intercept(
      '/api',
      endpoint => endpoint === 'goals/create',
      async () => ({ ok: true, value: null }),
      { authority: 'loopback' },
    )
    const loopbackOnly = fakeResponse()
    await route.handler(fakePost({ host: 'harness.example' }, '/api/goals/create', request), loopbackOnly.response)
    expect(loopbackOnly.state.status).toBe(403)
    await removeLoopback()
    await fiber.dispose()
  })

  it('applies the configured trust fence and JSON envelope checks to generic channels', async () => {
    const ctx = new Context()
    const routes: WebRoute[] = []
    provideBrowserCredentials(ctx)
    ctx.provide('webServer', fakeHttpServer(routes, []) as WebServer)
    const fiber = ctx.plugin({ inject: [...inject], apply }, { trustedHosts: ['harness.example'] })
    await fiber.await()
    const connection = ctx.get('connection') as HostConnectionHandle
    const cookie = browserCookie(connection, 'harness.example')
    const remove = connection.rpc.handle('/rpc', async (endpoint) => {
      if (endpoint === 'fail') throw new Error('handler broke')
      return { ok: true, value: null }
    }, {
      authority: 'trusted-host',
    })
    const route = routes.find(candidate => candidate.path === '/rpc')!

    const denied = fakeResponse()
    await route.handler(fakePost({ host: 'other.example' }, '/rpc/goals/create', {}), denied.response)
    expect(denied.state).toMatchObject({ status: 403, body: 'forbidden' })

    const methodMismatch = fakeResponse()
    await route.handler(fakePost({ host: 'harness.example', cookie }, '/rpc/goals/create', {
      type: 'client-request', rpcId: 'rpc-bad', method: 'other', payload: {},
    }), methodMismatch.response)
    expect(JSON.parse(String(methodMismatch.state.body))).toMatchObject({
      rpcId: 'rpc-bad',
      result: { ok: false, error: { code: 'bad-request' } },
    })

    for (const [request, status] of [
      [fakeRequest({ host: 'harness.example', cookie }, '/rpc/goals/create'), 404],
      [fakePost({ host: 'harness.example', cookie }, '/outside/goals/create', {}), 404],
      [fakePost({ host: 'harness.example', cookie }, '/rpc/goals//create', {}), 404],
      [fakeRawPost({ host: 'harness.example', cookie }, '/rpc/goals/create', '{}'), 415],
      [fakeRawPost({ host: 'harness.example', cookie, 'content-type': 'text/plain' }, '/rpc/goals/create', '{}'), 415],
      [fakeRawPost({ host: 'harness.example', cookie, 'content-type': 'application/json; charset=utf-8' }, '/rpc/goals/create', '{'), 400],
    ] as const) {
      const response = fakeResponse()
      await route.handler(request, response.response)
      expect(response.state.status).toBe(status)
    }

    for (const [body, rpcId] of [
      [{ rpcId: 'retained-id' }, 'retained-id'],
      [{ rpcId: 42 }, 'invalid-request'],
      [null, 'invalid-request'],
    ] as const) {
      const response = fakeResponse()
      await route.handler(fakePost({ host: 'harness.example', cookie }, '/rpc/goals/create', body), response.response)
      expect(JSON.parse(String(response.state.body))).toMatchObject({
        rpcId,
        result: { ok: false, error: { code: 'bad-request' } },
      })
    }

    const failed = fakeResponse()
    await route.handler(fakePost({ host: 'harness.example', cookie }, '/rpc/fail', {
      type: 'client-request', rpcId: 'rpc-fail', method: 'fail', payload: {},
    }), failed.response)
    expect(failed.state).toMatchObject({ status: 500, body: 'handler failure: Error: handler broke' })

    expect(() => connection.rpc.handle('/api', async () => ({ ok: true, value: null }), {
      authority: 'loopback',
    })).toThrow('invalid or reserved RPC channel')
    expect(() => connection.rpc.handle('api3', async () => ({ ok: true, value: null }), {
      authority: 'loopback',
    })).toThrow('invalid or reserved RPC channel')

    const removeLoopback = connection.rpc.handle('/loopback', async () => ({ ok: true, value: null }), {
      authority: 'loopback',
    })
    const loopbackRoute = routes.find(candidate => candidate.path === '/loopback')!
    const publicResponse = fakeResponse()
    await loopbackRoute.handler(fakePost({ host: 'harness.example' }, '/loopback/read', {
      type: 'client-request', rpcId: 'rpc-public', method: 'read', payload: {},
    }), publicResponse.response)
    expect(publicResponse.state.status).toBe(403)
    await removeLoopback()
    await remove()
    await fiber.dispose()
  })
})

describe('connection node half over a real HTTP server', () => {
  /** Serve the registered prefix route from a real server and return its port. */
  async function serve(routes: WebRoute[]): Promise<{ port: number; close: () => Promise<void> }> {
    const server = createServer((request, response) => {
      void routes[0]!.handler(request, response)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as AddressInfo
    return {
      port: address.port,
      close: () => new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error === undefined || error === null) resolve()
          else reject(error)
        })
      }),
    }
  }

  /**
   * One real request; `host` spoofs the authority the way a LAN client's
   * browser would send it, and `cookie` carries the exchanged session.
   */
  function call(port: number, method: string, host: string, cookie: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const request = httpRequest(
        { host: '127.0.0.1', port, path: `${API_PATH}/${method}`, method: 'GET', headers: { host, cookie } },
        (response) => {
          response.resume()
          response.on('end', () => { resolve(response.statusCode ?? 0) })
        },
      )
      request.on('error', reject)
      request.end()
    })
  }

  it('answers a declared LAN authority with 403 on every configuration method, over real HTTP', async () => {
    // The fence's input is a real IncomingMessage parsed by Node from the
    // wire, not a hand-assembled object: the Host header a LAN browser sends
    // is exactly what decides loopback-only here, so the boundary is asserted
    // against the parse the server actually performs.
    const { routes, connection, dispose } = await mounted({ trustedHosts: ['harness.example'] })
    const lanCookie = browserCookie(connection, 'harness.example')
    const { port, close } = await serve(routes)
    try {
      // Reads are as privileged as writes: describe returns the exposed
      // configuration, and credentials.describe probes arbitrary env-var names.
      for (const method of [
        'settings.describe', 'settings.openDocument', 'settings.update', 'settings.replace', 'settings.mutate',
        'credentials.describe', 'credentials.set', 'credentials.unset',
        'host.pickDirectory', 'host.openPath',
        // Carries a draft credential and turns the host into a fetcher for a
        // URL the caller picked: an anonymous LAN caller must not reach it.
        'llm.discoverModels',
        // The Remote paths carry the same pin the dotted routes once did.
        'llm/discoverModels',
        'agentPresets/read', 'agentPresets/copy', 'agentPresets/deletePreset', 'agentPreset.openDocument',
      ]) {
        expect([method, await call(port, method, 'harness.example', lanCookie)]).toEqual([method, 403])
      }
      // The model catalog stays reachable for the same authority: a LAN
      // client's model picker needs it, and it carries no key or endpoint
      // state (404 is the empty proxy's carrier answer — the fence passed).
      // `agentPresets/list` joins the model catalog for the same reason: ids and
      // trust only, and a LAN client's preset picker needs it. `select` is
      // reachable too: `session.create` already takes an `agentPreset`, and the
      // deployment's own default already carries bash, so pinning the switch
      // would be a fence beside an open gate.
      for (const method of ['llm.providers', 'llm.models', 'agentPresets/list', 'agentPresets/select']) {
        expect([method, await call(port, method, 'harness.example', lanCookie)]).toEqual([method, 404])
      }
      // Loopback reaches everything, configuration included.
      const loopbackAuthority = `127.0.0.1:${String(port)}`
      expect(await call(
        port,
        'settings.describe',
        loopbackAuthority,
        browserCookie(connection, loopbackAuthority),
      )).toBe(404)
    } finally {
      await close()
      await dispose()
    }
  })

  it('lets a connection/authenticate provider decide before the cookie, fenced', async () => {
    const { ctx, routes, connection, dispose } = await mounted()
    try {
      const cookie = browserCookie(connection, '127.0.0.1:3080')
      const api = async (headers: Record<string, string>) => {
        const { response, state } = fakeResponse()
        await routes[0]!.handler(fakeRequest(headers), response)
        return state
      }
      // Baseline: cookieless 401, cookie reaches the bridge (empty proxy: 404).
      expect((await api({ host: '127.0.0.1:3080' })).status).toBe(401)
      expect((await api({ host: '127.0.0.1:3080', cookie })).status).toBe(404)

      // The provider's fiber scopes its contribution.
      let decision: 'allow' | 'deny' | undefined = 'allow'
      const provider = ctx.plugin(async (providerCtx) => {
        providerCtx.on('connection/authenticate', () => decision)
      })
      await provider.await()

      // Verified admission: no cookie needed, and index serving is authorized.
      expect((await api({ host: '127.0.0.1:3080' })).status).toBe(404)
      const admitted = fakeResponse()
      expect(connection.authorizeIndex(
        fakeRequest({ host: '127.0.0.1:3080' }, '/'), admitted.response,
      )).toBe(true)
      expect(admitted.state).toEqual({})

      // A provider admit never overrides the Host/Origin fence.
      expect((await api({ host: 'harness.example' })).status).toBe(403)
      const foreign = fakeResponse()
      expect(connection.authorizeIndex(
        fakeRequest({ host: 'harness.example' }, '/'), foreign.response,
      )).toBe(false)
      expect(foreign.state).toMatchObject({ status: 403, body: 'forbidden' })

      // Denial wins over a minted cookie and a live launch token alike.
      decision = 'deny'
      expect((await api({ host: '127.0.0.1:3080', cookie })).status).toBe(401)
      const token = new URL(connection.authenticatedUrl('http://127.0.0.1:3080'))
      const denied = fakeResponse()
      expect(connection.authorizeIndex(fakeRequest(
        { host: '127.0.0.1:3080' }, `${token.pathname}${token.search}`,
      ), denied.response)).toBe(false)
      expect(denied.state.status).toBe(401)

      // Deferral restores the direct-browser path; so does disposal.
      decision = undefined
      expect((await api({ host: '127.0.0.1:3080', cookie })).status).toBe(404)
      decision = 'allow'
      await provider.dispose()
      expect((await api({ host: '127.0.0.1:3080' })).status).toBe(401)
      expect((await api({ host: '127.0.0.1:3080', cookie })).status).toBe(404)
    } finally {
      await dispose()
    }
  })

  it('answers an untrusted index request 403 before consulting any provider', async () => {
    const { ctx, connection, dispose } = await mounted()
    try {
      const calls: string[] = []
      const cookie = browserCookie(connection, '127.0.0.1:3080')
      const token = new URL(connection.authenticatedUrl('http://127.0.0.1:3080'))
      let decision: 'allow' | 'deny' | undefined = 'allow'
      const provider = ctx.plugin(async (providerCtx) => {
        providerCtx.on('connection/authenticate', () => {
          calls.push('provider')
          return decision
        })
      })
      await provider.await()
      for (const answer of ['allow', 'deny', undefined] as const) {
        decision = answer
        for (const request of [
          fakeRequest({ host: 'harness.example' }, '/'),
          fakeRequest({ host: '127.0.0.1:3080', origin: 'http://foreign.example' }, '/'),
          fakeRequest({ host: '127.0.0.1:3080', 'sec-fetch-site': 'cross-site' }, '/'),
          fakeRequest({ host: 'harness.example', cookie }, '/'),
          fakeRequest({ host: 'harness.example' }, `${token.pathname}${token.search}`),
        ]) {
          const denied = fakeResponse()
          expect(connection.authorizeIndex(request, denied.response)).toBe(false)
          expect(denied.state).toMatchObject({ status: 403, body: 'forbidden' })
        }
      }
      expect(calls).toEqual([])
      await provider.dispose()
    } finally {
      await dispose()
    }
  })

  it('honours the first defined provider answer and skips only undefined', async () => {
    const { ctx, routes, dispose } = await mounted()
    try {
      const api = async () => {
        const { response, state } = fakeResponse()
        await routes[0]!.handler(fakeRequest({ host: '127.0.0.1:3080' }), response)
        return state.status
      }
      const calls: string[] = []
      const first = ctx.on('connection/authenticate', () => {
        calls.push('first')
        return 'deny' as const
      })
      ctx.on('connection/authenticate', () => {
        calls.push('second')
        return 'allow' as const
      })
      expect(await api()).toBe(401)
      expect(calls).toEqual(['first'])
      first()

      ctx.on('connection/authenticate', () => undefined)
      ctx.on('connection/authenticate', () => 'allow' as const)
      expect(await api()).toBe(404)
      expect(calls).toEqual(['first', 'second'])
    } finally {
      await dispose()
    }
  })
})

it('keeps the admitted interaction mode bound until ingress unregisters', async () => {
  const ctx = new Context()
  const routes: WebRoute[] = []
  const observed: string[] = []
  const observations: Promise<unknown>[] = []
  const server = fakeHttpServer(routes, [])
  const register = server.register
  server.register = (route) => {
    const off = register(route)
    return () => {
      observations.push(ctx.waterfall('connection/request', { kind: 'http', pathname: '/api/session.list', headers: {},
        url: '/api/session.list?interactions=none' }, async () => { observed.push(requestInteractions(ctx)) }))
      off()
    }
  }
  provideBrowserCredentials(ctx)
  ctx.provide('webServer', server as WebServer)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  try {
    await fiber.await()
    await fiber.dispose()
    await Promise.all(observations)
    expect(observed).toEqual(['none'])
    expect(routes).toHaveLength(0)
  } finally { await ctx.fiber.dispose() }
})

it('exposes isTrustedRequest using the configured Host/Origin fence without authentication', async () => {
  const { connection, dispose } = await mounted({ trustedHosts: ['harness.example.com'] }, undefined, '192.168.1.25')
  try {
    expect(connection.isTrustedRequest({ headers: { host: '127.0.0.1:3080' } })).toBe(true)
    expect(connection.isTrustedRequest({ headers: { host: 'harness.example.com', origin: 'https://harness.example.com' } })).toBe(true)
    expect(connection.isTrustedRequest({ headers: { host: '192.168.1.25:3080' } })).toBe(true)
    expect(connection.isTrustedRequest({ headers: { host: 'evil.example.com' } })).toBe(false)
    expect(connection.isTrustedRequest({ headers: { host: '127.0.0.1:3080', 'sec-fetch-site': 'cross-site' } })).toBe(false)
  } finally {
    await dispose()
  }
})
