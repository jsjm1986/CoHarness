import type { RuntimeId } from '../src/runtime-catalog.ts'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool, QueryResultRow } from 'pg'
import { describe, expect, it, vi } from 'vitest'
import { loadConfig } from '../src/config.ts'
import {
  FcmHttpV1Sender,
  JpushRestSender,
  PostgresPushService,
  UnifiedPushEndpointSender,
  type PushDeviceRegistration,
  type PushProvider,
} from '../src/push-notifications.ts'

const authControl = vi.hoisted(() => ({ failure: undefined as Error | undefined, calls: 0 }))
vi.mock('google-auth-library', () => ({
  GoogleAuth: class {
    constructor(_options: unknown) {}

    getClient(): Promise<{ getAccessToken: () => Promise<{ token: string }> }> {
      authControl.calls += 1
      if (authControl.failure !== undefined) {
        const error = authControl.failure
        authControl.failure = undefined
        return Promise.reject(error)
      }
      return Promise.resolve({ getAccessToken: async () => ({ token: 'access-token' }) })
    }
  },
}))

const RUNTIME_ID = '00000000-0000-4000-8000-000000000001' as RuntimeId
const ORGANIZATION_ID = 'org-1'
const INTERNAL_USER_ID = 'user-internal-1'
const SESSION_ID = 'session-1'
const DEVICE_ID = 'device-1'

type Sender = {
  send(input: { token: string; runtimeId: RuntimeId; sessionId: string; eventSeq: number }): Promise<{ messageId?: string }>
}

interface RecordedQuery {
  text: string
  values: readonly unknown[] | undefined
}

interface QueryPlan {
  duplicateClaim?: boolean
  deviceProvider?: PushProvider
  unassignedRuntime?: boolean
  sourceAllowed?: boolean
}

function poolFixture(plan: QueryPlan = {}): {
  pool: Pool
  queries: RecordedQuery[]
  sender: Sender & { send: ReturnType<typeof vi.fn> }
} {
  const queries: RecordedQuery[] = []
  let claimed = false
  const query = vi.fn(async <R extends QueryResultRow>(text: string, values?: readonly unknown[]) => {
    queries.push({ text, values })
    if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return { rows: [], rowCount: 0 } as { rows: R[]; rowCount: number }
    if (text.startsWith('SELECT pg_advisory_xact_lock(')
      || text.startsWith('SELECT id::text,user_id FROM harness.push_devices')
      || text.startsWith('SELECT 1 FROM harness.push_devices')) return { rows: [], rowCount: 0 }
    if (text.includes("SELECT 1 FROM harness.organizations")) return { rows: [{}], rowCount: 1 } as unknown as { rows: R[]; rowCount: number }
    if (text.includes('SELECT u.id,u.username')) {
      return { rows: [{ id: INTERNAL_USER_ID, username: 'fixture' }], rowCount: 1 } as unknown as { rows: R[]; rowCount: number }
    }
    if (text.includes('SELECT id FROM harness.users')) {
      return { rows: [{ id: INTERNAL_USER_ID }], rowCount: 1 } as unknown as { rows: R[]; rowCount: number }
    }
    if (text.includes('INSERT INTO harness.push_devices')) {
      return { rows: [{ id: DEVICE_ID }], rowCount: 1 } as unknown as { rows: R[]; rowCount: number }
    }
    if (text.includes('DELETE FROM harness.push_devices')) {
      return { rows: [], rowCount: 1 } as { rows: R[]; rowCount: number }
    }
    if (text.includes('FROM harness.conversation_sessions')) {
      return { rows: [{ organization_id: ORGANIZATION_ID, user_id: INTERNAL_USER_ID, public_id: '42', creator_user_id: INTERNAL_USER_ID, project_id: null, root_session_id: SESSION_ID,
        runtime_id: plan.unassignedRuntime === true ? null : '00000000-0000-4000-8000-000000000001' }], rowCount: 1 } as unknown as { rows: R[]; rowCount: number }
    }
    if (text.includes('FROM harness.instances assignment')) return { rows: plan.sourceAllowed === false ? [] : [{}], rowCount: plan.sourceAllowed === false ? 0 : 1 } as unknown as { rows: R[]; rowCount: number }
    if (text.includes('FROM harness.push_devices')) {
      return { rows: [{ id: DEVICE_ID, token: 'device-token', provider: plan.deviceProvider ?? 'fcm' }], rowCount: 1 } as unknown as { rows: R[]; rowCount: number }
    }
    if (text.includes('INSERT INTO harness.push_deliveries')) {
      if (plan.duplicateClaim === true && claimed) return { rows: [], rowCount: 0 } as { rows: R[]; rowCount: number }
      claimed = true
      return { rows: [{ device_id: DEVICE_ID, attempts: 1 }], rowCount: 1 } as unknown as { rows: R[]; rowCount: number }
    }
    if (text.includes('UPDATE harness.push_deliveries')) {
      return { rows: [], rowCount: 1 } as unknown as { rows: R[]; rowCount: number }
    }
    throw new Error(`unexpected query: ${text}`)
  })
  const sender = { send: vi.fn(async (_input: { token: string; runtimeId: RuntimeId; sessionId: string; eventSeq: number }): Promise<{ messageId?: string }> => ({})) }
  return { pool: { query, connect: async () => ({ query, release: () => {} }) } as unknown as Pool, queries, sender }
}

