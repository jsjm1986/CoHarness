/** Systemd desktop provider operations using authenticated Gateway storage. */
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex, duplexPair } from 'node:stream'
import { once } from 'node:events'
import { Context, type Fiber } from '@deepseek-ai/cordis'
import { RemoteDesktopSessionId } from '@deepseek-ai/dsh-remote-desktop'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { VncRemoteDesktop } from '../src/index.ts'
import { GatewayVncStore } from '../src/gateway-store.ts'

class Socket extends Duplex {
  override _read(): void {}
  override _write(_data: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void { callback() }
}

describe('VNC through Gateway credentials', () => {
  const target = { nodeId: 'desktop-node' }
  const ticket = 'a'.repeat(43)
  const request = { principal: 'alice', target, level: 'control' as const }
  const approval = { assertion: 'interactive actor' }

  it('uses the authenticated loopback transport without reading Runtime credentials', async () => {
    const [upstream, gateway] = duplexPair()
    const [stream, browser] = duplexPair()
    onTestFinished(() => { upstream.destroy(); gateway.destroy(); stream.destroy(); browser.destroy() })
    const reserve = vi.fn<ConstructorParameters<typeof GatewayVncStore>[0]['request']>()
      .mockResolvedValue(Response.json({ port: 40101, ticket }))
    const ctx = new Context()
    ctx.provide('gatewayRuntime', { interactive: () => approval, request: reserve })
    const dial = vi.fn<(endpoint: { host: string; port: number }) => Promise<Duplex>>().mockResolvedValue(upstream)
    class Provider extends VncRemoteDesktop {
      protected override dial(endpoint: { host: string; port: number }) { return dial(endpoint) }
    }
    const fiber = ctx.plugin(Provider, {
      gatewayAuthentication: true,
      endpoints: [{ ...target, host: 'vnc.example', port: 5900, passwordRef: 'FIXTURE_DESKTOP' }],
    })
    onTestFinished(() => fiber.dispose())
    await fiber
    await ctx.remoteDesktop.grant({ ...request, scope: { kind: 'machine' }, recording: false, grantedBy: 'admin' },
      { principal: 'admin', admin: true })
    await ctx.remoteDesktop.confirm(request)
    const attachment = await ctx.remoteDesktop.attach(request)
    expect(attachment.stream.token).not.toBe(ticket)
    expect(reserve).toHaveBeenCalledWith('/internal/runtime/remote-desktop/transport', expect.objectContaining({ principal: approval }))
    const transportTicket = once(gateway, 'data')
    const rendering = ctx.remoteDesktop.serveStream(attachment.stream.token, stream)
    onTestFinished(async () => { stream.destroy(); await rendering })
    expect((await transportTicket)[0]).toEqual(Buffer.from(ticket))
    expect(dial).toHaveBeenCalledWith({ host: '127.0.0.1', port: 40101 })
    const received = once(browser, 'data')
    const banner = Buffer.from('RFB 003.008\n')
    gateway.write(banner)
    expect((await received)[0]).toEqual(banner)
    stream.destroy()
    await rendering
  })

  it.each([undefined, { port: '1024', ticket }, { port: 1.5, ticket }, { port: 0, ticket }, { port: 65536, ticket },
    { port: 40101 }, { port: 40101, ticket: 'undersized' }])('refuses an invalid transport reply %j', async (value) => {
    const store = new GatewayVncStore({ interactive: () => approval, request: async () => Response.json(value ?? null) }, 10_000)
    await expect(store.reserveTransport(target, 'view', undefined, new AbortController().signal))
      .rejects.toMatchObject({ code: 'REMOTE_DESKTOP_TRANSPORT' })
  })

  it('reports a missing node credential at attachment admission', async () => {
    const store = new GatewayVncStore({ interactive: () => approval,
      request: async () => Response.json({ error: 'remote-desktop-endpoint-credential-unconfigured' }, { status: 503 }) }, 10_000)
    await expect(store.reserveTransport(target, 'view', undefined, new AbortController().signal)).rejects.toMatchObject({
      code: 'REMOTE_DESKTOP_TRANSPORT', message: 'The Gateway credential for this desktop is unconfigured.',
    })
  })
})

describe('VNC storage under Systemd', () => {
  it.each([null, 'unavailable', [], {}, { endpoints: '{}' }])(
    'rejects invalid desktop configuration %j before accepting it',
    async (value) => {
      const gateway = { interactive: () => undefined, request: async () => Response.json(value) }
      const store = new GatewayVncStore(gateway, 10_000)
      await expect(store.configuration(new AbortController().signal)).rejects.toMatchObject({ code: 'REMOTE_DESKTOP_TRANSPORT' })
    },
  )

  it('preserves the selected desktop, caller and cancellation when reading audit history', async () => {
    const signal = new AbortController()
    const principal = { assertion: 'fixture administrator' }
    const event = {
      kind: 'consent', principal: 'alice', target: { nodeId: 'node', desktop: 'office' }, level: 'view', grants: [], at: 1,
    }
    const request = vi.fn<ConstructorParameters<typeof GatewayVncStore>[0]['request']>()
      .mockResolvedValueOnce(Response.json([event]))
      .mockResolvedValueOnce(Response.json({ events: [] }))
    const store = new GatewayVncStore({ interactive: () => principal, request }, 10_000)
    await expect(store.audit({ target: event.target, principal: 'alice' }, signal.signal)).resolves.toEqual([event])
    const [path, options] = request.mock.calls[0]!
    const url = new URL(path, 'http://localhost')
    expect(Object.fromEntries(url.searchParams)).toEqual({ nodeId: 'node', desktop: 'office', principal: 'alice' })
    expect(options.principal).toBe(principal)
    signal.abort()
    expect(options.signal?.aborted).toBe(true)
    await expect(store.audit({ target: { nodeId: 'node' } })).rejects.toMatchObject({ code: 'REMOTE_DESKTOP_TRANSPORT' })
  })

  it('requires interactive authority for a query and records only the provider-owned lifecycle events', async () => {
    const request = vi.fn<ConstructorParameters<typeof GatewayVncStore>[0]['request']>()
    const store = new GatewayVncStore({ interactive: () => undefined, request }, 10_000)
    await expect(store.audit(undefined)).rejects.toMatchObject({ code: 'REMOTE_DESKTOP_FORBIDDEN' })
    await expect(store.append({
      kind: 'level-escalate', principal: 'alice', session: RemoteDesktopSessionId('attachment'),
      at: 1, from: 'view', to: 'control',
    })()).rejects.toMatchObject({ code: 'REMOTE_DESKTOP_TRANSPORT' })
    expect(request).not.toHaveBeenCalled()
  })

  it('returns granted state and distinguishes missing grants from a transport failure', async () => {
    const principal = { assertion: 'fixture administrator' }
    const input = {
      id: 'grant', target: { nodeId: 'node' }, principal: 'alice', level: 'view',
      scope: { kind: 'machine' }, recording: false, grantedBy: 'administrator', createdAt: 1,
    }
    const request = vi.fn<ConstructorParameters<typeof GatewayVncStore>[0]['request']>()
      .mockResolvedValueOnce(Response.json(input))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
    const store = new GatewayVncStore({ interactive: () => principal, request }, 10_000)
    await expect(store.mutate({ kind: 'set-level', id: 'grant', level: 'view' })()).resolves.toEqual(input)
    await expect(store.mutate({ kind: 'revoke', id: 'grant' })()).rejects.toMatchObject({ code: 'REMOTE_DESKTOP_GRANT_NOT_FOUND' })
    await expect(store.mutate({ kind: 'revoke', id: 'grant' })()).rejects.toMatchObject({ code: 'REMOTE_DESKTOP_TRANSPORT' })
    expect(request.mock.calls.every(([, options]) => options.principal === principal)).toBe(true)
  })

  it.each([401, 403, 404])('cancels an unsuccessful configuration response with status %i', async (status) => {
    const cancel = vi.fn()
    const body = new ReadableStream({ cancel })
    const gateway = { interactive: () => undefined, request: async () => new Response(body, { status }) }
    const store = new GatewayVncStore(gateway, 10_000)
    const code = status === 404 ? 'REMOTE_DESKTOP_TRANSPORT' : 'REMOTE_DESKTOP_FORBIDDEN'
    await expect(store.configuration(new AbortController().signal)).rejects.toMatchObject({ code })
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('uses refreshed Gateway configuration and records privately, including detach after request authority ends', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-vnc-private-'))
    const ctx = new Context()
    const upstream = new Socket()
    const delivered = Promise.withResolvers<Buffer>()
    const browser = new Duplex({
      read() {},
      write(bytes: Buffer, _encoding, done) { delivered.resolve(bytes); done() },
    })
    const target = { nodeId: 'node-one' }
    const grant = {
      id: 'grant-id', target, principal: 'alice', level: 'control', scope: { kind: 'machine' },
      recording: true, grantedBy: 'admin', createdAt: 10,
    }
    const actor = { principal: 'alice', admin: false }
    let principal: { assertion: string } | undefined
    let endpoints = ''
    let grants = ''
    const calls: { path: string; body: Record<string, unknown> | undefined; assertion: string | undefined }[] = []
    ctx.provide('gatewayRuntime', {
      interactive: () => principal,
      async request(path: string, options: RequestInit & { principal?: { assertion: string } }) {
        const body = typeof options.body === 'string' ? JSON.parse(options.body) as Record<string, unknown> : undefined
        calls.push({ path, body, assertion: options.principal?.assertion })
        if (path.endsWith('/configuration')) return Response.json({ endpoints, grants })
        if (path.includes('/audit?')) return Response.json([])
        return Response.json({ recorded: true })
      },
    } as never)
    class Provider extends VncRemoteDesktop {
      protected override dial(): Promise<Duplex> { return Promise.resolve(upstream) }
    }
    let provider: Fiber | undefined
    let serving: Promise<void> | undefined
    const before = process.env.DSH_HOME
    vi.stubEnv('DSH_HOME', home)
    try {
      provider = await ctx.plugin(Provider, { gatewayStore: true })
      const service = ctx.remoteDesktop
      const request = { principal: actor.principal, target, level: 'control' as const }
      await expect(service.resolve(request)).rejects.toMatchObject({ code: 'REMOTE_DESKTOP_FORBIDDEN' })
      endpoints = JSON.stringify({ endpoints: [{ ...target, host: '127.0.0.1', port: 5900 }] })
      grants = JSON.stringify(grant) + '\n'
      principal = { assertion: 'interactive' }
      await service.confirm(request)
      const attachment = await service.attach(request)
      await service.audit(actor)
      principal = undefined
      serving = service.serveStream(attachment.stream.token, browser)
      void serving.catch(() => {})
      const frame = Buffer.from('private recording')
      upstream.push(frame)
      expect(await delivered.promise).toEqual(frame)
      browser.destroy()
      await serving

      const recording = join(home, 'remote-desktop', 'recordings', `${attachment.id}.rfb`)
      expect(await readFile(recording)).toEqual(frame)
      if (process.platform !== 'win32') expect((await stat(recording)).mode & 0o777).toBe(0o600)
      await provider.dispose()
      provider = undefined
      expect(calls.filter(call => call.body !== undefined).map(call => [call.path.split('/').at(-1), call.body, call.assertion]))
        .toEqual([
          ['audit', expect.objectContaining({ kind: 'consent', principal: 'alice' }), 'interactive'],
          ['audit', expect.objectContaining({ kind: 'attach', session: attachment.id }), 'interactive'],
          ['detach', { session: attachment.id }, undefined],
        ])
      expect(calls.filter(call => call.path.endsWith('/configuration')).every(call => call.assertion === undefined)).toBe(true)
    } finally {
      browser.destroy()
      upstream.destroy()
      try { await serving } finally {
        await provider?.dispose()
        vi.stubEnv('DSH_HOME', before)
        await rm(home, { recursive: true, force: true })
      }
    }
  })
})
