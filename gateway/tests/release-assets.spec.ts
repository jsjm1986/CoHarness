/** Center-served release assets: byte-deterministic dist files skip the runtime hop. */
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket, type AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AuditService } from '../src/audit.ts'
import { AuthService } from '../src/auth.ts'
import { testConfig } from './test-config.ts'
import { openDb } from '../src/db.ts'
import { InstanceManager } from '../src/instances.ts'
import { ProjectService } from '../src/projects.ts'
import { ReleaseAssets, releaseAssetRoot } from '../src/release-assets.ts'
import { createGatewayServer, type GatewayDeps, type ProxyHandler } from '../src/server.ts'
import { UserService } from '../src/users.ts'
import { GatewayRuntimeRouter, LocalRuntimeAdapter } from '../src/runtime-router.ts'
import type { RuntimeCatalogEntry, RuntimeId, RuntimeNodeId } from '../src/runtime-catalog.ts'

const environment: RuntimeCatalogEntry = {
  id: '10111111-1111-4111-8111-111111111111' as RuntimeId, owner: { kind: 'personal', id: 1, name: 'root-admin' },
  node: { id: '61f22202-1c02-4a3c-8d34-f11222333444' as RuntimeNodeId, name: 'Local', status: 'active', lastHeartbeatAt: null },
  routing: 'local', observedState: 'ready', generation: 1,
}

let closer: (() => Promise<void>) | undefined
afterEach(async () => { const close = closer; closer = undefined; await close?.() })

/** A release payload root holding the `dist` directory a same-release Runtime would serve byte-for-byte. */
function makePayload(): string {
  const payload = mkdtempSync(join(tmpdir(), 'hgw-release-payload-'))
  const dist = join(payload, 'dist')
  mkdirSync(join(dist, 'assets', 'langs'), { recursive: true })
  writeFileSync(join(dist, 'index.html'), '<html>shell</html>')
  writeFileSync(join(dist, 'favicon.svg'), '<svg>icon</svg>')
  writeFileSync(join(dist, 'assets', 'app-512-abcd12345678abcd.png'), 'PNG_BYTES')
  writeFileSync(join(dist, 'assets', 'app-Ab3dEf9h.js'), 'BUNDLE_BYTES')
  writeFileSync(join(dist, 'assets', 'langs', 'php-7hPT7E-H.js'), 'LANG_BYTES')
  writeFileSync(join(dist, 'assets', 'plain.json'), '{}')
  return payload
}

