import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyGrantsToUser } from '../src/apply-grants.ts'
import { AuditService } from '../src/audit.ts'
import { testConfig } from './test-config.ts'
import { openDb } from '../src/db.ts'
import { InstanceManager } from '../src/instances.ts'
import { ProjectService } from '../src/projects.ts'
import { RUNTIME_PORT_PUBLISHER, runtimeRelay } from './runtime-relay.ts'
import { UserService } from '../src/users.ts'

const WS_MODULE = createRequire(join(process.cwd(), 'noop.js')).resolve('ws')
const ECHO_DSH = `
const fs = require('fs')
const crypto = require('crypto')
const credential = JSON.parse(fs.readFileSync(3, 'utf8'))
const material = (kind, nonce) => 'dsh-gateway-readiness-v1\\0' + kind + '\\0' + nonce + '\\0' + credential.runtime.kind + '\\0' + String(credential.runtime.id) + '\\0' + String(credential.runtime.generation)
const proof = (kind, nonce) => crypto.createHmac('sha256', credential.token).update(material(kind, nonce)).digest('base64url')
const http = require('http')
const { WebSocketServer } = require(${JSON.stringify(WS_MODULE)})
const server = http.createServer((req, res) => {
  if (req.url === '/exit') { res.end('bye'); process.exit(0); return }
  if (req.url === '/api/internal/gateway/readiness') {
    const nonce = req.headers['x-dsh-gateway-readiness-nonce']
    if (typeof nonce !== 'string' || req.headers['x-dsh-gateway-readiness-request'] !== proof('request', nonce)) { res.statusCode = 403; res.end(); return }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ version: 1, runtime: credential.runtime, proof: proof('response', nonce) }))
    return
  }
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify({ host: req.headers.host, origin: req.headers.origin ?? null, url: req.url }))
})
const wss = new WebSocketServer({ server })
wss.on('connection', (socket, req) => { socket.send(JSON.stringify({ host: req.headers.host })) })
server.listen(0, '127.0.0.1', function () { ${RUNTIME_PORT_PUBLISHER}(process.env.DSH_HOME + '/child-port', this.address().port) })
`

let cleanup: Array<() => Promise<void> | void> = []
afterEach(async () => {
  vi.restoreAllMocks()
  const failures: unknown[] = []
  for (const fn of cleanup.splice(0).reverse()) { try { await fn() } catch (error) { failures.push(error) } }
  if (failures.length > 0) throw new AggregateError(failures, 'Grant fixture cleanup failed')
})

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'hgw-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const db = openDb(join(root, 'g.sqlite'))
  cleanup.push(() => { db.close() })
  const cfg = testConfig(root, { HGW_USERS_ROOT: join(root, 'users'), HGW_READINESS_TIMEOUT_MS: '10000', HGW_INSTANCE_PORT_BASE: '43300' })
  cfg.dshCommand = [process.execPath, '-e', ECHO_DSH]
  const deps = {
    cfg,
    users: new UserService(db, cfg),
    projects: new ProjectService(db, cfg),
    audit: new AuditService(db),
    instances: new InstanceManager(db, cfg),
  }
  // The durable port is an OS-assigned relay that forwards to the listener a
  // fixture child publishes into $DSH_HOME/child-port; no fixed literal port
  // is ever bound by a child, so concurrent workers cannot collide with it.
  const claim = async (username: string, userId: number) => {
    const port = await runtimeRelay(
      join(root, 'users', username, 'dsh', 'child-port'),
      dispose => { cleanup.push(dispose) },
    )
    db.prepare('UPDATE instances SET port=? WHERE user_id=?').run(port, userId)
  }
  const admin = await deps.users.create({ username: 'admin', password: 'pw-12345678', role: 'admin' })
  await claim('admin', admin.id)
  const alice = await deps.users.create({ username: 'alice', password: 'pw-12345678' })
  await claim('alice', alice.id)
  cleanup.push(() => deps.instances.stopAll())
  return { deps, alice, admin, root }
}

