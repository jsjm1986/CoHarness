/** Existing Gateway authentication and APIs over real outbound HTTP/WebSocket node connections. */
import { fork } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { createServer as createTcpServer, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ClientRequest, createServer, type Agent, type Server } from 'node:http'
import { PassThrough, Readable, type Duplex } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { GatewayBrowserStreamBroker } from '../src/browser-profile-broker.ts'
import { ManagedBrowserDaemon } from '../src/browser-profile-daemon.ts'
import { BrowserProfileService } from '../src/browser-profiles.ts'
import { createBrowserProfileController } from '../src/browser-profile-api.ts'
import { AuthService } from '../src/auth.ts'
import { AuditService } from '../src/audit.ts'
import { UserService } from '../src/users.ts'
import { ProjectService } from '../src/projects.ts'
import { openDb } from '../src/db.ts'
import { InstanceManager } from '../src/instances.ts'
import { createGatewayServer, scopeCookie, type GatewayDeps, type GatewayHandlers } from '../src/server.ts'
import { createGatewayForwardAuthority, type GatewayForwardClaims } from '../src/forwarded-principal.ts'
import { GatewayPrincipalSigner } from '../src/principal.ts'
import { createAdminApiHandler } from '../src/admin-api.ts'
import { GatewayRuntimeRouter, LocalRuntimeAdapter, type RuntimePlacement } from '../src/runtime-router.ts'
import { RuntimeCatalogError, type RuntimeCatalogEntry, type RuntimeId, type RuntimeNodeId } from '../src/runtime-catalog.ts'
import { NodeAccessError, type NodeCredential, type NodeLease } from '../src/node-access.ts'
import type { AccessInvalidationSubject, GatewayAccessMonitor } from '../src/access-invalidation.ts'
import { GatewayNodeChannels } from '../src/node-channel.ts'
import { runNodeChannel } from '../src/node-channel-client.ts'
import { NodeDialer, type NodeDialReason } from '../src/node-dialer.ts'
import { loadNodeChannelClientLimits, NODE_CHANNEL_PROTOCOL, type NodeProbeId } from '../src/node-channel-protocol.ts'
import { GatewayNodeServices, loadNodeServiceConfig } from '../src/node-service.ts'
import { GatewayNodeServiceProxy, type NodeServiceProxyDirectory } from '../src/node-service-proxy.ts'
import { NodeServiceHttpPool } from '../src/node-service-http-pool.ts'
import { NODE_SERVICE_ASSET_GENERATION_HEADER, NODE_SERVICE_IDENTITY_PATH, NODE_SERVICE_PROTOCOL_VERSION, NODE_SERVICE_TARGET_HEADER, nodeServiceLocalOrigin, NodeServiceError, RELEASE_COMBO_DIGEST_HEADER, runNodeServiceBridge } from '../src/node-service-stream.ts'
import { testConfig } from './test-config.ts'

const releases: Array<() => Promise<void>> = []
afterEach(async () => {
  const failures: unknown[] = []
  for (const release of releases.splice(0).reverse()) {
    try { await release() } catch (error) { failures.push(error) }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'Node service cleanup failed')
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
}

async function close(server: Server): Promise<void> {
  if (!server.listening) return
  server.closeAllConnections()
  await new Promise<void>((done, reject) => { server.close(error => { if (error) reject(error); else done() }) })
}

/** A closed loopback port: the first dial candidate answers ECONNREFUSED. */
async function deadPort(): Promise<string> {
  const probe = createServer()
  const url = await listen(probe)
  await close(probe)
  return url
}

function isolatedAgent(
  config: { center: string; local: string; credential: NodeCredential; lease: NodeLease; maxServices: number },
  signal: AbortSignal,
  ready: () => void,
): Promise<void> {
  const compiled = process.env.HGW_TEST_NODE_SERVICE_AGENT === 'compiled'
  const child = fork(fileURLToPath(new URL('./fixtures/node-service-compat-agent.mjs', import.meta.url)), [compiled ? 'lib' : 'src'], {
    execArgv: compiled ? [] : ['--import', import.meta.resolve('tsx/esm')],
    env: {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT,
      NODE_DISABLE_COMPILE_CACHE: '1',
      TSX_DISABLE_CACHE: '1',
      TSX_TSCONFIG_PATH: fileURLToPath(new URL('../tsconfig.run.json', import.meta.url)),
    },
    silent: true,
  })
  let stderr = '', failure: Error | undefined, forced: ReturnType<typeof setTimeout> | undefined
  child.stderr?.on('data', bytes => { stderr = (stderr + String(bytes)).slice(-4096) })
  child.stdout?.resume()
  child.on('error', error => { failure = error })
  child.on('message', message => {
    if (message !== null && typeof message === 'object' && 'status' in message && message.status === 'channel-ready') ready()
  })
  const stop = () => {
    if (child.connected) child.send('stop', error => { if (error) child.kill() })
    forced ??= setTimeout(() => { child.kill('SIGKILL') }, 5_000)
    forced.unref()
  }
  signal.addEventListener('abort', stop, { once: true })
  return new Promise<void>((resolve, reject) => {
    child.once('close', (code, signalCode) => {
      signal.removeEventListener('abort', stop)
      clearTimeout(forced)
      if (failure !== undefined) reject(failure)
      else if (code !== 0) reject(new Error(`Node channel fixture exited with ${String(code ?? signalCode)}. ${stderr}`))
      else resolve()
    })
    child.send(config, error => {
      if (error) { failure = error; child.kill() }
    })
    if (signal.aborted) stop()
  })
}

async function fixture(overrides: NodeJS.ProcessEnv = {}, resolveOwners = false, ambiguousPersonal = false, failedDial?: 'control' | 'service',
  mixedReleaseAgent?: 'compatible' | 'future-wire', approvePersonalRead?: NodeServiceProxyDirectory['approvePersonalRead'],
  monitor?: GatewayAccessMonitor, remoteCombo?: GatewayHandlers['proxy'], remoteMonitor?: GatewayAccessMonitor) {
  const root = await mkdtemp(join(tmpdir(), 'hgw-node-service-'))
  releases.push(() => rm(root, { recursive: true, force: true }))
  const db = openDb(join(root, 'accounts.sqlite'))
  releases.push(async () => { db.close() })
  const centerConfig = testConfig(join(root, 'center'), { HGW_NODE_SERVICE_FORWARDING: 'on', ...overrides })
  const remoteConfig = testConfig(join(root, 'remote'), {
    HGW_NODE_SERVICE_PREPARED_READ_DELEGATION: overrides.HGW_NODE_SERVICE_PREPARED_READ_DELEGATION,
  })
  if (mixedReleaseAgent !== undefined) {
    centerConfig.releaseId = 'center-release-2'
    remoteConfig.releaseId = 'node-release-1'
  }
  const users = new UserService(db, centerConfig)
  const admin = await users.create({ username: 'owner', password: 'pw-12345678', role: 'admin' })
  await users.changeOwnPassword(admin.id, 'pw-12345678')
  const other = await users.create({ username: 'other', password: 'pw-12345678' })
  await users.changeOwnPassword(other.id, 'pw-12345678')
  const nodeId = randomUUID() as RuntimeNodeId, localNodeId = randomUUID() as RuntimeNodeId
  const lease: NodeLease = { protocolVersion: 1, organizationId: randomUUID() as NodeLease['organizationId'], nodeId,
    connectionId: randomUUID() as NodeLease['connectionId'], epoch: '1' as NodeLease['epoch'], executionReady: false,
    expiresAt: new Date(Date.now() + 60_000).toISOString(), heartbeatMs: 1000 }
  const credential = `dsh_node_${randomBytes(32).toString('base64url')}` as NodeCredential
  let live = true
  const authorizeChannel = async (token: string, input: unknown) => {
    const value = input as { connectionId: string; epoch: string }
    if (!live || token !== credential) throw new NodeAccessError(401, 'node-access/unauthorized')
    if (value.connectionId !== lease.connectionId || value.epoch !== lease.epoch) throw new NodeAccessError(409, 'node-access/lease-lost')
    return lease
  }
  const authorizeAdministratorNode = async (actor: typeof admin, id: string) => {
    const current = users.getById(actor.id)
    if (current?.role !== 'admin' || current.status !== 'active') throw new NodeAccessError(403, 'node-access/forbidden')
    if (id !== nodeId) throw new NodeAccessError(404, 'node-access/not-found')
    return nodeId
  }
  const environment: RuntimeCatalogEntry = { id: randomUUID() as RuntimeId,
    owner: { kind: 'personal', id: admin.id, name: admin.displayName },
    node: { id: nodeId, name: 'Computer B', status: 'active', lastHeartbeatAt: null },
    generation: 1, observedState: 'ready', routing: 'unavailable' }
  const resolveForAccount = async (actor: typeof admin, id: string) => {
    const current = users.getById(actor.id)
    if (id !== environment.id || actor.id !== admin.id || current?.status !== 'active') throw new RuntimeCatalogError(404, 'runtime-catalog/not-found')
    return environment
  }
  const resolveForAdministrator = async (actor: typeof admin, id: string) => {
    await authorizeAdministratorNode(actor, nodeId)
    if (id !== environment.id) throw new RuntimeCatalogError(404, 'runtime-catalog/not-found')
    return environment
  }
  const catalog = { resolveForAccount, resolveForLanding: async (actor: typeof admin) => resolveForAccount(actor, environment.id),
    resolveForOwner: async (actor: typeof admin, owner: { kind: 'personal' | 'project'; id: number }) => {
      if (ambiguousPersonal) throw new RuntimeCatalogError(409, 'runtime-catalog/ambiguous-target')
      if (owner.kind !== environment.owner.kind || owner.id !== environment.owner.id) throw new RuntimeCatalogError(404, 'runtime-catalog/not-found')
      return resolveForAccount(actor, environment.id)
    }, pageForAccount: async () => ({ items: [environment], nextCursor: null }),
    pageForAdministrator: async () => ({ items: [environment], nextCursor: null }) }
  const channels = new GatewayNodeChannels({ authorizeChannel, authorizeAdministratorNode }, centerConfig.nodeChannel)
  const services = new GatewayNodeServices({ authorizeChannel }, channels, centerConfig.nodeService)
  const key = remoteCombo === undefined ? undefined : generateKeyPairSync('ed25519')
  const signer = key === undefined ? undefined : new GatewayPrincipalSigner(key.privateKey, lease.organizationId, 30_000)
  const proxy = new GatewayNodeServiceProxy({ localNodeId, resolveForAccount, resolveForAdministrator, authorizeAdministratorNode,
    authorizeAccountNode: async (actor, selected) => {
      if (actor.id !== admin.id || selected !== nodeId || users.getById(actor.id)?.status !== 'active') {
        throw new NodeAccessError(403, 'node-access/forbidden')
      }
    },
    ...(resolveOwners ? { resolvePlacement: (actor, selection) => centerRouter.placement(actor, selection), resetScopeCookie: () => scopeCookie('personal', centerConfig) } : {}),
    ...(approvePersonalRead === undefined ? {} : { approvePersonalRead }),
  }, services, 5000, centerConfig.nodeService, monitor,
  signer === undefined ? (approvePersonalRead === undefined ? undefined : async () => 'fixture-forwarding-assertion')
    : async (target, user, request) => signer.issueForward({ issuerNode: localNodeId, audienceNode: target.nodeId,
      user: users.getById(user.id)!, request,
      selection: { runtimeId: target.runtimeId ?? null, target: target.resolvedTarget ?? null },
      context: { environment: { id: environment.id, nodeId } },
    }))
  let attestationCalls = 0
  const makeDeps = (cfg: typeof centerConfig, id: RuntimeNodeId): GatewayDeps => ({
    cfg, auth: new AuthService(db, cfg), users, projects: new ProjectService(db, cfg), audit: new AuditService(db),
    instances: new InstanceManager(db, cfg), runtimeCatalog: catalog,
    nodeServiceIdentity: { nodeId: id, organizationId: lease.organizationId, authorize: (token, input) => {
      if (id === nodeId) attestationCalls += 1
      return authorizeChannel(token, input)
    } },
  })
  const remoteDeps = makeDeps(remoteConfig, nodeId), centerDeps = makeDeps(centerConfig, localNodeId)
  if (remoteMonitor !== undefined) remoteDeps.accessMonitor = remoteMonitor
  if (key !== undefined) {
    const pem = key.publicKey.export({ format: 'pem', type: 'spki' }).toString()
    const publishedKeyCandidate = (id: string) => id === localNodeId ? pem : null
    Object.assign(remoteDeps, createGatewayForwardAuthority({ issuerKey: async id => id === localNodeId ? key.publicKey : null, publishedKeyCandidate },
      { audienceNode: nodeId, organization: lease.organizationId }, 30_000))
  }
  const centerRouter = new GatewayRuntimeRouter(new LocalRuntimeAdapter(centerDeps), { localNodeId, catalog })
  if (resolveOwners) centerDeps.runtimeRouter = centerRouter
  remoteDeps.runtimeRouter = new GatewayRuntimeRouter(new LocalRuntimeAdapter(remoteDeps), { localNodeId: nodeId, catalog })
  const remoteStarts: number[] = [], localStarts: number[] = []
  if (resolveOwners) {
    remoteDeps.instances.ensureRunning = async subject => { remoteStarts.push(subject.id); return { port: 40000, generation: 1 } }
    centerDeps.instances.ensureRunning = async subject => { localStarts.push(subject.id); throw new Error('A remote scope cannot start locally') }
  }
  centerDeps.nodeChannels = channels; centerDeps.nodeServices = services; centerDeps.nodeServiceProxy = proxy
  const events = new WebSocketServer({ noServer: true })
  events.on('headers', values => { values.push(`${NODE_SERVICE_TARGET_HEADER}: ${nodeId}`) })
  const slow = deferred<void>(), slowResponse = deferred<void>()
  let localCalls = 0, remoteCalls = 0
  const remoteHttpSockets = new Set<import('node:net').Socket>()
  const remoteHandlers: GatewayHandlers = {
    admin: createAdminApiHandler(remoteDeps),
    proxy: async (req, res, context) => {
      remoteCalls++
      if (!remoteHttpSockets.has(req.socket)) {
        remoteHttpSockets.add(req.socket)
        req.socket.once('close', () => { remoteHttpSockets.delete(req.socket) })
      }
      if (remoteCombo !== undefined && req.url?.startsWith('/plugins/combo.js??')) return remoteCombo(req, res, context)
      if (req.url?.startsWith('/api/browser-state')) {
        res.writeHead(200, { 'clear-site-data': '"cookies"',
          'set-cookie': ['runtime_ui=open; Path=/', 'hgw_scope=project:19; Path=/'] }).end('ok')
        return
      }
      if (req.url?.startsWith('/api/final-buffer')) {
        res.writeHead(200, { 'content-type': 'text/plain', connection: 'close' })
        res.end('buffered-response'.repeat(128))
        return
      }
      if (req.url?.startsWith('/api/export')) {
        res.writeHead(200, { 'content-type': 'application/json', 'content-disposition': 'attachment; filename="records.json"' })
        const chunk = Buffer.alloc(256 * 1024, 'a')
        await pipeline(Readable.from((function* () {
          yield '"'
          for (let index = 0; index < 24; index++) yield chunk
          yield '"'
        })()), res)
        return
      }
      if (req.url?.startsWith('/api/slow')) {
        res.writeHead(200, { 'content-type': 'text/plain' }); res.write('first'); slowResponse.resolve()
        await slow.promise
        if (!res.destroyed) res.end('last')
        return
      }
      const parts: Buffer[] = []
      for await (const part of req) parts.push(Buffer.from(part))
      if (req.url?.startsWith('/api/reset-after-post')) { res.destroy(); return }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ node: nodeId, user: context.user.id, runtime: context.environment?.id,
        bytes: Buffer.concat(parts).toString('base64'), path: req.url }))
    },
    upgrade: async (req, socket, head) => { events.handleUpgrade(req, socket, head, ws => { ws.on('message', bytes => { ws.send(bytes) }) }) },
  }
  const remote = createGatewayServer(remoteDeps, remoteHandlers)
  const center = createGatewayServer(centerDeps, {
    admin: createAdminApiHandler(centerDeps),
    proxy: async (_req, res) => { localCalls++; res.end('center') },
    upgrade: async (_req, socket) => { localCalls++; socket.destroy() },
  })
  const agentStop = new AbortController(), ready = deferred<void>()
  let agent: Promise<void> | undefined
  releases.push(async () => {
    slow.resolve(); agentStop.abort()
    const [, , , agentOutcome] = await Promise.allSettled([proxy.close(), services.close(), channels.close(), agent])
    for (const client of events.clients) client.terminate()
    await new Promise<void>((done, reject) => { events.close(error => { if (error) reject(error); else done() }) })
    await Promise.all([close(center), close(remote), centerDeps.instances.stopAll(), remoteDeps.instances.stopAll()])
    if (mixedReleaseAgent !== undefined && agentOutcome.status === 'rejected') throw agentOutcome.reason
  })
  const remoteBase = await listen(remote), base = await listen(center)
  centerConfig.publicOrigins.push(base); remoteConfig.publicOrigins.push(base, remoteBase)
  const dialEvents: Array<{ origin: string; reason: NodeDialReason }> = []
  const serviceDialEvents: Array<{ origin: string; reason: NodeDialReason }> = []
  const dialUrls = failedDial === 'control' ? [await deadPort(), base] : [base]
  let serviceDialer: NodeDialer | undefined
  if (failedDial === 'service') {
    const interrupted = createServer()
    interrupted.on('upgrade', (_request, socket) => { socket.destroy() })
    releases.push(() => close(interrupted))
    serviceDialer = new NodeDialer([await listen(interrupted), base], 60_000,
      (origin, reason) => { serviceDialEvents.push({ origin, reason }) })
  }
  let localGatewayUrl = remoteBase
  if (mixedReleaseAgent === 'future-wire') {
    const future = createServer((req, res) => {
      if (req.url === NODE_SERVICE_IDENTITY_PATH) {
        attestationCalls += 1
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ protocolVersion: NODE_SERVICE_PROTOCOL_VERSION + 1,
          nodeId, organizationId: lease.organizationId, release: remoteConfig.releaseId }))
      } else {
        remoteCalls += 1
        res.end('future-wire request')
      }
    })
    releases.push(() => close(future))
    localGatewayUrl = await listen(future)
  }
  agent = mixedReleaseAgent === undefined
    ? runNodeChannel({ dialer: new NodeDialer(dialUrls, 60_000, (origin, reason) => { dialEvents.push({ origin, reason }) }),
      serviceDialer, credential, lease,
      limits: loadNodeChannelClientLimits({})!, requestTimeoutMs: 5000, retryMs: failedDial === 'control' ? 5 : 60_000,
      localGatewayUrl, maxServices: centerConfig.nodeService.maxPerNode }, agentStop.signal,
    event => { if (event.status === 'channel-ready') ready.resolve() },
    async () => ({ platform: 'linux', architecture: 'x64', uptimeSeconds: 1, executionReady: false }))
    : isolatedAgent({ center: base, local: localGatewayUrl, credential, lease, maxServices: centerConfig.nodeService.maxPerNode },
      agentStop.signal, ready.resolve)
  await Promise.race([ready.promise, agent.then(() => { throw new Error('Node channel stopped before readiness') })])
  const login = async (username: string) => {
    const response = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { origin: base },
      body: new URLSearchParams({ username, password: 'pw-12345678' }) })
    expect(response.status).toBe(302); await response.arrayBuffer()
    return response.headers.get('set-cookie')!.split(';')[0]!
  }
  const cookie = await login('owner')
  return { base, remoteBase, nodeId, localNodeId, environment, cookie, login, admin, users, channels, services, proxy, lease, credential, centerDeps, remoteDeps, remoteHandlers,
    remoteStarts, localStarts, dialEvents, serviceDialEvents,
    slow, slowResponse, counters: () => ({ localCalls, remoteCalls }), remoteHttpConnections: () => remoteHttpSockets.size,
    attestationCalls: () => attestationCalls,
    disableForwarding: () => { centerDeps.nodeServiceProxy = undefined },
    misbind: () => { remoteDeps.nodeServiceIdentity!.nodeId = localNodeId },
    otherOrganization: () => { remoteDeps.nodeServiceIdentity!.organizationId = randomUUID() },
    rejectLocalLease: () => {
      const authorize = remoteDeps.nodeServiceIdentity!.authorize
      remoteDeps.nodeServiceIdentity!.authorize = async (token, input) => {
        await authorize(token, input)
        throw new NodeAccessError(409, 'node-access/lease-lost')
      }
    },
    expire: () => { live = false },
    replaceChannel: async () => {
      Object.assign(lease, { connectionId: randomUUID(), epoch: String(BigInt(lease.epoch) + 1n) })
      const stop = new AbortController(), replacementReady = deferred<void>()
      const replacement = runNodeChannel({ dialer: new NodeDialer([base], 60_000, () => {}), credential, lease: { ...lease },
        limits: loadNodeChannelClientLimits({})!, requestTimeoutMs: 5000, retryMs: 60_000,
        localGatewayUrl: remoteBase, maxServices: centerConfig.nodeService.maxPerNode }, stop.signal,
      event => { if (event.status === 'channel-ready') replacementReady.resolve() },
      async () => ({ platform: 'linux', architecture: 'x64', uptimeSeconds: 1, executionReady: false }))
      releases.push(async () => { stop.abort(); await replacement })
      await replacementReady.promise
    },
    revoke: () => { live = false; channels.revoke(nodeId); services.revoke(nodeId) } }
}

