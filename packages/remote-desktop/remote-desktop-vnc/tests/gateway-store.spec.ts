/** Systemd desktop provider operations using authenticated Gateway storage. */
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { Context, type Fiber } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { VncRemoteDesktop } from '../src/index.ts'

class Socket extends Duplex {
  override _read(): void {}
  override _write(_data: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void { callback() }
}

describe('VNC storage under Systemd', () => {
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
