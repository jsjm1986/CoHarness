/**
 * Real-composition guard: the shipped provider boots from a test-only
 * cordis.yml through the actual Loader + Include path, persists grants to its
 * JSONL store, converges on external rewrites of both file contracts, and
 * enforces the view filter over a real TCP dial — no hand-built ctx.plugin.
 */

import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createServer, type Server, type Socket } from 'node:net'
import { Duplex } from 'node:stream'
import { once } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { RemoteDesktopError } from '@deepseek-ai/dsh-remote-desktop'
import VncRemoteDesktop from '../src/index.ts'
import { VncGrantStore } from '../src/grants.ts'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'

const VERSION = Buffer.from('RFB 003.008\n', 'latin1')
const HANDSHAKE = Buffer.concat([VERSION, Buffer.from([1, 1])])
const FB_UPDATE_REQUEST = Buffer.from([3, 0, 0, 0, 0, 0, 4, 0, 3, 0])
const KEY_EVENT = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61])

class Loopback extends Duplex {
  peer!: Loopback
  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.peer.push(chunk)
    callback()
  }
  override _read(_size: number): void {}
  override _final(callback: (error?: Error | null) => void): void {
    this.peer.push(null)
    callback()
  }
  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (!this.peer.destroyed) this.peer.destroy()
    callback(error)
  }
}

function duplexPair(): [Duplex, Duplex] {
  const a = new Loopback()
  const b = new Loopback()
  a.peer = b
  b.peer = a
  return [a, b]
}

let root: string | undefined
let context: Context | undefined
const servers: Server[] = []
const sockets: Socket[] = []

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  for (const socket of sockets.splice(0)) socket.destroy()
  for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => { resolve() }))
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
  vi.restoreAllMocks()
})

/** A real TCP listener standing in for a VNC endpoint; returns its port and received-byte log. */
async function fakeVnc(handshake = false): Promise<{ port: number; received: Buffer[] }> {
  const received: Buffer[] = []
  const server = createServer((socket) => {
    sockets.push(socket)
    let stage = 0
    if (handshake) socket.write(VERSION)
    socket.on('data', (chunk: Buffer) => {
      received.push(chunk)
      if (!handshake) return
      if (stage === 0) socket.write(Buffer.from([1, 1]))
      else if (stage === 1) socket.write(Buffer.alloc(4))
      else if (stage === 2) socket.write(Buffer.alloc(24))
      stage += 1
    })
  })
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { resolve() })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('listener has no port')
  return { port: address.port, received }
}

async function loadComposition(): Promise<{ ctx: Context; grantsFile: string; endpointsFile: string; auditFile: string }> {
  const ctx = context = new Context()
  ctx.baseUrl = pathToFileURL(root!).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules = new Map<string, unknown>([['@deepseek-ai/dsh-remote-desktop-vnc', VncRemoteDesktop]])
  const unreachable = (name: string) => () => { throw new Error(`unreachable ModuleLoader.${name}`) }
  ctx.loader.internal = {
    version: 'v2',
    loadCache: new Map(),
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
    register: unreachable('register'),
    getOrCreateModuleJob: unreachable('getOrCreateModuleJob'),
    resolveSync: unreachable('resolveSync'),
    load: unreachable('load'),
  }
  await ctx.loader.create({
    name: 'cordis:include',
    config: { path: pathToFileURL(join(root!, 'cordis.yml')).href },
  })
  await ctx.loader.await()
  return { ctx, grantsFile: join(root!, 'grants.jsonl'), endpointsFile: join(root!, 'endpoints.json'), auditFile: join(root!, 'audit.jsonl') }
}