it('forwards between different Gateway release identities over the v1 node protocol', async () => {
  const f = await fixture({}, false, false, undefined, 'compatible')
  const health = (base: string) => fetch(base + '/healthz/live').then(res => res.json())
  expect(await health(f.base)).toMatchObject({ release: 'center-release-2' })
  expect(await health(f.remoteBase)).toMatchObject({ release: 'node-release-1' })
  const target = `${f.base}/api/echo?dshRuntime=${f.environment.id}`
  const response = await fetch(target, { headers: { cookie: f.cookie } })
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ node: f.nodeId, runtime: f.environment.id })
  const other = await fetch(target, { headers: { cookie: await f.login('other') } })
  expect(other.status).toBe(404)
  await other.arrayBuffer()
  expect(f.attestationCalls()).toBe(1)
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 1 })
})

it('correlates browser startup and file reads across both Gateway operation rings', async () => {
  const f = await fixture({}, true)
  const selectors = `dshRuntime=${f.environment.id}&dshNode=${f.nodeId}&dshTarget=personal`
  const headers = { cookie: f.cookie, 'x-dsh-expected-principal-id': String(f.admin.id) }
  const proxy = f.remoteHandlers.proxy
  if (proxy === undefined) throw new Error('The loopback fixture has no Runtime proxy')
  const downstreamId = randomUUID()
  const receivedIds: Array<string | string[] | undefined> = []
  f.remoteHandlers.proxy = async (req, res, context) => {
    receivedIds.push(req.headers['x-dsh-operation-id'])
    if (req.method === 'POST') res.setHeader('x-dsh-operation-id', downstreamId)
    return proxy(req, res, context)
  }
  const combo = `/plugins/combo.js??first/client.js,second/client.js&rev=abcdef123456&${selectors}`
  for (const [path, options, operation] of [
    [`/?dshBootstrap=1&${selectors}`, { headers: { ...headers, accept: 'application/json' } }, 'bootstrap'],
    [`${combo}&dshAssetPreload=1`, { headers }, 'pluginCombo'],
    [`/api/workspaceFiles.read?${selectors}`, { method: 'POST', headers: { ...headers, origin: f.base }, body: '{}' }, 'workspaceFilesRead'],
  ] as const) {
    const response = await fetch(f.base + path, options)
    const forwarded = await response.json()
    expect(response.status, JSON.stringify(forwarded)).toBe(200)
    expect(forwarded).toMatchObject({ node: f.nodeId, runtime: f.environment.id })
    if (operation === 'pluginCombo') expect(forwarded.path).toBe(combo)
    const id = response.headers.get('x-dsh-operation-id')
    expect(id).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u)
    expect(id).not.toBe(downstreamId)
    expect(receivedIds.at(-1)).toBe(id)
    const samples = async (base: string) => {
      const result = await fetch(`${base}/admin/api/performance/operations?id=${id}`, { headers: { cookie: f.cookie } })
      expect(result.status).toBe(200)
      return result.json()
    }
    expect(await samples(f.base)).toMatchObject({ operations: [{ id, operation, status: 200, forwarding: { responseHeaders: expect.any(Number) } }] })
    expect(await samples(f.remoteBase)).toMatchObject({ operations: [{ id, operation, status: 200 }] })
  }
  expect(new Set(receivedIds).size).toBe(3)
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 3 })
})

it('opens a new node service connection when the ordinary topology reader is unavailable', async () => {
  const f = await fixture({ HGW_NODE_SERVICE_PREPARED_READ_DELEGATION: 'on' })
  const unavailable = vi.fn(async () => { throw new Error('Ordinary database checkout unavailable') })
  f.remoteDeps.topology = {
    read: unavailable, adminRead: unavailable, save: unavailable, preflight: unavailable, candidates: unavailable,
    assertNode: async () => {},
  }
  const response = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  const body = await response.json()
  expect(response.status, JSON.stringify(body)).toBe(200)
  expect(body).toMatchObject({ node: f.nodeId, runtime: f.environment.id })
  expect(unavailable).not.toHaveBeenCalled()
  expect(f.attestationCalls()).toBe(1)
})

async function preparedReadBridge() {
  const approval = { accessRevision: '4', generation: 1, port: 40000, startedAt: 1, launchStamp: 'stamp-1', expiresAt: Date.now() + 60_000 }
  let appliedRevision: bigint | undefined = 4n
  const listeners = new Set<(subject: AccessInvalidationSubject) => void | Promise<void>>()
  const monitor = {
    get available() { return appliedRevision !== undefined },
    currentRevision: () => appliedRevision,
    synchronize: async () => {},
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
  } satisfies GatewayAccessMonitor
  const f = await fixture({ HGW_NODE_SERVICE_PREPARED_READ_DELEGATION: 'on' }, false, false, undefined, undefined,
    async () => approval, undefined, undefined, monitor)
  const identity = f.remoteDeps.nodeServiceIdentity!
  const authorize = identity.authorize
  const claims: GatewayForwardClaims = {
    version: 1, issuer: 'harness-gateway', audience: 'dsh-node', organization: f.lease.organizationId,
    issuerNode: f.localNodeId, audienceNode: f.nodeId, user: f.users.getById(f.admin.id)!, nonce: randomUUID(),
    selection: { runtimeId: f.environment.id, target: 'personal' },
    context: { environment: { id: f.environment.id, nodeId: f.nodeId }, personalRead: approval },
    request: { method: 'GET', path: '/', sessionHash: createHash('sha256').update(f.cookie.split('=')[1]!).digest('hex') },
    issuedAt: Date.now(), expiresAt: approval.expiresAt,
  }
  f.remoteDeps.forwardedSessionPrincipal = () => ({ claims, issuerPublicKey: 'fixture-key', consume: () => true })
  f.remoteHandlers.readySession = async (_request, response, selection) => {
    response.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
      .end(JSON.stringify({ delegated: selection.managedPersonalRead === true, runtime: selection.runtimeId }))
    return true
  }
  const request = () => fetch(`${f.base}/?dshRuntime=${f.environment.id}&dshNode=${f.nodeId}&dshTarget=personal&dshBootstrap=1`,
    { headers: { cookie: f.cookie, accept: 'application/json', 'x-dsh-expected-principal-id': String(f.admin.id) } })
  return { ...f, request, identity, authorize, monitor,
    prove: (revision: bigint) => ({ nodeId: f.localNodeId, accessRevision: revision }),
    async apply(revision: bigint | undefined, subject?: AccessInvalidationSubject) {
      if (subject !== undefined) await Promise.all([...listeners].map(listener => listener(subject)))
      appliedRevision = revision
      if (revision !== undefined) approval.accessRevision = revision.toString()
    },
    async expectDelegation(expected: boolean) {
      const response = await request()
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ delegated: expected, runtime: f.environment.id })
    },
  }
}

it.each([false, true])('uses the managed bridge proof only through its applied revision (changed: %s)', async changed => {
  const f = await preparedReadBridge()
  f.remoteDeps.readiness = async () => { if (changed) await f.apply(5n) }
  f.identity.authorize = async (token, input) => ({ ...await f.authorize(token, input), managedPrimary: f.prove(4n) })
  await f.expectDelegation(!changed)
  expect(f.attestationCalls()).toBe(1)
})

it('refreshes a cached bridge proof after an unrelated access change and reuses the matching proof', async () => {
  const f = await preparedReadBridge()
  let proof = 4n
  f.identity.authorize = async (token, input) => ({ ...await f.authorize(token, input), managedPrimary: f.prove(proof) })
  await f.expectDelegation(true)
  await f.expectDelegation(true)
  expect(f.attestationCalls()).toBe(1)

  await f.apply(5n, { userId: f.admin.id + 1 })
  proof = 5n
  await f.expectDelegation(true)
  expect(f.attestationCalls()).toBe(2)
  await f.expectDelegation(true)
  expect(f.attestationCalls()).toBe(2)
})

it('shares the refreshed proof between concurrent bridge attestations', async () => {
  const f = await preparedReadBridge()
  f.identity.authorize = async (token, input) => ({ ...await f.authorize(token, input), managedPrimary: f.prove(4n) })
  await f.expectDelegation(true)
  await f.apply(5n, { userId: f.admin.id + 1 })
  const refreshStarted = deferred<void>(), releaseRefresh = deferred<void>(), secondAtCache = deferred<void>()
  f.identity.authorize = async (token, input) => {
    const lease = await f.authorize(token, input)
    refreshStarted.resolve()
    await releaseRefresh.promise
    return { ...lease, managedPrimary: f.prove(5n) }
  }
  const first = f.expectDelegation(true)
  const requests = [first]
  try {
    await Promise.race([refreshStarted.promise, first.then(() => { throw new Error('Bridge did not refresh its proof') })])
    const currentRevision = f.monitor.currentRevision
    vi.spyOn(f.monitor, 'currentRevision').mockImplementationOnce(() => {
      secondAtCache.resolve()
      return currentRevision()
    })
    const second = f.expectDelegation(true)
    requests.push(second)
    await Promise.race([secondAtCache.promise, second.then(() => { throw new Error('Second bridge did not check the cached proof') })])
    releaseRefresh.resolve()
    await Promise.all(requests)
    expect(f.attestationCalls()).toBe(2)
  } finally { releaseRefresh.resolve(); await Promise.allSettled(requests) }
})

