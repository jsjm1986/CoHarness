/** Concrete Cordis provider against real Gateway HTTP and durable PostgreSQL admission. @module */
import { postgresTestDatabaseUrl } from './postgres-test-database.mjs'
import { resolve } from 'node:path'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { setImmediate } from 'node:timers/promises'
import type { Pool } from 'pg'
import { Context } from '@deepseek-ai/cordis'
import { resourceBudgetOf } from '@deepseek-ai/dsh-resource-budget'
import { RESOURCE_CHANGE_WAIT_TIMING_HEADER, RESOURCE_INGRESS_TIMING_HEADER, RESOURCE_PHASE_TIMING_HEADER } from '@deepseek-ai/dsh-resource-budget/wire'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import GatewayResourceBudget from '../../packages/context/gateway-runtime/src/resource-budget.ts'
import LlmRuntime, { LlmAdapter, createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { GatewayRequestPrincipal, GatewayRuntimeRequestInit } from '../../packages/context/gateway-runtime/src/index.ts'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { createPostgresPool, runMigrations } from '../src/postgres/database.ts'
import { createExecutionFixture } from './execution-fixture.ts'
import { PRINCIPAL_HEADER } from '../src/principal.ts'

const databaseUrl = postgresTestDatabaseUrl(process.env.HGW_TEST_DATABASE_URL)
const describePg = databaseUrl === undefined ? describe.skip : describe
const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close() })
const path = (action: string): string => `/internal/runtime/resources/${action}`
const timing = { requestTimeoutMs: 3000, cleanupTimeoutMs: 10_000 }

function barrier() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

const message = () => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'work' }] })

