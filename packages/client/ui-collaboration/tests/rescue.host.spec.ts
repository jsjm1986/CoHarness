import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { IncomingMessage, ServerResponse, type IncomingHttpHeaders } from 'node:http'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, FiberState } from '@deepseek-ai/cordis'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import type { IndexInjection, WebRequestGuard, WebRoute, WebServer } from '@deepseek-ai/dsh-host-webserver'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import * as collaboration from '../src/index.ts'
import { mountRescueAdmin } from '../src/rescue-admin.ts'
import { mountRescueLogin } from '../src/rescue-login.ts'
import { signInPage } from '../src/rescue-page.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, lstat: vi.fn(fs.lstat) }
})

const ownerUid = 1001

// Only the next metadata read sees POSIX permissions. Keep native paths, file contents and route handlers.
async function withPosixFile(path: string, uid: number, mode: number, check: () => Promise<void>) {
  const stat = await lstat(path)
  stat.uid = uid
  stat.mode = (stat.mode & ~0o777) | mode
  const native = process
  try {
    vi.stubGlobal('process', new Proxy(native, {
      get(target, key, receiver): unknown {
        if (key === 'platform') return 'linux'
        if (key === 'getuid') return () => ownerUid
        return Reflect.get(target, key, receiver)
      },
    }))
    vi.mocked(lstat).mockClear().mockResolvedValueOnce(stat)
    await check()
    expect(lstat).toHaveBeenCalledExactlyOnceWith(path)
  } finally {
    vi.mocked(lstat).mockReset()
    vi.unstubAllGlobals()
  }
  expect(process).toBe(native)
}

const host = 'rescue.example.test:8443'
const anyString: unknown = expect.any(String)
const origin = 'https://' + host
const site = 'https://admin.example.test'
const credentials = '/rescue/credentials'
const form = { origin, 'content-type': 'application/x-www-form-urlencoded' }
const admin = { origin: site, 'content-type': 'text/plain' }
const html = { accept: 'text/html' }

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

function exchange(url: string | undefined, method: string, headers: IncomingHttpHeaders) {
  const req = new IncomingMessage(new Socket())
  req.url = url
  req.method = method
  req.headers = { host, ...headers }
  const res = Object.assign(new ServerResponse(req), { body: '' })
  res.setHeader('connection', 'close')
  const end = res.end.bind(res)
  vi.spyOn(res, 'end').mockImplementation((chunk?: unknown) => {
    if (typeof chunk === 'string') res.body = chunk
    return end(res.body)
  })
  return { req, res }
}

async function setup({ deferConnection = false } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'rescue-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 3 }))
  vi.stubEnv('DSH_HOME', home)
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const routes = new Map<string, WebRoute['handler']>()
  const guards = new Set<WebRequestGuard>()
  ctx.provide('webServer', {
    register(route) {
      expect(route.kind).toBe('exact')
      expect(routes.has(route.path)).toBe(false)
      routes.set(route.path, route.handler)
      return () => { routes.delete(route.path) }
    },
    registerRequestGuard(guard) {
      guards.add(guard)
      return () => { guards.delete(guard) }
    },
  } satisfies Pick<WebServer, 'register' | 'registerRequestGuard'>)
  const requestRejection = vi.fn<HostConnectionHandle['requestRejection']>(() => 401)
  const authorizeIndex = vi.fn<HostConnectionHandle['authorizeIndex']>(() => true)
  const provideConnection = () => ctx.provide('connection', {
    requestRejection,
    authorizeIndex,
    isTrustedRequest: ({ headers }) => (headers instanceof Headers ? headers.get('host') : headers.host) === host,
    authenticatedUrl: base => base + '/?token=synthetic',
  } satisfies Pick<HostConnectionHandle, 'requestRejection' | 'authorizeIndex' | 'isTrustedRequest' | 'authenticatedUrl'>)
  if (!deferConnection) provideConnection()

  function navigate(url: string, headers: IncomingHttpHeaders = {}, method = 'GET') {
    const { req, res } = exchange(url, method, { ...html, ...headers })
    req.complete = true
    req.push(null)
    expect(guards.size).toBe(1)
    const proceed = [...guards].every(guard => guard(req, res))
    expect(res.writableEnded).toBe(!proceed)
    return { proceed, res }
  }

  async function send(url: string, method: string, headers: IncomingHttpHeaders = {}, body = '') {
    const { req, res } = exchange(url, method, { 'content-length': String(Buffer.byteLength(body)), ...headers })
    if (body) req.push(Buffer.from(body))
    req.complete = true
    req.push(null)
    const handler = routes.get(new URL(url, origin).pathname)
    if (!handler) throw new Error('Missing route: ' + url)
    await handler(req, res)
    expect(res.writableEnded).toBe(true)
    return res
  }

  return {
    ctx, home, routes, guards, navigate, send, requestRejection, authorizeIndex, provideConnection,
    keyFile: join(home, 'rescue.key'), trustFile: join(home, 'rescue-admin.pub'),
    login: (key: string) => send('/login', 'POST', form, 'key=' + key),
    discover: () => send(credentials, 'GET', { origin: site }),
    submit: (approval: string) => send(credentials, 'POST', admin, approval),
  }
}

