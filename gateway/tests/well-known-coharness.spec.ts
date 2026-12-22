import { mkdtempSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AuthService } from '../src/auth.ts'
import { AuditService } from '../src/audit.ts'
import { testConfig } from './test-config.ts'
import { openDb } from '../src/db.ts'
import { InstanceManager } from '../src/instances.ts'
import { ProjectService } from '../src/projects.ts'
import { createGatewayServer, type GatewayDeps } from '../src/server.ts'
import { UserService } from '../src/users.ts'

let close: (() => Promise<void>) | undefined
afterEach(async () => { await close?.(); close = undefined })

async function setup(env: NodeJS.ProcessEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hgw-wellknown-'))
  const db = openDb(join(root, 'gateway.sqlite'))
  const cfg = testConfig(root, env)
  const deps: GatewayDeps = {
    cfg,
    auth: new AuthService(db, cfg),
    users: new UserService(db, cfg),
    projects: new ProjectService(db, cfg),
    audit: new AuditService(db),
    instances: new InstanceManager(db, cfg),
  }
  const server = createGatewayServer(deps)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  close = () => new Promise(resolve => server.close(() => resolve()))
  return { base, cfg }
}

describe('instance identity endpoint', () => {
  it('publishes the unauthenticated product identity without a session cookie', async () => {
    const { base } = await setup({ HGW_INSTANCE_NAME: '  甲公司研发中心  ' })
    const response = await fetch(`${base}/.well-known/coharness`)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('content-type')).toContain('application/json')
    const body = await response.json()
    expect(body.product).toBe('coharness')
    expect(body.instanceName).toBe('甲公司研发中心')
    expect(body).toHaveProperty('version')
    expect(body).toHaveProperty('release')
  })

  it('reports a null instanceName when the operator did not configure one', async () => {
    const { base } = await setup()
    const body = await (await fetch(`${base}/.well-known/coharness`)).json()
    expect(body.instanceName).toBeNull()
  })

  it('rejects writes with a method-not-allowed response', async () => {
    const { base } = await setup()
    const response = await fetch(`${base}/.well-known/coharness`, { method: 'POST' })
    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('GET, HEAD')
  })
})
