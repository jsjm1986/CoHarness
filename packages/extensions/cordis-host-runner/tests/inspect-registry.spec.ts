import { Context, Service } from '@deepseek-ai/cordis'
import type { Fiber } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ExecutionAuthority, ExecutionState } from '@deepseek-ai/dsh-execution-authority'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import DynamicCordisRunnerService from '../src/index.ts'
import { CordisInspectRegistryService } from '../src/inspect-registry.ts'
import type { CordisInspectDelivery, CordisInspectProviderManifest, CordisInspectQueryRequest, CordisInspectRequestId } from '../src/types.ts'
import { AGENT_A, AGENT_B } from './helpers.ts'

const manifest: CordisInspectProviderManifest = {
  id: 'Service',
  description: 'Test Service provider.',
  methods: [{
    name: 'listService',
    description: 'Inspect one service.',
    inputSchema: { type: 'object', properties: { service: { type: 'string' } }, additionalProperties: false },
    outputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  }],
}
const timeout = 'Error: Service.listService: Client inspect query Service.listService timed out after 100ms. '
const failure = { ok: false, reason: 'provider-error', message: 'page failed' } as const

let ctx: Context
let fiber: Fiber
let registry: CordisInspectRegistryService
let requests: CordisInspectQueryRequest[]
let resolved: CordisInspectRequestId[]
let controllers: AbortController[]
let results: Promise<unknown>[]
let disposers: (() => void)[]

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  requests = []
  resolved = []
  controllers = []
  results = []
  disposers = []
  ctx = new Context()
  const mounted = ctx.plugin(CordisInspectRegistryService, 100)
  fiber = mounted
  await mounted
  registry = ctx.cordisInspect
  registry.syncClientManifest([manifest])
  disposers.push(ctx.on('@deepseek-ai/cordis/inspect-query', (request) => { requests.push(request) }))
  disposers.push(ctx.on('@deepseek-ai/cordis/inspect-query-resolved', (event) => { resolved.push(event.requestId) }))
})