describe('applyGrantsToUser', () => {
  it('projects changed grants into the verified retained home without restarting a stopped Runtime',async()=>{
    const {deps,alice,admin,root}=await setup()
    await applyGrantsToUser(deps,alice.id,admin.id)
    const original=join(root,'users','alice','dsh','directory-grants.json'),before=readFileSync(original,'utf8')
    const retained=join(realpathSync(root),'retained-runtime');mkdirSync(retained)
    vi.spyOn(deps.instances,'storageOf').mockResolvedValue({dshHome:retained,homePath:alice.homePath,runtimeKey:'owner',retainedData:true})
    const stop=vi.spyOn(deps.instances,'stop'),start=vi.spyOn(deps.instances,'ensureRunning')
    expect(await applyGrantsToUser(deps,alice.id,admin.id)).toBe('written')
    expect(readFileSync(join(retained,'directory-grants.json'),'utf8')).toBe(before)
    expect(readFileSync(original,'utf8')).toBe(before)
    expect(stop).not.toHaveBeenCalled();expect(start).not.toHaveBeenCalled()
    vi.mocked(deps.instances.storageOf).mockRejectedValue(new Error('retained binding changed'))
    await expect(applyGrantsToUser(deps,alice.id,admin.id)).rejects.toThrow('retained binding changed')
    expect(readFileSync(original,'utf8')).toBe(before)
  })

  it('reports a deleted account without rewriting its grants or restarting it', async () => {
    const { deps, alice, admin, root } = await setup()
    await applyGrantsToUser(deps, alice.id, admin.id)
    const path = join(root, 'users', 'alice', 'dsh', 'directory-grants.json')
    const before = readFileSync(path, 'utf8')
    expect(deps.users.remove(alice.id)).toBe(true)
    await expect(applyGrantsToUser(deps, alice.id, admin.id)).resolves.toBe('deleted')
    expect(readFileSync(path, 'utf8')).toBe(before)
    await expect(applyGrantsToUser(deps, alice.id + 1000, admin.id)).rejects.toThrow(`no user ${String(alice.id + 1000)}`)
  })

  it('recognizes deletion between reading the account and resolving its instance', async () => {
    const { deps, alice, admin } = await setup()
    const stateOf = deps.instances.stateOf.bind(deps.instances)
    vi.spyOn(deps.instances, 'stateOf').mockImplementation(async target => {
      deps.users.remove(alice.id)
      return stateOf(target)
    })
    await expect(applyGrantsToUser(deps, alice.id, admin.id)).resolves.toBe('deleted')
  })

  it('retains instance and tombstone-read failures when deletion cannot be verified', async () => {
    const { deps, alice, admin } = await setup()
    const instanceFailure = new Error('instance state unavailable'), lookupFailure = new Error('account state unavailable')
    vi.spyOn(deps.instances, 'stateOf').mockRejectedValue(instanceFailure)
    vi.spyOn(deps.users, 'isDeleted').mockImplementation(() => { throw lookupFailure })
    await expect(applyGrantsToUser(deps, alice.id, admin.id)).rejects.toMatchObject({ errors: [instanceFailure, lookupFailure] })
  })

  it('restarts a live instance and only writes when stopped', async () => {
    const { deps, alice, admin, root } = await setup()
    await deps.instances.ensureRunning(alice)
    expect(await applyGrantsToUser(deps, alice.id, admin.id)).toBe('restarted')
    expect(await deps.instances.isLive(alice.id)).toBe(true)
    const body = JSON.parse(readFileSync(join(root, 'users', 'alice', 'dsh', 'directory-grants.json'), 'utf8'))
    expect(body[0]).toMatchObject({ label: '主目录', mode: 'rw' })
    await deps.instances.stop(alice.id)
    expect(await applyGrantsToUser(deps, alice.id, admin.id)).toBe('written')
    await expect(fetch(`http://127.0.0.1:${await deps.instances.portOf(alice.id)}/`)).rejects.toThrow()
  })

  it('audits and throws when a live restart fails', async () => {
    const { deps, alice, admin } = await setup()
    await deps.instances.ensureRunning(alice)
    deps.cfg.dshCommand = [process.execPath, '-e', 'process.exit(1)', '{port}']
    deps.cfg.readinessTimeoutMs = 800
    await expect(applyGrantsToUser(deps, alice.id, admin.id)).rejects.toThrow()
    const audited = deps.audit.query({ action: 'admin.instances.restart-failed' })
    expect(audited[0]?.userId).toBe(admin.id)
    expect(audited[0]?.detail).toContain(String(alice.id))
  })

  it('applies overlapping changes for the same owner in order and releases the queue after failure', async () => {
    const { deps, alice, admin, root } = await setup()
    const list = deps.instances.targetsForOwner.bind(deps.instances)
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const calls = vi.spyOn(deps.instances, 'targetsForOwner').mockImplementationOnce(async target => {
      started.resolve()
      await release.promise
      return list(target)
    })
    deps.users.patch(alice.id, { role: 'admin' })
    const first = applyGrantsToUser(deps, alice.id, admin.id)
    await started.promise
    deps.users.patch(alice.id, { role: 'user' })
    const second = applyGrantsToUser(deps, alice.id, admin.id)
    try {
      await applyGrantsToUser(deps, admin.id, admin.id)
      expect(calls.mock.calls.filter(([id]) => id === alice.id)).toHaveLength(1)
    } finally {
      release.resolve()
      await Promise.all([first, second])
    }
    const path = join(root, 'users', 'alice', 'dsh', 'directory-grants.json')
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(await deps.projects.effectiveGrants(alice.id))
    const failure = new Error('target registry unavailable')
    calls.mockRejectedValueOnce(failure)
    const failed = applyGrantsToUser(deps, alice.id, admin.id)
    const retried = applyGrantsToUser(deps, alice.id, admin.id)
    await expect(failed).rejects.toBe(failure)
    await expect(retried).resolves.toBe('written')
  })

  it('writes a filesystem-root rw grant for administrators', async () => {
    const { deps, admin, root } = await setup()
    expect(await applyGrantsToUser(deps, admin.id, admin.id)).toBe('written')
    const body = JSON.parse(
      readFileSync(join(root, 'users', 'admin', 'dsh', 'directory-grants.json'), 'utf8'),
    )
    const filesystemRoot = parse(admin.homePath).root
    expect(body).toEqual([{ path: filesystemRoot, mode: 'rw', label: filesystemRoot }])
  })
})