function service(
  pool: Pool,
  sender: Sender,
): PostgresPushService {
  return new PostgresPushService(
    { pool, organizationId: ORGANIZATION_ID },
    loadConfig({}),
    fetch,
    sender,
  )
}

const registration: PushDeviceRegistration = { token: 'device-token', platform: 'android' }

it('posts UnifiedPush notifications only to an allowlisted HTTPS endpoint without redirects', async () => {
  const transport = vi.fn<typeof fetch>(async () => Response.json({ id: 'provider-message' }))
  const sender = new UnifiedPushEndpointSender(['notify.example.test'], transport)
  const delivery = { runtimeId: RUNTIME_ID, sessionId: SESSION_ID, eventSeq: 17 }
  await expect(sender.send({ ...delivery, token: 'https://notify.example.test.invalid/topic' })).rejects.toThrow('allowlist')
  expect(transport).not.toHaveBeenCalled()
  await expect(sender.send({ ...delivery, token: 'https://notify.example.test/topic' })).resolves.toEqual({ messageId: 'provider-message' })
  expect(transport).toHaveBeenCalledWith('https://notify.example.test/topic', expect.objectContaining({ redirect: 'error' }))
})

describe('PostgresPushService', () => {
  it('registers a device and only removes it for its owning user', async () => {
    const fixture = poolFixture()
    const push = service(fixture.pool, fixture.sender)

    await expect(push.registerDevice(42, registration)).resolves.toEqual({ id: DEVICE_ID })
    await expect(push.removeDevice(42, DEVICE_ID)).resolves.toBe(true)

    const insert = fixture.queries.find(query => query.text.includes('INSERT INTO harness.push_devices'))
    expect(insert?.text).toContain('ON CONFLICT (organization_id,provider,token)')
    const remove = fixture.queries.find(query => query.text.includes('DELETE FROM harness.push_devices'))
    expect(remove?.text).toContain('WHERE organization_id=$1 AND id=$2 AND user_id=$3')
    expect(remove?.values).toEqual([ORGANIZATION_ID, DEVICE_ID, INTERNAL_USER_ID])
  })

  it('sends one notification per device for a repeated completed event', async () => {
    const fixture = poolFixture({ duplicateClaim: true })
    const push = service(fixture.pool, fixture.sender)

    await push.notifyCompleted(RUNTIME_ID, SESSION_ID, 17)
    await push.notifyCompleted(RUNTIME_ID, SESSION_ID, 17)

    expect(fixture.sender.send).toHaveBeenCalledOnce()
    expect(fixture.sender.send).toHaveBeenCalledWith({ runtimeId: RUNTIME_ID,
      token: 'device-token', sessionId: SESSION_ID, eventSeq: 17,
    }, expect.any(AbortSignal), expect.any(Function))
    expect(fixture.queries.filter(query => query.text.includes('INSERT INTO harness.push_deliveries')))
      .toHaveLength(2)
  })

  it.each([
    { unassignedRuntime: true },
    { sourceAllowed: false },
  ])('does not claim a personal notification without an authorized source computer: %j', async plan => {
    const fixture = poolFixture(plan)
    await service(fixture.pool, fixture.sender).notifyCompleted(RUNTIME_ID, SESSION_ID, 17)
    expect(fixture.sender.send).not.toHaveBeenCalled()
    expect(fixture.queries.some(query => query.text.includes('INSERT INTO harness.push_deliveries'))).toBe(false)
  })

  it.each(['fcm', 'jpush'] as const)('records an unconfigured %s provider as failed without removing its registration', async (provider) => {
    const fixture = poolFixture({ deviceProvider: provider })
    const push = new PostgresPushService({ pool: fixture.pool, organizationId: ORGANIZATION_ID }, loadConfig({}))
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await push.notifyCompleted(RUNTIME_ID, SESSION_ID, 31)
      expect(fixture.queries.some(query => query.text.includes("status='sent'"))).toBe(false)
      expect(fixture.queries.some(query => query.text.includes("status='failed',last_error"))).toBe(true)
      expect(fixture.queries.some(query => query.text.includes('DELETE FROM harness.push_devices'))).toBe(false)
    } finally { report.mockRestore() }
  })

  it.each([
    { status: 'UNREGISTERED', details: [], invalid: true },
    { status: 'NOT_FOUND', details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }], invalid: true },
    { status: 'NOT_FOUND', details: [], invalid: false },
    { status: 'NOT_FOUND', details: [{ '@type': 'other', errorCode: 'UNREGISTERED' }], invalid: false },
    { status: 'PROXY', details: [], invalid: false },
  ])('removes only confirmed unregistered FCM devices on HTTP 404 ($status, $details)', async ({ status, details, invalid }) => {
    const directory = await mkdtemp(join(tmpdir(), 'hgw-fcm-'))
    const credentials = join(directory, 'service-account.json')
    await writeFile(credentials, JSON.stringify({
      project_id: 'firebase-project',
      client_email: 'sender@example.test',
      private_key: 'not-used-by-the-mock',
    }))
    const request = vi.fn(async () => new Response(status === 'PROXY' ? 'Not found' : JSON.stringify({ error: { status, details } }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    }))
    const sender = new FcmHttpV1Sender('firebase-project', credentials, request)
    const fixture = poolFixture()
    const push = new PostgresPushService(
      { pool: fixture.pool, organizationId: ORGANIZATION_ID },
      loadConfig({}),
      fetch,
      sender,
    )

    try {
      await push.notifyCompleted(RUNTIME_ID, SESSION_ID, 18)
      expect(request).toHaveBeenCalledOnce()
      expect(fixture.queries.some(query => query.text.includes('DELETE FROM harness.push_devices'))).toBe(invalid)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('deletes a JPush registration when JPush rejects its registration id', async () => {
    const request = vi.fn(async () => new Response(JSON.stringify({
      error: { code: 1003, message: 'invalid registration_id' },
    }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    }))
    const sender = new JpushRestSender('app-key', 'master-secret', request)
    const fixture = poolFixture({ deviceProvider: 'jpush' })
    const push = new PostgresPushService(
      { pool: fixture.pool, organizationId: ORGANIZATION_ID },
      loadConfig({ HGW_JPUSH_APP_KEY: 'app-key', HGW_JPUSH_MASTER_SECRET: 'master-secret' }),
      fetch,
      { jpush: sender },
    )

    await push.notifyCompleted(RUNTIME_ID, SESSION_ID, 22)

    expect(request).toHaveBeenCalledOnce()
    expect(fixture.queries.some(query => query.text.includes('DELETE FROM harness.push_devices'))).toBe(true)
  })

  it('routes a JPush device through the JPush sender', async () => {
    const sender = { send: vi.fn(async (_input: { token: string; runtimeId: RuntimeId; sessionId: string; eventSeq: number }): Promise<{ messageId?: string }> => ({})) }
    const fixture = poolFixture({ deviceProvider: 'jpush' })
    const push = new PostgresPushService(
      { pool: fixture.pool, organizationId: ORGANIZATION_ID },
      loadConfig({}),
      fetch,
      { jpush: sender },
    )

    await push.registerDevice(42, { token: 'jpush-registration', platform: 'android', provider: 'jpush' })
    await push.notifyCompleted(RUNTIME_ID, SESSION_ID, 20)

    expect(sender.send).toHaveBeenCalledWith({ runtimeId: RUNTIME_ID, token: 'device-token', sessionId: SESSION_ID, eventSeq: 20 }, expect.any(AbortSignal), expect.any(Function))
  })

  it('routes a UnifiedPush device through the UnifiedPush sender', async () => {
    const sender = { send: vi.fn(async (_input: { token: string; runtimeId: RuntimeId; sessionId: string; eventSeq: number }): Promise<{ messageId?: string }> => ({})) }
    const fixture = poolFixture({ deviceProvider: 'unifiedpush' })
    const push = new PostgresPushService(
      { pool: fixture.pool, organizationId: ORGANIZATION_ID },
      loadConfig({}),
      fetch,
      { unifiedpush: sender },
    )

    await push.registerDevice(42, { token: 'https://ntfy.example.com/upDevice', platform: 'android', provider: 'unifiedpush' })
    await push.notifyCompleted(RUNTIME_ID, SESSION_ID, 20)

    expect(sender.send).toHaveBeenCalledWith({ runtimeId: RUNTIME_ID, token: 'device-token', sessionId: SESSION_ID, eventSeq: 20 }, expect.any(AbortSignal), expect.any(Function))
  })

  it('preserves confirmed provider acceptance when the response body has no parseable msg_id', async () => {
    const request = vi.fn(async () => new Response('not-json', { status: 200 }))
    const fixture = poolFixture({ deviceProvider: 'jpush' })
    const sender = new JpushRestSender('fixture-app', 'fixture-secret', request)
    const push = new PostgresPushService({ pool: fixture.pool, organizationId: ORGANIZATION_ID }, loadConfig({}), fetch, sender)
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await push.notifyCompleted(RUNTIME_ID, SESSION_ID, 28)
      const sent = fixture.queries.filter(query => query.text.includes("status='sent'"))
      expect(sent).toHaveLength(1)
      expect(sent[0]?.text).toContain('provider_msg_id')
      expect(sent[0]?.values?.at(-1)).toBeNull()
      expect(fixture.queries.some(query => query.text.includes("status='failed',last_error"))).toBe(false)
      expect(fixture.queries.some(query => query.text.includes('DELETE FROM harness.push_devices'))).toBe(false)
      expect(report).not.toHaveBeenCalled()
    } finally { report.mockRestore() }
  })

  it('stores the JPush msg_id on the accepted delivery', async () => {
    const request = vi.fn(async () => new Response(JSON.stringify({ sendno: '0', msg_id: '1708251234' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    const fixture = poolFixture({ deviceProvider: 'jpush' })
    const sender = new JpushRestSender('fixture-app', 'fixture-secret', request)
    const push = new PostgresPushService({ pool: fixture.pool, organizationId: ORGANIZATION_ID }, loadConfig({}), fetch, sender)
    await push.notifyCompleted(RUNTIME_ID, SESSION_ID, 29)
    const sent = fixture.queries.filter(query => query.text.includes("status='sent'"))
    expect(sent).toHaveLength(1)
    expect(sent[0]?.values?.at(-1)).toBe('1708251234')
  })
})

describe('FcmHttpV1Sender', () => {
  it('retries a failed authentication-client initialization without replacing a successful account cache', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'hgw-fcm-client-retry-')), credentials = join(directory, 'service-account.json')
    const previous = { ...authControl }, request = vi.fn(async () => new Response(null, { status: 200 }))
    try {
      await writeFile(credentials, JSON.stringify({ client_email: 'sender@example.test', private_key: 'fixture-private-key' }))
      const sender = new FcmHttpV1Sender('fixture-project', credentials, request), input = { runtimeId: RUNTIME_ID, token: 'fixture-device', sessionId: SESSION_ID, eventSeq: 19 }
      authControl.failure = new Error('temporary-authentication-client-failure')
      await expect(sender.send(input)).rejects.toThrow('temporary-authentication-client-failure')
      await rm(credentials)
      await expect(sender.send(input)).resolves.toEqual({})
      expect(authControl.calls - previous.calls).toBe(2)
      expect(request).toHaveBeenCalledOnce()
    } finally { Object.assign(authControl, previous); await rm(directory, { recursive: true, force: true }) }
  })
  it('retries service-account loading after the missing file is repaired', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'hgw-fcm-retry-')), credentials = join(directory, 'service-account.json')
    const request = vi.fn(async () => new Response(null, { status: 200 }))
    const sender = new FcmHttpV1Sender('fixture-project', credentials, request)
    const input = { runtimeId: RUNTIME_ID, token: 'fixture-device', sessionId: SESSION_ID, eventSeq: 19 }
    try {
      await expect(sender.send(input)).rejects.toMatchObject({ code: 'ENOENT' })
      await writeFile(credentials, JSON.stringify({ client_email: 'sender@example.test', private_key: 'fixture-private-key' }))
      await expect(sender.send(input)).resolves.toEqual({})
      expect(request).toHaveBeenCalledOnce()
    } finally { await rm(directory, { recursive: true, force: true }) }
  })
  it('sends an HTTP v1 message without including the reply body', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'hgw-fcm-success-'))
    const credentials = join(directory, 'service-account.json')
    await writeFile(credentials, JSON.stringify({
      project_id: 'firebase-project',
      client_email: 'sender@example.test',
      private_key: 'not-used-by-the-mock',
    }))
    const request = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { message: Record<string, unknown> }
      expect(body.message).toMatchObject({
        token: 'device-token',
        notification: { title: 'AI 回复完成', body: '点击查看回复' },
        data: { runtimeId: RUNTIME_ID, sessionId: SESSION_ID, eventSeq: '19' },
      })
      expect(body.message).not.toHaveProperty('reply')
      return new Response(null, { status: 200 })
    })
    try {
      await new FcmHttpV1Sender('firebase-project', credentials, request).send({ runtimeId: RUNTIME_ID,
        token: 'device-token', sessionId: SESSION_ID, eventSeq: 19,
      })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
    expect(request).toHaveBeenCalledOnce()
  })
})