it.each(['stale', 'unapplied', 'detached', 'revoked', 'unavailable', 'invalidated'] as const)(
  'does not register a cached bridge with a %s refreshed proof', async outcome => {
    const f = await preparedReadBridge()
    f.identity.authorize = async (token, input) => ({ ...await f.authorize(token, input), managedPrimary: f.prove(4n) })
    await f.expectDelegation(true)
    await f.apply(outcome === 'unavailable' ? undefined : 5n, { projectId: 42 })
    const reading = deferred<void>(), finish = deferred<void>()
    f.identity.authorize = async (token, input) => {
      const lease = await f.authorize(token, input)
      if (outcome === 'revoked') throw new NodeAccessError(409, 'node-access/lease-lost')
      if (outcome === 'detached') return lease
      if (outcome === 'invalidated') {
        reading.resolve(); await finish.promise
        return { ...lease, managedPrimary: f.prove(6n) }
      }
      return { ...lease, managedPrimary: f.prove(outcome === 'unapplied' ? 6n : 4n) }
    }
    if (outcome === 'revoked') {
      const response = await f.request()
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ error: 'node-service/unavailable' })
    } else if (outcome === 'invalidated') {
      const inFlight = f.expectDelegation(false)
      const settled = Promise.allSettled([inFlight])
      try {
        await Promise.race([reading.promise, inFlight.then(() => { throw new Error('Bridge did not refresh its proof') })])
        await f.apply(6n, { nodeId: f.nodeId })
        finish.resolve()
        await inFlight
      } finally { finish.resolve(); await settled }
    } else {
      await f.expectDelegation(false)
    }
    expect(f.attestationCalls()).toBe(2)
  },
)

it.each(['future-wire', 'wrong-node', 'wrong-organization', 'stale-lease'] as const)(
  'refuses the %s peer before forwarding an operation across releases',
  async failure => {
    const f = await fixture({}, false, false, undefined, failure === 'future-wire' ? failure : 'compatible')
    if (failure === 'wrong-node') f.misbind()
    if (failure === 'wrong-organization') f.otherOrganization()
    if (failure === 'stale-lease') f.rejectLocalLease()
    const response = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'node-service/unavailable' })
    expect(f.attestationCalls()).toBe(1)
    expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 0 })
  },
)

it('retains an explicit release requirement sent by an older center', async () => {
  const f = await fixture({}, false, false, undefined, 'compatible')
  await expect(runNodeServiceBridge({
    localUrl: f.remoteBase,
    dialer: new NodeDialer([f.base], 60_000, () => {}),
    credential: f.credential,
    lease: f.lease,
    requestTimeoutMs: 5_000,
    release: 'center-release-2',
  }, randomUUID() as NodeProbeId, new AbortController().signal)).rejects.toMatchObject({
    status: 409, code: 'node-service/mismatch',
  })
  expect(f.attestationCalls()).toBe(1)
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 0 })
})

it('validates fixed local origins and service capacity before network acquisition', () => {
  expect(nodeServiceLocalOrigin('http://127.0.0.1:3010')).toBe('http://127.0.0.1:3010')
  for (const value of ['https://127.0.0.1', 'http://localhost:3010', 'http://192.168.1.2', 'http://127.0.0.1/a', 'http://u:p@127.0.0.1']) {
    expect(() => nodeServiceLocalOrigin(value)).toThrow()
  }
  for (const value of ['0', '-1', '1.5', '2147483648']) expect(() => loadNodeServiceConfig({ HGW_NODE_SERVICE_MAX_CONNECTIONS: value })).toThrow()
  expect(() => loadNodeServiceConfig({ HGW_NODE_SERVICE_MAX_CONNECTIONS: '1', HGW_NODE_SERVICE_MAX_PER_NODE: '2' })).toThrow()
  expect(loadNodeServiceConfig({}).maxConnections).toBe(512)
  expect(loadNodeServiceConfig({}).maxPerNode).toBe(128)
  expect(loadNodeServiceConfig({}).httpMaxIdleConnections).toBe(32)
  expect(loadNodeServiceConfig({}).httpMaxIdlePerNode).toBe(12)
  expect(loadNodeServiceConfig({}).httpMaxPendingPerNode).toBe(32)
  expect(loadNodeServiceConfig({ HGW_NODE_SERVICE_HTTP_MAX_PENDING_REQUESTS: '2' }).httpMaxPendingPerNode).toBe(2)
  expect(() => loadNodeServiceConfig({ HGW_NODE_SERVICE_HTTP_MAX_PENDING_REQUESTS: '2',
    HGW_NODE_SERVICE_HTTP_MAX_PENDING_PER_NODE: '3' })).toThrow()
  expect(loadNodeServiceConfig({}).forwarding).toBe(false)
  expect(loadNodeServiceConfig({ HGW_NODE_SERVICE_FORWARDING: 'on' }).forwarding).toBe(true)
  expect(() => loadNodeServiceConfig({ HGW_NODE_SERVICE_FORWARDING: 'true' })).toThrow()
  for (const key of ['HGW_NODE_SERVICE_HTTP_IDLE_TIMEOUT_MS', 'HGW_NODE_SERVICE_HTTP_MAX_IDLE_CONNECTIONS', 'HGW_NODE_SERVICE_HTTP_MAX_IDLE_PER_NODE',
    'HGW_NODE_SERVICE_HTTP_MAX_PENDING_REQUESTS', 'HGW_NODE_SERVICE_HTTP_MAX_PENDING_PER_NODE', 'HGW_NODE_SERVICE_HTTP_QUEUE_TIMEOUT_MS']) {
    expect(() => loadNodeServiceConfig({ [key]: '0' })).toThrow()
  }
  expect(() => loadNodeServiceConfig({ HGW_NODE_SERVICE_MAX_CONNECTIONS: '2', HGW_NODE_SERVICE_MAX_PER_NODE: '1',
    HGW_NODE_SERVICE_HTTP_MAX_IDLE_CONNECTIONS: '3' })).toThrow()
  expect(() => loadNodeServiceConfig({ HGW_NODE_SERVICE_HTTP_MAX_IDLE_CONNECTIONS: '1', HGW_NODE_SERVICE_HTTP_MAX_IDLE_PER_NODE: '2' })).toThrow()
  expect(() => loadNodeServiceConfig({ HGW_NODE_SERVICE_HTTP_MAX_PENDING_REQUESTS: '1',
    HGW_NODE_SERVICE_HTTP_MAX_PENDING_PER_NODE: '2' })).toThrow()
  expect(loadNodeServiceConfig({}).httpMaxPendingPerNode).toBe(32)
  expect(loadNodeServiceConfig({ HGW_NODE_SERVICE_HTTP_MAX_PENDING_REQUESTS: '1' }).httpMaxPendingPerNode).toBe(1)
})

it('keeps the idle outbound control socket active independently of authority renewal', async () => {
  const server = createServer(), sockets = new WebSocketServer({ server, perMessageDeflate: false })
  const stop = new AbortController(), ping = deferred<void>(), closed = deferred<void>()
  const lease: NodeLease = { protocolVersion: 1, organizationId: randomUUID() as NodeLease['organizationId'],
    nodeId: randomUUID() as RuntimeNodeId, connectionId: randomUUID() as NodeLease['connectionId'],
    epoch: '1' as NodeLease['epoch'], executionReady: false,
    expiresAt: new Date(Date.now() + 60_000).toISOString(), heartbeatMs: 50 }
  let channel = Promise.resolve()
  releases.push(async () => {
    stop.abort(); await channel
    for (const socket of sockets.clients) socket.terminate()
    await new Promise<void>((done, reject) => { sockets.close(error => { if (error) reject(error); else done() }) })
    await close(server)
  })
  sockets.on('connection', socket => {
    expect(socket.protocol).toBe(NODE_CHANNEL_PROTOCOL)
    socket.once('ping', () => { ping.resolve() })
    socket.once('close', () => { closed.resolve() })
    socket.send(JSON.stringify({ ...lease, kind: 'ready', channelVersion: 1 }))
  })
  const origin = await listen(server)
  channel = runNodeChannel({ dialer: new NodeDialer([origin], 60_000, () => {}),
    credential: `dsh_node_${randomBytes(32).toString('base64url')}` as NodeCredential,
    lease, limits: loadNodeChannelClientLimits({})!, requestTimeoutMs: 5000, retryMs: 60_000 }, stop.signal, () => {})
  await ping.promise
  stop.abort()
  await channel
  await closed.promise
  expect(sockets.clients.size).toBe(0)
})

it('dials the channel and its service streams through the next candidate after a refusal', async () => {
  const f = await fixture({}, false, false, 'control')
  expect(f.dialEvents).toEqual([{ origin: f.base, reason: 'node-dial/transport-failure' }])
  const response = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, {
    method: 'POST', headers: { cookie: f.cookie, origin: f.base, 'content-type': 'application/octet-stream' }, body: 'x',
  })
  expect(response.status).toBe(200)
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 1 })
})

it('advances only the service dial sequence after a failed stream open', async () => {
  const f = await fixture({}, false, false, 'service')
  const post = () => fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, {
    method: 'POST', headers: { cookie: f.cookie, origin: f.base, 'content-type': 'application/octet-stream' }, body: 'service payload',
  })
  const first = await post()
  expect(first.status).toBe(503)
  await first.arrayBuffer()
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 0 })
  expect(f.serviceDialEvents).toEqual([{ origin: f.base, reason: 'node-dial/transport-failure' }])
  expect(f.dialEvents).toEqual([])

  const second = await post()
  expect(second.status).toBe(200)
  expect(await second.json()).toMatchObject({ node: f.nodeId, runtime: f.environment.id,
    bytes: Buffer.from('service payload').toString('base64') })
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 1 })
})

it('forwards an exact remote environment with the existing login and streams binary request chunks', async () => {
  const f = await fixture()
  const body = randomBytes(256 * 1024 + 3)
  const response = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, {
    method: 'POST', headers: { cookie: f.cookie, origin: f.base, 'content-type': 'application/octet-stream' }, body,
  })
  expect(response.status).toBe(200)
  const value = await response.json() as { node: string; runtime: string; bytes: string }
  expect(value.node).toBe(f.nodeId); expect(value.runtime).toBe(f.environment.id)
  expect(Buffer.from(value.bytes, 'base64')).toEqual(body)
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 1 })
  const local = await fetch(`${f.base}/api/local`, { headers: { cookie: f.cookie } })
  expect(await local.text()).toBe('center')
})

it('flushes buffered node output after a clean local HTTP close', async () => {
  const f = await fixture({ HGW_NODE_SERVICE_HTTP2_TRUNK: 'off' })
  const held = deferred<void>(), release = deferred<void>()
  const localEnded = deferred<void>(), localSockets = new Set<Socket>()
  const emit = Socket.prototype.emit
  const observeEnd = vi.spyOn(Socket.prototype, 'emit').mockImplementation(function (this: Socket, event: string | symbol, ...args: unknown[]) {
    if (event === 'connect' && this.remotePort === Number(new URL(f.remoteBase).port)) localSockets.add(this)
    if (event === 'end' && localSockets.has(this)) localEnded.resolve()
    return Reflect.apply(emit, this, [event, ...args])
  })
  const send = WebSocket.prototype.send
  let captured = false
  const delayed = vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (this: WebSocket, data, options, callback) {
    if (!captured && this.url?.includes('/internal/nodes/streams/') && Buffer.isBuffer(data) && data.subarray(0, 12).toString().startsWith('HTTP/1.1 200')) {
      captured = true
      held.resolve()
      void release.promise.then(() => { send.call(this, data, options, callback) })
      return
    }
    send.call(this, data, options, callback)
  })
  const response = fetch(`${f.base}/api/final-buffer?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
    .then(async reply => ({ status: reply.status, body: await reply.text() }))
  releases.push(async () => { release.resolve(); delayed.mockRestore(); observeEnd.mockRestore(); await response.catch(() => {}) })
  try {
    await held.promise
    await localEnded.promise
    // Let automatic half-close and close callbacks run while the final frame is held.
    await new Promise<void>(done => { setImmediate(done) })
    await new Promise<void>(done => { setImmediate(done) })
    release.resolve()
    expect(await response).toEqual({ status: 200, body: 'buffered-response'.repeat(128) })
  } finally { release.resolve(); delayed.mockRestore(); observeEnd.mockRestore() }
})

it('resolves existing personal, root and asset requests to the owning computer and pins the exact RuntimeId upstream', async () => {
  const f = await fixture({}, true)
  for (const path of ['/api/echo?dshTarget=personal', '/', '/assets/plugin-client.js']) {
    const response = await fetch(`${f.base}${path}`, { headers: { cookie: f.cookie } })
    expect(response.status).toBe(200)
    const value = await response.json() as { node: string; runtime: string; path: string }
    expect(value.node).toBe(f.nodeId); expect(value.runtime).toBe(f.environment.id)
    expect(new URL(value.path, f.base).searchParams.get('dshRuntime')).toBe(f.environment.id)
  }
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 3 })
  const repaired = await fetch(`${f.base}/api/echo`, { headers: { cookie: `${f.cookie}; hgw_scope=project:999` } })
  expect(repaired.status).toBe(200); await repaired.arrayBuffer()
  expect(repaired.headers.get('set-cookie')).toContain('hgw_scope=personal')
  const state = await fetch(`${f.base}/api/browser-state`, { headers: { cookie: `${f.cookie}; hgw_scope=project:999` } })
  expect(await state.text()).toBe('ok')
  expect(state.headers.get('clear-site-data')).toBeNull()
  expect(state.headers.getSetCookie()).toHaveLength(2)
  expect(state.headers.getSetCookie()[0]).toBe('runtime_ui=open; Path=/')
  expect(state.headers.getSetCookie()[1]).toMatch(/^hgw_scope=personal;/)
  f.expire()
  const unavailable = await fetch(`${f.base}/api/echo?dshTarget=personal`, { headers: { cookie: f.cookie } })
  expect(unavailable.status).toBe(503); await unavailable.arrayBuffer()
  expect(f.localStarts).toEqual([])
})

it('keeps account metadata independent of an ambiguous personal Runtime selection', async () => {
  const f = await fixture({}, true, true)
  for (const [path, method, status] of [
    ['/account/api/preferences', 'GET', 501],
    ['/account/api/preferences', 'PATCH', 501],
    ['/account/api/projects', 'GET', 200],
    ['/account/api/push-devices', 'POST', 503],
    [`/account/api/push-devices/${randomUUID()}`, 'DELETE', 503],
  ] as const) {
    const response = await fetch(`${f.base}${path}`, { method, headers: { cookie: f.cookie, origin: f.base } })
    expect(response.status).toBe(status)
    await response.arrayBuffer()
  }
  const selected = await fetch(`${f.base}/account/api/context`, { headers: { cookie: f.cookie } })
  expect(selected.status).toBe(409)
  expect(await selected.json()).toEqual({ error: 'runtime-catalog/ambiguous-target' })
  const landing = await fetch(`${f.base}/`, { headers: { cookie: f.cookie }, redirect: 'manual' })
  expect(landing.status).toBe(302)
  expect(landing.headers.get('location')).toBe(`/?dshRuntime=${f.environment.id}`)
  await landing.arrayBuffer()
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 0 })
  expect(f.remoteStarts).toEqual([])
  expect(f.localStarts).toEqual([])
})

it('collects browser timings at the entry Gateway with multiple personal Runtimes', async () => {
  const f = await fixture({}, true, true)
  const report = await fetch(`${f.base}/account/api/performance/browser`, {
    method: 'POST', headers: { cookie: f.cookie, origin: f.base, 'content-type': 'application/json' },
    body: JSON.stringify({ samples: [['pageMount', 37]] }),
  })
  expect(report.status).toBe(204)
  const diagnostics = await fetch(`${f.base}/admin/api/performance`, { headers: { cookie: f.cookie } })
  expect(diagnostics.status).toBe(200)
  expect(await diagnostics.json()).toMatchObject({ browser: { pageMount: { count: 1, sumMs: 37 } } })
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 0 })
  expect(f.localStarts).toEqual([])
  expect(f.remoteStarts).toEqual([])
})

it('serves the selected remote workbench from metadata without opening or starting a Runtime', async () => {
  const f = await fixture({}, true)
  f.centerDeps.collaboration = {
    projectsForUser: async () => [], projectForUser: async () => null, listAccountConversations: async () => [],
    access: () => { throw new Error('not implemented in metadata test') }, listConversations: () => [],
    readableSessionIds: () => [], setVisibility: () => { throw new Error('not implemented in metadata test') },
    claimInteraction: () => false, listActivity: async () => ({ items: [] }),
  }
  const storage = vi.spyOn(f.centerDeps.instances, 'storageOf')
  for (const disconnect of [false, true]) {
    if (disconnect) f.revoke()
    const response = await fetch(`${f.base}/account/api/workbench/catalog?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      environment: { id: f.environment.id, nodeId: f.nodeId, nodeName: 'Computer B' },
      activeRuntime: { kind: 'personal', runtimeId: f.environment.id, nodeId: f.nodeId },
      items: [], personalComplete: false,
    })
  }
  expect(storage).not.toHaveBeenCalled()
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 0 })
  expect(f.localStarts).toEqual([])
  expect(f.remoteStarts).toEqual([])
})