describe('remote-desktop-vnc real composition', () => {
  it('reports private-store EACCES through Loader startup without publishing the service', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-remote-desktop-composition-'))
    const denied = Object.assign(new Error('private grants cannot be read'), { code: 'EACCES' })
    vi.spyOn(VncGrantStore, 'open').mockRejectedValueOnce(denied)
    await writeFile(join(root, 'cordis.yml'), [
      '- id: remote-desktop-vnc', "  name: '@deepseek-ai/dsh-remote-desktop-vnc'", '  config:',
      `    grantsFile: ${JSON.stringify(join(root, 'grants.jsonl'))}`,
    ].join('\n'))
    const { ctx } = await loadComposition()
    const entry = [...ctx.loader.entries()].find(candidate => candidate.options.id === 'remote-desktop-vnc')
    expect(entry?.fiber).toBeDefined()
    await expect(entry!.fiber!.await()).rejects.toBe(denied)
    expect(ctx.get('remoteDesktop')).toBeUndefined()
  })

  it('does not open desktop stores when the provider is explicitly disabled', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-remote-desktop-composition-'))
    const open = vi.spyOn(VncGrantStore, 'open').mockClear()
    await writeFile(join(root, 'cordis.yml'), [
      '- id: remote-desktop-vnc', "  name: '@deepseek-ai/dsh-remote-desktop-vnc'", '  disabled: true', '  config:',
      `    grantsFile: ${JSON.stringify(join(root, 'private/grants.jsonl'))}`,
    ].join('\n'))
    const { ctx } = await loadComposition()
    expect(ctx.get('remoteDesktop')).toBeUndefined()
    expect(open).not.toHaveBeenCalled()
  })

  it('keeps initialization owned until disposal settles and never publishes a stopped provider', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-remote-desktop-composition-'))
    const entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
    const open = VncGrantStore.open.bind(VncGrantStore)
    vi.spyOn(VncGrantStore, 'open').mockImplementationOnce(async (file) => {
      entered.resolve(undefined)
      await release.promise
      return open(file)
    })
    await writeFile(join(root, 'cordis.yml'), '- id: remote-desktop-vnc\n  name: "@deepseek-ai/dsh-remote-desktop-vnc"\n')
    const loading = loadComposition()
    await entered.promise
    const ctx = context!
    expect(ctx.get('remoteDesktop')).toBeUndefined()
    let disposed = false
    const closing = ctx.fiber.dispose().then(() => { disposed = true })
    try {
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(disposed).toBe(false)
    } finally { release.resolve(undefined) }
    await Promise.all([loading, closing])
    expect(ctx.get('remoteDesktop')).toBeUndefined()
  })

  it('reloads removed endpoints when atomic replacement preserves the modification timestamp', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-remote-desktop-composition-'))
    const upstream = await fakeVnc()
    const endpointsFile = join(root, 'endpoints.json'), timestamp = new Date('2020-01-01T00:00:00Z')
    await writeFileAtomic(endpointsFile, JSON.stringify({ endpoints: [{ nodeId: 'n1', host: '127.0.0.1', port: upstream.port }] }), { mode: 0o600 })
    await utimes(endpointsFile, timestamp, timestamp)
    await writeFile(join(root, 'cordis.yml'), [
      '- id: remote-desktop-vnc', "  name: '@deepseek-ai/dsh-remote-desktop-vnc'", '  config:',
      `    endpointsFile: ${JSON.stringify(endpointsFile)}`,
      `    grantsFile: ${JSON.stringify(join(root, 'grants.jsonl'))}`,
    ].join('\n'))
    const { ctx } = await loadComposition()
    await ctx.remoteDesktop.grant({ target: { nodeId: 'n1' }, principal: 'alice', level: 'view',
      scope: { kind: 'machine' }, recording: false, grantedBy: 'root' }, { principal: 'root', admin: true })
    expect((await ctx.remoteDesktop.status({ principal: 'alice', admin: false }, { nodeId: 'n1' })).available).toBe(true)
    await writeFileAtomic(endpointsFile, JSON.stringify({ endpoints: [] }), { mode: 0o600 })
    await utimes(endpointsFile, timestamp, timestamp)
    expect((await ctx.remoteDesktop.status({ principal: 'alice', admin: false }, { nodeId: 'n1' })).available).toBe(false)
  })

  it('keeps a committed revocation when another loaded runtime publishes a prepared grant', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-remote-desktop-composition-'))
    await writeFile(join(root, 'endpoints.json'), JSON.stringify({ endpoints: [{ nodeId: 'n1', host: '127.0.0.1', port: 5900 }] }))
    await writeFile(join(root, 'cordis.yml'), [
      '- id: remote-desktop-vnc', "  name: '@deepseek-ai/dsh-remote-desktop-vnc'", '  config:',
      `    endpointsFile: ${JSON.stringify(join(root, 'endpoints.json'))}`,
      `    grantsFile: ${JSON.stringify(join(root, 'grants.jsonl'))}`,
      `    auditFile: ${JSON.stringify(join(root, 'audit.jsonl'))}`,
    ].join('\n'))
    await using first = { ctx: (await loadComposition()).ctx, async [Symbol.asyncDispose]() { await this.ctx.fiber.dispose() } }
    const admin = { principal: 'root', admin: true }
    const input = { target: { nodeId: 'n1' }, principal: 'alice', level: 'view' as const,
      scope: { kind: 'machine' as const }, recording: false, grantedBy: 'root' }
    const grant = await first.ctx.remoteDesktop.grant(input, admin)
    const timestamp = new Date('2020-01-01T00:00:00Z')
    await utimes(join(root, 'grants.jsonl'), timestamp, timestamp)
    const second = await loadComposition()
    let entered!: () => void, release!: () => void
    const observed = new Promise<void>((resolve) => { entered = resolve }), gate = new Promise<void>((resolve) => { release = resolve })
    const prepared = vi.spyOn(VncGrantStore.prototype, 'insert')
    prepared.mockImplementationOnce(async function (this: VncGrantStore, row) {
      entered(); await gate; prepared.mockRestore(); return this.insert(row)
    })
    const pending = second.ctx.remoteDesktop.grant({ ...input, principal: 'bob' }, admin).catch((error: unknown) => error)
    try {
      await Promise.race([observed, pending.then(() => { throw new Error('Prepared grant bypassed the writer barrier') })])
      await first.ctx.remoteDesktop.revoke(grant.id, admin)
      await utimes(join(root, 'grants.jsonl'), timestamp, timestamp)
      await expect(second.ctx.remoteDesktop.resolve({ principal: 'alice', target: { nodeId: 'n1' }, level: 'view' }))
        .rejects.toMatchObject({ code: 'REMOTE_DESKTOP_FORBIDDEN' })
      release()
      expect(await pending).not.toBeInstanceOf(Error)
      const rows = await first.ctx.remoteDesktop.listGrants(admin, { includeRevoked: true })
      expect(rows.map(row => row.principal).sort()).toEqual(['alice', 'bob'])
      expect(rows.find(row => row.id === grant.id)?.revokedAt).toEqual(expect.any(Number))
      await expect(second.ctx.remoteDesktop.resolve({ principal: 'alice', target: { nodeId: 'n1' }, level: 'view' }))
        .rejects.toMatchObject({ code: 'REMOTE_DESKTOP_FORBIDDEN' })
    } finally { release(); await pending; prepared.mockRestore() }
  })

  it('boots from cordis.yml, converges on external file writes, and filters a real stream', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-remote-desktop-composition-'))
    const upstream = await fakeVnc()
    const endpointsFile = join(root, 'endpoints.json')
    const grantsFile = join(root, 'grants.jsonl')
    const auditFile = join(root, 'audit.jsonl')
    await writeFile(endpointsFile, JSON.stringify({ endpoints: [{ nodeId: 'n1', host: '127.0.0.1', port: upstream.port }] }) + '\n')
    await writeFile(join(root, 'cordis.yml'), [
      '- id: remote-desktop-vnc',
      "  name: '@deepseek-ai/dsh-remote-desktop-vnc'",
      '  config:',
      `    endpointsFile: ${JSON.stringify(endpointsFile)}`,
      `    grantsFile: ${JSON.stringify(grantsFile)}`,
      `    auditFile: ${JSON.stringify(auditFile)}`,
    ].join('\n'))

    const { ctx } = await loadComposition()
    const svc = ctx.remoteDesktop
    expect(svc).toBeInstanceOf(VncRemoteDesktop)
    const admin = { principal: 'root', admin: true }

    // Grant administration commits to the JSONL store.
    const row = await svc.grant({
      target: { nodeId: 'n1' }, principal: 'alice', level: 'view',
      scope: { kind: 'machine' }, recording: false, grantedBy: 'root',
    }, admin)
    const stored = await readFile(grantsFile, 'utf8')
    expect(stored).toContain(`"id":"${row.id}"`)

    // An external writer replacing grants.jsonl converges through refresh: a
    // foreign row becomes visible without a restart.
    await writeFile(grantsFile, stored + JSON.stringify({
      id: 'external-1', target: { nodeId: 'n1' }, principal: 'carol', level: 'control',
      scope: { kind: 'machine' }, recording: false, grantedBy: 'root', createdAt: Date.now(),
    }) + '\n')
    expect((await svc.resolve({ principal: 'carol', target: { nodeId: 'n1' }, level: 'control' })).grants).toHaveLength(1)

    // An external endpoints.json rewrite converges the same way: resolve for
    // the newly published target dials its freshly configured endpoint.
    const second = await fakeVnc(true)
    await writeFile(endpointsFile, JSON.stringify({ endpoints: [
      { nodeId: 'n1', host: '127.0.0.1', port: upstream.port },
      { nodeId: 'n2', host: '127.0.0.1', port: second.port },
    ] }) + '\n')
    await svc.grant({
      target: { nodeId: 'n2' }, principal: 'alice', level: 'view',
      scope: { kind: 'machine' }, recording: false, grantedBy: 'root',
    }, admin)
    const request = { principal: 'alice', target: { nodeId: 'n2' }, level: 'view' as const }
    await svc.confirm(request)
    const session = await svc.attach(request)
    const [browserEnd, clientEnd] = duplexPair()
    const done = svc.serveStream(session.stream.token, clientEnd)
    expect((await once(browserEnd, 'data'))[0]).toEqual(VERSION)
    const send = async (value: Buffer, expected: Buffer): Promise<void> => {
      const next = once(browserEnd, 'data')
      browserEnd.write(value)
      expect((await next)[0]).toEqual(expected)
    }
    await send(VERSION, Buffer.from([1, 1]))
    await send(Buffer.from([1]), Buffer.alloc(4))
    await send(Buffer.from([1]), Buffer.alloc(24))
    browserEnd.write(Buffer.concat([KEY_EVENT, FB_UPDATE_REQUEST]))
    const expected = Buffer.concat([HANDSHAKE, FB_UPDATE_REQUEST])
    await vi.waitFor(() => { expect(Buffer.concat(second.received)).toEqual(expected) }, { timeout: 2_000 })
    browserEnd.destroy()
    await done
    const received = Buffer.concat(second.received)
    expect(received.includes(KEY_EVENT)).toBe(false)
    expect((await readFile(auditFile, 'utf8'))).toContain('"attach"')
  })

  it('fails loud on a corrupt endpoints file without losing the last good map', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-remote-desktop-composition-'))
    const upstream = await fakeVnc()
    const endpointsFile = join(root, 'endpoints.json')
    const grantsFile = join(root, 'grants.jsonl')
    await writeFile(endpointsFile, JSON.stringify({ endpoints: [{ nodeId: 'n1', host: '127.0.0.1', port: upstream.port }] }) + '\n')
    await writeFile(join(root, 'cordis.yml'), [
      '- id: remote-desktop-vnc',
      "  name: '@deepseek-ai/dsh-remote-desktop-vnc'",
      '  config:',
      `    endpointsFile: ${JSON.stringify(endpointsFile)}`,
      `    grantsFile: ${JSON.stringify(grantsFile)}`,
    ].join('\n'))

    const { ctx } = await loadComposition()
    const svc = ctx.remoteDesktop
    const admin = { principal: 'root', admin: true }
    await svc.grant({
      target: { nodeId: 'n1' }, principal: 'alice', level: 'view',
      scope: { kind: 'machine' }, recording: false, grantedBy: 'root',
    }, admin)
    expect((await svc.status({ principal: 'alice', admin: false }, { nodeId: 'n1' })).available).toBe(true)

    // Corrupt rewrite: every call retries and keeps failing loudly until the
    // file parses again — a bad write cannot silently empty the endpoint table.
    await writeFile(endpointsFile, '{"endpoints": ')
    await expect(svc.status({ principal: 'alice', admin: false }, { nodeId: 'n1' })).rejects.toThrow(RemoteDesktopError)
    await expect(svc.status({ principal: 'alice', admin: false }, { nodeId: 'n1' })).rejects.toThrow(RemoteDesktopError)

    // The next good write recovers the endpoint without a restart.
    await writeFile(endpointsFile, JSON.stringify({ endpoints: [{ nodeId: 'n1', host: '127.0.0.1', port: upstream.port }] }) + '\n')
    expect((await svc.status({ principal: 'alice', admin: false }, { nodeId: 'n1' })).available).toBe(true)
  })
})
