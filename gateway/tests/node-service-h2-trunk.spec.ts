/** Multiplexed HTTP/2 (h2c) node-service trunk behavior, stream isolation, eviction, and legacy v1 fallback. */
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer as createH2Server, type ServerHttp2Stream } from 'node:http2'
import { request, type Server } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { barrier, deferred } from './barrier.ts'
import { NodeServiceHttpPool } from '../src/node-service-http-pool.ts'
import WebSocket, { WebSocketServer } from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openDb } from '../src/db.ts'
import { AuthService } from '../src/auth.ts'
import { AuditService } from '../src/audit.ts'
import { UserService } from '../src/users.ts'
import { ProjectService } from '../src/projects.ts'
import { InstanceManager } from '../src/instances.ts'
import { createGatewayServer, scopeCookie, type GatewayDeps } from '../src/server.ts'
import { GatewayRuntimeRouter, LocalRuntimeAdapter } from '../src/runtime-router.ts'
import type { RuntimeCatalogEntry, RuntimeId, RuntimeNodeId } from '../src/runtime-catalog.ts'
import { NodeAccessError, type NodeCredential, type NodeLease } from '../src/node-access.ts'
import { GatewayNodeChannels } from '../src/node-channel.ts'
import { runNodeChannel } from '../src/node-channel-client.ts'
import { NodeDialer } from '../src/node-dialer.ts'
import { loadNodeChannelClientLimits, NODE_CHANNEL_PATH, NODE_CHANNEL_PROTOCOL, NODE_CONNECTION_HEADER, NODE_EPOCH_HEADER } from '../src/node-channel-protocol.ts'
import { GatewayNodeServices, loadNodeServiceConfig } from '../src/node-service.ts'
import { GatewayNodeServiceProxy } from '../src/node-service-proxy.ts'
import { NODE_SERVICE_TARGET_HEADER, runNodeServiceBridge } from '../src/node-service-stream.ts'
import { testConfig } from './test-config.ts'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) => { server.close(error => { if (error) reject(error); else resolve() }) })
}