afterEach(async () => {
  try {
    for (const controller of controllers) controller.abort()
    await Promise.allSettled(results)
    await ctx.fiber.dispose()
  } finally {
    for (const dispose of disposers) dispose()
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
})

function start() {
  const controller = new AbortController()
  controllers.push(controller)
  let settled = false
  const result = registry.query('client', 'Service', 'listService', { service: 'remote' }, AGENT_A, controller.signal).then(
    (value) => { settled = true; return { value } },
    (error: unknown) => { settled = true; return { error: String(error) } },
  )
  results.push(result)
  return { controller, result, request: requests.at(-1)!, settled: () => settled }
}

function answer(query: ReturnType<typeof start>) {
  return registry.resolveClientQuery(AGENT_A, query.request.requestId, { ok: true, data: { name: 'theme' } })
}

/** Minimal apiProxy stand-in: the registry only reads `hasLiveClient()`. */
class FakeApiProxy extends Service {
  static inject: string[] = []
  liveClients = 0
  constructor(ctx: Context) {
    super(ctx, 'apiProxy')
  }
  hasLiveClient(): boolean {
    return this.liveClients > 0
  }
}

async function connectPage(): Promise<FakeApiProxy> {
  await ctx.plugin(FakeApiProxy)
  const proxy = ctx.get('apiProxy' as string) as FakeApiProxy
  proxy.liveClients = 1
  return proxy
}

describe('Client inspect completion', () => {
  it('routes a project query to the executing member’s matching live pages', async () => {
    ctx.provide('collaborationRequired', true)
    ctx.provide('executionAuthority', {
      authorize: (_capability: string, agent: Agent): Promise<ExecutionState> => {
        const userId = agent.id === AGENT_A.id ? 7 : 8
        return Promise.resolve({ revision: '1', inputs: [], actors: [{ userId }], primaryActorUserId: userId, unverifiedHistory: false })
      },
    } as ExecutionAuthority)
    const delivered = Promise.withResolvers<CordisInspectQueryRequest>()
    const first: CordisInspectDelivery[] = [], second: CordisInspectDelivery[] = [], other: CordisInspectDelivery[] = []
    const a = ctx.cordisInspectStreams.openClient(7, (delivery) => { first.push(delivery) })
    const b = ctx.cordisInspectStreams.openClient(7, (delivery) => {
      second.push(delivery)
      if (delivery.type === 'query') delivered.resolve(delivery.request)
    })
    const foreign = ctx.cordisInspectStreams.openClient(8, (delivery) => { other.push(delivery) })
    disposers.push(a.close, b.close, foreign.close)
    const ownManifest = { ...manifest, id: 'OwnClient' }
    expect(registry.syncClientManifest([manifest], 7, a.id)).toBe(true)
    expect(registry.syncClientManifest([manifest], 7, b.id)).toBe(true)
    expect(registry.syncClientManifest([ownManifest], 8, foreign.id)).toBe(true)
    expect(registry.syncClientManifest([], 8, a.id)).toBe(false)
    expect(registry.syncClientManifest([], 7)).toBe(false)

    const controller = new AbortController()
    controllers.push(controller)
    expect((await registry.listForAgent(AGENT_A, controller.signal)).map(provider => provider.id)).toEqual(['Service'])
    expect((await registry.listForAgent(AGENT_B, controller.signal)).map(provider => provider.id)).toEqual(['OwnClient'])
    const result = registry.query('client', 'Service', 'listService', { service: 'remote' }, AGENT_A, controller.signal)
    results.push(result)
    const request = await delivered.promise
    expect(first[0]).toMatchObject({ type: 'query', request })
    expect(other).toEqual([])
    expect(requests).toEqual([])
    const outcome = { ok: true, data: { name: 'theme' } } as const
    expect(registry.resolveClientQuery(AGENT_A, request.requestId, outcome, 8, a.id)).toEqual({ accepted: false })
    a.close()
    expect(registry.resolveClientQuery(AGENT_A, request.requestId, outcome, 7, a.id)).toEqual({ accepted: false })
    expect(registry.resolveClientQuery(AGENT_A, request.requestId, outcome, 7, b.id)).toEqual({ accepted: true })
    expect(registry.resolveClientQuery(AGENT_A, request.requestId, outcome, 7, b.id)).toEqual({ accepted: false })
    await expect(result).resolves.toEqual({ name: 'theme' })
    expect(second.at(-1)).toEqual({ type: 'resolved', result: { requestId: request.requestId } })
    b.close()
    expect(await registry.listForAgent(AGENT_A, controller.signal)).toEqual([])
  })

  it('returns a result when a Client page is connected', async () => {
    await connectPage()
    registry.syncClientManifest([manifest])
    const query = start()
    expect(requests).toHaveLength(1)
    expect(answer(query)).toEqual({ accepted: true })
    expect(await query.result).toEqual({ value: { name: 'theme' } })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not dispatch a query when no Client page is connected', async () => {
    await ctx.plugin(FakeApiProxy)
    const query = start()
    expect(requests).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
    expect(await query.result).toEqual({
      error: 'Error: Client inspect query Service.listService has no connected Harness page. Open or reconnect the Harness page, then retry.',
    })
    expect(registry.list()).toHaveLength(1)
  })

  it('keeps the response deadline when the Client disconnects after dispatch', async () => {
    const proxy = await connectPage()
    const query = start()
    expect(requests).toHaveLength(1)
    proxy.liveClients = 0
    await vi.advanceTimersByTimeAsync(99)
    expect(query.settled()).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await query.result).toEqual({ error: timeout + 'Open or reconnect the Harness page, then retry.' })
    expect(answer(query)).toEqual({ accepted: false })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('returns the Client catalog failure at the deadline instead of losing it', async () => {
    const query = start()
    expect(registry.resolveClientQuery(AGENT_A, query.request.requestId, {
      ok: false, reason: 'provider-error', message: 'no catalogued Service named "remote"',
    })).toEqual({ accepted: false })
    await vi.advanceTimersByTimeAsync(99)
    expect(query.settled()).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await query.result).toEqual({ error: timeout + 'Client failure: provider-error: no catalogued Service named "remote"' })
    expect(resolved).toEqual([query.request.requestId])
    expect(answer(query)).toEqual({ accepted: false })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('allows a later successful page to win after another page fails', async () => {
    const query = start()
    expect(registry.resolveClientQuery(AGENT_A, query.request.requestId, failure)).toEqual({ accepted: false })
    await vi.advanceTimersByTimeAsync(99)
    expect(answer(query)).toEqual({ accepted: true })
    expect(await query.result).toEqual({ value: { name: 'theme' } })
    await vi.advanceTimersByTimeAsync(1000)
    expect(resolved).toEqual([query.request.requestId])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps the first failure when several pages fail', async () => {
    const query = start()
    registry.resolveClientQuery(AGENT_A, query.request.requestId, failure)
    registry.resolveClientQuery(AGENT_A, query.request.requestId, { ...failure, message: 'second failure' })
    await vi.advanceTimersByTimeAsync(100)
    expect(await query.result).toEqual({ error: timeout + 'Client failure: provider-error: page failed' })
  })

  it('retains output validation errors for timeout diagnostics', async () => {
    const query = start()
    expect(registry.resolveClientQuery(AGENT_A, query.request.requestId, { ok: true, data: {} })).toEqual({ accepted: false })
    await vi.advanceTimersByTimeAsync(100)
    expect(await query.result).toHaveProperty('error', expect.stringContaining('Client Cordis inspect Service.listService returned invalid output'))
  })

  it('accepts valid output after an invalid response', async () => {
    const query = start()
    registry.resolveClientQuery(AGENT_A, query.request.requestId, { ok: true, data: {} })
    expect(answer(query)).toEqual({ accepted: true })
    expect(await query.result).toEqual({ value: { name: 'theme' } })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ignores responses from another Agent without retaining their error', async () => {
    const query = start()
    expect(registry.resolveClientQuery(AGENT_B, query.request.requestId, failure)).toEqual({ accepted: false })
    await vi.advanceTimersByTimeAsync(100)
    expect(await query.result).toEqual({ error: timeout + 'Open or reconnect the Harness page, then retry.' })
  })

  it('ends unanswered requests and accepts a fresh retry after manifest publication', async () => {
    const first = start()
    registry.syncClientManifest([manifest])
    expect(requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(100)
    expect(await first.result).toEqual({ error: timeout + 'Open or reconnect the Harness page, then retry.' })
    const retry = start()
    expect(retry.request.requestId).not.toBe(first.request.requestId)
    expect(answer(first)).toEqual({ accepted: false })
    expect(answer(retry)).toEqual({ accepted: true })
    expect(await retry.result).toEqual({ value: { name: 'theme' } })
    expect(resolved).toHaveLength(2)
  })

  it('cancels before the deadline and removes its timer and abort listener', async () => {
    const query = start()
    const remove = vi.spyOn(query.controller.signal, 'removeEventListener')
    query.controller.abort()
    expect(await query.result).toEqual({ error: 'Error: Service.listService: Client inspect query Service.listService was cancelled' })
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    expect(vi.getTimerCount()).toBe(0)
    expect(answer(query)).toEqual({ accepted: false })
    await vi.advanceTimersByTimeAsync(100)
    expect(resolved).toEqual([query.request.requestId])
  })

  it('does not dispatch or start a timer for an already cancelled query', async () => {
    const controller = new AbortController()
    controller.abort(new Error('already cancelled'))
    await expect(registry.query('client', 'Service', 'listService', {}, AGENT_A, controller.signal)).rejects.toThrow('already cancelled')
    expect(requests).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('settles all pending requests when the registry is disposed', async () => {
    const first = start()
    const second = start()
    await fiber.dispose()
    for (const query of [first, second]) {
      expect(await query.result).toEqual({ error: 'Error: Service.listService: Client inspect registry was disposed' })
      expect(answer(query)).toEqual({ accepted: false })
    }
    expect(resolved).toEqual([first.request.requestId, second.request.requestId])
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['timeout', 'disposal'] as const)('contains throwing completion subscribers during %s', async (completion) => {
    const error = new Error('subscriber failed')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    disposers.push(ctx.on('@deepseek-ai/cordis/inspect-query-resolved', () => { throw error }))
    const queries = [start(), start()]
    if (completion === 'timeout') await vi.advanceTimersByTimeAsync(100)
    else await fiber.dispose()
    for (const query of queries) {
      expect(await query.result).toHaveProperty('error')
      expect(answer(query)).toEqual({ accepted: false })
    }
    expect(log).toHaveBeenCalledTimes(2)
    for (const [, failure] of log.mock.calls) {
      expect(failure).toBeInstanceOf(AggregateError)
      expect(failure).toMatchObject({ errors: [error] })
    }
    expect(log).toHaveBeenCalledWith('[cordis-host-runner] notifying Client inspect completion failed:', expect.any(AggregateError))
    expect(vi.getTimerCount()).toBe(0)
    expect(resolved).toHaveLength(2)
  })

  it('defaults an omitted object but validates explicit null before dispatch', async () => {
    const seen: unknown[] = []
    disposers.push(registry.register({ manifest, query: async (_method, input) => {
      seen.push(input)
      return { name: 'local' }
    } }))
    const signal = new AbortController().signal
    await registry.query('host', 'Service', 'listService', undefined, AGENT_A, signal)
    await expect(registry.query('host', 'Service', 'listService', null, AGENT_A, signal)).rejects.toThrow('rejected input')
    await expect(registry.query('client', 'Service', 'listService', null, AGENT_A, signal)).rejects.toThrow('rejected input')
    expect(seen).toEqual([{}])
    expect(requests).toEqual([])
  })

  it('leaves local Host queries outside the Client response deadline', async () => {
    disposers.push(registry.register({ manifest, query: async () => ({ name: 'local' }) }))
    await expect(registry.query('host', 'Service', 'listService', {}, AGENT_A, new AbortController().signal))
      .resolves.toEqual({ name: 'local' })
    expect(requests).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('Client inspect timeout configuration', () => {
  it('defaults to ten seconds and accepts both timer limits', () => {
    expect(DynamicCordisRunnerService.Config({}).clientInspectTimeoutMs).toBe(10_000)
    for (const clientInspectTimeoutMs of [1, 100, 2_147_483_647]) {
      expect(DynamicCordisRunnerService.Config({ clientInspectTimeoutMs }).clientInspectTimeoutMs).toBe(clientInspectTimeoutMs)
    }
  })

  it.each([0, -1, 0.5, Infinity, NaN, 2_147_483_648])('rejects invalid timer budget %s', (clientInspectTimeoutMs) => {
    expect(() => DynamicCordisRunnerService.Config({ clientInspectTimeoutMs })).toThrow()
  })
})