function receiptScope(ctx: Context): unknown {
  const rows: IndexInjection[] = []
  ctx.emit('webserver/index-inject', rows)
  const scopes = rows.filter(row => row.kind === 'global' && row.name === '__DSH_RESCUE_RECEIPTS__')
  expect(scopes.length).toBeLessThanOrEqual(1)
  return scopes[0]?.kind === 'global' ? scopes[0].value : undefined
}

describe('independent maintenance entry', () => {
  it('keeps ordinary Web free of rescue credentials and routes', async () => {
    const { ctx, keyFile, routes, guards } = await setup()
    const entry = await ctx.plugin(collaboration)
    expect(entry.state).toBe(FiberState.ACTIVE)
    expect(routes.size).toBe(0)
    expect(guards.size).toBe(0)
    expect(ctx.bail('connection/browser-cookie-scope')).toBeUndefined()
    expect(receiptScope(ctx)).toBeUndefined()
    await expect(lstat(keyFile)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('fails the independent entry when its local key cannot be loaded', async () => {
    const { ctx, keyFile, routes, guards } = await setup()
    await writeFile(keyFile, 'invalid', { mode: 0o600 })
    const entry = ctx.plugin(collaboration, { independentSteward: true })
    await expect(entry.await()).rejects.toThrow('Invalid rescue.key')
    expect(entry.state).toBe(FiberState.FAILED)
    expect(routes.size).toBe(0)
    expect(guards.size).toBe(0)
    expect(ctx.bail('connection/browser-cookie-scope')).toBeUndefined()
  })

  it('requires an absolute existing home before registering any route', async () => {
    const { ctx, home, routes } = await setup()
    for (const value of [undefined, 'relative']) {
      vi.stubEnv('DSH_HOME', value)
      await expect(mountRescueLogin(ctx)).rejects.toThrow('absolute DSH_HOME')
    }
    vi.stubEnv('DSH_HOME', join(home, 'missing'))
    await expect(mountRescueLogin(ctx)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(routes.size).toBe(0)
  })

  it.each([
    ['short', 'Invalid rescue.key'],
    ['a'.repeat(46), 'owner-private rescue.key'],
  ])('refuses to overwrite an unsuitable existing file (%s)', async (content, message) => {
    const { ctx, keyFile, routes } = await setup()
    await writeFile(keyFile, content, { mode: 0o600 })
    await expect(mountRescueLogin(ctx)).rejects.toThrow(message)
    expect(await readFile(keyFile, 'utf8')).toBe(content)
    expect(routes.size).toBe(0)
  })

  it.each([
    ['another owner', ownerUid + 1, 0o600],
    ['group read', ownerUid, 0o640],
    ['other read', ownerUid, 0o604],
  ] as const)('rejects a POSIX login key with %s before mounting any route', async (_reason, uid, mode) => {
    const { ctx, keyFile, routes, guards } = await setup()
    const content = 'x'.repeat(43)
    await writeFile(keyFile, content, { mode: 0o600 })
    await withPosixFile(keyFile, uid, mode, async () => {
      await expect(mountRescueLogin(ctx)).rejects.toThrow('owner-private rescue.key')
    })
    expect(routes.size).toBe(0)
    expect(guards.size).toBe(0)
    expect(ctx.bail('connection/browser-cookie-scope')).toBeUndefined()
    expect(await readFile(keyFile, 'utf8')).toBe(content)
    await withPosixFile(keyFile, ownerUid, 0o600, () => mountRescueLogin(ctx))
    expect(routes.has('/login')).toBe(true)
  })

  it('creates a private key, reuses it on reload and removes routes, guard and cookie scope on disposal', async () => {
    const { ctx, keyFile, routes, guards, provideConnection } = await setup({ deferConnection: true })
    const mount = () => ctx.plugin(collaboration, { independentSteward: true }).await()
    const first = await mount()
    expect(first.state).toBe(FiberState.PENDING)
    expect(routes.size).toBe(0)
    provideConnection()
    await first.await()
    expect(first.state).toBe(FiberState.ACTIVE)
    expect([...routes.keys()].sort()).toEqual(['/login', '/rescue/status'])
    expect(guards.size).toBe(1)
    const key = await readFile(keyFile, 'utf8')
    expect(key).toMatch(/^[\w-]{43}\n$/u)
    if (process.platform !== 'win32') expect((await lstat(keyFile)).mode & 0o777).toBe(0o600)
    const before = ctx.bail('connection/browser-cookie-scope')
    expect(before).toMatch(/^[a-f0-9]{64}$/u)
    const receipts = receiptScope(ctx)
    expect(receipts).toMatch(/^[a-f0-9]{64}$/u)
    expect(receipts).not.toBe(before)
    await first.dispose()
    expect(receiptScope(ctx)).toBeUndefined()
    expect(routes.size).toBe(0)
    expect(guards.size).toBe(0)
    expect(ctx.bail('connection/browser-cookie-scope')).toBeUndefined()
    await mount()
    expect([...routes.keys()].sort()).toEqual(['/login', '/rescue/status'])
    expect(guards.size).toBe(1)
    expect(await readFile(keyFile, 'utf8')).toBe(key)
    expect(ctx.bail('connection/browser-cookie-scope')).toBe(before)
    expect(receiptScope(ctx)).toBe(receipts)
  })

  it('publishes a constant status only for GET on a trusted host', async () => {
    const { ctx, send } = await setup()
    await mountRescueLogin(ctx)
    const res = await send('/rescue/status', 'GET', { origin: 'https://directory.example.test' })
    expect(res.statusCode).toBe(200)
    expect(res.getHeaders()).toMatchObject({
      'access-control-allow-origin': '*', 'content-type': 'text/plain', 'cache-control': 'no-store',
    })
    expect(res.body).toBe('coharness-rescue')
    for (const denied of [await send('/rescue/status', 'POST'), await send('/rescue/status', 'GET', { host: 'other.example.test' })]) {
      expect(denied.statusCode).toBe(403)
      expect(denied.body).toBe('')
      expect(denied.hasHeader('access-control-allow-origin')).toBe(false)
    }
  })

  it('leaves bootstrap, API, non-HTML and admitted requests to the normal handlers', async () => {
    const { ctx, navigate, requestRejection } = await setup()
    await mountRescueLogin(ctx)
    for (const url of ['/api', '/?token=launch', '/?dshBootstrap=1']) expect(navigate(url).proceed).toBe(true)
    expect(navigate('/', { accept: 'application/json' }).proceed).toBe(true)
    expect(navigate('/', html, 'POST').proceed).toBe(true)
    expect(requestRejection).not.toHaveBeenCalled()
    requestRejection.mockReturnValue(undefined)
    expect(navigate('/').proceed).toBe(true)
  })

  it('allows the directory to navigate to a trusted login form without granting API access', async () => {
    const { ctx, navigate, requestRejection, authorizeIndex } = await setup()
    await mountRescueLogin(ctx)
    requestRejection.mockReturnValue(403)
    const crossSite = { 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'cross-site' }
    expect(navigate('/', { ...crossSite, 'sec-fetch-mode': 'cors' }).proceed).toBe(true)
    expect(navigate('/', { ...crossSite, host: 'other.example.test' }).proceed).toBe(true)
    const { proceed, res } = navigate('/', crossSite)
    expect(proceed).toBe(false)
    expect(res.body).toContain('Sign in to maintenance')
    expect(res.body).toContain('<address>' + host + '</address>')
    expect(res.body).toContain('action="/login?lang=en"')
    expect(res.body).not.toContain('role="alert"')
    expect(res.getHeaders()).toMatchObject({
      'content-language': 'en', 'cache-control': 'no-store', 'x-frame-options': 'DENY',
    })
    expect(res.getHeader('content-security-policy')).toContain("form-action 'self'")
    expect(authorizeIndex).not.toHaveBeenCalled()
  })

  it('uses the selected language before browser preference and requires a host even without a request URL', async () => {
    const { ctx, navigate } = await setup()
    await mountRescueLogin(ctx)
    const browser = { 'accept-language': 'zh-CN,en;q=0.8' }
    expect(navigate('/?lang=fr', browser).res.body).toContain('进入运维中心')
    expect(navigate('/?lang=en', browser).res.body).toContain('Sign in to maintenance')
    const zh = navigate('/?lang=zh').res
    expect(zh.getHeader('content-language')).toBe('zh')
    expect(zh.body).toContain('href="/?lang=en"')
    const { req, res } = exchange(undefined, 'GET', { host: undefined })
    expect(() => { signInPage(req, res) }).toThrow('Missing rescue host')
    expect(res.headersSent).toBe(false)
  })

  it('accepts a form only via same-origin HTTPS POST to a trusted host', async () => {
    const { ctx, keyFile, send, authorizeIndex } = await setup()
    await mountRescueLogin(ctx)
    const body = 'key=' + (await readFile(keyFile, 'utf8')).trim()
    const denied = [
      await send('/login', 'GET', form),
      await send('/login', 'POST', { ...form, host: undefined }, body),
      await send('/login', 'POST', { ...form, host: 'other.example.test' }, body),
      await send('/login', 'POST', { ...form, origin: 'http://' + host }, body),
    ]
    for (const res of denied) {
      expect(res.statusCode).toBe(403)
      expect(res.body).toBe('')
    }
    expect(authorizeIndex).not.toHaveBeenCalled()
  })

  it('shows a localized error for invalid forms without echoing any submitted value', async () => {
    const { ctx, keyFile, send, authorizeIndex } = await setup()
    await mountRescueLogin(ctx)
    const key = (await readFile(keyFile, 'utf8')).trim()
    const path = '/login?lang=zh'
    const wrong = (key.startsWith('x') ? 'y' : 'x') + key.slice(1)
    const invalid = ['', ('key=' + key).padEnd(513, '&'), 'other=' + key, 'key=' + key + '&key=' + key, 'key=' + wrong]
    const responses = await Promise.all(invalid.map(body => send(path, 'POST', form, body)))
    responses.push(await send(path, 'POST', { ...form, 'content-type': 'text/plain' }, 'key=' + key))
    for (const res of responses) {
      expect(res.statusCode).toBe(401)
      expect(res.body).toContain('aria-invalid="true"')
      expect(res.body).toContain('role="alert">密钥不正确')
      expect(res.body).not.toContain(key)
      expect(res.body).not.toContain(wrong)
    }
    expect(authorizeIndex).not.toHaveBeenCalled()
  })

  it('delegates correct form submissions to Connection and respects its denial or redirect ownership', async () => {
    const { ctx, keyFile, login, send, authorizeIndex } = await setup()
    const key = 'x'.repeat(43)
    await writeFile(keyFile, key + '\r\n', { mode: 0o600 })
    await mountRescueLogin(ctx)
    const admitted = await send('/login', 'POST', form, ('key=' + key).padEnd(512, '&'))
    const headers: unknown = expect.objectContaining({ host, origin })
    expect(authorizeIndex).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      method: 'GET', url: origin + '/?token=synthetic', headers,
    }), admitted)
    expect(admitted.statusCode).toBe(303)
    expect(admitted.getHeaders()).toMatchObject({ location: './', 'cache-control': 'no-store' })
    authorizeIndex.mockImplementationOnce((_request, response) => {
      response.writeHead(401)
      response.end('denied')
      return false
    })
    const denied = await login(key)
    expect(denied.statusCode).toBe(401)
    expect(denied.hasHeader('location')).toBe(false)
    expect(denied.body).toBe('denied')
  })
})

async function installApprover(trustFile: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  await writeFile(trustFile, publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o600 })
  vi.spyOn(Date, 'now').mockReturnValue(Date.now())
  return privateKey
}