async function setup(payload: string, deferred = false) {
  const root = mkdtempSync(join(tmpdir(), 'hgw-release-assets-'))
  const db = openDb(join(root, 'g.sqlite'))
  const cfg = testConfig(root, {
    HGW_USERS_ROOT: join(root, 'users'),
    HGW_STATE_ROOT: join(root, 'state'),
    HGW_USER_PROJECTS_ROOT: join(root, 'user-projects'),
  })
  const resolveForAccount = vi.fn(async () => environment)
  const page = { items: [environment], nextCursor: null }
  const pageForAccount = vi.fn(async () => page)
  const catalog = { resolveForAccount, resolveForOwner: async () => environment, resolveForLanding: async () => environment,
    pageForAccount, pageForAdministrator: async () => page }
  const proxy = vi.fn<ProxyHandler>(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('runtime-path')
  })
  const assets = new ReleaseAssets(join(payload, 'dist'))
  const deps: GatewayDeps = {
    cfg,
    auth: new AuthService(db, cfg),
    users: new UserService(db, cfg),
    projects: new ProjectService(db, cfg),
    audit: new AuditService(db),
    instances: new InstanceManager(db, cfg),
    runtimeCatalog: catalog,
    releaseAssets: assets,
  }
  const forward = vi.fn(async () => false)
  if (deferred) {
    const nodeId = '61f22202-1c02-4a3c-8d34-f11222333445' as RuntimeNodeId
    const read = async () => ({ mode: 'multi', revision: '1', scope: 'organization', role: 'primary',
      entry: { nodeId, name: 'Primary' }, primary: null, refreshAfterMs: 30000, legacyMigrationRequired: false } as const)
    deps.nodeServiceIdentity = { nodeId, organizationId: 'test', authorize: vi.fn() }
    deps.nodeServiceProxy = { http: forward, upgrade: vi.fn() }
    deps.topology = { read, adminRead: read, save: vi.fn(), preflight: vi.fn(), assertNode: vi.fn(), candidates: vi.fn() }
  }
  deps.runtimeRouter = new GatewayRuntimeRouter(new LocalRuntimeAdapter(deps), {
    localNodeId: environment.node.id,
    catalog,
  })
  const admin = await deps.users.create({ username: 'root-admin', password: 'pw-12345678', role: 'admin' })
  await deps.users.changeOwnPassword(admin.id, 'pw-12345678')
  const server = createGatewayServer(deps, { proxy })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  cfg.publicOrigins.push(base)
  closer = async () => {
    server.closeAllConnections()
    const outcomes = await Promise.allSettled([
      deps.instances.stopAll(), assets.close(),
      new Promise<void>((ready, reject) => { server.close(error => { if (error) reject(error); else ready() }) }),
    ])
    try { db.close() }
    finally { rmSync(root, { recursive: true, force: true }); rmSync(payload, { recursive: true, force: true }) }
    const failures = outcomes.flatMap((result): unknown[] => result.status === 'rejected' ? [result.reason] : [])
    if (failures.length > 0) throw new AggregateError(failures, 'Gateway release-assets fixture cleanup failed')
  }
  const login = await fetch(`${base}/login`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base },
    body: new URLSearchParams({ username: 'root-admin', password: 'pw-12345678' }),
  })
  expect(login.status).toBe(302)
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  return { base, cookie, proxy, resolveForAccount, pageForAccount, forward }
}

describe('releaseAssetRoot', () => {
  it('finds the workspace and managed-release dist and declines other layouts', () => {
    const root = mkdtempSync(join(tmpdir(), 'hgw-release-root-'))
    closer = async () => { rmSync(root, { recursive: true, force: true }) }
    expect(releaseAssetRoot({ dshRepoRoot: root, dshCommand: [] })).toBeUndefined()
    mkdirSync(join(root, 'apps', 'web', 'dist'), { recursive: true })
    expect(releaseAssetRoot({ dshRepoRoot: root, dshCommand: [] })).toBeUndefined()
    writeFileSync(join(root, 'apps', 'web', 'dist', 'index.html'), '<html></html>')
    expect(releaseAssetRoot({ dshRepoRoot: root, dshCommand: [] })).toBe(join(root, 'apps', 'web', 'dist'))
  })

  it('resolves the frontend through the runtime entry dependency chain', () => {
    const root = mkdtempSync(join(tmpdir(), 'hgw-release-chain-'))
    closer = async () => { rmSync(root, { recursive: true, force: true }) }
    const bin = join(root, 'bin.js')
    writeFileSync(bin, '')
    const webApp = join(root, 'node_modules', '@deepseek-ai', 'dsh-web-app')
    const frontend = join(webApp, 'node_modules', '@deepseek-ai', 'dsh-web-frontend')
    mkdirSync(join(frontend, 'dist'), { recursive: true })
    writeFileSync(join(webApp, 'package.json'), '{"name":"@deepseek-ai/dsh-web-app"}')
    writeFileSync(join(frontend, 'package.json'), '{"name":"@deepseek-ai/dsh-web-frontend"}')
    expect(releaseAssetRoot({ dshRepoRoot: join(root, 'empty'), dshCommand: ['node', bin, 'web', '--no-open'] })).toBeUndefined()
    writeFileSync(join(frontend, 'dist', 'index.html'), '<html></html>')
    expect(releaseAssetRoot({ dshRepoRoot: join(root, 'empty'), dshCommand: ['node', bin, 'web', '--no-open'] }))
      .toBe(realpathSync(join(frontend, 'dist')))
    expect(releaseAssetRoot({ dshRepoRoot: join(root, 'empty'), dshCommand: ['dsh', 'web', '--no-open'] })).toBeUndefined()
  })
})