it('withholds prepared history after the primary withdraws permission before the response is delivered', async () => {
  const delivery = deferred<void>()
  const review = deferred<void>()
  let checks = 0
  const approve: NonNullable<NodeServiceProxyDirectory['approvePersonalRead']> = async () => {
    checks += 1
    if (checks === 1) return { generation: 1, port: 40000, launchStamp: null, startedAt: 0,
      accessRevision: '1', expiresAt: Date.now() + 30_000 }
    review.resolve()
    await delivery.promise
    return null
  }
  const f = await fixture({}, true, false, undefined, undefined, approve)
  const response = fetch(`${f.base}/api/prepare/v1/session.history?dshRuntime=${f.environment.id}&dshTarget=personal`, {
    method: 'POST', headers: { cookie: f.cookie, origin: f.base, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: 'session.history', payload: { sessionId: 'saved' } }),
  })
  try {
    await review.promise
    expect(f.counters().remoteCalls).toBe(1)
  } finally {
    delivery.resolve()
  }
  const result = await response
  expect(result.status).toBe(409)
  expect(await result.json()).toEqual({ error: 'node-service/cancelled' })
  expect(checks).toBe(2)
})

it.each([
  ['GET', '/', 'dshBootstrap=1'],
  ['POST', '/api/host.describe', ''],
  ['POST', '/api/session.list', ''],
  ['POST', '/api/workspace.list', ''],
  ['POST', '/api/session.history', ''],
] as const)('qualifies exact personal reads before forwarding and before delivering %s %s', async (method, path, extra) => {
  const approve = vi.fn(async () => ({ generation: 1, port: 40000, launchStamp: null, startedAt: 0,
    accessRevision: '1', expiresAt: Date.now() + 30_000 }))
  const f = await fixture({}, true, false, undefined, undefined, approve)
  const search = new URLSearchParams(extra)
  search.set('dshRuntime', f.environment.id)
  search.set('dshTarget', 'personal')
  const response = await fetch(`${f.base}${path}?${search}`, {
    method, headers: { cookie: f.cookie, origin: f.base, accept: 'application/json',
      'x-dsh-expected-principal-id': String(f.admin.id) },
  })
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ node: f.nodeId, runtime: f.environment.id })
  expect(approve).toHaveBeenCalledTimes(2)
  expect(approve).toHaveBeenLastCalledWith(expect.objectContaining({ actorId: f.admin.id,
    nodeId: f.nodeId, runtimeId: f.environment.id, target: 'personal' }))
})

it('forwards an exact personal file listing without requesting primary read approval', async () => {
  const approve = vi.fn(async () => null)
  const f = await fixture({}, true, false, undefined, undefined, approve)
  const response = await fetch(`${f.base}/api/workspaceFiles.list?dshRuntime=${f.environment.id}&dshTarget=personal`, {
    method: 'POST', headers: { cookie: f.cookie, origin: f.base, 'content-type': 'application/json',
      'x-dsh-expected-principal-id': String(f.admin.id) },
    body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: 'workspaceFiles.list', payload: { sessionId: 'fixture', path: '.' } }),
  })
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ node: f.nodeId, runtime: f.environment.id })
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 1 })
  expect(approve).not.toHaveBeenCalled()
})

it('pins the browser SVG icon to its referring tab when several personal Runtimes exist', async () => {
  const f = await fixture({}, true, true)
  const response = await fetch(`${f.base}/favicon.svg`, { headers: {
    cookie: f.cookie, referer: `${f.base}/?dshRuntime=${f.environment.id}`,
  } })
  expect(response.status).toBe(200)
  expect(response.url).toBe(`${f.base}/favicon.svg?dshRuntime=${f.environment.id}`)
  expect(await response.json()).toMatchObject({ node: f.nodeId, runtime: f.environment.id, path: `/favicon.svg?dshRuntime=${f.environment.id}` })
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 1 })
})

it('forwards content-addressed browser assets to the referring Runtime without redirecting', async () => {
  const f = await fixture({}, true)
  const referer = `${f.base}/?dshRuntime=${f.environment.id}`
  const forwarded = [
    '/assets/index-ABc12345.js',
    '/plugins/combo.js??@deepseek-ai/dsh-client-modules/client.js&rev=abcdef123456',
    '/plugins/@deepseek-ai/dsh-client-modules/client.lazy.js?rev=abcdef123456',
    '/plugins/@deepseek-ai/dsh-client-modules/client.lazy.js.map?rev=abcdef123456',
  ]
  for (const path of forwarded) {
    const response = await fetch(`${f.base}${path}`, { headers: { cookie: f.cookie, referer }, redirect: 'manual' })
    expect(response.status).toBe(200)
    expect(response.url).toBe(`${f.base}${path}`)
    const value = await response.json() as { node: string, runtime: string, path: string }
    expect(value.node).toBe(f.nodeId)
    expect(value.runtime).toBe(f.environment.id)
    expect(value.path).toBe(`${path}${path.includes('?') ? '&' : '?'}dshRuntime=${f.environment.id}`)
  }
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: forwarded.length })
})

it('delivers a fresh resource placement over the node channel without another ingress owner lookup', async () => {
  const f = await fixture({}, true)
  const placement: RuntimePlacement & { environment: RuntimeCatalogEntry } = {
    target: 'personal', local: false, resetScope: false, environment: f.environment,
  }
  const resolve = vi.spyOn(f.centerDeps.runtimeRouter!, 'placement')
  const selected = createServer((req, res) => {
    void Promise.resolve().then(() => f.proxy.asset(req, res, f.admin, placement, 1)).then(handled => {
      if (!handled) res.writeHead(500).end('unexpected-local-resource')
    }, error => {
      if (res.headersSent) { res.destroy(); return }
      res.writeHead(error instanceof NodeServiceError ? error.status : 500).end()
    })
  })
  releases.push(() => close(selected))
  const origin = await listen(selected)
  const path = `/plugins/combo.js??@deepseek-ai/dsh-client-modules/client.js&rev=abcdef123456&dshRuntime=${f.environment.id}`
  for (const method of ['GET', 'HEAD']) {
    const response = await fetch(origin + path, { method, headers: { cookie: f.cookie } })
    expect(response.status).toBe(200)
    if (method === 'GET') expect(await response.json()).toMatchObject({ node: f.nodeId, runtime: f.environment.id, path })
    else expect(await response.text()).toBe('')
  }
  expect(resolve).not.toHaveBeenCalled()
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 2 })
  expect(f.localStarts).toEqual([]); expect(f.remoteStarts).toEqual([])
  for (const [changed, status] of [[path.replace(f.environment.id, randomUUID()), 409], ['/plugins/events', 400]] as const) {
    const response = await fetch(origin + changed, { headers: { cookie: f.cookie } })
    expect(response.status).toBe(status); await response.arrayBuffer()
  }
  f.expire()
  const refused = await fetch(origin + path, { headers: { cookie: f.cookie } })
  expect(refused.status).toBe(503); await refused.arrayBuffer()
  expect(f.counters().remoteCalls).toBe(2)
})

it('uses local script bytes only on a matching bodyless response from the exact owning generation', async () => {
  const bytes = Buffer.from('release asset '.repeat(64 * 1024))
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const challenges: Array<string | string[] | undefined> = []
  let failure: 'digest' | 'generation' | 'missing-generation' | 'denied' | 'old-node' | undefined
  let remoteBodyBytes = 0
  const f = await fixture({}, true, false, undefined, undefined, undefined, undefined, async (req, res) => {
    const proof = req.headers[RELEASE_COMBO_DIGEST_HEADER]
    challenges.push(proof)
    if (failure === 'denied') { res.writeHead(403).end(); return }
    if (failure === 'old-node' || proof !== sha256) {
      remoteBodyBytes += bytes.byteLength
      res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(bytes)
      return
    }
    res.writeHead(204, {
      [RELEASE_COMBO_DIGEST_HEADER]: failure === 'digest' ? '0'.repeat(64) : sha256,
      ...(failure === 'missing-generation' ? {} : { [NODE_SERVICE_ASSET_GENERATION_HEADER]: failure === 'generation' ? '2' : '1' }),
    }).end()
  })
  const placement: RuntimePlacement & { environment: RuntimeCatalogEntry } = {
    target: 'personal', local: false, resetScope: false, environment: f.environment,
  }
  let localWrites = 0
  const selected = createServer((req, res) => {
    const release = req.headers['if-none-match'] === undefined ? { sha256, serve: async () => { localWrites++; res.end(bytes) } } : undefined
    void f.proxy.asset(req, res, f.admin, placement, 1, { release }).catch(error => {
      if (res.headersSent) res.destroy()
      else res.writeHead(error instanceof NodeServiceError ? error.status : 500).end()
    })
  })
  releases.push(() => close(selected))
  const origin = await listen(selected)
  const path = `/plugins/combo.js??@deepseek-ai/dsh-client-modules/client.js&rev=abcdef123456&dshRuntime=${f.environment.id}`
  const head = await fetch(origin + path, { headers: { cookie: f.cookie } })
  expect(head.status, head.ok ? '' : await head.clone().text()).toBe(200)
  expect(Buffer.from(await head.arrayBuffer())).toEqual(bytes)
  expect(localWrites).toBe(1)
  expect(remoteBodyBytes).toBe(0)
  expect(challenges).toEqual([sha256])
  for (const [mode, status] of [['digest', 409], ['generation', 409], ['missing-generation', 409], ['denied', 403]] as const) {
    failure = mode
    const answer = await fetch(origin + path, { headers: { cookie: f.cookie } })
    expect(answer.status).toBe(status)
    expect((await answer.arrayBuffer()).byteLength).toBe(0)
  }
  failure = 'old-node'
  const ordinary = await fetch(origin + path, { headers: { cookie: f.cookie } })
  expect(ordinary.status).toBe(200)
  expect(Buffer.from(await ordinary.arrayBuffer())).toEqual(bytes)
  expect(localWrites).toBe(1)
  expect(remoteBodyBytes).toBe(bytes.byteLength)

  failure = undefined
  const injected = await fetch(origin + path, { headers: { cookie: f.cookie, 'if-none-match': '\"browser\"', [RELEASE_COMBO_DIGEST_HEADER]: sha256 } })
  expect(injected.status).toBe(200)
  await injected.arrayBuffer()
  expect(challenges.at(-1)).toBeUndefined()
  expect(localWrites).toBe(1)
})

it('uses the entry connection for verified scripts and returns it while local script delivery waits', async () => {
  const body = Buffer.from('boot script')
  const sha256 = createHash('sha256').update(body).digest('hex')
  const localDelivery = deferred<void>()
  const localStarted = deferred<void>()
  const forwardedPaths: Array<string | undefined> = []
  const f = await fixture({
    HGW_NODE_SERVICE_MAX_CONNECTIONS: '2', HGW_NODE_SERVICE_MAX_PER_NODE: '2', HGW_NODE_SERVICE_HTTP2_TRUNK: 'off',
  }, true, false, undefined, undefined, undefined, undefined, async (req, res) => {
    forwardedPaths.push(req.url)
    expect(req.headers[RELEASE_COMBO_DIGEST_HEADER]).toBe(sha256)
    res.writeHead(204, {
      [RELEASE_COMBO_DIGEST_HEADER]: sha256,
      [NODE_SERVICE_TARGET_HEADER]: f.nodeId,
      [NODE_SERVICE_ASSET_GENERATION_HEADER]: '1',
    }).end()
  })
  const placement: RuntimePlacement & { environment: RuntimeCatalogEntry } = {
    target: 'personal', local: false, resetScope: false, environment: f.environment,
  }
  const selected = createServer((req, res) => {
    void f.proxy.asset(req, res, f.admin, placement, 1, { release: {
      sha256, serve: async signal => {
        localStarted.resolve()
        await localDelivery.promise
        signal.throwIfAborted()
        res.end(body)
      },
    } }).catch(() => res.destroy())
  })
  releases.push(() => close(selected))
  const origin = await listen(selected)
  const boot = f.base + '/?dshBootstrap=1&dshRuntime=' + f.environment.id
  const headers = { cookie: f.cookie }
  await (await fetch(boot, { headers })).arrayBuffer()
  const bulk = await fetch(f.base + '/api/slow?dshRuntime=' + f.environment.id, { headers })
  const path = `/plugins/combo.js??@deepseek-ai/fixture/client.js,second/client.js&rev=abcdef123456&dshRuntime=${f.environment.id}`
  const requester = new AbortController()
  const fetchCombo = async (suffix: string): Promise<Buffer> => {
    const response = await fetch(origin + path + suffix, { headers, signal: requester.signal })
    expect(response.status).toBe(200)
    return Buffer.from(await response.arrayBuffer())
  }
  const preload = fetchCombo('&dshAssetPreload=1')
  void preload.catch((_error: unknown) => { /* The assertion or cleanup below joins the request. */ })
  let combo: Promise<Buffer> | undefined
  try {
    await expect.poll(() => f.proxy.diagnostics().pool.waiting).toBe(1)
    expect(forwardedPaths).toEqual([])
    combo = fetchCombo('')
    await Promise.race([localStarted.promise, combo.then(() => { throw new Error('Release script did not enter local delivery') })])
    const another = await fetch(boot, { headers, signal: requester.signal })
    expect(another.status).toBe(200)
    await another.arrayBuffer()
    expect(f.proxy.diagnostics().pool.opened).toBe(2)
    expect(forwardedPaths).toEqual([path])
    localDelivery.resolve()
    expect(await combo).toEqual(body)
    f.slow.resolve()
    expect(await preload).toEqual(body)
    expect(forwardedPaths).toEqual([path, path])
  } finally {
    requester.abort()
    localDelivery.resolve()
    f.slow.resolve()
    await Promise.allSettled([bulk.arrayBuffer(), preload, combo])
  }
})