describe('JpushRestSender', () => {
  it('sends only the session pointer and authenticates with AppKey and Master Secret', async () => {
    const request = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.headers).toMatchObject({
        authorization: `Basic ${Buffer.from('app-key:master-secret').toString('base64')}`,
      })
      const body = JSON.parse(String(init?.body)) as {
        platform: string
        audience: { registration_id: string[] }
        notification: { android: { title: string; extras: { sessionId: string; eventSeq: string } } }
      }
      expect(body).toMatchObject({
        platform: 'android',
        audience: { registration_id: ['registration-id'] },
        notification: {
          android: {
            title: 'AI 回复完成',
            extras: { runtimeId: RUNTIME_ID, sessionId: SESSION_ID, eventSeq: '21' },
          },
        },
      })
      expect(JSON.stringify(body)).not.toContain('reply')
      return new Response(null, { status: 200 })
    })

    await new JpushRestSender('app-key', 'master-secret', request).send({ runtimeId: RUNTIME_ID,
      token: 'registration-id', sessionId: SESSION_ID, eventSeq: 21,
    })
    expect(request).toHaveBeenCalledOnce()
  })

  it('bounds an oversized provider error body before classifying it', async () => {
    const request = vi.fn(() => Promise.resolve(new Response('x'.repeat(70 * 1024), { status: 500 })))
    await expect(new JpushRestSender('app-key', 'master-secret', request).send({ runtimeId: RUNTIME_ID,
      token: 'registration-id', sessionId: SESSION_ID, eventSeq: 21,
    })).rejects.toMatchObject({ message: 'JPush send failed with HTTP 500', invalidToken: false })
  })
})

