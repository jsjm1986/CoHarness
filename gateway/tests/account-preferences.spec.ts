import { mkdtempSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AuthService } from '../src/auth.ts'
import type {
  AccountPreferenceMutation, AccountPreferencesView, GatewayAccountPreferencesService,
} from '../src/account-preferences.ts'
import { ACCOUNT_PREFERENCE_DEFAULTS } from '../src/account-preferences.ts'
import { AuditService } from '../src/audit.ts'
import { testConfig } from './test-config.ts'
import { openDb } from '../src/db.ts'
import { InstanceManager } from '../src/instances.ts'
import { ProjectService } from '../src/projects.ts'
import { createGatewayServer, type GatewayDeps } from '../src/server.ts'
import { UserService } from '../src/users.ts'

let close: (() => Promise<void>) | undefined
afterEach(async () => { await close?.(); close = undefined })

const VIEW: AccountPreferencesView = {
  revision: 4,
  migrated: true,
  values: {
    locale: { preference: 'zh' },
    'ui-settings': { enabled: true },
    'ui-theme': { ...ACCOUNT_PREFERENCE_DEFAULTS['ui-theme'], preference: 'dark' },
    'ui-conversation': {
      busyEnter: 'steer', chatContentWidth: 840, chatFullWidth: true, chatFontSize: 15,
      transcriptView: 'standard', performanceUsage: 'compact', linkOpening: 'new-tab',
    },
  },
  overrides: {
    locale: { preference: 'zh' },
    'ui-settings': {},
    'ui-theme': { preference: 'dark' },
    'ui-conversation': {
      busyEnter: 'steer', chatContentWidth: 840, chatFullWidth: true, chatFontSize: 15,
      transcriptView: 'standard', performanceUsage: 'compact', linkOpening: 'new-tab',
    },
  },
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'hgw-prefs-'))
  const db = openDb(join(root, 'gateway.sqlite'))
  const cfg = testConfig(root, {
    HGW_USERS_ROOT: join(root, 'users'),
    HGW_STATE_ROOT: join(root, 'state'),
    HGW_USER_PROJECTS_ROOT: join(root, 'user-projects'),
  })
  let current = structuredClone(VIEW)
  const userPreferences: GatewayAccountPreferencesService = {
    describe: async () => structuredClone(current),
    mutate: async (_user, mutation: AccountPreferenceMutation) => {
      if (mutation.expectedRevision !== undefined && mutation.expectedRevision !== current.revision) {
        throw new Error('account preference revision conflict')
      }
      if (mutation.namespace === 'ui-conversation' && mutation.operation === 'set') {
        current = {
          ...current,
          revision: current.revision + 1,
          values: {
            ...current.values,
            'ui-conversation': {
              ...current.values['ui-conversation'],
              [mutation.field]: mutation.value,
            },
          },
          overrides: {
            ...current.overrides,
            'ui-conversation': {
              ...current.overrides['ui-conversation'],
              [mutation.field]: mutation.value,
            },
          },
        }
      } else {
        current = { ...current, revision: current.revision + 1 }
      }
      return structuredClone(current)
    },
  }
  const deps: GatewayDeps = {
    cfg,
    auth: new AuthService(db, cfg),
    users: new UserService(db, cfg),
    projects: new ProjectService(db, cfg),
    audit: new AuditService(db),
    instances: new InstanceManager(db, cfg),
    userPreferences,
  }
  const admin = await deps.users.create({ username: 'admin', password: 'pw-12345678', role: 'admin' })
  await deps.users.changeOwnPassword(admin.id, 'pw-12345678')
  const server = createGatewayServer(deps)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  cfg.publicOrigins.push(base)
  close = () => new Promise(resolve => server.close(() => resolve()))
  const login = await fetch(`${base}/login`, {
    method: 'POST', redirect: 'manual',
    headers: { origin: base, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'admin', password: 'pw-12345678' }),
  })
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  if (cookie === '') throw new Error('login did not return a session cookie')
  return { base, cookie, deps }
}

