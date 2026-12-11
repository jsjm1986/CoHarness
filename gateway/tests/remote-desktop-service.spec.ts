/** File round-trips of the administrator remote-desktop store. */
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RemoteDesktopService, RemoteDesktopServiceError } from '../src/remote-desktop-service.ts'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

async function service(state: 'detected' | 'not-detected' = 'detected', organizationId?: string): Promise<RemoteDesktopService> {
  const dir = await mkdtemp(join(tmpdir(), 'remote-desktop-'))
  dirs.push(dir)
  return new RemoteDesktopService(dir, { run: (_actorUserId, operation) => operation('admin', new AbortController().signal) },
    async () => ({ state, reason: state === 'detected' ? 'console-user' : 'no-graphical-session' }), organizationId)
}

describe('RemoteDesktopService', () => {
  it('keeps a fresh headless host empty and preserves explicitly configured VNC targets', async () => {
    const svc = await service('not-detected')
    expect(await svc.endpoints(7)).toEqual([])
    const configured = [{ nodeId: 'virtual-desktop', host: '192.0.2.20', port: 5901 }]
    await svc.saveEndpoints(configured, 7)
    expect(await svc.endpoints(7)).toEqual(configured)
  })
  it('seeds this host\'s screen-sharing endpoint on a fresh directory', async () => {
    const svc = await service()
    const rows = await svc.endpoints(7)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ host: '127.0.0.1', port: 5900 })
    const text = await readFile(join(svc.dir, 'endpoints.json'), 'utf8')
    expect(JSON.parse(text)).toEqual({ endpoints: rows })
  })

  it('round-trips endpoints and rejects duplicates', async () => {
    const svc = await service()
    const rows = await svc.saveEndpoints([{ nodeId: 'mac-mini', host: '127.0.0.1', port: 5900 }], 7)
    expect(rows).toHaveLength(1)
    expect(await svc.endpoints(7)).toEqual(rows)
    const text = await readFile(join(svc.dir, 'endpoints.json'), 'utf8')
    expect(JSON.parse(text)).toEqual({ endpoints: rows })
    await expect(svc.saveEndpoints([rows[0], rows[0]], 7)).rejects.toBeInstanceOf(RemoteDesktopServiceError)
  })

  it('persists managed-credential fields and rejects invalid combinations', async () => {
    const svc = await service()
    const rows = await svc.saveEndpoints([{
      nodeId: 'mac-mini', host: '127.0.0.1', port: 5900, username: 'alice', passwordRef: 'VNC_PASSWORD_MAC_MINI',
    }], 7)
    expect(rows[0]).toMatchObject({ username: 'alice', passwordRef: 'VNC_PASSWORD_MAC_MINI' })
    const text = await readFile(join(svc.dir, 'endpoints.json'), 'utf8')
    expect(JSON.parse(text)).toEqual({ endpoints: rows })
    await expect(svc.saveEndpoints([{
      nodeId: 'mac-mini', host: '127.0.0.1', port: 5900, username: 'alice',
    }], 7)).rejects.toMatchObject({ status: 400, message: 'remote-desktop-username-without-passwordref' })
    for (const passwordRef of ['9VNC', 'VNC-PASSWORD', 'VNC PASSWORD', 'a'.repeat(129)]) {
      await expect(svc.saveEndpoints([{
        nodeId: 'mac-mini', host: '127.0.0.1', port: 5900, passwordRef,
      }], 7)).rejects.toMatchObject({ status: 400, message: 'remote-desktop-passwordref-invalid' })
    }
  })

  it('writes grants in the provider JSONL format and mutates them', async () => {
    const svc = await service()
    await svc.saveEndpoints([{ nodeId: 'mac-mini', host: '127.0.0.1', port: 5900 }], 7)
    const grant = await svc.createGrant({
      principal: 'alice', target: { nodeId: 'mac-mini' }, level: 'control', recording: true,
    }, 7)
    expect(grant.scope).toEqual({ kind: 'machine' })
    const line = (await readFile(join(svc.dir, 'grants.jsonl'), 'utf8')).trim()
    expect(JSON.parse(line)).toEqual(grant)
    expect((await svc.setLevel(grant.id, 'view', 7)).level).toBe('view')
    expect((await svc.revoke(grant.id, 7)).revokedAt).toBeTypeOf('number')
    await expect(svc.revoke(grant.id, 7)).rejects.toBeInstanceOf(RemoteDesktopServiceError)
  })

  it('rejects grants against unconfigured targets', async () => {
    const svc = await service()
    await svc.saveEndpoints([{ nodeId: 'mac-mini', host: '127.0.0.1', port: 5900 }], 7)
    await expect(svc.createGrant({
      principal: 'alice', target: { nodeId: 'other' }, level: 'view', recording: false,
    }, 7)).rejects.toMatchObject({ status: 400 })
  })

  it('resolves a managed endpoint for the current organization and granted level', async () => {
    const svc = await service('detected', 'organization-a')
    const target = { nodeId: 'mac-mini' }
    const endpoint = { host: '127.0.0.1', port: 5900, username: 'desktop', passwordRef: 'FIXTURE_DESKTOP' }
    await svc.saveEndpoints([{ ...target, ...endpoint }], 7)
    const grant = await svc.createGrant({ principal: 'alice', target, level: 'view', recording: false }, 7)
    const signal = new AbortController().signal
    const request = { target, level: 'view' as const }
    await expect(svc.managedEndpoint('organization-a', 'alice', request, signal)).resolves.toEqual(endpoint)
    await expect(svc.managedEndpoint('organization-b', 'alice', request, signal)).rejects.toMatchObject({ status: 403 })
    await expect(svc.managedEndpoint('organization-a', 'bob', request, signal)).rejects.toMatchObject({ status: 403 })
    await expect(svc.managedEndpoint('organization-a', 'alice', { ...request, level: 'control' }, signal)).rejects.toMatchObject({ status: 403 })
    await svc.revoke(grant.id, 7)
    await expect(svc.managedEndpoint('organization-a', 'alice', request, signal)).rejects.toMatchObject({ status: 403 })
    await writeFile(join(svc.dir, 'grants.jsonl'), JSON.stringify({ ...grant, scope: { kind: 'invalid' } }) + '\n')
    await expect(svc.managedEndpoint('organization-a', 'alice', request, signal))
      .rejects.toMatchObject({ status: 503, message: 'remote-desktop-grants-invalid' })
  })

  it('tails the provider audit file', async () => {
    const svc = await service()
    const attach = { kind: 'attach', principal: 'alice', at: 1, legacyDetail: 'retained' }
    const detach = { kind: 'detach', at: 2, target: { nodeId: 'computer', desktop: 'main' } }
    const rows = [attach, { at: 3 }, { kind: 'event', at: 'yesterday' }, { ...detach, target: null },
      { ...detach, target: { nodeId: 'computer', desktop: 7 } }, { ...attach, principal: false }, detach]
    await writeFile(join(svc.dir, 'audit.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    expect(await svc.audit(10, 7)).toEqual([attach, detach])
  })

  it.skipIf(process.platform === 'win32')('retains historical rows when the Gateway makes the canonical file private', async () => {
    const svc = await service('detected', 'organization-a')
    const file = join(svc.dir, 'audit.jsonl')
    const alice = { kind: 'consent', principal: 'alice', target: { nodeId: 'linux' }, level: 'view', grants: [], at: 1 }
    const bob = { ...alice, principal: 'bob', at: 2 }
    const history = JSON.stringify(alice) + '\n' + JSON.stringify(bob) + '\n{"kind":'
    await writeFile(file, history)
    await chmod(file, 0o644)
    await svc.prepareRuntimeStore()
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(await readFile(file, 'utf8')).toBe(history)

    const signal = new AbortController().signal
    const owner = { organizationId: 'organization-a', actorId: 'immutable-alice', runtime: 'current-generation' }
    const attachment = {
      kind: 'attach' as const, session: 'vnc-attachment',
      spec: { target: alice.target, level: 'view' as const, grants: [], recording: false }, principal: 'alice', at: 3,
    }
    await Promise.all([
      svc.appendRuntimeAudit(attachment, owner, 'alice'),
      svc.appendRuntimeAudit(attachment, owner, 'alice'),
    ])
    const admin = { run: <T>(_id: number, operation: (username: string, signal: AbortSignal) => Promise<T>) => operation('admin', signal) }
    const restarted = new RemoteDesktopService(svc.dir, admin, undefined, owner.organizationId)
    await restarted.prepareRuntimeStore()
    expect(await restarted.detachRuntimeAudit({ ...owner, runtime: 'replacement-generation' }, attachment.session)).toBe(false)
    expect(await restarted.detachRuntimeAudit(owner, attachment.session)).toBe(true)
    expect(await restarted.detachRuntimeAudit(owner, attachment.session)).toBe(true)
    expect((await restarted.audit(20, 7)).map(row => row.kind)).toEqual(['consent', 'consent', 'attach', 'detach'])
    const mine = await restarted.runtimeAudit({ principal: 'bob' }, { organizationId: owner.organizationId,
      publicId: 12, actorId: owner.actorId, admin: false }, signal)
    expect(mine.map(row => row.kind)).toEqual(['detach', 'attach'])
    expect(mine.every(row => !('runtimeOwner' in row))).toBe(true)
    expect(await restarted.runtimeAudit({ principal: 'bob' }, { organizationId: owner.organizationId, publicId: 7,
      actorId: 'immutable-admin', admin: true }, signal)).toEqual([bob])
    const foreign = new RemoteDesktopService(svc.dir, admin, undefined, 'organization-b')
    await expect(foreign.prepareRuntimeStore()).rejects.toMatchObject({ message: 'remote-desktop-organization-mismatch' })
    await expect(foreign.audit(20, 7)).rejects.toMatchObject({ message: 'remote-desktop-organization-mismatch' })
    await expect(foreign.endpoints(7)).rejects.toMatchObject({ message: 'remote-desktop-organization-mismatch' })
    expect(await readFile(join(svc.dir, 'organization'), 'utf8')).toBe('organization-a\n')
    expect((await restarted.audit(20, 7)).map(row => row.kind)).toEqual(['consent', 'consent', 'attach', 'detach'])
    const detachedHistory = await service('detected', 'organization-b')
    await writeFile(join(detachedHistory.dir, 'audit.jsonl'), await readFile(file))
    await expect(detachedHistory.prepareRuntimeStore()).rejects.toThrow('VNC audit history has a different organization owner')
  })

  it.skipIf(process.platform === 'win32')('serves admin-updated private configuration and preserves Session grant operations', async () => {
    const owner = { organizationId: 'organization-a', actorId: 'immutable-admin', runtime: 'node-a' }
    const svc = await service('not-detected', owner.organizationId)
    await svc.prepareRuntimeStore()
    const signal = new AbortController().signal
    expect(await svc.runtimeConfiguration(owner.organizationId, signal)).toEqual({ endpoints: '', grants: '' })
    const target = { nodeId: 'linux' }
    const endpoints = await svc.saveEndpoints([{ ...target, host: '127.0.0.1', port: 5900 }], 7)
    const grant = await svc.mutateRuntimeGrant({ kind: 'grant', input: {
      target, principal: 'alice', level: 'control', recording: true,
      scope: { kind: 'session', sessionId: 'session-123', expiresAt: Date.now() + 60_000 },
    } }, 7, owner)
    expect(grant.grantedBy).toBe('admin')
    const config = await svc.runtimeConfiguration(owner.organizationId, signal)
    expect(JSON.parse(config.endpoints)).toEqual({ endpoints })
    expect(JSON.parse(config.grants)).toEqual(grant)
    expect(await svc.mutateRuntimeGrant({ kind: 'set-level', id: grant.id, level: 'view' }, 7, owner))
      .toMatchObject({ id: grant.id, level: 'view' })
    expect(await svc.mutateRuntimeGrant({ kind: 'revoke', id: grant.id }, 7, owner))
      .toMatchObject({ id: grant.id, revokedAt: expect.any(Number) })
    expect((await svc.audit(5, 7)).map(row => row.kind)).toEqual(['grant', 'set-level', 'revoke'])
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('preserves configured endpoints after a read permission failure', async () => {
    const svc = await service(), file = join(svc.dir, 'endpoints.json')
    await svc.saveEndpoints([{ nodeId: 'configured', host: 'configured.example', port: 5901 }], 7)
    const committed = await readFile(file, 'utf8')
    await chmod(file, 0)
    try {
      await expect(svc.endpoints(7)).rejects.toMatchObject({ status: 503, message: 'remote-desktop-store-unavailable' })
    } finally { await chmod(file, 0o600) }
    expect(await readFile(file, 'utf8')).toBe(committed)
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('preserves existing grants after a read permission failure', async () => {
    const svc = await service(), file = join(svc.dir, 'grants.jsonl')
    await svc.saveEndpoints([{ nodeId: 'configured', host: 'configured.example', port: 5901 }], 7)
    await svc.createGrant({ principal: 'alice', target: { nodeId: 'configured' }, level: 'view' }, 7)
    const committed = await readFile(file, 'utf8')
    await chmod(file, 0)
    try {
      await expect(svc.createGrant({ principal: 'bob', target: { nodeId: 'configured' }, level: 'control' }, 7))
        .rejects.toMatchObject({ status: 503, message: 'remote-desktop-store-unavailable' })
    } finally { await chmod(file, 0o600) }
    expect(await readFile(file, 'utf8')).toBe(committed)
  })
})