it('keeps pinning runtime-specific and unrevisioned browser resource URLs', async () => {
  const f = await fixture({}, true)
  const referer = `${f.base}/?dshRuntime=${f.environment.id}`
  for (const path of [
    '/plugins/events',
    '/plugins/combo.js',
    '/plugins/@deepseek-ai/dsh-client-modules/client.js',
    '/plugins/@deepseek-ai/dsh-client-modules/client.lazy.js',
    '/assets/plugin-client.js',
  ]) {
    const response = await fetch(`${f.base}${path}`, { headers: { cookie: f.cookie, referer }, redirect: 'manual' })
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(`${path}?dshRuntime=${f.environment.id}`)
    await response.arrayBuffer()
  }
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 0 })
})

it('rejects an unauthenticated content-addressed asset before any forwarding', async () => {
  const f = await fixture({}, true)
  const response = await fetch(`${f.base}/plugins/combo.js??@deepseek-ai/dsh-client-modules/client.js&rev=abcdef123456`, {
    headers: { referer: `${f.base}/?dshRuntime=${f.environment.id}` }, redirect: 'manual',
  })
  expect(response.status).toBe(401)
  await response.arrayBuffer()
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 0 })
})

it('delivers parsed scope changes to the existing owning service and rejects selector conflicts before starting', async () => {
  const f = await fixture({}, true)
  const changed = await fetch(`${f.base}/account/api/scope`, { method: 'POST',
    headers: { cookie: f.cookie, origin: f.base, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'personal' }) })
  expect(changed.status).toBe(204); await changed.arrayBuffer()
  expect(changed.headers.get('set-cookie')).toBeNull()
  expect(f.remoteStarts).toEqual([f.admin.id]); expect(f.localStarts).toEqual([])
  const mismatch = await fetch(`${f.base}/account/api/scope?dshTarget=project:9`, { method: 'POST',
    headers: { cookie: f.cookie, origin: f.base, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'personal' }) })
  expect(mismatch.status).toBe(400); await mismatch.arrayBuffer()
  expect(f.remoteStarts).toEqual([f.admin.id]); expect(f.localStarts).toEqual([])
})

it('prepares the selected remote Runtime without repairing the current tab scope cookie', async () => {
  const f = await fixture({}, true)
  const response = await fetch(`${f.base}/account/api/scope/prepare`, {
    method: 'POST',
    headers: { cookie: `${f.cookie}; hgw_scope=project:999`, origin: f.base, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'personal' }),
  })
  expect(response.status).toBe(204)
  expect(response.headers.get('location')).toBe(`/?dshRuntime=${f.environment.id}`)
  expect(response.headers.get('set-cookie')).toBeNull()
  expect(f.remoteStarts).toEqual([f.admin.id])
  expect(f.localStarts).toEqual([])
  await response.arrayBuffer()
})

it('reuses existing remote Admin APIs while refusing a non-administrator node selector', async () => {
  const f = await fixture()
  const response = await fetch(`${f.base}/admin/api/users?dshNode=${f.nodeId}`, { headers: { cookie: f.cookie } })
  expect(response.status).toBe(200)
  expect(response.headers.get(NODE_SERVICE_TARGET_HEADER)).toBe(f.nodeId)
  expect(await response.json()).toMatchObject([{ username: 'owner' }, { username: 'other' }])
  const denied = await fetch(`${f.base}/admin/api/users?dshNode=${f.nodeId}`, { headers: { cookie: await f.login('other') } })
  expect(denied.status).toBe(403); await denied.arrayBuffer()
})

it('creates a collaborative project on the chosen computer without starting a personal Runtime', async () => {
  const f = await fixture({}, true)
  const request = { method: 'POST', headers: { cookie: f.cookie, origin: f.base, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Selected computer project' }) }
  const response = await fetch(`${f.base}/account/api/projects?dshNode=${f.nodeId}`, request)
  expect(response.status).toBe(201)
  expect(await response.json()).toMatchObject({ name: 'Selected computer project', origin: 'user', owner: { id: f.admin.id } })
  expect(f.localStarts).toEqual([])
  expect(f.remoteStarts).toEqual([])
  expect(response.headers.get('set-cookie')).toBeNull()
  const denied = await fetch(`${f.base}/account/api/projects?dshNode=${f.nodeId}`, {
    ...request, headers: { ...request.headers, cookie: await f.login('other') },
  })
  expect(denied.status).toBe(403)
  await denied.arrayBuffer()
})

it('routes administrator Runtime selection without requiring personal access to its owner', async () => {
  const f = await fixture(), other = f.users.getByUsername('other')!
  f.users.setRole(other.id, 'admin')
  const cookie = await f.login('other')
  const response = await fetch(`${f.base}/admin/api/users?dshRuntime=${f.environment.id}`, { headers: { cookie } })
  expect(response.status).toBe(200)
  expect(response.headers.get(NODE_SERVICE_TARGET_HEADER)).toBe(f.nodeId)
  await response.arrayBuffer()
  const mismatch = await fetch(`${f.base}/admin/api/users?dshRuntime=${f.environment.id}&dshNode=${f.localNodeId}`, { headers: { cookie } })
  expect(mismatch.status).toBe(400); await mismatch.arrayBuffer()
  f.users.setRole(other.id, 'user')
  const revoked = await fetch(`${f.base}/admin/api/users?dshRuntime=${f.environment.id}`, { headers: { cookie } })
  expect(revoked.status).toBe(403); await revoked.arrayBuffer()
})

it('streams a large JSON attachment without applying a metadata response limit to the download', async () => {
  const f = await fixture()
  const response = await fetch(`${f.base}/api/export?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  expect(response.status).toBe(200)
  expect(response.headers.get('content-disposition')).toBe('attachment; filename="records.json"')
  const reader = response.body!.getReader()
  const received = createHash('sha256')
  let bytes = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      received.update(chunk.value)
    }
  } finally { await reader.cancel(); reader.releaseLock() }
  expect(bytes).toBe(24 * 256 * 1024 + 2)
  const expected = createHash('sha256').update('"')
  for (let index = 0; index < 24; index++) expected.update(Buffer.alloc(256 * 1024, 'a'))
  expect(received.digest('hex')).toBe(expected.update('"').digest('hex'))
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 1 })
})

it('keeps only the policy write receipt during a node qualification change and still cancels it on account revocation', async () => {
  const f = await fixture()
  const headers = { cookie: f.cookie, origin: f.base, 'content-type': 'application/json' }
  const policy = { kind: 'user' as const, id: f.admin.id, enabled: true, revision: '1' }
  const url = `${f.base}/admin/api/steward/permissions?dshNode=${f.nodeId}`
  const submit = () => fetch(url, { method: 'POST', headers, body: JSON.stringify({ ...policy, revision: '0' }) })
  const invalidate = () => f.proxy.invalidate({ nodeId: f.nodeId, userId: f.admin.id })
  const set = vi.fn(async () => { invalidate(); return policy })
  f.remoteDeps.stewardAccess = { set, get: async () => { invalidate(); return policy }, list: async () => [] }
  const saved = await submit()
  expect(saved.status).toBe(200)
  expect(await saved.json()).toEqual(policy)
  const read = await fetch(`${url}&kind=user&id=${f.admin.id}`, { headers })
  expect(read.status).toBe(409)
  expect(await read.json()).toEqual({ error: 'node-service/cancelled' })
  for (const subject of [
    { userId: f.admin.id }, { nodeId: f.nodeId }, { nodeId: f.nodeId, userId: f.admin.id, restartRuntime: true },
  ]) {
    set.mockImplementationOnce(async () => { f.proxy.invalidate(subject); return policy })
    const revoked = await submit()
    expect(revoked.status).toBe(409)
    expect(await revoked.json()).toEqual({ error: 'node-service/cancelled' })
  }
  expect(set).toHaveBeenCalledTimes(4)
})

it('reports the actual center identity and refuses a selected remote computer when forwarding is disabled', async () => {
  const f = await fixture()
  const context = await fetch(`${f.base}/admin/api/deployment/current-node`, { headers: { cookie: f.cookie } })
  expect(context.headers.get('cache-control')).toBe('no-store')
  expect(await context.json()).toMatchObject({ nodeId: f.localNodeId, forwardingEnabled: true })
  f.disableForwarding()
  const denied = await fetch(`${f.base}/admin/api/users?dshNode=${f.nodeId}`, { headers: { cookie: f.cookie } })
  expect(denied.status).toBe(503)
  expect(await denied.json()).toEqual({ error: 'node-service/unavailable' })
  const invalid = await fetch(`${f.base}/admin/api/users?dshNode=wrong`, { headers: { cookie: f.cookie } })
  expect(invalid.status).toBe(400); await invalid.arrayBuffer()
  const local = await fetch(`${f.base}/admin/api/users?dshNode=${f.localNodeId}`, { headers: { cookie: f.cookie } })
  expect(local.status).toBe(200); await local.arrayBuffer()
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 0 })
})

it('delivers a response prefix before a slow node completes and preserves another connection', async () => {
  const f = await fixture()
  const response = await fetch(`${f.base}/api/slow?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  const reader = response.body!.getReader()
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('first')
  const other = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  expect(other.status).toBe(200); await other.arrayBuffer()
  f.slow.resolve()
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('last')
  expect((await reader.read()).done).toBe(true)
})

it('refuses detachment with an active stream and holds new admission until an idle pause is released', async () => {
  const f = await fixture()
  const paused = f.services.pauseIdle(f.nodeId)
  const blocked = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  expect(blocked.status).toBe(409)
  expect(await blocked.json()).toEqual({ error: 'node-service/cancelled' })
  expect(f.counters().remoteCalls).toBe(0)
  paused()
  const response = await fetch(`${f.base}/api/slow?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  const reader = response.body!.getReader()
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('first')
  expect(() => f.services.pauseIdle(f.nodeId)).toThrow('node-service/busy')
  f.slow.resolve()
  while (!(await reader.read()).done) { /* Drain the owned response before checking transport admission. */ }
  reader.releaseLock()
  await f.proxy.closeIdle(f.nodeId)
  await expect.poll(() => {
    try { const resume = f.services.pauseIdle(f.nodeId); resume(); return true }
    catch (error) { if (error instanceof NodeServiceError && error.code === 'node-service/busy') return false; throw error }
  }).toBe(true)
})

it('forwards the existing browser WebSocket upgrade and byte stream to the selected computer', async () => {
  const f = await fixture()
  const ws = new WebSocket(`${f.base.replace('http:', 'ws:')}/api/events?dshRuntime=${f.environment.id}`,
    { headers: { cookie: f.cookie, origin: f.base } })
  const closed = new Promise<void>(resolve => { ws.once('close', () => { resolve() }) })
  releases.push(async () => { ws.terminate(); await closed })
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  const reply = new Promise<Buffer>((resolve, reject) => { ws.once('message', value => { resolve(Buffer.from(value as Buffer)) }); ws.once('error', reject) })
  ws.send('remote-event')
  expect((await reply).toString()).toBe('remote-event')
  expect(f.counters().localCalls).toBe(0)
})

it.each([
  ['ws', 'session'], ['vnc', 'session'], ['ws', 'admin_maintenance'], ['vnc', 'admin_maintenance'],
] as const)('delivers managed browser %s tickets for %s only to the selected node', async (stream, holderKind) => {
  const f = await fixture()
  const local = vi.fn(async (_req: unknown, socket: Duplex) => { socket.destroy(); return false })
  const service = vi.mockObject(BrowserProfileService.prototype)
  Object.defineProperty(service, 'nodeId', { value: f.nodeId })
  service.authorizeViewer.mockResolvedValue(true)
  vi.mocked(service.getProfile, { partial: true, deep: true }).mockResolvedValue({
    status: 'active', engineKind: stream === 'ws' ? 'chromium_lite' : 'chromium_headed_vnc',
    activeLease: { id: 'lease', fencing: 1, controlOwner: 'human' },
  })
  vi.mocked(service.getRawFingerprintForLaunch, { partial: true }).mockResolvedValue({})
  const desktop = createTcpServer(socket => { socket.write('RFB 003.008\n') })
  if (stream === 'vnc') {
    await new Promise<void>(resolve => { desktop.listen(0, '127.0.0.1', resolve) })
    releases.push(() => new Promise<void>(resolve => { desktop.close(() => { resolve() }) }))
  }
  const daemon = vi.mockObject(ManagedBrowserDaemon.prototype)
  daemon.ownsLease.mockReturnValue(true)
  daemon.viewerControl.mockReturnValue({ controlOwner: 'human', handoffReason: null })
  daemon.listTabs.mockReturnValue([])
  vi.mocked(daemon.attachInteractiveViewer, { partial: true }).mockResolvedValue({ detach: vi.fn(), replayFrame: vi.fn() })
  if (stream === 'vnc') {
    vi.mocked(daemon.ensureVncRunning, { partial: true }).mockResolvedValue({
      vncHost: '127.0.0.1', vncPort: (desktop.address() as AddressInfo).port,
    })
  }
  const remote = createBrowserProfileController({
    enabled: true, nodeId: f.nodeId, hostMountAllowedRoots: [], service,
    createDaemon: () => daemon, createBroker: () => new GatewayBrowserStreamBroker(service, daemon),
  })
  releases.push(() => remote.dispose())
  const runtimeId = holderKind === 'session' ? f.environment.id : null
  const { ticket } = remote.broker.reserveTicket({
    organizationId: 'org', profileId: 'profile', leaseId: 'lease', fencing: 1, holderKind, holderKey: 'key',
    actorUserId: 'actor', runtimeId, rootSessionId: runtimeId ? 'root' : null,
    streamMode: stream === 'ws' ? 'screencast' : 'vnc',
  })
  const centerBroker = vi.mockObject(GatewayBrowserStreamBroker.prototype)
  centerBroker.acceptUpgrade.mockImplementation(local)
  centerBroker.acceptVncUpgrade.mockImplementation(local)
  f.centerDeps.browserProfiles = { ...remote, broker: centerBroker }
  f.remoteDeps.browserProfiles = remote
  const target = runtimeId ? `dshRuntime=${runtimeId}` : `dshNode=${f.nodeId}`
  const path = `/api/browser-profiles/${stream}?${target}&ticket=${ticket}`
  const ws = new WebSocket(f.base.replace('http:', 'ws:') + path, { headers: { cookie: f.cookie, origin: f.base } })
  const closed = new Promise<void>(resolve => { ws.once('close', () => { resolve() }) })
  releases.push(async () => { ws.terminate(); await closed })
  const received = await new Promise<string>((resolve, reject) => {
    ws.once('message', data => { resolve(data.toString()) })
    ws.once('error', reject)
  })
  if (stream === 'ws') {
    expect(daemon.viewerControl).toHaveBeenCalledWith(expect.objectContaining({ ticket, leaseId: 'lease', fencing: 1 }))
    expect(JSON.parse(received)).toMatchObject({ type: 'state', leaseId: 'lease', holderKind, controlOwner: 'human' })
  } else expect(received).toBe('RFB 003.008\n')
  expect(service.authorizeViewer).toHaveBeenCalledWith(expect.objectContaining({ ticket }), f.admin.id)
  expect(local).not.toHaveBeenCalled()
})

it('rejects a node-only browser maintenance stream for a non-admin before forwarding', async () => {
  const f = await fixture()
  const path = `/api/browser-profiles/ws?dshNode=${f.nodeId}&ticket=unused`
  const ws = new WebSocket(f.base.replace('http:', 'ws:') + path, { headers: { cookie: await f.login('other'), origin: f.base } })
  const error = await new Promise<Error>(resolve => { ws.once('error', resolve) })
  expect(error.message).toMatch(/Unexpected server response: 403/u)
  expect(f.proxy.diagnostics().upgradeTotal).toBe(0)
})

it('opens the browser event stream after a completed HTTP request fills the node service limit', async () => {
  const f = await fixture({ HGW_NODE_SERVICE_MAX_CONNECTIONS: '1', HGW_NODE_SERVICE_MAX_PER_NODE: '1', HGW_NODE_SERVICE_HTTP2_TRUNK: 'off' })
  const open = vi.spyOn(f.services, 'open'), revalidate = vi.spyOn(f.services, 'revalidate')
  const response = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  expect(response.status).toBe(200); await response.arrayBuffer()
  await expect.poll(() => f.proxy.diagnostics().pool.idle).toBe(1)
  const ws = new WebSocket(`${f.base.replace('http:', 'ws:')}/api/events?dshRuntime=${f.environment.id}`,
    { headers: { cookie: f.cookie, origin: f.base } })
  const closed = new Promise<void>(resolve => { ws.once('close', () => { resolve() }) })
  releases.push(async () => { ws.terminate(); await closed })
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  const reply = new Promise<string>((resolve, reject) => {
    ws.once('message', value => { resolve(value.toString()) })
    ws.once('error', reject)
  })
  ws.send('watch-session')
  expect(await reply).toBe('watch-session')
  expect(open).toHaveBeenCalledTimes(1)
  expect(revalidate).toHaveBeenCalledTimes(1)
  f.proxy.invalidate({ userId: f.admin.id })
  await closed
  await expect.poll(() => f.services.capacity(f.nodeId)).toBe('available')
})

it('keeps a live browser WebSocket when its computer has no spare service capacity', async () => {
  const f = await fixture({ HGW_NODE_SERVICE_MAX_CONNECTIONS: '1', HGW_NODE_SERVICE_MAX_PER_NODE: '1' })
  const ws = new WebSocket(`${f.base.replace('http:', 'ws:')}/api/events?dshRuntime=${f.environment.id}`,
    { headers: { cookie: f.cookie, origin: f.base } })
  const closed = new Promise<void>(resolve => { ws.once('close', () => { resolve() }) })
  releases.push(async () => { ws.terminate(); await closed })
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  const refused = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  expect(refused.status).toBe(503); await refused.arrayBuffer()
  const reply = new Promise<Buffer>((resolve, reject) => { ws.once('message', value => { resolve(Buffer.from(value as Buffer)) }); ws.once('error', reject) })
  ws.send('still connected')
  expect((await reply).toString()).toBe('still connected')
})

it.each(['scope', 'upgrade'] as const)('contains late transport errors after a failed %s request', async mode => {
  const f = await fixture({ HGW_NODE_SERVICE_HTTP2_TRUNK: 'off' }, true)
  const captured = deferred<ClientRequest>()
  const original = ClientRequest.prototype.end
  const interception = vi.spyOn(ClientRequest.prototype, 'end').mockImplementation(function (this: ClientRequest, ...args) {
    if (this.host === 'node.gateway.invalid') captured.resolve(this)
    return Reflect.apply(original, this, args) as ClientRequest
  })
  releases.push(async () => { interception.mockRestore() })
  let browser: Promise<void>
  if (mode === 'scope') {
    browser = fetch(`${f.base}/account/api/scope`, { method: 'POST',
      headers: { cookie: f.cookie, origin: f.base, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'personal' }),
    }).then(async response => { expect(response.status).toBe(503); await response.arrayBuffer() })
  } else {
    const socket = new WebSocket(`${f.base.replace('http:', 'ws:')}/api/events?dshRuntime=${f.environment.id}`,
      { headers: { cookie: f.cookie, origin: f.base } })
    const closed = new Promise<void>(resolve => { socket.once('close', () => { resolve() }) })
    releases.push(async () => { socket.terminate(); await closed })
    browser = new Promise<void>((resolve, reject) => {
      socket.once('error', () => { resolve() })
      socket.once('open', () => { reject(new Error('The failed upgrade must not open')) })
    })
  }
  const outgoing = await captured.promise
  interception.mockRestore()
  outgoing.destroy(new NodeServiceError(503, 'node-service/unavailable'))
  await browser
  expect(() => outgoing.emit('error', Object.assign(new Error('Transport aborted during disposal'), { code: 'ABORT_ERR' }))).not.toThrow()
  const account = await fetch(`${f.base}/account/api/runtimes`, { headers: { cookie: f.cookie } })
  expect(account.status).toBe(200); await account.arrayBuffer()
})

it('refuses inaccessible environments and mismatched targets without a local fallback', async () => {
  const f = await fixture(), other = await f.login('other')
  for (const [query, cookie, status] of [
    [`dshRuntime=${f.environment.id}`, other, 404],
    [`dshRuntime=${f.environment.id}&dshTarget=project:1`, f.cookie, 400],
    [`dshRuntime=${f.environment.id}&dshNode=${f.localNodeId}`, f.cookie, 400],
  ] as const) {
    const response = await fetch(`${f.base}/api/echo?${query}`, { headers: { cookie } })
    expect(response.status).toBe(status); await response.arrayBuffer()
  }
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 0 })
})

it('checks the selected computer before each versioned operation on the primary and directly on the owner', async () => {
  const f = await fixture({}, true)
  const services = ['/api/prepare/v1/session.create', '/api/prepare/v1/session.history',
    '/api/admit/v1/session.prompt', '/api/admit/v1/session.status']
  const send = async (base: string, path: string, selector: string, forwardedTo?: string) => {
    const response = await fetch(`${base}${path}?dshRuntime=${f.environment.id}&dshTarget=personal${selector}`, {
      method: 'POST', headers: { cookie: f.cookie, origin: base,
        ...(forwardedTo ? { [NODE_SERVICE_TARGET_HEADER]: forwardedTo } : {}) },
      ...(path === '/account/api/scope' ? { body: JSON.stringify({ kind: 'personal' }) } : {}),
    })
    await response.arrayBuffer()
    return response.status
  }
  for (const path of [...services, '/account/api/scope']) {
    // The first hop already chose this Gateway. A move cannot turn the receiver into a second forwarder.
    expect(await send(f.base, path, '', f.localNodeId)).toBe(409)
    for (const base of [f.base, f.remoteBase]) {
      expect(await send(base, path, '&dshNode=' + f.localNodeId)).toBe(400)
      expect(await send(base, path, `&dshNode=${f.nodeId}&dshNode=${f.localNodeId}`)).toBe(400)
    }
  }
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 0 })
  expect(f.remoteStarts).toEqual([])
  for (const path of services) {
    expect(await send(f.base, path, '&dshNode=' + f.nodeId)).toBe(200)
    expect(await send(f.base, path, '')).toBe(200)
  }
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 8 })
  expect(await send(f.base, '/account/api/scope', '&dshNode=' + f.nodeId)).toBe(204)
  expect(f.remoteStarts).toEqual([f.admin.id])
})

it.each([true, false])('rechecks a placement moved after the outgoing service stream opens (original node pin %s)', async pinned => {
  const f = await fixture({}, true)
  const open = f.services.open.bind(f.services)
  const moved = vi.spyOn(f.services, 'open').mockImplementationOnce(async (node, signal, mode) => {
    const stream = await open(node, signal, mode)
    f.environment.node = { ...f.environment.node, id: f.localNodeId }
    return stream
  })
  const selectors = new URLSearchParams({ dshRuntime: f.environment.id, dshTarget: 'personal' })
  if (pinned) selectors.set('dshNode', f.nodeId)
  const response = await fetch(`${f.base}/api/admit/v1/session.prompt?${selectors}`, {
    method: 'POST', headers: { cookie: f.cookie, origin: f.base }, body: '{}',
  })
  expect(moved).toHaveBeenCalledOnce()
  expect(response.status).toBe(pinned ? 400 : 409)
  expect(await response.json()).toEqual({ error: pinned ? 'node-service/invalid-target' : 'node-service/mismatch' })
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 0 })
  expect(f.remoteStarts).toEqual([])
})

it('keeps control probes available at the service limit and closes admitted streams on revocation', async () => {
  const f = await fixture({ HGW_NODE_SERVICE_MAX_CONNECTIONS: '1', HGW_NODE_SERVICE_MAX_PER_NODE: '1', HGW_NODE_SERVICE_HTTP2_TRUNK: 'off' })
  const response = await fetch(`${f.base}/api/slow?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  const reader = response.body!.getReader(); await reader.read()
  const waiting = fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  expect((await f.channels.probe(f.admin, f.nodeId, new AbortController().signal)).nodeId).toBe(f.nodeId)
  f.revoke()
  await expect(reader.read()).rejects.toThrow()
  const refused = await waiting
  expect(refused.status).toBe(503); await refused.arrayBuffer()
  const disconnected = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  expect(disconnected.status).toBe(503); await disconnected.arrayBuffer()
  expect(f.counters().localCalls).toBe(0)
})

it.each([1, 4, 16])('reuses a node service capacity of %s across completed HTTP requests', async capacity => {
  const f = await fixture({ HGW_NODE_SERVICE_MAX_CONNECTIONS: String(capacity), HGW_NODE_SERVICE_MAX_PER_NODE: String(capacity) })
  const results: number[] = []
  for (let index = 0; index < capacity * 2 + 1; index++) {
    const response = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
    results.push(response.status)
    await response.arrayBuffer()
  }
  expect(results).toEqual(Array.from({ length: capacity * 2 + 1 }, () => 200))
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: capacity * 2 + 1 })
})

it('reuses one HTTP service stream while rechecking the node credential for every request', async () => {
  const f = await fixture(), open = vi.spyOn(f.services, 'open'), revalidate = vi.spyOn(f.services, 'revalidate')
  for (let index = 0; index < 20; index++) {
    const response = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ node: f.nodeId, runtime: f.environment.id, user: f.admin.id })
  }
  expect(open).toHaveBeenCalledTimes(1)
  expect(revalidate).toHaveBeenCalledTimes(19)
  expect(f.remoteHttpConnections()).toBe(1)
  await f.proxy.closeIdle(f.nodeId)
  const cold = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  expect(cold.status).toBe(200); await cold.arrayBuffer()
  expect(open).toHaveBeenCalledTimes(2)
  f.expire()
  const refused = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  expect(refused.status).toBe(503); await refused.arrayBuffer()
  expect(f.counters().remoteCalls).toBe(21)
})