it.each([
  ['process', true], ['model', true], ['model', false],
] as const)('delivers a %s permit after repeated queue polls with model timings %s', async (kind, modelTimings) => {
  const ctx = new Context()
  const output = vi.spyOn(console, 'info').mockImplementation(() => {})
  const measured = kind === 'model' && modelTimings
  const queuedPolls = 200
  const policy = { sampleMs: 1, staleMs: 1000, cpuTarget: 0.85, eventLoopTargetMs: 100, linuxMemoryReserveRatio: 0.1,
    maxQueued: 16, maxQueuedPerUser: 8, maxQueuedPerProject: 8, maxQueuedBytes: 64 * 1024, maxWaitMs: 1000 }
  let polls = 0
  let registration: { requestId: string; sequence: number } | undefined
  const finishes: unknown[] = []
  const finishIds: Array<string | null> = []
  ctx.provide('gatewayRuntime', {
    modelTimings,
    interactive: () => undefined,
    async request(pathname: string, init: GatewayRuntimeRequestInit): Promise<Response> {
      switch (pathname) {
        case path('register'): return Response.json({ nextSequence: 1, policy })
        case path('request'): {
          const { requestId, sequence } = JSON.parse(String(init.body)) as NonNullable<typeof registration>
          registration = { requestId, sequence }
          expect(new Headers(init.headers).get('x-dsh-operation-id')).toBe(measured ? requestId : null)
          return Response.json({ state: 'queued' }, { headers: {
            [RESOURCE_PHASE_TIMING_HEADER]: '[0,0,0]', [RESOURCE_INGRESS_TIMING_HEADER]: '[0,0]',
          } })
        }
        case path('statuses'): {
          expect(JSON.parse(String(init.body))).toEqual({ operations: [registration] })
          expect(new Headers(init.headers).get('x-dsh-operation-id')).toBe(measured ? registration?.requestId : null)
          polls += 1
          if (polls === 2) await new Promise<void>(resolveDelay => { setTimeout(resolveDelay, 3) })
          return Response.json([{ state: polls <= queuedPolls ? 'queued' : 'active' }], {
            headers: {
              [RESOURCE_PHASE_TIMING_HEADER]: polls === 1 ? 'invalid' : '[0,0,0]',
              ...(polls === 2 ? { [RESOURCE_CHANGE_WAIT_TIMING_HEADER]: '2.15' } : {}),
            },
          })
        }
        case path('finish'): {
          finishes.push(JSON.parse(String(init.body)))
          finishIds.push(new Headers(init.headers).get('x-dsh-operation-id'))
          await new Promise<void>(resolveDelay => { setTimeout(resolveDelay, 2) })
          return Response.json({}, { headers: {
            [RESOURCE_PHASE_TIMING_HEADER]: '[0.5,0,1.25]', [RESOURCE_INGRESS_TIMING_HEADER]: '[0.25,0.75]',
          } })
        }
        default: throw new Error('Unexpected resource test request')
      }
    },
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
  try {
    await ctx.plugin(GatewayResourceBudget, timing)
    const outcome = Promise.allSettled([ctx.resourceBudget.acquire({ kind, origin: 'infrastructure' })])
    await vi.advanceTimersByTimeAsync(policy.maxWaitMs)
    const [granted] = await outcome
    if (granted?.status !== 'fulfilled') throw granted?.reason ?? new Error('Permit did not settle')
    const release = granted.value.release()
    await vi.advanceTimersByTimeAsync(2)
    await release
    expect(polls).toBe(queuedPolls + 1)
    expect(registration).toBeDefined()
    expect(finishes).toEqual([{ sequence: 1, requestId: registration!.requestId, outcome: 'quiescent' }])
    expect(finishIds).toEqual([measured ? registration!.requestId : null])
    if (measured) {
      expect(granted.value.operationId).toBe(registration!.requestId)
      expect(output).toHaveBeenCalledTimes(2)
      const admissionPrefix = '[model-resource-timing] ', finishPrefix = '[model-resource-finish-timing] '
      const [admission, finish] = output.mock.calls.map(([line]) => String(line))
      expect(admission?.startsWith(admissionPrefix)).toBe(true)
      expect(JSON.parse(admission!.slice(admissionPrefix.length))).toMatchObject({ outcome: 'granted',
        operationId: registration!.requestId, originKind: 'runtime', lastStatusOperationId: registration!.requestId,
        originMs: 0, registrationWaitMs: 0, submitCalls: 1, submitMs: 0, statusCalls: polls, statusMs: 3,
        statusChangeWaitSamples: 1, statusChangeWaitMs: 2.15,
        queuedResponses: polls, pollWaitMs: polls * policy.sampleMs, gatewaySamples: polls,
        gatewayIngressSamples: 1, gatewayIngressBearerMs: 0, gatewayWriteAdmissionMs: 0 })
      expect(finish?.startsWith(finishPrefix)).toBe(true)
      expect(JSON.parse(finish!.slice(finishPrefix.length))).toEqual({ operationId: registration!.requestId,
        originKind: 'runtime', outcome: 'quiescent', startedAt: expect.any(Number), acknowledged: true, elapsedMs: 2,
        gatewayHandlerBearerMs: 0.5, gatewayTransactionMs: 1.25, gatewayIngressBearerMs: 0.25, gatewayWriteAdmissionMs: 0.75 })
    } else expect(output).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
    output.mockRestore()
    await ctx.fiber.dispose()
  }
})

describePg('managed Runtime resource provider', () => {
  let pool: Pool
  beforeAll(async () => {
    pool = createPostgresPool(databaseUrl!, { max: 8 })
    await runMigrations(pool, resolve(import.meta.dirname, '../deploy/postgres/migrations'))
  })
  afterAll(async () => { await pool?.end() })

  async function fixture(maxQueued = 16) {
    const f = await createExecutionFixture(pool, { resourceBudget: {
      sampleMs: 20, staleMs: 500, cpuTarget: 0.85, eventLoopTargetMs: 100, linuxMemoryReserveRatio: 0.1,
      maxQueued, maxQueuedPerUser: Math.min(8, maxQueued), maxQueuedPerProject: Math.min(8, maxQueued),
      maxQueuedBytes: 64 * 1024, maxWaitMs: 10_000,
    } })
    cleanups.push(f.dispose)
    const budget = f.resourceBudget
    if (budget === undefined) throw new Error('fixture did not compose its coordinator')
    for (const runtime of [f.project, f.other, f.personal, f.peerPersonal]) {
      expect((await f.call(path('register'), {}, undefined, runtime)).status).toBe(200)
    }
    const grant = (count: number) => pool.query(`UPDATE harness.node_resource_state SET credits=credits+$3,valid_until='infinity'
      WHERE organization_id=$1 AND node_id=$2`, [f.organizationId, f.context.nodeId, count])
    const mount = async (options: {
      receive?: (pathname: string, response: Response) => Promise<void>
      prepare?: (ctx: Context) => void
      timing?: typeof timing
      modelTimings?: boolean
      interactive?: () => GatewayRequestPrincipal | undefined
    } = {}) => {
      const ctx = new Context()
      cleanups.push(() => ctx.fiber.dispose())
      ctx.provide('resourceBudgetRequired', true)
      ctx.provide('gatewayRuntime', {
        modelTimings: options.modelTimings ?? false,
        interactive: () => options.interactive?.(),
        request: async (pathname: string, init: GatewayRuntimeRequestInit) => {
          const response = await fetch(`${f.base}${pathname}`, { ...init, headers: {
            ...f.headers(f.project), ...Object.fromEntries(new Headers(init.headers)),
          } })
          await options.receive?.(pathname, response)
          return response
        },
      })
      options.prepare?.(ctx)
      const fiber = await ctx.plugin(GatewayResourceBudget, options.timing ?? timing)
      return { ctx, fiber, provider: ctx.resourceBudget }
    }
    const principal = (person: typeof f.admin): GatewayRequestPrincipal => {
      const assertion = f.headers(f.project, person)[PRINCIPAL_HEADER]!
      return { assertion, claims: f.principals.verify(assertion) }
    }
    return { ...f, budget, grant, mount, principal }
  }

  it('retains each interactive account before joining the shared registration queue', async () => {
    const f = await fixture(), held = barrier(), response = barrier()
    const alice = f.principal(f.admin), bob = f.principal(f.member)
    let current = alice, intercepted = false
    const { provider } = await f.mount({
      interactive: () => current,
      receive: async pathname => {
        if (pathname !== path('request') || intercepted) return
        intercepted = true
        held.release()
        await response.promise
      },
    })
    cleanups.push(async () => { response.release() })
    const first = provider.acquire({ kind: 'model', origin: 'interactive' })
    await held.promise
    current = bob
    const second = provider.acquire({ kind: 'model', origin: 'interactive' })
    current = alice
    response.release()
    await f.grant(2)
    const leases = await Promise.all([first, second])
    const rows = await pool.query<{ actor: string }>(`SELECT actor_public_id::text actor
      FROM harness.node_resource_requests WHERE organization_id=$1 ORDER BY sequence`, [f.organizationId])
    try {
      expect(rows.rows).toEqual([{ actor: String(f.admin.id) }, { actor: String(f.member.id) }])
    } finally { await Promise.all(leases.map(lease => lease.release())) }
    expect((await f.budget.snapshot()).kinds.model.active).toBe(0)
  })

  it('refuses only the revoked interactive account while another account remains queued', async () => {
    const f = await fixture(), alice = f.principal(f.admin), bob = f.principal(f.member)
    let current = alice
    const { provider } = await f.mount({ interactive: () => current })
    const first = provider.acquire({ kind: 'model', origin: 'interactive' })
    const firstOutcome = Promise.allSettled([first])
    current = bob
    const second = provider.acquire({ kind: 'model', origin: 'interactive' })
    const revoked = expect(second).rejects.toMatchObject({ reason: 'refused' })
    await expect.poll(async () => Number((await pool.query<{ total: string }>(`SELECT count(*)::text total
      FROM harness.node_resource_requests WHERE organization_id=$1 AND state='queued'`, [f.organizationId])).rows[0]!.total),
    { timeout: 5000 }).toBe(2)
    await pool.query('DELETE FROM harness.project_members WHERE organization_id=$1 AND project_id=$2 AND user_id=$3',
      [f.organizationId, f.project.uuid, f.member.uuid])
    current = alice
    await revoked
    await f.grant(1)
    expect((await firstOutcome)[0]!.status).toBe('fulfilled')
    const lease = await first
    await lease.release()
    expect((await f.budget.snapshot()).kinds.model.active).toBe(0)
  })

  it('rechecks each queued grant before delivering it from a batch', async () => {
    const f = await fixture()
    let current = f.principal(f.member)
    let queuedBatch = false
    let withdrew = false
    const { provider } = await f.mount({
      interactive: () => current,
      receive: async (pathname, response) => {
        if (pathname !== path('statuses') || !response.ok) return
        const statuses = await response.clone().json() as Array<{ state: string }>
        if (statuses.length !== 2) return
        if (statuses.every(status => status.state === 'queued')) queuedBatch = true
        if (withdrew || !statuses.every(status => status.state === 'active')) return
        withdrew = true
        await pool.query('DELETE FROM harness.project_members WHERE organization_id=$1 AND project_id=$2 AND user_id=$3',
          [f.organizationId, f.project.uuid, f.member.uuid])
      },
    })
    const first = provider.acquire({ kind: 'process', origin: 'interactive' })
    current = f.principal(f.admin)
    const second = provider.acquire({ kind: 'process', origin: 'interactive' })
    const outcomes = Promise.allSettled([first, second])
    await expect.poll(() => queuedBatch, { timeout: 5000 }).toBe(true)
    await f.grant(2)
    const [member, admin] = await outcomes
    await Promise.all([member, admin].flatMap(outcome => outcome.status === 'fulfilled' ? [outcome.value.release()] : []))
    expect(withdrew).toBe(true)
    expect(member).toMatchObject({ status: 'rejected', reason: { reason: 'refused' } })
    expect(admin.status).toBe('fulfilled')
    expect((await f.budget.snapshot()).kinds.process).toMatchObject({ active: 0, queued: 0, uncertain: 0 })
  })

  it.each(['missing', 'archive-read'] as const)('refuses %s interactive authority before registering an operation', async mode => {
    const f = await fixture(), caller = f.principal(f.admin)
    const assertion = f.principals.issue({ user: f.admin, runtime: caller.claims.runtime,
      scope: caller.claims.scope, purpose: 'archive-read' })
    const { provider } = await f.mount({ interactive: () => mode === 'missing' ? undefined
      : { assertion, claims: f.principals.verify(assertion) } })
    await expect(provider.acquire({ kind: 'model', origin: 'interactive' })).rejects.toMatchObject({ reason: 'unavailable' })
    const rows = await pool.query<{ total: string }>(`SELECT count(*)::text total
      FROM harness.node_resource_requests WHERE organization_id=$1`, [f.organizationId])
    expect(rows.rows[0]!.total).toBe('0')
  })

  it.each([
    { origin: 'interactive', change: 'project' },
    { origin: 'interactive', change: 'computer' },
    { origin: 'interactive', change: 'account' },
    { origin: 'interactive', change: 'membership' },
    { origin: 'interactive', change: 'administrator-role' },
    { origin: 'execution', change: 'project' },
    { origin: 'execution', change: 'computer' },
  ] as const)('withholds a real $origin process after $change withdrawal during node admission', async ({ origin, change }) => {
    const f = await fixture(), directory = await mkdtemp(resolve(tmpdir(), 'hgw-resource-withdrawal-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const person = change === 'administrator-role' ? f.admin : f.member
    let principal = f.principal(person)
    if (change === 'administrator-role') {
      const assertion = f.principals.issue({ user: person, runtime: principal.claims.runtime,
        scope: principal.claims.scope, purpose: 'terminal-admin' })
      principal = { assertion, claims: f.principals.verify(assertion) }
    }
    let execution: { parentSessionId: string; scopeId: string } | undefined
    if (origin === 'execution') {
      const sessionId = await f.session(), input = await f.admit(sessionId, person)
      const entered = await f.call<{ scopeId: string }>('enter', { sessionId, inputId: input.inputId,
        messageId: input.messageId, contentHash: input.contentHash, currentScopeId: null })
      expect(entered.status).toBe(200)
      if (entered.body.scopeId === undefined) throw new Error('The accepted input requires its immutable execution scope.')
      execution = { parentSessionId: sessionId, scopeId: entered.body.scopeId }
    }
    const initialReplies: unknown[] = []
    const { ctx } = await f.mount({ interactive: () => principal,
      prepare: ctx => { if (execution !== undefined) ctx.provide('executionAuthority', { current: () => execution }) },
      receive: async (pathname, response) => { if (pathname === path('request')) initialReplies.push(await response.clone().json()) },
    })
    await ctx.plugin(LocalSubprocessRuntime)
    await f.grant(1)
    const holder = await pool.connect()
    let retained = true
    const unlock = async () => { if (retained) { retained = false; try { await holder.query('ROLLBACK') } finally { holder.release() } } }
    cleanups.push(unlock)
    await holder.query('BEGIN')
    const holderPid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid
    await holder.query('SELECT 1 FROM harness.node_resource_state WHERE organization_id=$1 AND node_id=$2 FOR UPDATE',
      [f.organizationId, f.context.nodeId])
    const marker = resolve(directory, 'started'), controller = new AbortController()
    let handle: Awaited<ReturnType<typeof ctx.subprocess.spawn>> | undefined
    const spawn = () => ctx.subprocess.spawn({ argv: [process.execPath, '-e',
      'require("node:fs").writeFileSync(process.argv[1],"started")', marker], cwd: directory, graceMs: 500,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }, resourceOrigin: origin, signal: controller.signal,
    }).then(value => { handle = value; return value })
    const outcome = Promise.allSettled([spawn()])
    const changeAuthority = {
      project: (restore: boolean) => pool.query(restore
        ? "INSERT INTO harness.project_members(organization_id,project_id,user_id,access_mode) VALUES($1,$2,$3,'rw')"
        : 'DELETE FROM harness.project_members WHERE organization_id=$1 AND project_id=$2 AND user_id=$3',
      [f.organizationId, f.project.uuid, person.uuid]),
      computer: (restore: boolean) => pool.query('UPDATE harness.computer_use_permissions SET enabled=$4 WHERE organization_id=$1 AND node_id=$2 AND user_id=$3',
        [f.organizationId, f.context.nodeId, person.uuid, restore]),
      account: (restore: boolean) => pool.query('UPDATE harness.users SET status=$2 WHERE id=$1', [person.uuid, restore ? 'active' : 'disabled']),
      membership: (restore: boolean) => pool.query('UPDATE harness.memberships SET status=$3 WHERE organization_id=$1 AND user_id=$2',
        [f.organizationId, person.uuid, restore ? 'active' : 'disabled']),
      'administrator-role': (restore: boolean) => pool.query('UPDATE harness.memberships SET role=$3 WHERE organization_id=$1 AND user_id=$2',
        [f.organizationId, person.uuid, restore ? 'admin' : 'member']),
    }
    try {
      await expect.poll(async () => (await pool.query<{ waiting: boolean }>(`SELECT EXISTS(
        SELECT FROM pg_stat_activity activity WHERE activity.datname=current_database()
          AND $1::int=ANY(pg_blocking_pids(activity.pid)) AND activity.query LIKE '%harness.request_node_resource(%') waiting`, [holderPid])).rows[0]!.waiting,
      { timeout: 5000 }).toBe(true)
      await changeAuthority[change](false)
      await unlock()
      expect((await outcome)[0]).toMatchObject({ status: 'rejected', reason: { reason: 'refused' } })
      expect(initialReplies[0]).toEqual({ state: 'refused', reason: 'authority-unavailable' })
      await expect(stat(marker)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect.poll(async () => (await f.budget.snapshot()).kinds.process).toMatchObject({ active: 0, queued: 0, uncertain: 0 })
      await changeAuthority[change](true)
      await f.grant(1)
      const restored = await spawn()
      expect((await restored.done).exitCode).toBe(0)
      expect(await restored.waitForExit()).toBe(true)
      expect(await readFile(marker, 'utf8')).toBe('started')
      expect((await f.budget.snapshot()).kinds.process.active).toBe(0)
    } finally {
      await unlock()
      controller.abort()
      await outcome
      if (handle !== undefined) { handle.terminate(); await handle.waitForExit() }
    }
  })

  it.each(['origin-failure', 'cancel-before-registration'] as const)(
    'retires %s while another registration waits for its HTTP response', async mode => {
      const f = await fixture(2), held = barrier(), response = barrier()
      let intercepted = false
      const { provider } = await f.mount({ receive: async pathname => {
        if (pathname !== path('request') || intercepted) return
        intercepted = true
        held.release()
        await response.promise
      } })
      cleanups.push(async () => { response.release() })
      const first = provider.acquire({ kind: 'process', origin: 'infrastructure' })
      void Promise.allSettled([first])
      await held.promise
      const cancel = new AbortController()
      let settled = false, failure: unknown
      void provider.acquire({ kind: 'model', signal: cancel.signal,
        origin: mode === 'origin-failure' ? 'interactive' : 'infrastructure' }).then(
        () => { settled = true }, error => { settled = true; failure = error },
      )
      if (mode === 'cancel-before-registration') cancel.abort(new Error('second caller cancelled'))
      await setImmediate()
      expect(settled).toBe(true)
      expect(failure).toMatchObject({ reason: mode === 'origin-failure' ? 'unavailable' : 'cancelled' })
      const third = provider.acquire({ kind: 'model', origin: 'infrastructure' })
      let thirdFailure: unknown
      void third.catch(error => { thirdFailure = error })
      await setImmediate()
      expect(thirdFailure).toBeUndefined()
      response.release()
      await f.grant(2)
      const leases = await Promise.all([first, third])
      try {
        const rows = await pool.query<{ sequence: string; kind: string }>(`SELECT sequence::text,kind
          FROM harness.node_resource_requests WHERE organization_id=$1 ORDER BY sequence`, [f.organizationId])
        expect(rows.rows).toEqual([{ sequence: '1', kind: 'process' }, { sequence: '2', kind: 'model' }])
      } finally { await Promise.all(leases.map(lease => lease.release())) }
      expect((await f.budget.snapshot()).kinds.model.active).toBe(0)
      expect((await f.budget.snapshot()).kinds.process.active).toBe(0)
    },
  )

  it('registers a ready owner while another Session still resolves its captured origin', async () => {
    const f = await fixture(), sessionId = await f.session(), input = await f.admit(sessionId)
    const entered = await f.enter(sessionId, input), captured = barrier(), release = barrier()
    expect(entered.status).toBe(200)
    const { provider } = await f.mount({ prepare: ctx => {
      ctx.provide('executionAuthority', { current: () => undefined, captureSession: async () => {
        captured.release()
        await release.promise
        return { ...entered.body, parentSessionId: SessionId(sessionId) }
      } })
    } })
    cleanups.push(async () => { release.release() })
    await f.grant(2)
    const pending = provider.acquire({ kind: 'model', sessionId: SessionId(sessionId), origin: 'execution' })
    void Promise.allSettled([pending])
    await captured.promise
    const ready = await provider.acquire({ kind: 'process', origin: 'infrastructure' })
    try {
      const rows = await pool.query<{ kind: string }>(`SELECT kind FROM harness.node_resource_requests
        WHERE organization_id=$1 ORDER BY sequence`, [f.organizationId])
      expect(rows.rows).toEqual([{ kind: 'process' }])
    } finally { await ready.release(); release.release() }
    const owner = await pending
    await owner.release()
    expect((await f.budget.snapshot()).kinds.model.active).toBe(0)
  })

  it.each(['provider', 'caller', 'accounting'] as const)(
    'keeps acknowledged uncertain work cancellable by its %s owner', async mode => {
      const f = await fixture(), caller = new AbortController()
      let loseResponses = false
      const { provider, fiber } = await f.mount({ timing: { requestTimeoutMs: 1000, cleanupTimeoutMs: 1200 },
        receive: async pathname => {
          if (loseResponses && (pathname === path('request') || pathname === path('finish'))) {
            throw new Error('accounting response was lost')
          }
        },
      })
      await f.grant(2)
      const lease = await provider.acquire({ kind: 'process', origin: 'infrastructure', signal: caller.signal })
      await lease.uncertain()
      expect(lease.signal.aborted).toBe(false)
      if (mode === 'provider') await fiber.dispose()
      else if (mode === 'caller') caller.abort(new Error('caller stopped uncertain work'))
      else {
        loseResponses = true
        await expect(provider.acquire({ kind: 'model', origin: 'infrastructure' })).rejects.toThrow('accounting response was lost')
        await expect.poll(async () => {
          const probe = new AbortController()
          const pending = provider.acquire({ kind: 'model', origin: 'infrastructure', signal: probe.signal })
          probe.abort()
          try { await pending; return 'admitted' } catch (error) {
            return error instanceof Error && 'reason' in error ? error.reason : undefined
          }
        }, { timeout: 5000 }).toBe('unavailable')
        loseResponses = false
      }
      expect(lease.signal.aborted).toBe(true)
      expect((await f.budget.snapshot()).kinds.process).toMatchObject({ active: 1, uncertain: 1 })
      await lease.release()
      expect((await f.budget.snapshot()).kinds.process.active).toBe(0)
    },
  )

  it('registers before use, retains active accounting through uncertainty and later confirms quiescence', async () => {
    const f = await fixture()
    const { provider } = await f.mount()
    await f.grant(1)
    const lease = await provider.acquire({ kind: 'process', origin: 'infrastructure' })
    expect(lease.signal.aborted).toBe(false)
    expect((await f.budget.snapshot()).kinds.process).toMatchObject({ active: 1, uncertain: 0 })
    await lease.uncertain()
    expect((await f.budget.snapshot()).kinds.process).toMatchObject({ active: 1, uncertain: 1 })
    await lease.release()
    await lease.release()
    expect((await f.budget.snapshot()).kinds.process.active).toBe(0)
  })

  it('cancels a queued request without dispatch and retains the required-provider policy after unload', async () => {
    const f = await fixture()
    const { ctx, fiber, provider } = await f.mount()
    const controller = new AbortController()
    const pending = provider.acquire({ kind: 'model', signal: controller.signal, origin: 'infrastructure' })
    const rejected = expect(pending).rejects.toMatchObject({ reason: 'cancelled' })
    await expect.poll(async () => (await f.budget.snapshot()).kinds.model.queued).toBe(1)
    controller.abort(new Error('caller stopped'))
    await rejected
    await expect.poll(async () => (await f.budget.snapshot()).kinds.model.queued).toBe(0)
    await fiber.dispose()
    expect(() => resourceBudgetOf(ctx)).toThrow('requires its resource admission provider')
    await expect(provider.acquire({ kind: 'model' })).rejects.toMatchObject({ reason: 'unavailable' })
  })

  it('fences cancellation of an in-flight registration before allocating the next sequence', async () => {
    const f = await fixture()
    const registered = barrier(), reply = barrier()
    cleanups.push(async () => { reply.release() })
    let intercepted = false
    const { provider } = await f.mount({ receive: async pathname => {
      if (pathname !== path('request') || intercepted) return
      intercepted = true
      registered.release()
      await reply.promise
    } })
    await f.grant(1)
    const controller = new AbortController()
    const first = provider.acquire({ kind: 'model', signal: controller.signal, origin: 'infrastructure' })
    const rejected = expect(first).rejects.toMatchObject({ reason: 'cancelled' })
    await registered.promise
    const secondController = new AbortController()
    const second = provider.acquire({ kind: 'process', signal: secondController.signal, origin: 'infrastructure' })
    const secondRejected = expect(second).rejects.toMatchObject({ reason: 'cancelled' })
    controller.abort()
    secondController.abort()
    await rejected
    await secondRejected
    expect((await f.budget.snapshot()).kinds.model.active).toBe(1)
    expect((await f.budget.snapshot()).kinds.process.queued).toBe(0)
    reply.release()
    await expect.poll(async () => (await f.budget.snapshot()).kinds.model.active).toBe(0)
    await f.grant(1)
    const third = await provider.acquire({ kind: 'process', origin: 'infrastructure' })
    const rows = await pool.query<{ sequence: string }>('SELECT sequence::text FROM harness.node_resource_requests WHERE organization_id=$1', [f.organizationId])
    expect(rows.rows).toEqual([{ sequence: '2' }])
    await third.release()
  })

  it('keeps concurrent replacement operations distinct when both providers read the same next sequence', async () => {
    const f = await fixture()
    const first = await f.mount(), replacement = await f.mount()
    await f.grant(2)
    const leases = await Promise.all([
      first.provider.acquire({ kind: 'model', origin: 'infrastructure' }),
      replacement.provider.acquire({ kind: 'model', origin: 'infrastructure' }),
    ])
    const rows = await pool.query<{ sequence: string; operation_id: string }>(`SELECT sequence::text,operation_id::text
      FROM harness.node_resource_requests WHERE organization_id=$1 ORDER BY sequence`, [f.organizationId])
    expect(rows.rows.map(row => row.sequence)).toEqual(['1', '2'])
    expect(new Set(rows.rows.map(row => row.operation_id)).size).toBe(2)
    expect((await f.budget.snapshot()).kinds.model.active).toBe(2)
    await Promise.all(leases.map(lease => lease.release()))
  })

  it('aborts an admitted owner on unload and waits for its actual acknowledged cleanup', async () => {
    const f = await fixture()
    const { provider, fiber } = await f.mount()
    await f.grant(1)
    const lease = await provider.acquire({ kind: 'process', origin: 'infrastructure' })
    const stopping = barrier(), release = barrier()
    cleanups.push(async () => { release.release() })
    const owner = new Promise<void>((resolve, reject) => {
      lease.signal.addEventListener('abort', () => {
        stopping.release()
        void release.promise.then(() => lease.release()).then(resolve, reject)
      }, { once: true })
    })
    let closed = false
    const disposal = fiber.dispose().then(() => { closed = true })
    await stopping.promise
    expect(closed).toBe(false)
    expect((await f.budget.snapshot()).kinds.process.active).toBe(1)
    release.release()
    await owner
    await disposal
    expect((await f.budget.snapshot()).kinds.process.active).toBe(0)
  })

  it('waits at actual model dispatch, hides admission metadata and releases only after iterator completion', async () => {
    const f = await fixture()
    const { ctx } = await f.mount()
    const llm = new LlmRuntime(ctx)
    let dispatched = 0, adapterOptions: GenerateOptions | undefined
    llm.registerAdapter(['budgeted'], new class extends LlmAdapter {
      override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        dispatched += 1
        adapterOptions = options
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'ready' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ready' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }())
    const iterator = llm.stream({ provider: 'budgeted', model: 'model', messages: [message()],
      resourceOrigin: 'infrastructure' })[Symbol.asyncIterator]()
    const first = iterator.next()
    await expect.poll(async () => (await f.budget.snapshot()).kinds.model.queued).toBe(1)
    expect(dispatched).toBe(0)
    await f.grant(1)
    expect((await first).done).toBe(false)
    expect(dispatched).toBe(1)
    expect(adapterOptions).not.toHaveProperty('resourceOrigin')
    expect((await f.budget.snapshot()).kinds.model.active).toBe(1)
    while (!(await iterator.next()).done) { /* drain the admitted model response */ }
    await expect.poll(async () => (await f.budget.snapshot()).kinds.model.active).toBe(0)
  })

  it('cancels a queued model before its adapter is called', async () => {
    const f = await fixture()
    const { ctx } = await f.mount()
    const llm = new LlmRuntime(ctx)
    let dispatched = 0
    llm.registerAdapter(['budgeted'], new class extends LlmAdapter {
      override async * stream(): AsyncIterable<StreamChunk> {
        dispatched += 1
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }())
    const controller = new AbortController()
    const result = (async () => {
      const chunks: StreamChunk[] = []
      for await (const chunk of llm.stream({ provider: 'budgeted', model: 'model', messages: [message()],
        signal: controller.signal, resourceOrigin: 'infrastructure' })) chunks.push(chunk)
      return chunks
    })()
    await expect.poll(async () => (await f.budget.snapshot()).kinds.model.queued).toBe(1)
    controller.abort(new Error('caller stopped'))
    expect(await result).toMatchObject([{ type: 'finish', reason: { kind: 'aborted' } }])
    expect(dispatched).toBe(0)
    await expect.poll(async () => (await f.budget.snapshot()).kinds.model.queued).toBe(0)
  })

  it('captures the original Session scope before another registration releases the serial queue', async () => {
    const f = await fixture()
    const sessionId = await f.session()
    const scopes: string[] = []
    for (const person of [f.admin, f.member]) {
      const input = await f.admit(sessionId, person)
      const entered = await f.call<{ scopeId: string }>('enter', { sessionId, inputId: input.inputId,
        messageId: input.messageId, contentHash: input.contentHash, currentScopeId: null })
      expect(entered.status).toBe(200)
      scopes.push(entered.body.scopeId)
    }
    let current = scopes[0]
    const held = barrier(), response = barrier()
    cleanups.push(async () => { response.release() })
    let intercepted = false
    const { provider } = await f.mount({
      prepare: ctx => {
        ctx.provide('agents', { get: () => ({ id: SessionId(sessionId) }) })
        ctx.provide('executionAuthority', { current: () => undefined, capture: () => ({ scopeId: current }) })
      },
      receive: async pathname => {
        if (pathname !== path('request') || intercepted) return
        intercepted = true
        held.release()
        await response.promise
      },
    })
    await f.grant(2)
    const first = provider.acquire({ kind: 'process', origin: 'infrastructure' })
    await held.promise
    const second = provider.acquire({ kind: 'model', sessionId: SessionId(sessionId) })
    current = scopes[1]
    response.release()
    const leases = await Promise.all([first, second])
    const rows = await pool.query<{ scope_id: string; actor: string }>(`SELECT scope_id::text,actor_public_id::text actor
      FROM harness.node_resource_requests WHERE organization_id=$1 AND kind='model'`, [f.organizationId])
    expect(rows.rows).toEqual([{ scope_id: scopes[0], actor: String(f.admin.id) }])
    await Promise.all(leases.map(lease => lease.release()))
  })

  it('uses captured execution without an explicit Session or an Agent initiator', async () => {
    const f = await fixture(), sessionId = await f.session()
    const input = await f.admit(sessionId)
    const entered = await f.call<{ scopeId: string }>('enter', { sessionId, inputId: input.inputId,
      messageId: input.messageId, contentHash: input.contentHash, currentScopeId: null })
    expect(entered.status).toBe(200)
    const { provider } = await f.mount({ prepare: ctx => {
      ctx.provide('executionAuthority', { current: () => ({ parentSessionId: sessionId, scopeId: entered.body.scopeId }) })
    } })
    await f.grant(1)
    const lease = await provider.acquire({ kind: 'process', origin: 'execution' })
    const rows = await pool.query<{ actor: string; session_id: string; scope_id: string }>(
      `SELECT actor_public_id::text actor,session_id,scope_id::text FROM harness.node_resource_requests WHERE organization_id=$1`, [f.organizationId])
    expect(rows.rows).toEqual([{ actor: String(f.admin.id), session_id: sessionId, scope_id: entered.body.scopeId }])
    await lease.release()
  })

  it('cancels a queued real process before it can write a file', async () => {
    const f = await fixture(), directory = await mkdtemp(resolve(tmpdir(), 'hgw-resource-process-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const { ctx } = await f.mount()
    await ctx.plugin(LocalSubprocessRuntime)
    const marker = resolve(directory, 'started'), controller = new AbortController()
    const pending = ctx.subprocess.spawn({ argv: [process.execPath, '-e',
      'require("node:fs").writeFileSync(process.argv[1],"started")', marker], cwd: directory, graceMs: 500,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }, resourceOrigin: 'infrastructure', signal: controller.signal })
    const rejected = expect(pending).rejects.toMatchObject({ reason: 'cancelled' })
    await expect.poll(async () => (await f.budget.snapshot()).kinds.process.queued).toBe(1)
    await expect(stat(marker)).rejects.toMatchObject({ code: 'ENOENT' })
    controller.abort()
    await rejected
    await expect.poll(async () => (await f.budget.snapshot()).kinds.process.queued).toBe(0)
    await f.grant(1)
    await expect(stat(marker)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('retains a real descendant after its leader exits and releases only after managed-range termination', async () => {
    const f = await fixture(), { ctx } = await f.mount()
    await ctx.plugin(LocalSubprocessRuntime)
    await f.grant(1)
    const handle = await ctx.subprocess.spawn({ argv: [process.execPath, '-e',
      'require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"}).unref()'],
      cwd: process.cwd(), graceMs: 500, resourceOrigin: 'infrastructure',
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' } })
    expect((await handle.done).exitCode).toBe(0)
    expect((await f.budget.snapshot()).kinds.process.active).toBe(1)
    handle.terminate()
    expect(await handle.waitForExit()).toBe(true)
    expect((await f.budget.snapshot()).kinds.process.active).toBe(0)
  })

  it('withdraws the admission provider while a real process is active and joins its cleanup', async () => {
    const f = await fixture(), { ctx, fiber } = await f.mount()
    await ctx.plugin(LocalSubprocessRuntime)
    await f.grant(1)
    const handle = await ctx.subprocess.spawn({ argv: [process.execPath, '-e', 'setInterval(()=>{},1000)'],
      cwd: process.cwd(), graceMs: 500, resourceOrigin: 'infrastructure',
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' } })
    expect((await f.budget.snapshot()).kinds.process.active).toBe(1)
    await fiber.dispose()
    expect(await handle.waitForExit()).toBe(true)
    expect((await f.budget.snapshot()).kinds.process).toMatchObject({ active: 0, uncertain: 0 })
  })

  it('keeps a real terminal usable after its allocation request ends and retains occupation until close', async () => {
    const f = await fixture(), { ctx } = await f.mount()
    const acquire = ctx.resourceBudget.acquire.bind(ctx.resourceBudget)
    let ownerSignal: AbortSignal | undefined
    const admission = vi.spyOn(ctx.resourceBudget, 'acquire').mockImplementation((request) => {
      ownerSignal = request.signal
      return acquire(request)
    })
    cleanups.push(async () => { admission.mockRestore() })
    await ctx.plugin(LocalSubprocessRuntime)
    await f.grant(1)
    const controller = new AbortController()
    const terminal = await ctx.subprocess.spawnTerminal({ argv: [process.execPath, '-e',
      'process.stdin.on("data",()=>process.stdout.write("still-running\\n"));setInterval(()=>{},1000)'],
      cwd: process.cwd(), graceMs: 500, resourceOrigin: 'infrastructure', signal: controller.signal,
      rows: 24, cols: 80, terminalType: 'xterm' })
    const response = barrier()
    let output = ''
    terminal.output.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8')
      if (output.includes('still-running')) response.release()
    })
    controller.abort(new Error('request completed'))
    expect(ownerSignal?.aborted).toBe(false)
    await terminal.write('ping\n')
    await Promise.race([response.promise, terminal.done.then(() => { throw new Error('terminal exited before answering') })])
    expect((await f.budget.snapshot()).kinds.process.active).toBe(1)
    await terminal.terminate()
    expect((await f.budget.snapshot()).kinds.process.active).toBe(0)
  })

  it('cancels a registration with an unknown transport result before admitting another operation', async () => {
    const f = await fixture()
    let lost = false
    const { provider } = await f.mount({ receive: async (pathname, response) => {
      if (pathname !== path('request') || lost) return
      lost = true
      await response.arrayBuffer()
      throw new Error('response was lost')
    } })
    await f.grant(2)
    await expect(provider.acquire({ kind: 'model', origin: 'infrastructure' })).rejects.toThrow('response was lost')
    const lease = await provider.acquire({ kind: 'process', origin: 'infrastructure' })
    const rows = await pool.query<{ sequence: string; kind: string }>('SELECT sequence::text,kind FROM harness.node_resource_requests WHERE organization_id=$1', [f.organizationId])
    expect(rows.rows).toEqual([{ sequence: '2', kind: 'process' }])
    expect((await f.budget.snapshot()).kinds.model.active).toBe(0)
    await lease.release()
  })

  it('recovers the exact lost registration and cancellation without replaying the interrupted model call', async () => {
    const f = await fixture(), retrying = barrier(), confirmRetry = barrier()
    let registrations = 0, requests = 0, finishes = 0, dispatches = 0
    const { ctx, provider } = await f.mount({
      timing: { requestTimeoutMs: 500, cleanupTimeoutMs: 1500 },
      receive: async (pathname, response) => {
        if (pathname === path('register')) registrations++
        if (pathname === path('request') && ++requests === 1) {
          await response.arrayBuffer()
          throw new DOMException('private endpoint', 'TimeoutError')
        }
        if (pathname === path('finish')) {
          if (++finishes === 1) {
            await response.arrayBuffer()
            throw new TypeError('response lost after commit')
          }
          retrying.release()
          await confirmRetry.promise
        }
      },
    })
    const llm = new LlmRuntime(ctx)
    llm.registerAdapter(['coordinated'], new class extends LlmAdapter {
      override async *stream(): AsyncIterable<StreamChunk> {
        dispatches++
        yield { type: 'text-delta', index: 0, text: 'next' }
      }
    }())
    await f.grant(2)
    const completed = vi.spyOn(f.budget, 'finish')
    const chunks: StreamChunk[] = []
    for await (const chunk of llm.stream({ provider: 'coordinated', model: 'm', messages: [message()], resourceOrigin: 'infrastructure' })) {
      chunks.push(chunk)
    }
    expect(chunks).toMatchObject([{ type: 'finish', reason: { kind: 'error',
      failure: { code: 'RESOURCE_ADMISSION_TIMEOUT', message: 'Resource coordination timed out. Try again later.' } } }])
    await retrying.promise
    try {
      await expect(provider.acquire({ kind: 'model', origin: 'infrastructure' })).rejects.toMatchObject({ detailReason: 'accounting-unconfirmed' })
    } finally { confirmRetry.release() }
    expect(requests).toBe(1)
    expect(dispatches).toBe(0)
    expect(completed.mock.calls).toHaveLength(2)
    expect(completed.mock.calls[0]?.[1]).toEqual(completed.mock.calls[1]?.[1])
    expect(completed.mock.calls.map(call => call[2])).toEqual(['not-started', 'not-started'])
    const current = await vi.waitFor(() => provider.acquire({ kind: 'model', origin: 'infrastructure' }))
    try {
      expect(registrations).toBe(2)
      expect(requests).toBe(2)
      const { rows } = await pool.query('SELECT sequence::text FROM harness.node_resource_requests WHERE organization_id=$1', [f.organizationId])
      expect(rows).toEqual([{ sequence: '2' }])
    } finally { await current.release() }
  })

  it('reclaims the exact uncertain model reservation on shutdown after a late release was unavailable', async () => {
    const f = await fixture()
    const { provider, fiber } = await f.mount()
    await f.grant(1)
    const lease = await provider.acquire({ kind: 'model', origin: 'infrastructure' })
    await lease.uncertain()
    const finish = vi.spyOn(f.budget, 'finish').mockRejectedValueOnce(new Error('coordinator unavailable'))
    await lease.release()
    expect((await f.budget.snapshot()).kinds.model).toMatchObject({ active: 1, uncertain: 1 })
    await fiber.dispose()
    expect(finish.mock.calls).toEqual([finish.mock.calls[0], finish.mock.calls[0]])
    expect(finish.mock.calls[0]).toMatchObject([expect.anything(), { requestId: lease.operationId }, 'quiescent'])
    expect((await f.budget.snapshot()).kinds.model).toMatchObject({ active: 0, uncertain: 0 })
  })

  it('accepts a late exact completion after bounded provider disposal retains uncertainty', async () => {
    const f = await fixture()
    const { provider, fiber } = await f.mount({ timing: { requestTimeoutMs: 1000, cleanupTimeoutMs: 1200 } })
    await f.grant(2)
    const old = await provider.acquire({ kind: 'process', origin: 'infrastructure' })
    await fiber.dispose()
    expect(old.signal.aborted).toBe(true)
    expect((await f.budget.snapshot()).kinds.process).toMatchObject({ active: 1, uncertain: 1 })
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.now() + 10_000)
      const replacement = await f.mount()
      const live = await replacement.provider.acquire({ kind: 'model', origin: 'infrastructure' })
      await old.release()
      expect((await f.budget.snapshot()).kinds.process.active).toBe(0)
      expect((await f.budget.snapshot()).kinds.model.active).toBe(1)
      await live.release()
    } finally { vi.useRealTimers() }
  })

  it('finishes a completed model reply while retrying the same occupied permit after coordinator outage', async () => {
    const f = await fixture(), retried = barrier(), respond = barrier()
    const config = { requestTimeoutMs: 1000, cleanupTimeoutMs: 1500 }
    const { ctx } = await f.mount({ timing: config, modelTimings: true })
    const llm = new LlmRuntime(ctx)
    const modelAttempt = vi.fn()
    ctx.on('llm/model-attempt-timing', modelAttempt)
    let attempts = 0
    llm.registerAdapter(['budgeted'], new class extends LlmAdapter {
      override async *stream(): AsyncIterable<StreamChunk> {
        attempts++
        yield { type: 'text-delta', index: 0, text: 'complete' }
      }
    }())
    const finish = f.budget.finish.bind(f.budget)
    const completion = vi.spyOn(f.budget, 'finish').mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + config.cleanupTimeoutMs)
      throw new Error('Resource coordinator temporarily unavailable')
    }).mockImplementationOnce(async (...args) => {
      retried.release()
      await respond.promise
      await finish(...args)
    })
    await f.grant(1)
    const output = vi.spyOn(console, 'info').mockImplementation(() => {})
    const prefix = '[model-resource-finish-timing] '
    const samples = () => output.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith(prefix))
      .map((line): unknown => JSON.parse(line.slice(prefix.length)))
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const chunks: StreamChunk[] = []
      for await (const chunk of llm.stream({ provider: 'budgeted', model: 'model', messages: [message()],
        resourceOrigin: 'infrastructure' })) chunks.push(chunk)
      expect(chunks).toContainEqual({ type: 'text-delta', index: 0, text: 'complete' })
      expect(attempts).toBe(1)
      expect((await f.budget.snapshot()).kinds.model).toMatchObject({ active: 1, uncertain: 0 })
      await retried.promise
      expect(completion.mock.calls).toEqual([completion.mock.calls[0], completion.mock.calls[0]])
      expect(completion.mock.calls[0]?.[2]).toBe('quiescent')
      const { requestId } = completion.mock.calls[0]![1]
      expect(modelAttempt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ resourceOperationId: requestId }))
      const metadata = { operationId: requestId, originKind: 'runtime', outcome: 'quiescent', startedAt: expect.any(Number), elapsedMs: expect.any(Number) }
      expect(samples()).toEqual([expect.objectContaining({ ...metadata, acknowledged: false })])
      expect((samples()[0] as Record<string, unknown>).retry).toBeUndefined()
      respond.release()
      await expect.poll(samples).toEqual([
        expect.objectContaining({ ...metadata, acknowledged: false }), expect.objectContaining({ ...metadata, acknowledged: true, retry: true }),
      ])
      expect((await f.budget.snapshot()).kinds.model.active).toBe(0)
      expect(attempts).toBe(1)
    } finally { respond.release(); vi.useRealTimers(); output.mockRestore() }
  })

  it('releases the exact model reservation after a late terminal iterator acknowledgement', async () => {
    const f = await fixture(), closed = barrier()
    const { ctx } = await f.mount()
    const llm = new LlmRuntime(ctx, { streamCloseTimeoutMs: 20 })
    const close = vi.fn(async () => {
      await closed.promise
      return { done: true as const, value: undefined }
    })
    const chunk: StreamChunk = { type: 'text-delta', index: 0, text: 'partial' }
    llm.registerAdapter(['budgeted'], new class extends LlmAdapter {
      override stream(): AsyncIterable<StreamChunk> {
        return { [Symbol.asyncIterator]: () => ({ next: async () => ({ done: false, value: chunk }), return: close }) }
      }
    }())
    const finish = vi.spyOn(f.budget, 'finish')
    const iterator = llm.stream({ provider: 'budgeted', model: 'model', messages: [message()],
      resourceOrigin: 'infrastructure' })[Symbol.asyncIterator]()
    try {
      await f.grant(1)
      expect((await iterator.next()).done).toBe(false)
      await expect(iterator.return?.()).rejects.toMatchObject({ code: 'ADAPTER_CLOSE_TIMEOUT' })
      expect((await f.budget.snapshot()).kinds.model).toMatchObject({ active: 1, uncertain: 1 })
      closed.release()
      await expect.poll(async () => (await f.budget.snapshot()).kinds.model).toMatchObject({ active: 0, uncertain: 0 })
      expect(close).toHaveBeenCalledOnce()
      const [owner, { requestId, sequence }] = finish.mock.calls[0]!
      expect(finish.mock.calls).toEqual([
        [owner, expect.objectContaining({ requestId, sequence }), 'uncertain'],
        [owner, expect.objectContaining({ requestId, sequence }), 'quiescent'],
      ])
    } finally { closed.release() }
  })

  it.each(['missing', 'nonterminal'] as const)('retains model accounting when iterator cleanup is %s', async cleanup => {
    const f = await fixture()
    const { ctx } = await f.mount()
    const llm = new LlmRuntime(ctx)
    llm.registerAdapter(['budgeted'], new class extends LlmAdapter {
      override stream(): AsyncIterable<StreamChunk> {
        return { [Symbol.asyncIterator]() {
          let first = true
          const iterator: AsyncIterator<StreamChunk> = { next: async () => {
            const value: StreamChunk = first ? { type: 'block-start', index: 0, blockType: 'text' }
              : { type: 'text-delta', index: 0, text: 'partial' }
            first = false
            return { done: false, value }
          } }
          if (cleanup === 'nonterminal') iterator.return = async () => ({ done: false,
            value: { type: 'text-delta', index: 0, text: 'cleanup pending' } })
          return iterator
        } }
      }
    }())
    await f.grant(1)
    const iterator = llm.stream({ provider: 'budgeted', model: 'model', messages: [message()],
      resourceOrigin: 'infrastructure' })[Symbol.asyncIterator]()
    expect((await iterator.next()).done).toBe(false)
    await iterator.return?.()
    expect((await f.budget.snapshot()).kinds.model).toMatchObject({ active: 1, uncertain: 1 })
  })

  it('distinguishes a preceding uncertain call from normal contention and retains it through another grant', async () => {
    const f = await fixture()
    const sessionId = SessionId(await f.session(f.project))
    const input = await f.admit(sessionId, f.admin, f.project)
    const entered = await f.call('enter', { sessionId, inputId: input.inputId, messageId: input.messageId,
      contentHash: input.contentHash, currentScopeId: null }, undefined, f.project)
    expect(entered.status).toBe(200)
    const scopeId = (entered.body as { scopeId: string }).scopeId
    const { ctx, provider } = await f.mount()
    ctx.provide('executionAuthority', { current: () => ({ parentSessionId: sessionId, scopeId }) } as never)
    const acquire = () => provider.acquire({ kind: 'model', sessionId })
    const finish = vi.spyOn(f.budget, 'finish')
    await f.grant(1)
    const first = await acquire()
    try {
      await expect(acquire()).rejects.toMatchObject({ reason: 'refused', detailReason: 'nested-capacity' })
      expect(finish).not.toHaveBeenCalled()
      await first.uncertain()
      await expect(acquire()).rejects.toMatchObject({ reason: 'refused', detailReason: 'previous-uncertain', retryable: false })
      expect(finish).toHaveBeenCalledOnce()
      await f.grant(1)
      const fresh = await acquire()
      await fresh.release()
      expect((await f.budget.snapshot()).kinds.model).toMatchObject({ active: 1, uncertain: 1 })
    } finally { await first.release() }
    expect((await f.budget.snapshot()).kinds.model.active).toBe(0)
  })

  it('correlates session-scoped model admission, finish and turn-tail logs end to end', async () => {
    const f = await fixture()
    const sessionId = SessionId(await f.session(f.project))
    const input = await f.admit(sessionId, f.admin, f.project)
    const entered = await f.call('/internal/runtime/execution/enter', {
      sessionId, inputId: input.inputId, messageId: input.messageId, contentHash: input.contentHash, currentScopeId: null,
    }, undefined, f.project)
    expect(entered.status).toBe(200)
    const scopeId = (entered.body as { scopeId: string }).scopeId
    const { ctx } = await f.mount({ modelTimings: true })
    const { attachModelResourceFinishRecorder, installModelTurnTailObserver } = await import('../../packages/context/gateway-runtime/src/model-tail-timing.ts')
    attachModelResourceFinishRecorder(ctx.gatewayRuntime, installModelTurnTailObserver(ctx))
    ctx.provide('executionAuthority', {
      current: () => ({ parentSessionId: sessionId, scopeId }),
    } as never)
    const llm = new LlmRuntime(ctx)
    llm.registerAdapter(['budgeted'], new class extends LlmAdapter {
      override async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'text-delta', index: 0, text: 'hello' }
      }
    }())
    await f.grant(1)
    const output = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const sessionObj = { id: sessionId } as never
      ctx.emit('session/event', sessionObj, { type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } } as never)
      const chunks: StreamChunk[] = []
      for await (const chunk of llm.stream({ provider: 'budgeted', model: 'model', messages: [message()], sessionId })) chunks.push(chunk)
      expect(chunks).toContainEqual({ type: 'text-delta', index: 0, text: 'hello' })
      ctx.emit('session/event', sessionObj, { type: 'assistant/message', seq: 2, time: 2, data: { turn: 1, step: 1 } } as never)
      ctx.emit('session/event', sessionObj, { type: 'step/end', seq: 3, time: 3, data: { turn: 1, step: 1 } } as never)
      ctx.emit('session/event', sessionObj, { type: 'turn/end', seq: 4, time: 4, data: { turn: 1, reason: { kind: 'completed' } } } as never)
      const parse = (prefix: string) => {
        const lines = output.mock.calls.map(([line]) => String(line))
        const match = lines.find(line => line.startsWith(prefix))
        if (match === undefined) throw new Error(`missing log line ${prefix}`)
        return JSON.parse(match.slice(prefix.length)) as Record<string, unknown>
      }
      const admission = parse('[model-resource-timing] ')
      const tail = parse('[model-turn-tail-timing] ')
      expect(admission).toMatchObject({ originKind: 'session', outcome: 'granted' })
      expect(tail).toMatchObject({
        turn: 1, reason: 'completed', assistantEventType: 'assistant/message', assistantSeq: 2,
      })
      const finish = await vi.waitFor(() => parse('[model-resource-finish-timing] '))
      expect(typeof finish.startedAt).toBe('number')
      expect(finish).toMatchObject({
        operationId: admission.operationId, originKind: 'session', outcome: 'quiescent', acknowledged: true,
      })
    } finally {
      output.mockRestore()
    }
  })
})