async function createTrunkFixture(env: Record<string, string> = {}, options?: { legacyV1Peer?: boolean }) {
  const root = await mkdtemp(join(tmpdir(), 'hgw-node-h2-trunk-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const db = openDb(join(root, 'accounts.sqlite'))
  cleanups.push(async () => { db.close() })
  const centerConfig = testConfig(join(root, 'center'), { HGW_NODE_SERVICE_FORWARDING: 'on', ...env })
  const remoteConfig = testConfig(join(root, 'remote'), { HGW_NODE_CONTROL_MAX_INFLIGHT: '1' })
  const users = new UserService(db, centerConfig)
  const admin = await users.create({ username: 'h2-admin', password: 'pw-12345678', role: 'admin' })
  await users.changeOwnPassword(admin.id, 'pw-12345678')
  const other = await users.create({ username: 'h2-other', password: 'pw-12345678', role: 'user' })
  await users.changeOwnPassword(other.id, 'pw-12345678')

  const localNodeId = randomUUID() as RuntimeNodeId
  const remoteNodeId = randomUUID() as RuntimeNodeId
  const lease: NodeLease = {
    protocolVersion: 1,
    organizationId: randomUUID() as NodeLease['organizationId'],
    nodeId: remoteNodeId,
    connectionId: randomUUID() as NodeLease['connectionId'],
    epoch: '1' as NodeLease['epoch'],
    executionReady: true,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    heartbeatMs: 5_000,
  }
  const credential = `dsh_node_${randomBytes(32).toString('base64url')}` as NodeCredential
  let centerAuthorizeCalls = 0
  let revoked = false
  const verifyChannel = async (token: string, input: unknown) => {
    if (revoked) throw new NodeAccessError(401, 'node-access/unauthorized')
    const value = input as { connectionId: string; epoch: string }
    if (token !== credential) throw new NodeAccessError(401, 'node-access/unauthorized')
    if (value.connectionId !== lease.connectionId || value.epoch !== lease.epoch) throw new NodeAccessError(409, 'node-access/lease-lost')
    return lease
  }
  let beforeCheck: (() => Promise<void>) | undefined
  const centerAuthorizeChannel = async (token: string, input: unknown) => {
    centerAuthorizeCalls += 1
    await beforeCheck?.()
    return verifyChannel(token, input)
  }
  const remoteAuthorizeChannel = async (token: string, input: unknown) => verifyChannel(token, input)

  const environment: RuntimeCatalogEntry = {
    id: randomUUID() as RuntimeId,
    owner: { kind: 'personal', id: admin.id, name: admin.displayName },
    node: { id: remoteNodeId, name: 'Remote-H2', status: 'active', lastHeartbeatAt: null },
    generation: 1,
    observedState: 'ready',
    routing: 'unavailable',
  }
  const otherEnv: RuntimeCatalogEntry = {
    ...environment,
    id: randomUUID() as RuntimeId,
    owner: { kind: 'personal', id: other.id, name: other.displayName },
  }
  const resolveForAccount = async (actor: typeof admin, id: string) => {
    if (actor.id === admin.id && id === environment.id) return environment
    if (actor.id === other.id && id === otherEnv.id) return otherEnv
    throw new Error('not-found')
  }
  const catalog = {
    resolveForAccount,
    resolveForLanding: async (actor: typeof admin) => actor.id === admin.id ? environment : otherEnv,
    resolveForOwner: async (actor: typeof admin) => actor.id === admin.id ? environment : otherEnv,
    pageForAccount: async (actor: typeof admin) => ({ items: [actor.id === admin.id ? environment : otherEnv], nextCursor: null }),
    pageForAdministrator: async () => ({ items: [environment, otherEnv], nextCursor: null }),
  }

  const channels = new GatewayNodeChannels({
    authorizeChannel: centerAuthorizeChannel,
    authorizeAdministratorNode: async () => remoteNodeId,
  }, centerConfig.nodeChannel)
  const services = new GatewayNodeServices({ authorizeChannel: centerAuthorizeChannel }, channels, centerConfig.nodeService)
  const makeDeps = (cfg: typeof centerConfig, id: RuntimeNodeId, authChannel: typeof centerAuthorizeChannel): GatewayDeps => ({
    cfg,
    auth: new AuthService(db, cfg),
    users,
    projects: new ProjectService(db, cfg),
    audit: new AuditService(db),
    instances: new InstanceManager(db, cfg),
    runtimeCatalog: catalog,
    nodeServiceIdentity: { nodeId: id, organizationId: lease.organizationId, authorize: authChannel },
  })
  const centerDeps = makeDeps(centerConfig, localNodeId, centerAuthorizeChannel)
  const remoteDeps = makeDeps(remoteConfig, remoteNodeId, remoteAuthorizeChannel)
  const centerRouter = new GatewayRuntimeRouter(new LocalRuntimeAdapter(centerDeps), { localNodeId, catalog })
  const proxy = new GatewayNodeServiceProxy({
    localNodeId,
    resolveForAccount,
    resolveForAdministrator: resolveForAccount,
    authorizeAdministratorNode: async () => remoteNodeId,
    authorizeAccountNode: async () => {},
    resolvePlacement: (actor, selection) => centerRouter.placement(actor, selection),
    resetScopeCookie: () => scopeCookie('personal', centerConfig),
  }, services, 15_000, centerConfig.nodeService)
  cleanups.push(async () => { await proxy.close(); await services.close(); await channels.close() })

  centerDeps.nodeChannels = channels
  centerDeps.nodeServices = services
  centerDeps.nodeServiceProxy = proxy
  centerDeps.runtimeRouter = centerRouter
  remoteDeps.runtimeRouter = new GatewayRuntimeRouter(new LocalRuntimeAdapter(remoteDeps), { localNodeId: remoteNodeId, catalog })

  let slowRelease!: () => void
  const slowGate = new Promise<void>(resolve => { slowRelease = resolve })
  cleanups.push(async () => { slowRelease() })
  const remoteWss = new WebSocketServer({ noServer: true })
  remoteWss.on('headers', headers => { headers.push(`${NODE_SERVICE_TARGET_HEADER}: ${remoteNodeId}`) })
  cleanups.push(async () => { await new Promise<void>(resolve => { remoteWss.close(() => { resolve() }) }) })

  const remoteServer = createGatewayServer(remoteDeps, {
    proxy: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://remote')
      if (url.pathname === '/api/slow' || url.pathname === '/api/partial') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.write('chunk-1:')
        await slowGate
        if (url.pathname === '/api/partial') res.destroy()
        else res.end('chunk-2')
        return
      }
      if (url.pathname === '/api/refuse') {
        res.writeHead(413, { 'content-type': 'text/plain', connection: 'close, x-local-hop', 'x-local-hop': 'local' })
        res.end('too large')
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      const body = Buffer.concat(chunks)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ path: url.pathname, bytes: body.length, echo: body.toString('utf8') }))
    },
    upgrade: async (req, socket, head) => {
      remoteWss.handleUpgrade(req, socket, head, ws => {
        ws.on('message', data => { ws.send(data) })
      })
    },
  })
  const centerServer = createGatewayServer(centerDeps, {
    proxy: async (_req, res) => { res.writeHead(500); res.end('unexpected-local') },
    upgrade: async (_req, socket) => { socket.destroy() },
  })
  const remoteBase = await listen(remoteServer)
  cleanups.push(() => closeServer(remoteServer))
  const centerBase = await listen(centerServer)
  cleanups.push(() => closeServer(centerServer))
  centerConfig.publicOrigins = [centerBase]
  remoteConfig.publicOrigins = [centerBase, remoteBase]

  const agentController = new AbortController()
  if (options?.legacyV1Peer) {
    // Connect a minimal legacy v1 peer that omits `x-dsh-node-service-modes`.
    const wsUrl = new URL(NODE_CHANNEL_PATH, centerBase)
    wsUrl.protocol = 'ws:'
    const ws = new WebSocket(wsUrl, NODE_CHANNEL_PROTOCOL, {
      headers: {
        authorization: `Bearer ${credential}`,
        [NODE_CONNECTION_HEADER]: lease.connectionId,
        [NODE_EPOCH_HEADER]: lease.epoch,
      },
      perMessageDeflate: false,
    })
    const ready = new Promise<void>((resolve, reject) => {
      ws.once('error', reject)
      ws.on('message', raw => {
        const msg = JSON.parse(raw.toString()) as { kind: string; id?: string; release?: string | null; mode?: string }
        if (msg.kind === 'ready') resolve()
        else if (msg.kind === 'service') {
          expect(msg.mode).toBeUndefined()
          const dialer = new NodeDialer([centerBase], 60_000, () => {})
          void runNodeServiceBridge({
            dialer, credential, lease, requestTimeoutMs: 5_000, localUrl: remoteBase, release: msg.release ?? null,
          }, msg.id as never, agentController.signal).catch(() => {})
        }
      })
    })
    cleanups.push(async () => {
      agentController.abort()
      ws.terminate()
    })
    await ready
  } else {
    const channelReady = new Promise<void>(resolve => {
      const dialer = new NodeDialer([centerBase], 60_000, () => {})
      const run = runNodeChannel({
        dialer, credential, lease, requestTimeoutMs: 10_000, retryMs: 60_000,
        limits: loadNodeChannelClientLimits({ HGW_NODE_AGENT_CHANNEL_MAX_INFLIGHT: '1' })!, localGatewayUrl: remoteBase, maxServices: centerConfig.nodeService.maxPerNode,
      }, agentController.signal, event => {
        if (event.status === 'channel-ready') resolve()
      }, async () => ({ platform: 'linux', architecture: 'x64', uptimeSeconds: 1, executionReady: true }))
      cleanups.push(async () => { agentController.abort(); await run.catch(() => {}) })
    })
    await channelReady
  }

  const login = async (username: string): Promise<string> => {
    const res = await fetch(`${centerBase}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: centerBase },
      body: new URLSearchParams({ username, password: 'pw-12345678' }),
      redirect: 'manual',
    })
    const cookie = (res.headers.get('set-cookie') ?? '').split(';', 1)[0]!
    await res.arrayBuffer()
    return cookie
  }
  const cookie = await login('h2-admin')
  const otherCookie = await login('h2-other')

  return {
    centerBase, remoteBase, cookie, otherCookie, admin, other, environment, otherEnv, remoteNodeId,
    services, proxy, channels, slowRelease,
    onAuthorize: (callback?: () => Promise<void>) => { beforeCheck = callback },
    revoke: () => { revoked = true; services.revoke(remoteNodeId); channels.revoke(remoteNodeId) },
    authorizeCalls: () => centerAuthorizeCalls, resetAuthorizeCalls: () => { centerAuthorizeCalls = 0 },
  }
}

async function loopbackPool(options: { beforeOpen?(): Promise<void>; revalidate?(): Promise<void> } = {}) {
  const server = createH2Server()
  const incoming = deferred<ServerHttp2Stream>()
  server.on('stream', stream => { incoming.resolve(stream) })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  cleanups.push(() => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()) }))
  let live = 0
  const open = vi.fn(async () => {
    await options.beforeOpen?.()
    const socket = connect((server.address() as AddressInfo).port, '127.0.0.1')
    live += 1
    socket.once('close', () => { live -= 1 })
    await once(socket, 'connect')
    return socket
  })
  const pool = new NodeServiceHttpPool({
    open,
    supportsH2: () => true,
    capacity: () => live >= 1 ? 'global' : 'available',
    revalidate: options.revalidate ?? (async () => {}),
    released: stream => new Promise(resolve => { stream.once('close', resolve) }),
  }, loadNodeServiceConfig({ HGW_NODE_SERVICE_HTTP_MAX_IDLE_CONNECTIONS: '1' }))
  cleanups.push(() => pool.close())
  return { pool, incoming: incoming.promise, open }
}

describe('HTTP/2 (h2c) multiplexed node-service trunk', () => {
  it('validates HGW_NODE_SERVICE_HTTP2_TRUNK and defaults to enabled with tuned idle retention', () => {
    const defaults = loadNodeServiceConfig({})
    expect(defaults.http2Trunk).toBe(true)
    expect(defaults.httpIdleTimeoutMs).toBe(120_000)
    expect(defaults.httpMaxIdlePerNode).toBe(12)
    expect(loadNodeServiceConfig({ HGW_NODE_SERVICE_HTTP2_TRUNK: 'off' }).http2Trunk).toBe(false)
    expect(() => loadNodeServiceConfig({ HGW_NODE_SERVICE_HTTP2_TRUNK: 'yes' })).toThrow('HGW_NODE_SERVICE_HTTP2_TRUNK')
  })

  it('waits for a cancelled raw trunk opening before pool shutdown completes', async () => {
    const started = barrier(), release = barrier(), owner = new AbortController()
    const f = await loopbackPool({ beforeOpen: async () => { started.resolve(); await release.promise } })
    const acquiring = f.pool.acquireH2(randomUUID() as RuntimeNodeId, owner.signal)
    await started.promise
    owner.abort()
    await expect(acquiring).rejects.toMatchObject({ status: 409 })
    let closed = false
    const closing = f.pool.close().then(() => { closed = true })
    await new Promise<void>(resolve => { setImmediate(resolve) })
    try { expect(closed).toBe(false) } finally { release.resolve(); await closing }
  })

  it('drains an existing stream on peer GOAWAY during revalidation and keeps it visible until release', async () => {
    const checking = barrier(), checked = barrier()
    const f = await loopbackPool({ revalidate: async () => { checking.resolve(); await checked.promise } })
    const node = randomUUID() as RuntimeNodeId, signal = new AbortController().signal
    const first = (await f.pool.acquireH2(node, signal))!
    const request = first.session.request({ ':path': '/' })
    request.end()
    const upstream = await f.incoming
    const reusing = f.pool.acquireH2(node, signal)
    await checking.promise
    try {
      const goaway = once(first.session, 'goaway')
      upstream.session!.goaway()
      await goaway
      const refused = expect(reusing).rejects.toMatchObject({ status: 503, code: 'node-service/unavailable' })
      checked.resolve()
      await refused
      expect(f.pool.diagnostics()).toMatchObject({ active: 1, idle: 0, opened: 1, reused: 0 })
      const data: Buffer[] = []
      request.on('data', chunk => { data.push(Buffer.from(chunk)) })
      const completed = once(request, 'end')
      upstream.end('complete')
      await completed
      expect(Buffer.concat(data).toString()).toBe('complete')
    } finally { checked.resolve(); first.release() }
    expect(f.pool.diagnostics()).toMatchObject({ active: 0, idle: 0 })
  })

  it('counts the surviving cold borrower and evicts idle HTTP/2 across nodes under global pressure', async () => {
    const opening = barrier(), release = barrier()
    const f = await loopbackPool({ beforeOpen: async () => { opening.resolve(); await release.promise } })
    const node = randomUUID() as RuntimeNodeId, signal = new AbortController().signal
    const leaving = new AbortController()
    const cancelled = f.pool.acquireH2(node, leaving.signal)
    await opening.promise
    const survivor = f.pool.acquireH2(node, signal)
    leaving.abort()
    try { await expect(cancelled).rejects.toMatchObject({ status: 409 }) } finally { release.resolve() }
    const first = (await survivor)!
    expect(first.reused).toBe(false)
    first.release()
    const next = (await f.pool.acquireH2(randomUUID() as RuntimeNodeId, signal))!
    expect(next.reused).toBe(false)
    expect(f.open).toHaveBeenCalledTimes(2)
    expect(f.pool.diagnostics()).toMatchObject({ opened: 2, reused: 0, queued: 1, idle: 0, active: 1 })
    await f.pool.closeIdle(undefined, true)
    next.release()
    expect(f.pool.diagnostics()).toMatchObject({ idle: 0 })
  })

  it('multiplexes 25 concurrent GET and POST requests over 1 WAN WebSocket even when maxPerNode=2', async () => {
    const f = await createTrunkFixture({ HGW_NODE_SERVICE_MAX_CONNECTIONS: '2', HGW_NODE_SERVICE_MAX_PER_NODE: '2' })
    const open = vi.spyOn(f.services, 'open')
    const results = await Promise.all(Array.from({ length: 25 }, async (_, i) => {
      const payload = i % 2 === 0 ? undefined : `payload-${String(i)}-`.repeat(500)
      const res = await fetch(`${f.centerBase}/api/rpc-${String(i)}?dshRuntime=${f.environment.id}`, {
        method: payload === undefined ? 'GET' : 'POST',
        headers: { cookie: f.cookie, origin: f.centerBase },
        ...(payload === undefined ? {} : { body: payload }),
      })
      expect(res.status).toBe(200)
      return { index: i, expected: payload ?? '', json: await res.json() as { path: string; bytes: number; echo: string } }
    }))
    for (const item of results) {
      expect(item.json.path).toBe(`/api/rpc-${String(item.index)}`)
      expect(item.json.echo).toBe(item.expected)
    }
    expect(open).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledWith(f.remoteNodeId, expect.any(AbortSignal), 'h2')
    expect(f.proxy.diagnostics().pool.opened).toBe(1)
    expect(f.proxy.diagnostics().pool.reused).toBe(24)
  })

  it('delivers the buffered body of a short response before reusing the trunk', async () => {
    const f = await createTrunkFixture()
    const open = vi.spyOn(f.services, 'open')
    for (const path of ['/api/first', '/api/second']) {
      const response = await fetch(`${f.centerBase}${path}?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ path, bytes: 0, echo: '' })
    }
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('isolates per-stream cancellation and per-user revocation without dropping sibling streams on the same trunk', async () => {
    const f = await createTrunkFixture({ HGW_NODE_SERVICE_MAX_CONNECTIONS: '2', HGW_NODE_SERVICE_MAX_PER_NODE: '2' })
    const open = vi.spyOn(f.services, 'open')
    const adminSlow = await fetch(`${f.centerBase}/api/slow?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
    const otherSlow = await fetch(`${f.centerBase}/api/slow?dshRuntime=${f.otherEnv.id}`, { headers: { cookie: f.otherCookie } })
    const adminReader = adminSlow.body!.getReader()
    const otherReader = otherSlow.body!.getReader()
    expect(new TextDecoder().decode((await adminReader.read()).value)).toBe('chunk-1:')
    expect(new TextDecoder().decode((await otherReader.read()).value)).toBe('chunk-1:')

    // Revoke ONLY admin; other user's live stream on the exact same H2 trunk must complete cleanly.
    f.proxy.invalidate({ userId: f.admin.id })
    await expect(adminReader.read()).rejects.toThrow()
    adminReader.releaseLock()

    f.slowRelease()
    const rest = new TextDecoder().decode((await otherReader.read()).value)
    expect(rest).toBe('chunk-2')
    expect((await otherReader.read()).done).toBe(true)
    otherReader.releaseLock()
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('queues a browser upgrade while the sole H2 trunk is busy and evicts it once released', async () => {
    const f = await createTrunkFixture({ HGW_NODE_SERVICE_MAX_CONNECTIONS: '1', HGW_NODE_SERVICE_MAX_PER_NODE: '1' })
    const res = await fetch(`${f.centerBase}/api/slow?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
    expect(res.status).toBe(200)

    const ws = new WebSocket(`${f.centerBase.replace('http:', 'ws:')}/api/events?dshRuntime=${f.environment.id}`, {
      headers: { cookie: f.cookie, origin: f.centerBase },
    })
    const closed = new Promise<void>(resolve => { ws.once('close', () => { resolve() }) })
    cleanups.push(async () => { ws.terminate(); await closed })
    const opened = new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
    try {
      await expect.poll(() => f.proxy.diagnostics().pool.waiting).toBe(1)
    } finally { f.slowRelease() }
    await res.arrayBuffer()
    await opened
    const reply = new Promise<string>((resolve, reject) => {
      ws.once('message', data => { resolve(data.toString()) })
      ws.once('error', reject)
    })
    ws.send('ping-over-ws')
    expect(await reply).toBe('ping-over-ws')
  })

  it('coalesces simultaneous in-flight revalidations on a warm trunk while still rechecking sequential requests', async () => {
    const f = await createTrunkFixture()
    const warmup = await fetch(`${f.centerBase}/api/warm?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
    expect(warmup.status).toBe(200); await warmup.arrayBuffer()
    f.resetAuthorizeCalls()

    const gate = barrier()
    f.onAuthorize(() => gate.promise)
    const revalidation = vi.spyOn(f.services, 'revalidate')
    const pending = Promise.all(Array.from({ length: 6 }, (_, i) =>
      fetch(`${f.centerBase}/api/burst-${String(i)}?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })))
    try {
      await expect.poll(() => revalidation.mock.calls.length).toBe(6)
    } finally { gate.resolve(); f.onAuthorize() }
    const burst = await pending
    for (const r of burst) { expect(r.status).toBe(200); await r.arrayBuffer() }
    expect(f.authorizeCalls()).toBe(1)

    // The very next sequential request immediately performs a fresh PG check.
    const next = await fetch(`${f.centerBase}/api/seq?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
    expect(next.status).toBe(200); await next.arrayBuffer()
    expect(f.authorizeCalls()).toBe(2)
  })

  it('aborts active streaming responses with an error (never silent truncation) when the node is revoked mid-stream', async () => {
    const f = await createTrunkFixture({ HGW_NODE_SERVICE_MAX_CONNECTIONS: '1', HGW_NODE_SERVICE_MAX_PER_NODE: '1' })
    const slow = await fetch(`${f.centerBase}/api/slow?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
    const reader = slow.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('chunk-1:')
    f.revoke()
    await expect(reader.read()).rejects.toThrow()
    reader.releaseLock()
    const after = await fetch(`${f.centerBase}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
    expect(after.status).toBe(503)
    await after.arrayBuffer()
  })

  it('rejects an incomplete upstream response and continues serving other streams', async () => {
    const f = await createTrunkFixture()
    const partial = await fetch(`${f.centerBase}/api/partial?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
    const reader = partial.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('chunk-1:')
    f.slowRelease()
    await expect(reader.read()).rejects.toThrow()
    reader.releaseLock()
    const next = await fetch(`${f.centerBase}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
    expect(await next.json()).toMatchObject({ bytes: 0 })
  })

  it('forwards an early HTTP refusal while the upload is open and strips hop-local fields', async () => {
    const f = await createTrunkFixture()
    const req = request(`${f.centerBase}/api/refuse?dshRuntime=${f.environment.id}`, {
      method: 'POST', headers: { cookie: f.cookie, origin: f.centerBase },
    })
    const response = new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      req.once('response', resolve)
      req.on('error', reject)
    })
    try {
      req.write('upload in progress')
      const res = await response
      expect(res.statusCode).toBe(413)
      expect(res.headers['x-local-hop']).toBeUndefined()
      const chunks = []
      for await (const chunk of res) chunks.push(chunk)
      expect(Buffer.concat(chunks).toString()).toBe('too large')
    } finally { req.destroy() }
  })

  it('forwards a framed GET body to the selected Gateway', async () => {
    const f = await createTrunkFixture()
    const req = request(`${f.centerBase}/api/echo?dshRuntime=${f.environment.id}`, {
      headers: { cookie: f.cookie, 'content-length': '4' },
    })
    const response = new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      req.once('response', resolve)
      req.on('error', reject)
    })
    try {
      req.end('data')
      const res = await response
      const chunks = []
      for await (const chunk of res) chunks.push(chunk)
      expect(JSON.parse(Buffer.concat(chunks).toString())).toMatchObject({ echo: 'data' })
    } finally { req.destroy() }
  })

  it('falls back seamlessly to HTTP/1.1 when connected to a legacy v1 peer without H2 capability', async () => {
    const f = await createTrunkFixture({}, { legacyV1Peer: true })
    const open = vi.spyOn(f.services, 'open')
    expect(f.services.supportsH2(f.remoteNodeId)).toBe(false)
    const res = await fetch(`${f.centerBase}/api/legacy?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ path: '/api/legacy' })
    expect(open).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledWith(f.remoteNodeId, expect.any(AbortSignal))
  })
})