function signed(key: KeyObject, payload: string) {
  const body = Buffer.from(payload).toString('base64url')
  return body + '.' + sign(null, Buffer.from(body), key).toString('base64url')
}

function claims(response: { body: string }, action: 'view' | 'rotate') {
  const data: unknown = JSON.parse(response.body)
  expect(data).toEqual({ configured: true, challenge: anyString })
  if (!data || typeof data !== 'object' || !('challenge' in data) || typeof data.challenge !== 'string') {
    throw new Error('Missing local challenge')
  }
  return {
    audience: 'coharness-rescue-v1', challenge: data.challenge, origin, action, userId: 7, expiresAt: Date.now() + 30_000,
  }
}

describe('local approval of maintenance actions', () => {
  it('restricts CORS to the configured site on a trusted host and accepts only bounded text submissions', async () => {
    const { ctx, send, submit } = await setup()
    await mountRescueLogin(ctx, site)
    for (const headers of [{ origin }, { ...admin, host: undefined }, { ...admin, host: 'other.example.test' }]) {
      const res = await send(credentials, 'GET', headers)
      expect(res.statusCode).toBe(403)
      expect(res.hasHeader('access-control-allow-origin')).toBe(false)
      expect(res.body).toBe('')
    }
    expect((await submit('x'.repeat(2048))).statusCode).toBe(403)
    const invalid = [
      await send(credentials, 'DELETE', admin), await submit(''), await submit('x'.repeat(2049)),
      await send(credentials, 'POST', { ...admin, 'content-type': 'application/json' }, '{}'),
    ]
    for (const res of invalid) {
      expect(res.statusCode).toBe(400)
      expect(res.getHeaders()).toMatchObject({
        vary: 'Origin', 'cache-control': 'no-store', 'access-control-allow-origin': site, 'x-content-type-options': 'nosniff',
      })
      expect(res.body).toBe('')
    }
  })

  it('withholds approval when a POSIX trust file becomes writable by the group or others', async () => {
    const { ctx, home, trustFile, discover, submit } = await setup()
    const access = vi.fn(async () => 'synthetic')
    mountRescueAdmin(ctx, home, site, access)
    const signer = await installApprover(trustFile)
    const grant = signed(signer, JSON.stringify(claims(await discover(), 'view')))
    for (const mode of [0o664, 0o646]) {
      await withPosixFile(trustFile, ownerUid, mode, async () => {
        const res = await discover()
        expect(res.statusCode).toBe(200)
        expect(JSON.parse(res.body)).toEqual({ configured: true })
      })
      await withPosixFile(trustFile, ownerUid, mode, async () => {
        expect((await submit(grant)).statusCode).toBe(403)
      })
      expect(access).not.toHaveBeenCalled()
    }
    await withPosixFile(trustFile, ownerUid, 0o644, async () => {
      expect((await submit(grant)).statusCode).toBe(200)
    })
    expect(access).toHaveBeenCalledExactlyOnceWith(false)
    expect(JSON.parse((await discover()).body)).toEqual({ configured: true, challenge: anyString })
  })

  it('keeps local login available while an absent or unsuitable trust file disables approvals', async () => {
    const { ctx, keyFile, trustFile, discover, submit, login } = await setup()
    await mountRescueLogin(ctx, site)
    const other = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey
    for (const content of [undefined, 'x'.repeat(4097), 'not a PEM', other.export({ type: 'spki', format: 'pem' })]) {
      if (content !== undefined) await writeFile(trustFile, content, { mode: 0o600 })
      const res = await discover()
      expect(res.statusCode).toBe(200)
      expect(JSON.parse(res.body)).toEqual({ configured: true })
      expect((await submit('unapproved')).statusCode).toBe(403)
    }
    expect((await login((await readFile(keyFile, 'utf8')).trim())).statusCode).toBe(303)
  })

  it('refuses malformed, untrusted, expired and misdirected approvals without consuming the current challenge', async () => {
    const { ctx, home, trustFile, discover, submit } = await setup()
    const access = vi.fn(async () => 'unused')
    mountRescueAdmin(ctx, home, site, access)
    const key = await installApprover(trustFile)
    const grant = claims(await discover(), 'view')
    const invalid = [
      'incomplete', signed(key, 'not JSON'), signed(generateKeyPairSync('ed25519').privateKey, JSON.stringify(grant)),
      ...[
        { audience: 'other' }, { origin: site }, { challenge: 'stale' }, { expiresAt: Date.now() },
        { userId: 1.5 }, { action: 'unknown' },
      ].map(fields => signed(key, JSON.stringify({ ...grant, ...fields }))),
    ]
    for (const token of invalid) {
      const res = await submit(token)
      expect(res.statusCode).toBe(403)
      expect(res.body).toBe('')
    }
    expect(access).not.toHaveBeenCalled()
    expect(claims(await discover(), 'view')).toEqual(grant)
  })

  it('consumes each approval once and invalidates outstanding logins and cookie scope only on rotation', async () => {
    const { ctx, keyFile, trustFile, routes, discover, submit, login, authorizeIndex, navigate } = await setup()
    const audit = vi.spyOn(console, 'info').mockImplementation(() => {})
    const signer = await installApprover(trustFile)
    await mountRescueLogin(ctx, site + '/')
    const old = (await readFile(keyFile, 'utf8')).trim()
    const scope = ctx.bail('connection/browser-cookie-scope')
    const receipts = receiptScope(ctx)
    const previousDocument = { 'x-dsh-rescue-receipts': String(receipts) }
    expect(navigate('/api/session.prompt', previousDocument, 'POST').proceed).toBe(true)
    const view = signed(signer, JSON.stringify(claims(await discover(), 'view')))
    const viewed = await submit(view)
    expect(viewed.statusCode).toBe(200)
    expect(JSON.parse(viewed.body)).toEqual({ key: old })
    expect(ctx.bail('connection/browser-cookie-scope')).toBe(scope)
    expect(receiptScope(ctx)).toBe(receipts)
    expect((await submit(view)).statusCode).toBe(403)

    const rotate = signed(signer, JSON.stringify(claims(await discover(), 'rotate')))
    const body = Buffer.from('key=' + old)
    const { req, res } = exchange('/login', 'POST', { ...form, 'content-length': String(body.length) })
    const handler = routes.get('/login')
    if (!handler) throw new Error('Missing login route')
    // Hold the final bytes until the atomic replacement has committed.
    req.push(body.subarray(0, 4))
    const pending = handler(req, res)
    try {
      const rotated = await submit(rotate)
      expect(rotated.statusCode).toBe(200)
      const next = (await readFile(keyFile, 'utf8')).trim()
      expect(next).not.toBe(old)
      expect(JSON.parse(rotated.body)).toEqual({ key: next })
      expect(ctx.bail('connection/browser-cookie-scope')).not.toBe(scope)
      expect(receiptScope(ctx)).toMatch(/^[a-f0-9]{64}$/u)
      expect(receiptScope(ctx)).not.toBe(receipts)
      for (const path of ['/api/session.prompt', '/api/session.promptStatus']) {
        const denied = navigate(path, previousDocument, 'POST')
        expect(denied.proceed).toBe(false)
        expect(denied.res.statusCode).toBe(403)
        expect(navigate(path, { 'x-dsh-rescue-receipts': String(receiptScope(ctx)) }, 'POST').proceed).toBe(true)
      }
      const attempt = '7832da24-f500-4829-8c5f-086a9a200ad4'
      const header = 'x-dsh-rescue-not-dispatched'
      const post = '/api/session.prompt?interactions=answer&dshTarget=personal'
      const stale = { ...previousDocument, 'x-dsh-rescue-attempt': attempt }
      const refusal = navigate(post, stale, 'POST')
      expect(refusal.proceed).toBe(false)
      expect(refusal.res.statusCode).toBe(403)
      expect(refusal.res.getHeader('cache-control')).toBe('no-store')
      expect(refusal.res.getHeader(header)).toBe(attempt)
      for (const other of [
        navigate(post, stale, 'GET'),
        navigate(post, previousDocument, 'POST'),
        navigate('/api/session.promptStatus', stale, 'POST'),
        navigate(post, { ...stale, 'x-dsh-rescue-attempt': 'invalid' }, 'POST'),
        navigate(post, { ...stale, 'x-dsh-rescue-receipts': 'invalid' }, 'POST'),
      ]) {
        expect(other.proceed).toBe(false)
        expect(other.res.statusCode).toBe(403)
        expect(other.res.getHeader(header)).toBeUndefined()
      }
      const fresh = navigate(post, { ...stale, 'x-dsh-rescue-receipts': String(receiptScope(ctx)) }, 'POST')
      expect(fresh.proceed).toBe(true)
      expect(fresh.res.getHeader(header)).toBeUndefined()
      expect((await submit(rotate)).statusCode).toBe(403)
      expect((await login(old)).statusCode).toBe(401)
      expect((await login(next)).statusCode).toBe(303)
    } finally {
      req.push(body.subarray(4))
      req.complete = true
      req.push(null)
      await pending
    }
    expect(res.statusCode).toBe(401)
    expect(authorizeIndex).toHaveBeenCalledOnce()
    expect(audit.mock.calls.map(([line]): unknown => JSON.parse(String(line)))).toEqual([
      { time: anyString, action: 'rescue.view', userId: 7, status: 200 },
      { time: anyString, action: 'rescue.rotate', userId: 7, status: 200 },
    ])
  })

  it('rejects concurrent access and consumes a failed rotation before offering another challenge', async () => {
    const { ctx, home, trustFile, discover, submit } = await setup()
    const audit = vi.spyOn(console, 'info').mockImplementation(() => {})
    const signer = await installApprover(trustFile)
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const access = vi.fn(async (_rotate: boolean) => {
      entered.resolve(undefined)
      await release.promise
      throw new Error('unavailable storage')
    })
    mountRescueAdmin(ctx, home, site, access)
    const grant = claims(await discover(), 'rotate')
    const approval = signed(signer, JSON.stringify(grant))
    const pending = submit(approval)
    try {
      await Promise.race([entered.promise, pending])
      expect(access).toHaveBeenCalledExactlyOnceWith(true)
      expect((await discover()).statusCode).toBe(409)
    } finally {
      release.resolve(undefined)
      await pending
    }
    const failed = await pending
    expect(failed.statusCode).toBe(503)
    expect(failed.body).toBe('')
    expect(JSON.parse(String(audit.mock.calls[0]?.[0]))).toEqual({
      time: anyString, action: 'rescue.rotate', userId: 7, status: 503,
    })
    expect(claims(await discover(), 'rotate').challenge).not.toBe(grant.challenge)
    expect((await submit(approval)).statusCode).toBe(403)
    expect(access).toHaveBeenCalledOnce()
  })
})