it('expires idle HTTP transports and drains them before the detachment fence', async () => {
  const f = await fixture({ HGW_NODE_SERVICE_HTTP_IDLE_TIMEOUT_MS: '60' }), open = vi.spyOn(f.services, 'open')
  const first = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  expect(first.status).toBe(200); await first.arrayBuffer()
  await expect.poll(() => f.remoteHttpConnections()).toBe(0)
  const next = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  expect(next.status).toBe(200); await next.arrayBuffer()
  expect(open).toHaveBeenCalledTimes(2)
  await f.proxy.closeIdle(f.nodeId)
  const resume = f.services.pauseIdle(f.nodeId)
  resume()
})

it('keeps concurrent requests independent when one response is cancelled', async () => {
  const f = await fixture({ HGW_NODE_SERVICE_HTTP2_TRUNK: 'off' }), open = vi.spyOn(f.services, 'open'), stop = new AbortController()
  const slow = await fetch(`${f.base}/api/slow?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie }, signal: stop.signal })
  const reader = slow.body!.getReader(); await reader.read()
  const other = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  expect(other.status).toBe(200); await other.arrayBuffer()
  stop.abort(); await expect(reader.read()).rejects.toThrow(); reader.releaseLock()
  const reused = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  expect(reused.status).toBe(200); await reused.arrayBuffer()
  expect(open).toHaveBeenCalledTimes(2)
})

it('bounds retained idle transports after a concurrent HTTP burst', async () => {
  const f = await fixture({ HGW_NODE_SERVICE_HTTP_MAX_IDLE_PER_NODE: '1', HGW_NODE_SERVICE_HTTP2_TRUNK: 'off' }), open = vi.spyOn(f.services, 'open')
  const responses = await Promise.all(Array.from({ length: 3 }, () => fetch(`${f.base}/api/slow?dshRuntime=${f.environment.id}`,
    { headers: { cookie: f.cookie } })))
  expect(f.remoteHttpConnections()).toBe(3)
  f.slow.resolve()
  await Promise.all(responses.map(response => response.arrayBuffer()))
  await expect.poll(() => f.remoteHttpConnections()).toBe(1)
  const reused = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  expect(reused.status).toBe(200); await reused.arrayBuffer()
  expect(open).toHaveBeenCalledTimes(3)
})

it('withdraws an old idle transport when the node connection epoch changes', async () => {
  const f = await fixture(), open = vi.spyOn(f.services, 'open')
  const first = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  expect(first.status).toBe(200); await first.arrayBuffer()
  await f.replaceChannel()
  const next = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  expect(next.status).toBe(200); await next.arrayBuffer()
  expect(open).toHaveBeenCalledTimes(2)
})

it('does not replay a POST after a reused connection loses its response', async () => {
  const f = await fixture(), open = vi.spyOn(f.services, 'open')
  const first = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  expect(first.status).toBe(200); await first.arrayBuffer()
  const failed = await fetch(`${f.base}/api/reset-after-post?dshRuntime=${f.environment.id}`, { method: 'POST',
    headers: { cookie: f.cookie, origin: f.base }, body: 'one mutation' })
  expect(failed.status).toBe(503); await failed.arrayBuffer()
  expect(f.counters().remoteCalls).toBe(2)
  expect(open).toHaveBeenCalledTimes(1)
})

function capacityPoolFixture(maximum: number, perNode: number, reserved?: RuntimeNodeId, held?: RuntimeNodeId, overrides: NodeJS.ProcessEnv = {}) {
  const connections = new Map<Duplex, RuntimeNodeId>(), acknowledgements = new WeakMap<Duplex, Promise<void>>()
  const attempts: RuntimeNodeId[] = [], opened: RuntimeNodeId[] = [], streams: Duplex[] = []
  const destroyed = deferred<void>(), physicalRelease = deferred<void>()
  const capacity = (nodeId: RuntimeNodeId): 'available' | 'node' | 'global' => {
    if ([...connections.values()].filter(id => id === nodeId).length + Number(nodeId === reserved) >= perNode) return 'node'
    return connections.size + Number(reserved !== undefined) >= maximum ? 'global' : 'available'
  }
  const pool = new NodeServiceHttpPool({ capacity,
    open: async (nodeId, signal) => {
      attempts.push(nodeId)
      signal.throwIfAborted()
      if (capacity(nodeId) !== 'available') throw new NodeServiceError(503, 'node-service/busy')
      const stream = new PassThrough(), released = deferred<void>()
      opened.push(nodeId); streams.push(stream); connections.set(stream, nodeId); acknowledgements.set(stream, released.promise)
      const abort = () => { stream.destroy() }
      signal.addEventListener('abort', abort, { once: true })
      stream.once('close', () => {
        signal.removeEventListener('abort', abort); destroyed.resolve()
        void (nodeId === held ? physicalRelease.promise : Promise.resolve()).then(() => {
          connections.delete(stream); released.resolve()
        })
      })
      return stream
    },
    revalidate: async () => {},
    released: stream => acknowledgements.get(stream)!,
  }, loadNodeServiceConfig({ HGW_NODE_SERVICE_MAX_CONNECTIONS: String(maximum), HGW_NODE_SERVICE_MAX_PER_NODE: String(perNode), ...overrides }))
  releases.push(async () => { physicalRelease.resolve(); await pool.close() })
  return { pool, attempts, opened, streams, destroyed, physicalRelease, capacity }
}

it('hands a completed HTTP connection to a waiting POST without replaying it', async () => {
  const f = await fixture({ HGW_NODE_SERVICE_MAX_CONNECTIONS: '1', HGW_NODE_SERVICE_MAX_PER_NODE: '1', HGW_NODE_SERVICE_HTTP2_TRUNK: 'off' })
  const entered = deferred<void>(), original = f.services.capacity.bind(f.services)
  vi.spyOn(f.services, 'capacity').mockImplementation(node => {
    const pressure = original(node)
    if (pressure === 'node') entered.resolve()
    return pressure
  })
  const first = await fetch(`${f.base}/api/slow?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  const second = fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, {
    method: 'POST', headers: { cookie: f.cookie, origin: f.base }, body: 'queued-once',
  })
  await entered.promise
  f.slow.resolve()
  expect(await first.text()).toBe('firstlast')
  const result = await second
  expect(result.status).toBe(200)
  expect((await result.json()).bytes).toBe(Buffer.from('queued-once').toString('base64'))
  expect(f.counters().remoteCalls).toBe(2)
})