describe('UnifiedPushEndpointSender', () => {
  const sender = (request: typeof fetch) => new UnifiedPushEndpointSender(['ntfy.example.com'], request)

  it('posts the session payload to the allowlisted endpoint and returns the server id', async () => {
    const request = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      expect(body).toEqual({
        title: 'AI 回复完成', body: '点击查看回复',
        runtimeId: RUNTIME_ID, sessionId: SESSION_ID, eventSeq: '22',
      })
      return new Response(JSON.stringify({ id: 'up-msg-9' }), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    const receipt = await sender(request).send({ runtimeId: RUNTIME_ID,
      token: 'https://ntfy.example.com/upA1b2C3', sessionId: SESSION_ID, eventSeq: 22,
    })
    expect(receipt).toEqual({ messageId: 'up-msg-9' })
    expect(request).toHaveBeenCalledOnce()
    expect(String(vi.mocked(request).mock.calls[0]?.[0])).toBe('https://ntfy.example.com/upA1b2C3')
  })

  it('accepts an allowlisted subdomain endpoint', async () => {
    const request = vi.fn(async () => new Response('{}', { status: 202 }))
    await sender(request).send({ runtimeId: RUNTIME_ID,
      token: 'https://push.eu.ntfy.example.com/upZZ', sessionId: SESSION_ID, eventSeq: 1,
    })
    expect(request).toHaveBeenCalledOnce()
  })

  it('rejects a foreign endpoint host before any request', async () => {
    const request = vi.fn(async () => new Response('{}', { status: 200 }))
    await expect(sender(request).send({ runtimeId: RUNTIME_ID,
      token: 'https://evil.example.org/upA1b2C3', sessionId: SESSION_ID, eventSeq: 22,
    })).rejects.toMatchObject({ invalidToken: true })
    expect(request).not.toHaveBeenCalled()
  })

  it('rejects a non-https endpoint before any request', async () => {
    const request = vi.fn(async () => new Response('{}', { status: 200 }))
    await expect(sender(request).send({ runtimeId: RUNTIME_ID,
      token: 'http://ntfy.example.com/upA1b2C3', sessionId: SESSION_ID, eventSeq: 22,
    })).rejects.toMatchObject({ invalidToken: true })
    expect(request).not.toHaveBeenCalled()
  })

  it('rejects a malformed endpoint before any request', async () => {
    const request = vi.fn(async () => new Response('{}', { status: 200 }))
    await expect(sender(request).send({ runtimeId: RUNTIME_ID,
      token: 'not-a-url', sessionId: SESSION_ID, eventSeq: 22,
    })).rejects.toMatchObject({ invalidToken: true })
    expect(request).not.toHaveBeenCalled()
  })

  it('fails the send on a non-2xx endpoint response', async () => {
    const request = vi.fn(async () => new Response('nope', { status: 500 }))
    await expect(sender(request).send({ runtimeId: RUNTIME_ID,
      token: 'https://ntfy.example.com/upA1b2C3', sessionId: SESSION_ID, eventSeq: 22,
    })).rejects.toMatchObject({ message: 'UnifiedPush send failed with HTTP 500', invalidToken: false })
  })
})

describe('PostgresPushService node-content project sessions', () => {
  it('delivers notifications and records receipts for project sessions stored in a node-content volume', async () => {
    const projectId = 'project-1'
    const binding = {
      organization_id: ORGANIZATION_ID,
      project_id: projectId,
      node_id: 'node-1',
      runtime_id: RUNTIME_ID,
      volume_id: 'vol-1',
      writer_epoch: '1',
    }
    const controlQuery = vi.fn(async (text: string) => {
      if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return { rows: [], rowCount: 0 }
      if (text.includes('last_delivery')) {
        return {
          rows: [{
            id: DEVICE_ID,
            provider: 'fcm',
            device_id: 'dev-1',
            app_version: '1.0.0',
            created_at: new Date('2026-01-01T00:00:00Z'),
            updated_at: new Date('2026-01-01T00:00:00Z'),
            last_seen_at: new Date('2026-01-01T00:00:00Z'),
            last_delivery: {
              runtime_namespace: RUNTIME_ID,
              runtime_id: RUNTIME_ID,
              session_id: SESSION_ID,
              event_seq: 9,
              status: 'sent',
              attempts: 1,
              last_error: null,
              provider_message_id: 'msg-nc-1',
              delivered_at: null,
              opened_at: null,
              created_at: new Date('2026-01-01T00:00:00Z'),
              updated_at: new Date('2026-01-01T00:00:00Z'),
            },
          }],
          rowCount: 1,
        }
      }
      if (text.includes('FROM harness.project_content_placement')) return { rows: [binding], rowCount: 1 }
      if (text.includes('id user_id,public_id::text public_id FROM harness.users')) {
        return { rows: [{ user_id: INTERNAL_USER_ID, public_id: '42' }], rowCount: 1 }
      }
      if (text.includes('SELECT 1 FROM harness.organizations')) return { rows: [{}], rowCount: 1 }
      if (text.includes('SELECT u.id,u.username') || text.includes('SELECT id FROM harness.users')) {
        return { rows: [{ id: INTERNAL_USER_ID, username: 'fixture' }], rowCount: 1 }
      }
      if (text.includes('FROM harness.projects')) return { rows: [{ kind: 'standard' }], rowCount: 1 }
      if (text.includes('FROM harness.memberships')) return { rows: [{ role: 'member' }], rowCount: 1 }
      if (text.includes('FROM harness.instances assignment')) return { rows: [{ node_id: 'node-1' }], rowCount: 1 }
      if (text.includes('FROM harness.project_members')) return { rows: [{}], rowCount: 1 }
      if (text.includes('FROM harness.push_devices')) {
        return { rows: [{ id: DEVICE_ID, token: 'device-token', provider: 'fcm' }], rowCount: 1 }
      }
      if (text.includes('INSERT INTO harness.push_deliveries')) return { rows: [{ attempts: 1 }], rowCount: 1 }
      if (text.includes('FROM harness.push_deliveries delivery')) {
        return {
          rows: [{
            runtime_namespace: RUNTIME_ID,
            runtime_id: RUNTIME_ID,
            status: 'sent',
            delivered_at: null,
            opened_at: null,
            creator_user_id: null,
          }],
          rowCount: 1,
        }
      }
      if (text.includes('UPDATE harness.push_deliveries')) return { rows: [], rowCount: 1 }
      throw new Error(`unexpected control query: ${text}`)
    })
    const localQuery = vi.fn(async (text: string) => {
      if (text.includes('FROM node_content.conversation_sessions')) {
        return {
          rows: [{
            creator_user_id: INTERNAL_USER_ID,
            project_id: projectId,
            root_session_id: SESSION_ID,
            root_creator_user_id: INTERNAL_USER_ID,
            root_visibility: 'project',
          }],
          rowCount: 1,
        }
      }
      throw new Error(`unexpected content query: ${text}`)
    })
    const content = {
      read: vi.fn(async (_binding, work: (local: { query: typeof localQuery }) => Promise<unknown>) => work({ query: localQuery })),
    }
    const sent: Array<{ runtimeId: RuntimeId; sessionId: string; eventSeq: number }> = []
    const push = new PostgresPushService(
      { pool: { query: controlQuery, connect: async () => ({ query: controlQuery, release: () => {} }) } as never, organizationId: ORGANIZATION_ID },
      loadConfig({}),
      fetch,
      { send: async (input) => { sent.push({ runtimeId: input.runtimeId, sessionId: input.sessionId, eventSeq: input.eventSeq }); return { messageId: 'msg-nc-1' } } },
      content as never,
    )

    await push.notifyCompleted(RUNTIME_ID, SESSION_ID, 9)
    expect(sent).toEqual([{ runtimeId: RUNTIME_ID, sessionId: SESSION_ID, eventSeq: 9 }])
    expect(content.read).toHaveBeenCalled()

    await expect(push.recordReceipt(42, {
      provider: 'fcm',
      token: 'device-token',
      runtimeId: RUNTIME_ID,
      sessionId: SESSION_ID,
      eventSeq: 9,
      kind: 'opened',
    })).resolves.toBe('recorded')

    const listed = await push.listDevices(42)
    expect(listed.devices).toHaveLength(1)
    expect(listed.devices[0]?.lastDelivery?.sessionId).toBe(SESSION_ID)
  })
})