describe('center-served release assets', () => {
  it('serves the shell only after fresh authorization for the exact remote Runtime', async () => {
    const payload = makePayload()
    writeFileSync(join(payload, 'dist', 'index.html'), '<html><head><!-- dsh-runtime-bootstrap --></head><body></body></html>')
    const { base, cookie, forward, pageForAccount } = await setup(payload, true)
    const url = `${base}/?dshRuntime=${environment.id}&dshNode=${environment.node.id}&dshTarget=personal`
    const headers = { accept: 'text/html', cookie }
    const result = await fetch(url, { headers })
    expect(result.status).toBe(200)
    expect(result.headers.get('cache-control')).toBe('no-store')
    expect(result.headers.get('content-security-policy')).toBe("frame-ancestors 'none'")
    expect(await result.text()).toContain(`"principalId":1,"runtimeId":"${environment.id}","nodeId":"${environment.node.id}"`)
    expect(pageForAccount).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }), { ids: environment.id, limit: '1' })
    expect(forward).not.toHaveBeenCalled()
    pageForAccount.mockResolvedValueOnce({ items: [], nextCursor: null })
    const withdrawn = await fetch(url, { headers })
    expect(withdrawn.status).toBe(404)
    expect(await withdrawn.text()).not.toContain('dsh-runtime-bootstrap')
    expect(forward).not.toHaveBeenCalled()
  })

  it('inlines account theme style and font script into deferred index HTML without mutating bootstrap JSON', async () => {
    const payload = makePayload()
    writeFileSync(join(payload, 'dist', 'index.html'), '<html><head><!-- dsh-runtime-bootstrap --></head><body><div id="root"></div></body></html>')
    const assets = new ReleaseAssets(join(payload, 'dist'))
    closer = async () => { await assets.close(); rmSync(payload, { recursive: true, force: true }) }
    let statusCode = 0
    let body = ''
    const res = new ServerResponse(new IncomingMessage(new Socket()))
    vi.spyOn(res, 'writeHead').mockImplementation(status => { statusCode = status; return res })
    vi.spyOn(res, 'end').mockImplementation((chunk?: string) => { body = chunk ?? ''; return res })
    const served = await assets.serveDeferredIndex(res, {
      principalId: 7,
      runtimeId: environment.id,
      nodeId: environment.node.id,
      nodeName: environment.node.name,
      scope: 'personal',
      language: 'zh',
      theme: {
        preference: 'dark',
        fontSize: 15,
        codeFontSize: 12,
        terminalFontSize: 14,
        textFontFamily: 'Inter, sans-serif',
        codeFontFamily: '',
        terminalFontFamily: 'JetBrains Mono',
      },
    })
    expect(served).toBe(true)
    expect(statusCode).toBe(200)
    expect(body).toContain('<style data-dsh-theme-boot>:root{color-scheme:dark}body{background-color:#151517;--dsh-boot-bg:#151517}</style></head>')
    expect(body).toContain('<script data-dsh-theme-boot>')
    expect(body).toContain('data-ds-dark-theme')
    expect(body).toContain('--dsh-content-font-size')
    expect(body).toContain('15px')
    expect(body).toContain('--dsh-font-family-text')
    // Theme preferences stay out of the strict dsh-runtime-bootstrap JSON schema.
    const bootstrapMatch = /<script type="application\/json" id="dsh-runtime-bootstrap">([^<]+)<\/script>/u.exec(body)
    expect(bootstrapMatch?.[1]).toBeDefined()
    expect(JSON.parse(bootstrapMatch![1]!)).not.toHaveProperty('theme')
  })

  it('joins startup warming at shutdown and declines further reads', async () => {
    const payload = makePayload()
    const assets = new ReleaseAssets(join(payload, 'dist'))
    closer = async () => { await assets.close(); rmSync(payload, { recursive: true, force: true }) }
    const closing = assets.close()
    expect(assets.close()).toBe(closing)
    await closing
    const req = { method: 'GET' } as import('node:http').IncomingMessage
    const res = new (await import('node:http')).ServerResponse(req)
    await expect(assets.serve(req, res, '/assets/app-Ab3dEf9h.js')).resolves.toBe(false)
    expect(res.headersSent).toBe(false)
  })

  it('answers content-hashed assets with private immutable caching', async () => {
    const { base, cookie, proxy } = await setup(makePayload())
    const identity = await fetch(`${base}/assets/app-Ab3dEf9h.js`, { headers: { cookie, 'accept-encoding': 'identity' } })
    expect(identity.status).toBe(200)
    expect(identity.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(identity.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
    expect(identity.headers.get('vary')).toBe('accept-encoding')
    expect(identity.headers.get('content-encoding')).toBeNull()
    expect(await identity.text()).toBe('BUNDLE_BYTES')
    expect(proxy).not.toHaveBeenCalled()
    const head = await fetch(`${base}/assets/app-Ab3dEf9h.js`, { method: 'HEAD', headers: { cookie } })
    expect(head.status).toBe(200)
    expect(head.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
    expect(await head.text()).toBe('')
  })

  it('answers nested hashed assets and non-hashed files with their own cache rules', async () => {
    const payload = makePayload()
    const assets = join(payload, 'dist', 'assets')
    mkdirSync(join(assets, 'misc'))
    writeFileSync(join(assets, 'misc', 'other-abcdef12.js'), 'private')
    const { base, cookie } = await setup(payload)
    const outside = await fetch(`${base}/assets/misc/other-abcdef12.js`, { headers: { cookie } })
    expect(outside.headers.get('cache-control')).toBeNull()
    await outside.arrayBuffer()
    const nested = await fetch(`${base}/assets/langs/php-7hPT7E-H.js`, { headers: { cookie, 'accept-encoding': 'identity' } })
    expect(nested.status).toBe(200)
    expect(nested.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
    expect(await nested.text()).toBe('LANG_BYTES')
    const plain = await fetch(`${base}/assets/plain.json`, { headers: { cookie, 'accept-encoding': 'identity' } })
    expect(plain.status).toBe(200)
    expect(plain.headers.get('cache-control')).toBeNull()
    expect(await plain.text()).toBe('{}')
    const icon = await fetch(`${base}/assets/app-512-abcd12345678abcd.png`, { headers: { cookie, 'accept-encoding': 'br' } })
    expect(icon.status).toBe(200)
    expect(icon.headers.get('content-type')).toBe('image/png')
    expect(icon.headers.get('content-encoding')).toBeNull()
    expect(await icon.text()).toBe('PNG_BYTES')
    const favicon = await fetch(`${base}/favicon.svg`, { headers: { cookie, 'accept-encoding': 'identity' } })
    expect(favicon.status).toBe(200)
    expect(favicon.headers.get('content-type')).toBe('image/svg+xml')
    expect(favicon.headers.get('cache-control')).toBeNull()
    expect(await favicon.text()).toBe('<svg>icon</svg>')
  })

  it('negotiates GET and HEAD variants from the current file generation', async () => {
    const payload = makePayload()
    const target = join(payload, 'dist', 'assets', 'app-Ab3dEf9h.js')
    const { base, cookie } = await setup(payload)
    // The first request schedules the variants and may answer with either coding.
    const first = await fetch(`${base}/assets/app-Ab3dEf9h.js`, { headers: { cookie, 'accept-encoding': 'br' } })
    expect(['br', null]).toContain(first.headers.get('content-encoding'))
    expect(await first.text()).toBe('BUNDLE_BYTES')
    await vi.waitFor(async () => {
      const probe = await fetch(`${base}/assets/app-Ab3dEf9h.js`, { headers: { cookie, 'accept-encoding': 'br' } })
      expect(probe.headers.get('content-encoding')).toBe('br')
      expect(await probe.text()).toBe('BUNDLE_BYTES')
    })
    const gzipped = await fetch(`${base}/assets/app-Ab3dEf9h.js`, { headers: { cookie, 'accept-encoding': 'gzip' } })
    expect(gzipped.headers.get('content-encoding')).toBe('gzip')
    expect(await gzipped.text()).toBe('BUNDLE_BYTES')
    const excluded = await fetch(`${base}/assets/app-Ab3dEf9h.js`, { headers: { cookie, 'accept-encoding': 'br;q=0, *;q=1' } })
    expect(excluded.headers.get('content-encoding')).toBe('gzip')
    expect(await excluded.text()).toBe('BUNDLE_BYTES')
    writeFileSync(target + '.new', 'CHANGE_BYTES')
    renameSync(target + '.new', target)
    const head = await fetch(`${base}/assets/app-Ab3dEf9h.js`, { method: 'HEAD', headers: { cookie, 'accept-encoding': 'br' } })
    expect(head.headers.get('content-encoding')).toBeNull()
    expect(Number(head.headers.get('content-length'))).toBe('CHANGE_BYTES'.length)
    const replaced = await fetch(`${base}/assets/app-Ab3dEf9h.js`, { headers: { cookie, 'accept-encoding': 'br, identity;q=0' } })
    expect(replaced.headers.get('content-encoding')).toBe('br')
    expect(await replaced.text()).toBe('CHANGE_BYTES')
  })

  it('answers pinned and Referer-selected asset URLs locally without forwarding', async () => {
    const { base, cookie, proxy, resolveForAccount } = await setup(makePayload())
    const referer = `${base}/?dshRuntime=${environment.id}`
    const pinned = await fetch(`${base}/assets/app-Ab3dEf9h.js?dshRuntime=${environment.id}`, {
      headers: { cookie, 'accept-encoding': 'identity' },
    })
    expect(pinned.status).toBe(200)
    expect(await pinned.text()).toBe('BUNDLE_BYTES')
    const referred = await fetch(`${base}/assets/app-Ab3dEf9h.js`, {
      headers: { cookie, 'accept-encoding': 'identity', referer },
    })
    expect(referred.status).toBe(200)
    expect(await referred.text()).toBe('BUNDLE_BYTES')
    expect(proxy).not.toHaveBeenCalled()
    expect(resolveForAccount).not.toHaveBeenCalled()
  })

  it('leaves plugin paths, missing files, traversal, and non-GET methods on the runtime path', async () => {
    const payload = makePayload()
    writeFileSync(join(payload, 'secret.txt'), 'NOT_AN_ASSET')
    const { base, cookie, proxy } = await setup(payload)
    const headers = { cookie, 'accept-encoding': 'identity', referer: `${base}/?dshRuntime=${environment.id}` }
    const combo = await fetch(`${base}/plugins/combo.js??x%2Fclient.js&rev=abc`, { headers })
    expect(combo.status).toBe(200)
    expect(await combo.text()).toBe('runtime-path')
    const missing = await fetch(`${base}/assets/gone-Zz9yXx8w.js?dshRuntime=${environment.id}`, { headers: { cookie } })
    expect(await missing.text()).toBe('runtime-path')
    const traversal = await fetch(`${base}/assets/..%2F..%2Fsecret.txt`, { headers: { cookie } })
    expect(await traversal.text()).not.toBe('NOT_AN_ASSET')
    const posted = await fetch(`${base}/assets/app-Ab3dEf9h.js?dshRuntime=${environment.id}`, { method: 'POST', headers: { cookie, origin: base } })
    expect(await posted.text()).toBe('runtime-path')
    expect(proxy).toHaveBeenCalledTimes(4)
  })

  it('keeps the Referer pin redirect for unrevisioned live plugin paths', async () => {
    const { base, cookie, proxy } = await setup(makePayload())
    const events = await fetch(`${base}/plugins/events`, {
      redirect: 'manual',
      headers: { cookie, referer: `${base}/?dshRuntime=${environment.id}` },
    })
    expect(events.status).toBe(302)
    expect(events.headers.get('location')).toBe(`/plugins/events?dshRuntime=${environment.id}`)
    await events.arrayBuffer()
    expect(proxy).not.toHaveBeenCalled()
  })

  it('still requires an authenticated session', async () => {
    const { base } = await setup(makePayload())
    const anonymous = await fetch(`${base}/assets/app-Ab3dEf9h.js`, { headers: { 'accept-encoding': 'identity' } })
    expect(anonymous.status).toBe(401)
    expect(await anonymous.text()).not.toBe('BUNDLE_BYTES')
  })
})