it('cancels a waiting borrower without destroying the active HTTP owner', async () => {
  const node = randomUUID() as RuntimeNodeId, f = capacityPoolFixture(1, 1)
  const active = await f.pool.acquire(node, new AbortController().signal)
  const cancelled = new AbortController()
  const waiting = f.pool.acquire(node, cancelled.signal)
  const outcome = waiting.catch(error => error)
  await new Promise<void>(resolve => setImmediate(resolve))
  cancelled.abort()
  expect(await outcome).toMatchObject({ code: 'node-service/cancelled' })
  expect(f.streams[0]!.destroyed).toBe(false)
  active.release()
  const successor = await f.pool.acquire(node, new AbortController().signal)
  expect(successor.agent).toBe(active.agent)
  successor.release()
})

it('refuses queued HTTP when its only possible returning connection becomes a WebSocket', async () => {
  const node = randomUUID() as RuntimeNodeId, f = capacityPoolFixture(1, 1)
  const signal = new AbortController().signal
  const owner = await f.pool.acquire(node, signal)
  const waiting = f.pool.acquire(node, signal).catch(error => error)
  expect(f.pool.diagnostics().waiting).toBe(1)
  owner.upgrade()
  expect(await waiting).toMatchObject({ code: 'node-service/busy' })
  expect(f.streams[0]!.destroyed).toBe(false)
  owner.release()
  expect(f.streams[0]!.destroyed).toBe(true)
})

it('bounds waiting HTTP requests and expires their original queue deadline', async () => {
  const node = randomUUID() as RuntimeNodeId
  const f = capacityPoolFixture(1, 1, undefined, undefined, {
    HGW_NODE_SERVICE_HTTP_MAX_PENDING_REQUESTS: '1', HGW_NODE_SERVICE_HTTP_QUEUE_TIMEOUT_MS: '20',
  })
  const active = await f.pool.acquire(node, new AbortController().signal)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  try {
    const waiting = f.pool.acquire(node, new AbortController().signal).catch(error => error)
    await new Promise<void>(resolve => setImmediate(resolve))
    await expect(f.pool.acquire(node, new AbortController().signal)).rejects.toMatchObject({ code: 'node-service/busy' })
    await vi.advanceTimersByTimeAsync(21)
    expect(await waiting).toMatchObject({ code: 'node-service/timeout' })
    expect(f.streams[0]!.destroyed).toBe(false)
  } finally { await f.pool.close(); vi.useRealTimers() }
  active.release()
})

it('closes pending HTTP acquisition without allowing a late borrower to start', async () => {
  const node = randomUUID() as RuntimeNodeId, f = capacityPoolFixture(1, 1)
  const active = await f.pool.acquire(node, new AbortController().signal)
  const waiting = f.pool.acquire(node, new AbortController().signal).catch(error => error)
  await new Promise<void>(resolve => setImmediate(resolve))
  await f.pool.close()
  expect(await waiting).toMatchObject({ code: 'node-service/closed' })
  active.release()
  expect(f.opened).toEqual([node])
})

it('admits another computer while the target computer waits for its own busy HTTP connection', async () => {
  const a = randomUUID() as RuntimeNodeId, b = randomUUID() as RuntimeNodeId, f = capacityPoolFixture(2, 1)
  const first = await f.pool.acquire(a, new AbortController().signal)
  const waiting = f.pool.acquire(a, new AbortController().signal)
  const other = await f.pool.acquire(b, new AbortController().signal)
  first.release()
  const next = await waiting
  expect(next.agent).toBe(first.agent)
  expect(f.opened).toEqual([a, b])
  next.release(); other.release()
})

it('keeps waiting capacity for other computers when one computer fills its HTTP queue', async () => {
  const a = randomUUID() as RuntimeNodeId, b = randomUUID() as RuntimeNodeId
  const f = capacityPoolFixture(2, 1, undefined, undefined, {
    HGW_NODE_SERVICE_HTTP_MAX_PENDING_REQUESTS: '2', HGW_NODE_SERVICE_HTTP_MAX_PENDING_PER_NODE: '1',
  })
  const activeA = await f.pool.acquire(a, new AbortController().signal)
  const activeB = await f.pool.acquire(b, new AbortController().signal)
  const cancelA = new AbortController()
  const waitingA = f.pool.acquire(a, cancelA.signal).catch(error => error)
  const excessA = f.pool.acquire(a, new AbortController().signal).catch(error => error)
  const waitingB = f.pool.acquire(b, new AbortController().signal, true).catch(error => error)
  activeB.release()
  const nextB = await waitingB
  cancelA.abort()
  expect(await waitingA).toMatchObject({ code: 'node-service/cancelled' })
  expect(nextB).toMatchObject({ agent: activeB.agent })
  expect(await excessA).toMatchObject({ code: 'node-service/busy' })
  const successorA = f.pool.acquire(a, new AbortController().signal)
  activeA.release()
  const nextA = await successorA
  expect(nextA.agent).toBe(activeA.agent)
  expect(f.opened).toEqual([a, b])
  nextA.release(); nextB.release()
})

it('keeps a reused HTTP response alive when its released predecessor is destroyed late', async () => {
  const entered = deferred<void>(), finish = deferred<void>()
  const server = createServer((req, res) => {
    req.resume()
    if (req.url === '/first') { res.end('first'); return }
    res.writeHead(200); res.write('second-started'); entered.resolve()
    void finish.promise.then(() => { res.end('second-finished') })
  })
  releases.push(() => close(server))
  const port = Number(new URL(await listen(server)).port)
  const closed = new WeakMap<Duplex, Promise<void>>()
  let opened = 0
  const pool = new NodeServiceHttpPool({
    capacity: () => 'available',
    open: async (_node, signal) => {
      const socket = new Socket()
      opened++
      const abort = () => { socket.destroy() }
      signal.addEventListener('abort', abort, { once: true })
      closed.set(socket, new Promise<void>((resolve) => {
        socket.once('close', () => { signal.removeEventListener('abort', abort); resolve() })
      }))
      await new Promise<void>((resolve, reject) => {
        socket.once('error', reject)
        socket.connect(port, '127.0.0.1', () => { socket.removeListener('error', reject); resolve() })
      })
      return socket
    },
    revalidate: async () => {},
    released: stream => closed.get(stream)!,
  }, loadNodeServiceConfig({}))
  const requests: Array<Promise<{ body?: string; error?: string }>> = []
  releases.push(async () => {
    finish.resolve(); await pool.close(); await Promise.allSettled(requests)
  })
  const call = (agent: import('node:http').Agent, path: string) => {
    const result = new Promise<{ body?: string; error?: string }>((resolve) => {
      const request = new ClientRequest({ hostname: 'node.gateway.invalid', path, agent }, (response) => {
        let body = ''
        response.on('data', chunk => { body += String(chunk) })
        response.once('end', () => { resolve({ body }) })
        response.once('error', error => { resolve({ error: error.message }) })
      })
      request.once('error', error => { resolve({ error: error.message }) }); request.end()
    })
    requests.push(result)
    return result
  }
  const node = randomUUID() as RuntimeNodeId, signal = new AbortController().signal
  const first = await pool.acquire(node, signal)
  expect(await call(first.agent, '/first')).toEqual({ body: 'first' })
  first.release()
  const second = await pool.acquire(node, signal)
  expect(second.agent).toBe(first.agent)
  const response = call(second.agent, '/second')
  await entered.promise
  first.destroy(); first.destroy(); first.release()
  finish.resolve()
  expect(await response).toEqual({ body: 'second-startedsecond-finished' })
  expect(opened).toBe(1)
  second.release()
})

it('evicts another computer idle transport and waits for physical credit before opening a new computer', async () => {
  const a = randomUUID() as RuntimeNodeId, b = randomUUID() as RuntimeNodeId
  const f = capacityPoolFixture(1, 1, undefined, a), signal = new AbortController().signal
  const first = await f.pool.acquire(a, signal); first.release()
  let acquired = false
  const second = f.pool.acquire(b, signal).then(lease => { acquired = true; return lease })
  await f.destroyed.promise
  expect(f.opened).toEqual([a])
  expect(acquired).toBe(false)
  expect(f.capacity(b)).toBe('global')
  f.physicalRelease.resolve()
  const lease = await second; lease.release()
  expect(f.opened).toEqual([a, b])
  expect(f.streams[0]!.destroyed).toBe(true)
})

it('borrows a returning target connection while another computer still releases its transport credit', async () => {
  const a = randomUUID() as RuntimeNodeId, b = randomUUID() as RuntimeNodeId
  const f = capacityPoolFixture(2, 2, undefined, a)
  const signal = new AbortController().signal
  const foreign = await f.pool.acquire(a, signal)
  const active = await f.pool.acquire(b, signal)
  foreign.release()
  const waiting = f.pool.acquire(b, AbortSignal.timeout(1_500))
  void waiting.catch(() => {})
  await f.destroyed.promise
  active.release()
  const returned = await waiting
  expect(returned.agent).toBe(active.agent)
  expect(f.capacity(b)).toBe('global')
  expect(f.opened).toEqual([a, b])
  returned.release()
})

it('hands a prepared conversation connection to the next action while ordinary requests occupy the other credit', async () => {
  const node = randomUUID() as RuntimeNodeId, f = capacityPoolFixture(2, 2)
  const owner = new AbortController()
  const ordinary = await f.pool.acquire(node, owner.signal)
  const creation = await f.pool.acquire(node, owner.signal, true)
  const background = f.pool.acquire(node, owner.signal)
  void background.catch(() => {})
  const send = f.pool.acquire(node, owner.signal, true)
  void send.catch(() => {})
  let borrowed: Agent | undefined, backgroundBorrowed = false
  void send.then(lease => { borrowed = lease.agent }, () => {})
  void background.then(() => { backgroundBorrowed = true }, () => {})
  try {
    creation.release()
    await expect.poll(() => borrowed).toBe(creation.agent)
    expect(backgroundBorrowed).toBe(false)
    expect(f.opened).toEqual([node, node])
    const accepted = await send
    ordinary.release()
    const used = await background
    expect(used.agent).toBe(ordinary.agent)
    accepted.release(); used.release()
  } finally {
    owner.abort()
    await Promise.allSettled([background, send])
  }
})

it('keeps another computer eligible to queue when one computer fills its waiting allowance', async () => {
  const a = randomUUID() as RuntimeNodeId, b = randomUUID() as RuntimeNodeId
  const f = capacityPoolFixture(2, 1, undefined, undefined, { HGW_NODE_SERVICE_HTTP_MAX_PENDING_REQUESTS: '2',
    HGW_NODE_SERVICE_HTTP_MAX_PENDING_PER_NODE: '1' })
  const signal = new AbortController().signal
  const activeA = await f.pool.acquire(a, signal)
  const activeB = await f.pool.acquire(b, signal)
  const cancelled = new AbortController()
  const waitingA = f.pool.acquire(a, cancelled.signal)
  const cancellation = expect(waitingA).rejects.toMatchObject({ code: 'node-service/cancelled' })
  try {
    await expect(f.pool.acquire(a, AbortSignal.timeout(1_000))).rejects.toMatchObject({ code: 'node-service/busy' })
    const waitingB = f.pool.acquire(b, signal)
    activeB.release()
    const servedB = await waitingB
    expect(servedB.agent).toBe(activeB.agent)
    servedB.release()
  } finally {
    cancelled.abort()
    await cancellation
  }
  const nextA = f.pool.acquire(a, signal)
  activeA.release()
  const servedA = await nextA
  expect(servedA.agent).toBe(activeA.agent)
  servedA.release()
})

it('counts acquisitions waiting for physical transport release against the pending limit', async () => {
  const a = randomUUID() as RuntimeNodeId, b = randomUUID() as RuntimeNodeId, c = randomUUID() as RuntimeNodeId
  const f = capacityPoolFixture(1, 1, undefined, a, { HGW_NODE_SERVICE_HTTP_MAX_PENDING_REQUESTS: '1' })
  const signal = new AbortController().signal
  const foreign = await f.pool.acquire(a, signal)
  foreign.release()
  const waiting = f.pool.acquire(b, signal)
  void waiting.catch(() => {})
  await f.destroyed.promise
  await expect(f.pool.acquire(c, AbortSignal.timeout(1_500))).rejects.toMatchObject({ code: 'node-service/busy' })
  expect(f.opened).toEqual([a])
  f.physicalRelease.resolve()
  const acquired = await waiting
  expect(f.opened).toEqual([a, b])
  acquired.release()
})

it('hands each waiting request the released transport without rejected open attempts', async () => {
  const node = randomUUID() as RuntimeNodeId, f = capacityPoolFixture(1, 1)
  const signal = new AbortController().signal
  const active = await f.pool.acquire(node, signal)
  const order: number[] = []
  const waiting = Array.from({ length: 8 }, (_, index) => f.pool.acquire(node, signal).then(lease => {
    order.push(index)
    lease.release()
  }))
  active.release()
  await Promise.all(waiting)
  expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
  expect(f.attempts).toEqual([node])
})

it('retains other computers idle transports when active target connections exhaust its per-computer limit', async () => {
  const a = randomUUID() as RuntimeNodeId, b = randomUUID() as RuntimeNodeId
  const f = capacityPoolFixture(2, 1, b), signal = new AbortController().signal
  const first = await f.pool.acquire(a, signal); first.release()
  await expect(f.pool.acquire(b, signal)).rejects.toMatchObject({ code: 'node-service/busy' })
  expect(f.opened).toEqual([a])
  expect(f.streams[0]!.destroyed).toBe(false)
})