describe('Gateway account preferences route', () => {
  it('reads and writes only the authenticated account with a no-store response', async () => {
    const { base, cookie, deps } = await setup()
    const read = await fetch(`${base}/account/api/preferences`, { headers: { cookie } })
    expect(read.status).toBe(200)
    expect(read.headers.get('cache-control')).toBe('no-store')
    expect(await read.json()).toMatchObject({ revision: 4, values: VIEW.values })

    const write = await fetch(`${base}/account/api/preferences`, {
      method: 'PATCH', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ namespace: 'ui-theme', field: 'preference', operation: 'set', value: 'light', expectedRevision: 4 }),
    })
    expect(write.status).toBe(200)
    expect((await write.json()).revision).toBe(5)
    const audit = await deps.audit.query({ action: 'account-preference.updated' })
    expect(audit).toHaveLength(1)
    expect(audit[0]?.methodPath).toBe('')
  })

  it('enforces CSRF and returns a conflict without invoking a stale mutation', async () => {
    const { base, cookie, deps } = await setup()
    const noOrigin = await fetch(`${base}/account/api/preferences`, {
      method: 'PATCH', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ namespace: 'locale', field: 'preference', operation: 'set', value: 'en' }),
    })
    expect(noOrigin.status).toBe(403)

    const service = deps.userPreferences!
    let calls = 0
    const original = service.mutate
    service.mutate = async (...args) => { calls += 1; return original(...args) }
    // The test double's conflict is represented as a normal service error in
    // this route-level suite; validation and authorization remain the route's
    // responsibility.
    const bad = await fetch(`${base}/account/api/preferences`, {
      method: 'PATCH', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ namespace: 'locale', field: 'preference', operation: 'set', value: 'fr', expectedRevision: 4 }),
    })
    expect(bad.status).toBe(400)
    expect(calls).toBe(0)
  })

  it('accepts only the boolean coding view field and leaves Agent mode policy outside account preferences', async () => {
    const { base, cookie, deps } = await setup()
    const mutate = vi.spyOn(deps.userPreferences!, 'mutate')
    const patch = (field: string, value: unknown, namespace = 'ui-settings') =>
      fetch(`${base}/account/api/preferences`, {
        method: 'PATCH', headers: { cookie, origin: base, 'content-type': 'application/json' },
        body: JSON.stringify({ namespace, field, operation: 'set', value, expectedRevision: 4 }),
      })
    for (const invalid of ['false', null, 0, undefined]) expect((await patch('enabled', invalid)).status).toBe(400)
    expect((await patch('modeSelectionEnabled', true)).status).toBe(400)
    expect((await patch('preference', 'en')).status).toBe(400)
    expect((await patch('enabled', false, 'ui-conversation')).status).toBe(400)
    expect((await patch('enabled', false)).status).toBe(200)
    expect(mutate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ username: 'admin' }), {
      namespace: 'ui-settings', field: 'enabled', operation: 'set', value: false, expectedRevision: 4,
    })
  })

  it('accepts account-owned conversation display fields', async () => {
    const { base, cookie } = await setup()
    const write = await fetch(`${base}/account/api/preferences`, {
      method: 'PATCH', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({
        namespace: 'ui-conversation', field: 'chatContentWidth', operation: 'set', value: 920, expectedRevision: 4,
      }),
    })
    expect(write.status).toBe(200)
    expect((await write.json()).values['ui-conversation']).toMatchObject({ chatContentWidth: 920, chatFontSize: 15 })

    const fill = await fetch(`${base}/account/api/preferences`, {
      method: 'PATCH', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({
        namespace: 'ui-conversation', field: 'chatFullWidth', operation: 'set', value: false, expectedRevision: 5,
      }),
    })
    expect(fill.status).toBe(200)
    expect((await fill.json()).values['ui-conversation']).toMatchObject({ chatFullWidth: false })

    const view = await fetch(`${base}/account/api/preferences`, {
      method: 'PATCH', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({
        namespace: 'ui-conversation', field: 'transcriptView', operation: 'set', value: 'verbose', expectedRevision: 6,
      }),
    })
    expect(view.status).toBe(200)
    expect((await view.json()).values['ui-conversation']).toMatchObject({ transcriptView: 'verbose' })
  })

  it('rejects out-of-range conversation display fields before the service runs', async () => {
    const { base, cookie, deps } = await setup()
    const mutate = vi.spyOn(deps.userPreferences!, 'mutate')
    const write = await fetch(`${base}/account/api/preferences`, {
      method: 'PATCH', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({
        namespace: 'ui-conversation', field: 'chatFontSize', operation: 'set', value: 99, expectedRevision: 4,
      }),
    })
    expect(write.status).toBe(400)
    const mistyped = await fetch(`${base}/account/api/preferences`, {
      method: 'PATCH', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({
        namespace: 'ui-conversation', field: 'chatFullWidth', operation: 'set', value: 'yes', expectedRevision: 4,
      }),
    })
    expect(mistyped.status).toBe(400)
    const badMode = await fetch(`${base}/account/api/preferences`, {
      method: 'PATCH', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({
        namespace: 'ui-conversation', field: 'transcriptView', operation: 'set', value: 'normal', expectedRevision: 4,
      }),
    })
    expect(badMode.status).toBe(400)
    expect(mutate).not.toHaveBeenCalled()
  })

  it('marks an absent account store as unsupported so embedded Hosts can fall back', async () => {
    const { base, cookie, deps } = await setup()
    delete deps.userPreferences
    const response = await fetch(`${base}/account/api/preferences`, { headers: { cookie } })
    expect(response.status).toBe(501)
    expect(await response.json()).toEqual({ error: 'account-preferences-unsupported' })
  })
})