it.each([false, true])('waits for cancelled node bridge cleanup and honors successor cancellation=%s', async cancelSuccessor => {
  const f = await fixture({ HGW_NODE_SERVICE_MAX_CONNECTIONS: '1', HGW_NODE_SERVICE_MAX_PER_NODE: '1', HGW_NODE_SERVICE_HTTP2_TRUNK: 'off' })
  const localClosed = deferred<void>(), release = deferred<void>(), successorSeen = deferred<void>(), successorCancelled = deferred<void>()
  const emit = WebSocket.prototype.emit, send = WebSocket.prototype.send
  let held = false, commands = 0, successorId: string | undefined
  const delayed = vi.spyOn(WebSocket.prototype, 'emit').mockImplementation(function (this: WebSocket, event: string | symbol, ...args: unknown[]) {
    if (!held && event === 'close' && this.url?.includes('/internal/nodes/streams/')) {
      held = true
      localClosed.resolve()
      void release.promise.then(() => { Reflect.apply(emit, this, [event, ...args]) })
      return true
    }
    return Reflect.apply(emit, this, [event, ...args])
  })
  const observe = vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (this: WebSocket, data, options, callback) {
    if (typeof data === 'string' && data.startsWith('{"kind":"service"')) {
      commands++
      if (commands === 2) { successorId = (JSON.parse(data) as { id: string }).id; successorSeen.resolve() }
    }
    if (typeof data === 'string' && data.startsWith('{"kind":"cancel"') && (JSON.parse(data) as { id: string }).id === successorId) successorCancelled.resolve()
    send.call(this, data, options, callback)
  })
  const requests: Array<Promise<{ status: number; body: string }>> = []
  releases.push(async () => {
    release.resolve()
    await Promise.allSettled(requests)
    observe.mockRestore(); delayed.mockRestore()
  })
  const first = await fetch(`${f.base}/api/final-buffer?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  expect(first.status).toBe(200); await first.arrayBuffer()
  await localClosed.promise
  await expect.poll(() => {
    try { const resume = f.services.pauseIdle(f.nodeId); resume(); return true }
    catch (error) { if (error instanceof NodeServiceError && error.code === 'node-service/busy') return false; throw error }
  }).toBe(true)
  const controller = new AbortController()
  const next = fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie }, signal: controller.signal })
    .then(async response => ({ status: response.status, body: await response.text() }))
    .catch((error: unknown) => { if (!controller.signal.aborted) throw error; return { status: 0, body: 'cancelled' } })
  requests.push(next)
  await successorSeen.promise
  await f.channels.probe(f.admin, f.nodeId, new AbortController().signal)
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 1 })
  if (cancelSuccessor) {
    controller.abort()
    await successorCancelled.promise
    await f.channels.probe(f.admin, f.nodeId, new AbortController().signal)
  }
  release.resolve()
  expect((await next).status).toBe(cancelSuccessor ? 0 : 200)
  await f.channels.probe(f.admin, f.nodeId, new AbortController().signal)
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: cancelSuccessor ? 1 : 2 })
})

it('refuses a local Gateway bound to another computer before forwarding an operation', async () => {
  const f = await fixture()
  f.misbind()
  const response = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  expect(response.status).toBe(503); await response.arrayBuffer()
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 0 })
})

it('checks the target-computer fence before an existing Admin mutation', async () => {
  const f = await fixture(), before = f.users.count()
  const response = await fetch(`${f.remoteBase}/admin/api/users`, { method: 'POST',
    headers: { cookie: f.cookie, origin: f.base, 'content-type': 'application/json', [NODE_SERVICE_TARGET_HEADER]: f.localNodeId },
    body: JSON.stringify({ username: 'wrong-node', password: 'pw-12345678' }),
  })
  expect(response.status).toBe(409); await response.arrayBuffer()
  expect(f.users.count()).toBe(before)
})

it('reports a lost node credential as service unavailability without invalidating the browser login', async () => {
  const f = await fixture()
  f.expire()
  const response = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  expect(response.status).toBe(503)
  expect(await response.json()).toEqual({ error: 'node-service/unavailable' })
  const account = await fetch(`${f.base}/account/api/runtimes`, { headers: { cookie: f.cookie } })
  expect(account.status).toBe(200); await account.arrayBuffer()
  expect(f.counters()).toEqual({ localCalls: 0, remoteCalls: 0 })
})

it('reports a fenced control lease as a disconnected node while retaining administrator authority', async () => {
  const f = await fixture()
  f.expire()
  await expect(f.channels.probe(f.admin, f.nodeId, new AbortController().signal))
    .rejects.toMatchObject({ status: 503, code: 'node-channel/disconnected' })
  const account = await fetch(`${f.base}/account/api/runtimes`, { headers: { cookie: f.cookie } })
  expect(account.status).toBe(200); await account.arrayBuffer()
})

it('awaits cancelled connection preparation and disposes its late control request', async () => {
  const prepared = deferred<void>(), released = deferred<void>()
  const lease: NodeLease = { protocolVersion: 1, organizationId: randomUUID() as NodeLease['organizationId'], nodeId: randomUUID() as RuntimeNodeId,
    connectionId: randomUUID() as NodeLease['connectionId'], epoch: '1' as NodeLease['epoch'], executionReady: false,
    expiresAt: new Date(Date.now() + 60_000).toISOString(), heartbeatMs: 1000 }
  let disposed = 0, closed = false
  const service = new GatewayNodeServices({ authorizeChannel: async () => lease }, {
    requestService: async () => { prepared.resolve(); await released.promise; return { lease, dispose: () => { disposed++ } } },
  }, loadNodeServiceConfig({}))
  releases.push(async () => { released.resolve(); await service.close() })
  const controller = new AbortController(), opening = service.open(lease.nodeId, controller.signal)
  const refused = expect(opening).rejects.toMatchObject({ code: 'node-service/cancelled' })
  await prepared.promise
  controller.abort(); await refused
  const closing = service.close().then(() => { closed = true })
  await Promise.resolve()
  expect(closed).toBe(false)
  released.resolve(); await closing
  expect(disposed).toBe(1)
})

it('reports identifier-free forwarding and pool diagnostics on /admin/api/performance', async () => {
  const approvals = [
    { accessRevision: '1', generation: 1, port: 40000, startedAt: 1, launchStamp: 'stamp-1', expiresAt: Date.now() + 60_000 },
    { accessRevision: '1', generation: 1, port: 40000, startedAt: 1, launchStamp: 'stamp-1', expiresAt: Date.now() + 60_000 },
    null,
  ]
  const f = await fixture({ HGW_NODE_SERVICE_PREPARED_READ_DELEGATION: 'on' }, true, false, undefined, undefined, async () => approvals.shift() ?? null)
  const bootstrapUrl = `${f.base}/?dshRuntime=${f.environment.id}&dshTarget=personal&dshNode=${f.nodeId}&dshBootstrap=1`
  const first = await fetch(bootstrapUrl, {
    headers: { cookie: f.cookie, accept: 'application/json', 'x-dsh-expected-principal-id': String(f.admin.id) },
  })
  expect(first.status).toBe(200); await first.arrayBuffer()
  const second = await fetch(bootstrapUrl, {
    headers: { cookie: f.cookie, accept: 'application/json', 'x-dsh-expected-principal-id': String(f.admin.id) },
  })
  expect(second.status).toBe(200); await second.arrayBuffer()
  await f.proxy.closeIdle(f.nodeId)
  const perf = await fetch(`${f.base}/admin/api/performance`, { headers: { cookie: f.cookie } })
  expect(perf.status).toBe(200)
  const raw = await perf.text()
  const snapshot = JSON.parse(raw)
  expect(snapshot.nodeForwarding).toMatchObject({
    httpTotal: 2,
    upgradeTotal: 0,
    preparedReadEligible: 2,
    preparedReadHit: 1,
    preparedReadFallback: 1,
    preparedReadReleaseChecks: 1,
    preparedReadReleaseSkipped: 0,
    pool: {
      opened: 1,
      reused: 1,
      revalidateCalls: 1,
      idleInvalidationsNode: 1,
      closedIdleEntries: 1,
      active: 0,
      idle: 0,
      waiting: 0,
    },
  })
  expect(raw).not.toContain(f.nodeId)
  expect(raw).not.toContain(f.environment.id)
})

it('preserves idle node transports across user- and project-scoped invalidations while draining on node or org invalidation', async () => {
  const listeners = new Set<(subject: import('../src/access-invalidation.ts').AccessInvalidationSubject) => void | Promise<void>>()
  const monitor: import('../src/access-invalidation.ts').GatewayAccessMonitor = {
    available: true,
    synchronize: async () => {},
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const emit = async (subject: import('../src/access-invalidation.ts').AccessInvalidationSubject) => {
    for (const listener of listeners) await listener(subject)
  }
  const nodeId = randomUUID() as RuntimeNodeId
  const localNodeId = randomUUID() as RuntimeNodeId
  const opened: Duplex[] = []
  const poolProxy = new GatewayNodeServiceProxy({
    localNodeId,
    resolveForAccount: async () => { throw new Error('unused') },
    authorizeAdministratorNode: async () => nodeId,
    authorizeAccountNode: async () => {},
  }, {
    capacity: () => 'available',
    open: async (_target, signal) => {
      const stream = new PassThrough()
      opened.push(stream)
      signal.addEventListener('abort', () => { stream.destroy() }, { once: true })
      return stream
    },
    revalidate: async () => {},
    released: async () => {},
  }, 5_000, loadNodeServiceConfig({}), monitor)
  releases.push(() => poolProxy.close())
  await emit({ userId: 42 })
  await emit({ projectId: 7 })
  expect(poolProxy.diagnostics().pool).toMatchObject({
    idleInvalidationsGlobal: 0,
    idleInvalidationsNode: 0,
  })
  await emit({ nodeId })
  await emit({})
  expect(poolProxy.diagnostics().pool).toMatchObject({
    idleInvalidationsNode: 1,
    idleInvalidationsGlobal: 1,
  })
  expect(opened).toHaveLength(0)
})

it('rechecks every reused node lease even with the former lease-cache setting', async () => {
  const f = await fixture({ HGW_NODE_SERVICE_LEASE_CACHE_MS: '5000' })
  for (let index = 0; index < 4; index++) {
    const response = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
    expect(response.status).toBe(200)
    await response.arrayBuffer()
  }
  expect(f.proxy.diagnostics().pool.reused).toBe(3)
  expect(f.proxy.diagnostics().pool.revalidateCalls).toBe(3)
  expect(f.proxy.diagnostics().pool.revalidateSkipped).toBe(0)

  f.expire()
  const refused = await fetch(`${f.base}/api/echo?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  expect(refused.status).toBe(503)
  await refused.arrayBuffer()
  expect(f.counters().remoteCalls).toBe(4)
})

it('aborts active forwarded operations immediately when invalidate({ userId }) is invoked (for example on Center logout)', async () => {
  const f = await fixture()
  const response = await fetch(`${f.base}/api/slow?dshRuntime=${f.environment.id}`, { headers: { cookie: f.cookie } })
  const reader = response.body!.getReader()
  await reader.read()
  f.proxy.invalidate({ userId: f.admin.id })
  await expect(reader.read()).rejects.toThrow()
})

it('streams compression for chunked remote responses and flushes incremental chunks without stalling', async () => {
  const { PassThrough: StreamPassThrough } = await import('node:stream')
  const { createServer: createHttp } = await import('node:http')
  const { pipeCompressedResponse } = await import('../src/http-compression.ts')

  const slowStream = new StreamPassThrough()
  const server = createHttp((req, res) => {
    if (req.url === '/incremental') {
      void pipeCompressedResponse(slowStream, res, 200, { 'content-type': 'text/plain' }, 'br', undefined)
      slowStream.write('first-chunk\n')
      return
    }
    const upstream = new StreamPassThrough()
    const payload = JSON.stringify({ data: 'a'.repeat(4096) })
    void pipeCompressedResponse(upstream, res, 200, { 'content-type': 'application/json', etag: '"chunk-1"' }, 'br', undefined)
    upstream.write(payload.slice(0, Math.floor(payload.length / 2)))
    upstream.end(payload.slice(Math.floor(payload.length / 2)))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as import('node:net').AddressInfo).port
  releases.push(() => {
    slowStream.end()
    return new Promise<void>(resolve => server.close(() => { resolve() }))
  })

  // Large chunked response streams Brotli with weak ETag and Vary.
  const large = await fetch(`http://127.0.0.1:${String(port)}/large`)
  expect(large.status).toBe(200)
  expect(large.headers.get('content-encoding')).toBe('br')
  expect(large.headers.get('vary')).toBe('accept-encoding')
  expect(large.headers.get('etag')).toBe('W/"chunk-1"')
  const decoded = await large.json() as { data: string }
  expect(decoded.data).toHaveLength(4096)

  // Incremental tiny chunk arrives immediately before upstream EOF (zero buffering deadlock).
  const incremental = await fetch(`http://127.0.0.1:${String(port)}/incremental`)
  expect(incremental.status).toBe(200)
  expect(incremental.headers.get('content-encoding')).toBe('br')
  const reader = incremental.body!.getReader()
  const first = await reader.read()
  expect(new TextDecoder().decode(first.value)).toBe('first-chunk\n')
  slowStream.end('tail')
  const rest = await reader.read()
  expect(new TextDecoder().decode(rest.value)).toBe('tail')
  reader.releaseLock()
})

it('refuses a prepared read from a replaced generation even when the access revision matches', async () => {
  const monitor: import('../src/access-invalidation.ts').GatewayAccessMonitor = {
    available: true,
    synchronize: async () => {},
    matchesRevision: revision => revision === 7n,
    subscribe: () => () => {},
  }
  let approvalCalls = 0
  const f = await fixture(
    { HGW_NODE_SERVICE_PREPARED_READ_DELEGATION: 'on', HGW_NODE_SERVICE_PREPARED_READ_FAST_RELEASE: 'on' },
    true,
    false,
    undefined,
    undefined,
    async () => {
      approvalCalls += 1
      return { accessRevision: '7', generation: approvalCalls < 4 ? 1 : 2,
        port: 40000, startedAt: 1, launchStamp: 'stamp-7', expiresAt: Date.now() + 60_000 }
    },
    monitor,
  )
  const bootstrapUrl = `${f.base}/?dshRuntime=${f.environment.id}&dshTarget=personal&dshNode=${f.nodeId}&dshBootstrap=1`
  const first = await fetch(bootstrapUrl, {
    headers: { cookie: f.cookie, accept: 'application/json', 'x-dsh-expected-principal-id': String(f.admin.id) },
  })
  expect(first.status).toBe(200)
  await first.arrayBuffer()
  expect(approvalCalls).toBe(2)
  const second = await fetch(bootstrapUrl, {
    headers: { cookie: f.cookie, accept: 'application/json', 'x-dsh-expected-principal-id': String(f.admin.id) },
  })
  expect(second.status).toBe(409)
  await second.arrayBuffer()
  expect(approvalCalls).toBe(4)
  expect(f.proxy.diagnostics()).toMatchObject({
    preparedReadEligible: 2,
    preparedReadHit: 2,
    preparedReadReleaseChecks: 2,
    preparedReadReleaseSkipped: 0,
  })
})
