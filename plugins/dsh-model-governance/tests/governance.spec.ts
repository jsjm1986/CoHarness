import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmOperationDispatch, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as Governance from '../src/index.ts'
import { UsageOutbox, type UsageRecord } from '../src/outbox.ts'
import * as ModelPolicy from '../src/policy.ts'
import * as Reload from '../src/reload.ts'

const oldHome = process.env.DSH_HOME
afterEach(() => {
  if (oldHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = oldHome
  vi.restoreAllMocks()
})

class Adapter extends LlmAdapter {
  calls = 0
  constructor(private readonly credentialSource = 'file') { super() }
  async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls++
    yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 }, credentialSource: this.credentialSource }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
async function drain(source: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const result: StreamChunk[] = []; for await (const chunk of source) result.push(chunk); return result
}
function policy(home: string, allowed: boolean, userDeclaredAllowed = false, version = 1): void {
  writeFileSync(join(home, 'model-governance.json'), JSON.stringify({ version, defaultAllowed: false,
    userDeclaredAllowed,
    models: [{ provider: 'p', model: 'm', allowed }], providers: [],
    intakeUrl: 'http://127.0.0.1:1/usage', intakeToken: 'token' }))
}

function replacePolicy(home: string, allowed: boolean): void {
  const path = join(home, 'model-governance.json')
  const temp = `${path}.tmp`
  writeFileSync(temp, JSON.stringify({ version: 1, defaultAllowed: false,
    userDeclaredAllowed: false,
    models: [{ provider: 'p', model: 'm', allowed }], providers: [],
    intakeUrl: 'http://127.0.0.1:1/usage', intakeToken: 'token' }))
  renameSync(temp, path)
}

function observeInitialRefresh(): Promise<{ refresh: () => Promise<void>; finished: Promise<void> }> {
  const initial = Promise.withResolvers<{ refresh: () => Promise<void>; finished: Promise<void> }>()
  const PolicyReloader = Reload.PolicyReloader
  vi.spyOn(Reload, 'PolicyReloader').mockImplementation(function (options: Reload.PolicyReloaderOptions) {
    return new PolicyReloader({
      ...options,
      refresh: () => {
        const finished = options.refresh()
        initial.resolve({ refresh: options.refresh, finished })
        return finished
      },
    })
  })
  return initial.promise
}

describe('instance model governance', () => {
  it.each([false, true])('denies queued model revocation with an isolated LLM=%s', async (isolated) => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-gov-queued-'))
    process.env.DSH_HOME = home
    policy(home, true)
    const ctx = new Context()
    let admitted!: () => void, allow!: () => void
    const waiting = new Promise<void>(resolve => { admitted = resolve })
    const permit = new Promise<void>(resolve => { allow = resolve })
    let released = 0
    ctx.provide('resourceBudget', { acquire: async () => {
      admitted()
      await permit
      return { signal: new AbortController().signal, release: async () => { released += 1 }, uncertain: async () => {} }
    } })
    let result: Promise<StreamChunk[]> | undefined
    try {
      await ctx.plugin(LlmRuntime)
      const modelContext = isolated ? ctx.isolate('llm') : ctx
      if (isolated) await modelContext.plugin(LlmRuntime)
      const adapter = new Adapter()
      modelContext.llm.registerAdapter(['p'], adapter)
      await ctx.plugin(Governance)
      const access = ctx.get('modelAccess')
      if (access === undefined) throw new Error('model access service missing')
      result = drain(modelContext.llm.stream({ provider: 'p', model: 'm', messages: [] }))
      await waiting
      expect(access.decide({ provider: 'p', model: 'm' }).allowed).toBe(true)
      replacePolicy(home, false)
      expect(access.decide({ provider: 'p', model: 'm' }).allowed).toBe(true)
      allow()
      const chunks = await result
      expect(adapter.calls).toBe(0)
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { failure: { code: 'MODEL_FORBIDDEN' } } })
      expect(released).toBe(1)
      const records = readdirSync(join(home, 'model-governance-outbox')).filter(name => name.endsWith('.json'))
      expect(records).toHaveLength(1)
      expect(JSON.parse(readFileSync(join(home, 'model-governance-outbox', records[0]!), 'utf8'))).toMatchObject({ status: 'denied' })
    } finally {
      allow()
      await result
      await ctx.fiber.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('fails closed on malformed policy and enforces denial before adapter dispatch', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-gov-')); process.env.DSH_HOME = home
    writeFileSync(join(home, 'model-governance.json'), '{}')
    expect(() => ModelPolicy.policyReader(join(home, 'model-governance.json')).load()).toThrow(/version/)
    policy(home, false)
    const ctx = new Context(); await ctx.plugin(LlmRuntime)
    const adapter = new Adapter(); ctx.llm.registerAdapter(['p'], adapter)
    await ctx.plugin(Governance)
    const chunks = await drain(ctx.llm.stream({ provider: 'p', model: 'm', messages: [] }))
    expect(adapter.calls).toBe(0)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { failure: { code: 'MODEL_FORBIDDEN' } } })
    expect(readdirSync(join(home, 'model-governance-outbox')).filter(name => name.endsWith('.json'))).toHaveLength(1)
    await ctx.fiber.dispose()
  })

  it.each(['in-place change', 'missing file'] as const)('denies physical dispatch on %s and admits the restored policy', async change => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-gov-dispatch-'))
    process.env.DSH_HOME = home
    const filename = join(home, 'model-governance.json')
    policy(home, true)
    const previous = readFileSync(filename)
    const send = vi.fn(async () => {})
    let mutate = true
    const adapter = new class extends LlmAdapter {
      async *stream(_options: GenerateOptions, dispatch?: LlmOperationDispatch): AsyncIterable<StreamChunk> {
        if (mutate) {
          mutate = false
          if (change === 'in-place change') policy(home, false, false, 2)
          else rmSync(filename)
        }
        if (dispatch === undefined) throw new Error('Missing physical dispatch guard')
        await dispatch(send)
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }()
    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime)
      ctx.llm.registerAdapter(['p'], adapter)
      await ctx.plugin(Governance)
      const stream = () => drain(ctx.llm.stream({ provider: 'p', model: 'm', messages: [] }))
      expect((await stream()).at(-1)).toMatchObject({ type: 'finish', reason: { failure: { code: 'MODEL_FORBIDDEN' } } })
      expect(send).not.toHaveBeenCalled()
      expect(ctx.modelAccess.decide({ provider: 'p', model: 'm' }).allowed).toBe(false)
      expect(ctx.modelProviderConfig.snapshot().revision).toBe(change === 'in-place change' ? 2 : 1)
      writeFileSync(filename, previous)
      expect((await stream()).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(send).toHaveBeenCalledOnce()
      expect(ctx.modelProviderConfig.snapshot().revision).toBe(1)
    } finally {
      await ctx.fiber.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('records usage with personal credential attribution without changing the stream', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-gov-')); process.env.DSH_HOME = home; policy(home, true, true)
    const ctx = new Context(); await ctx.plugin(LlmRuntime)
    const adapter = new Adapter(); ctx.llm.registerAdapter(['p'], adapter); await ctx.plugin(Governance)
    const chunks = await drain(ctx.llm.stream({ provider: 'p', model: 'm', messages: [] }))
    expect(chunks.map(chunk => chunk.type)).toEqual(['usage', 'finish'])
    await new Promise(resolve => setTimeout(resolve, 20))
    const file = readdirSync(join(home, 'model-governance-outbox')).find(name => name.endsWith('.json'))
    expect(file).toBeDefined()
    expect(JSON.parse(readFileSync(join(home, 'model-governance-outbox', file!), 'utf8'))).toMatchObject({
      credentialSource: 'file', credentialClass: 'personal', status: 'succeeded', usage: { inputTokens: 3, outputTokens: 2 },
    })
    await ctx.fiber.dispose()
  })

  it('records organization credentials as company usage', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-gov-')); process.env.DSH_HOME = home; policy(home, true, true)
    const ctx = new Context(); await ctx.plugin(LlmRuntime)
    const adapter = new Adapter('organization'); ctx.llm.registerAdapter(['p'], adapter); await ctx.plugin(Governance)
    await drain(ctx.llm.stream({ provider: 'p', model: 'm', messages: [] }))
    await new Promise(resolve => setTimeout(resolve, 20))
    const file = readdirSync(join(home, 'model-governance-outbox')).find(name => name.endsWith('.json'))
    expect(file).toBeDefined()
    expect(JSON.parse(readFileSync(join(home, 'model-governance-outbox', file!), 'utf8'))).toMatchObject({
      credentialSource: 'organization', credentialClass: 'company', status: 'succeeded',
    })
    await ctx.fiber.dispose()
  })

  it('records the latest durable project participant without persisting message content', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-gov-')); process.env.DSH_HOME = home; policy(home, true, false)
    const ctx = new Context(); await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['p'], new Adapter('organization')); await ctx.plugin(Governance)
    await drain(ctx.llm.stream({
      provider: 'p', model: 'm', messages: [{
        role: 'user', id: 'message-1', content: [{ type: 'text', text: 'secret text' }],
        source: { kind: 'user', participant: { userId: 7, username: 'member', displayName: 'Member', role: 'user', scope: { kind: 'project', projectId: 3, projectName: 'Project', mode: 'rw' } } },
      } as never],
    }))
    await new Promise(resolve => setTimeout(resolve, 20))
    const file = readdirSync(join(home, 'model-governance-outbox')).find(name => name.endsWith('.json'))
    expect(file).toBeDefined()
    const record = JSON.parse(readFileSync(join(home, 'model-governance-outbox', file!), 'utf8')) as Record<string, unknown>
    expect(record.actorUserId).toBe(7)
    expect(record.actorProjectId).toBe(3)
    expect(JSON.stringify(record)).not.toContain('secret text')
    await ctx.fiber.dispose()
  })

  it('does not attribute a personal participant as a shared-project actor', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-gov-')); process.env.DSH_HOME = home; policy(home, true, true)
    const ctx = new Context(); await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['p'], new Adapter('organization')); await ctx.plugin(Governance)
    await drain(ctx.llm.stream({
      provider: 'p', model: 'm', messages: [{
        role: 'user', id: 'message-personal', content: [{ type: 'text', text: 'private text' }],
        source: { kind: 'user', participant: { userId: 8, username: 'member', displayName: 'Member', role: 'user', scope: { kind: 'personal' } } },
      } as never],
    }))
    await new Promise(resolve => setTimeout(resolve, 20))
    const file = readdirSync(join(home, 'model-governance-outbox')).find(name => name.endsWith('.json'))
    expect(file).toBeDefined()
    const record = JSON.parse(readFileSync(join(home, 'model-governance-outbox', file!), 'utf8')) as Record<string, unknown>
    expect(record.actorUserId).toBeUndefined()
    expect(JSON.stringify(record)).not.toContain('private text')
    await ctx.fiber.dispose()
  })

  it('reloads a valid policy without restarting the plugin', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-gov-')); process.env.DSH_HOME = home; policy(home, false)
    const ctx = new Context(); await ctx.plugin(LlmRuntime)
    const adapter = new Adapter(); ctx.llm.registerAdapter(['p'], adapter); await ctx.plugin(Governance)
    const denied = await drain(ctx.llm.stream({ provider: 'p', model: 'm', messages: [] }))
    expect(denied.at(-1)).toMatchObject({ type: 'finish', reason: { failure: { code: 'MODEL_FORBIDDEN' } } })
    replacePolicy(home, true)
    await vi.waitFor(async () => {
      const chunks = await drain(ctx.llm.stream({ provider: 'p', model: 'm', messages: [] }))
      expect(chunks.map(chunk => chunk.type)).toEqual(['usage', 'finish'])
    }, { timeout: 10_000 })
    expect(adapter.calls).toBe(1)
    await ctx.fiber.dispose()
  })

  it('fails closed on an invalid live update and recovers on the next valid policy', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-gov-')); process.env.DSH_HOME = home; policy(home, true)
    const ctx = new Context(); await ctx.plugin(LlmRuntime)
    const adapter = new Adapter(); ctx.llm.registerAdapter(['p'], adapter); await ctx.plugin(Governance)
    const access = ctx.get('modelAccess')
    if (access === undefined) throw new Error('model access service missing')
    replacePolicy(home, true)
    // Replace the complete file so the watcher never reads an in-progress JSON document.
    const path = join(home, 'model-governance.json'); const temp = `${path}.invalid.tmp`
    writeFileSync(temp, '{}'); renameSync(temp, path)
    await vi.waitFor(() => {
      expect(access.decide({ provider: 'p', model: 'm' })).toMatchObject({
        allowed: false,
        reason: expect.stringContaining('temporarily unavailable'),
      })
    }, { timeout: 10_000 })
    replacePolicy(home, false)
    await vi.waitFor(() => {
      expect(access.decide({ provider: 'p', model: 'm' })).toMatchObject({
        allowed: false,
        reason: 'Model "p/m" is not authorized for this account.',
      })
    }, { timeout: 10_000 })
    expect(adapter.calls).toBe(0)
    await ctx.fiber.dispose()
  })

  it('serializes policy reads when a refresh request arrives during handoff', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-gov-handoff-'))
    process.env.DSH_HOME = home
    policy(home, true)
    const initial = ModelPolicy.policyReader(join(home, 'model-governance.json')).load()
    const revoked = {
      ...initial, version: 2, models: initial.models.map(model => ({ ...model, allowed: false })),
    }
    const firstStarted = Promise.withResolvers<void>()
    const secondStarted = Promise.withResolvers<void>()
    const first = Promise.withResolvers<ModelPolicy.GovernancePolicyFile>()
    const second = Promise.withResolvers<ModelPolicy.GovernancePolicyFile>()
    const read = vi.fn<() => Promise<ModelPolicy.GovernancePolicyFile>>()
      .mockImplementationOnce(() => { firstStarted.resolve(); return first.promise })
      .mockImplementationOnce(() => { secondStarted.resolve(); return second.promise })
      .mockResolvedValue(revoked)
    vi.spyOn(ModelPolicy, 'policyReader').mockReturnValue({ load: () => initial, read })
    const watcher = observeInitialRefresh()
    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime)
      const adapter = new Adapter()
      ctx.llm.registerAdapter(['p'], adapter)
      await ctx.plugin(Governance)
      const { refresh, finished } = await watcher
      await firstStarted.promise
      const queued = refresh()
      expect(refresh()).toBe(queued)

      // Arrive after the active read settles, while the next read is still pending.
      const arrival = first.promise.then(() => Promise.resolve().then(() => ({ finished: refresh() })))
      first.resolve(initial)
      await finished
      const late = await arrival
      await secondStarted.promise
      expect(read).toHaveBeenCalledTimes(2)
      expect(late.finished).toBe(queued)
      second.resolve(revoked)
      await queued

      expect(ctx.modelProviderConfig.snapshot().revision).toBe(2)
      expect(ctx.modelAccess.decide({ provider: 'p', model: 'm' }).allowed).toBe(false)
      const denied = await drain(ctx.llm.stream({ provider: 'p', model: 'm', messages: [] }))
      expect(denied.at(-1)).toMatchObject({ type: 'finish', reason: { failure: { code: 'MODEL_FORBIDDEN' } } })
      expect(adapter.calls).toBe(0)
    } finally {
      first.resolve(initial)
      second.resolve(revoked)
      await ctx.fiber.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('cancels a request waiting for policy without cancelling the shared refresh', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-gov-cancel-refresh-'))
    process.env.DSH_HOME = home
    policy(home, true)
    const initial = ModelPolicy.policyReader(join(home, 'model-governance.json')).load()
    const read = vi.fn<() => Promise<ModelPolicy.GovernancePolicyFile>>().mockResolvedValue(initial)
    vi.spyOn(ModelPolicy, 'policyReader').mockReturnValue({ load: () => initial, read })
    const watcher = observeInitialRefresh()
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<ModelPolicy.GovernancePolicyFile>()
    const ctx = new Context()
    const controller = new AbortController()
    let cancelled: Promise<StreamChunk[]> | undefined
    let peer: Promise<StreamChunk[]> | undefined
    try {
      await ctx.plugin(LlmRuntime)
      const adapter = new Adapter()
      ctx.llm.registerAdapter(['p'], adapter)
      await ctx.plugin(Governance)
      await (await watcher).finished
      read.mockImplementationOnce(() => { started.resolve(); return held.promise })
      const options = { provider: 'p', model: 'm', messages: [] }
      cancelled = drain(ctx.llm.stream({ ...options, signal: controller.signal }))
      await started.promise
      peer = drain(ctx.llm.stream(options))
      controller.abort()
      expect((await cancelled).at(-1)).toMatchObject({ type: 'finish', reason: { failure: { code: 'ABORTED' } } })
      expect(adapter.calls).toBe(0)

      held.resolve(initial)
      expect((await peer).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(adapter.calls).toBe(1)
    } finally {
      controller.abort()
      held.resolve(initial)
      await Promise.allSettled([cancelled, peer])
      await ctx.fiber.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('keeps a failed delivery on disk and drains it after restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-outbox-'))
    const first = new UsageOutbox(dir, 'http://127.0.0.1:1/usage', 't', () => {})
    first.enqueue({ eventId: 'e', occurredAt: 1, provider: 'p', model: 'm', purpose: 'assistant',
      credentialSource: 'unknown', credentialClass: 'unknown', status: 'missing-usage' })
    await new Promise(resolve => setTimeout(resolve, 30)); await first.close()
    expect(readdirSync(dir)).toContain('e.json')
    const server = createServer((_req, res) => { res.writeHead(200).end('{}') })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const second = new UsageOutbox(dir, `http://127.0.0.1:${(server.address() as AddressInfo).port}/usage`, 't', () => {})
    for (let i = 0; i < 30 && readdirSync(dir).includes('e.json'); i++) await new Promise(resolve => setTimeout(resolve, 10))
    await second.close(); await new Promise<void>(resolve => server.close(() => resolve()))
    expect(readdirSync(dir)).not.toContain('e.json')
  })

  it('keeps project billing when actor verification requires an unattributed retry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-outbox-'))
    const bodies: Array<Record<string, unknown>> = []
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array))
      const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
      bodies.push(value)
      if (value.actorUserId !== undefined) res.writeHead(400).end('{}')
      else res.writeHead(200).end('{}')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const outbox = new UsageOutbox(dir, `http://127.0.0.1:${(server.address() as AddressInfo).port}/usage`, 't', () => {})
    outbox.enqueue({ eventId: 'actor-fallback', occurredAt: 1, provider: 'p', model: 'm', purpose: 'assistant',
      actorUserId: 7, actorProjectId: 3, credentialSource: 'organization', credentialClass: 'company', status: 'succeeded' })
    for (let i = 0; i < 30 && readdirSync(dir).includes('actor-fallback.json'); i++) await new Promise(resolve => setTimeout(resolve, 10))
    await outbox.close(); await new Promise<void>(resolve => server.close(() => resolve()))
    expect(readdirSync(dir)).not.toContain('actor-fallback.json')
    expect(bodies).toHaveLength(2)
    expect(bodies[0]).toMatchObject({ actorUserId: 7, actorProjectId: 3 })
    expect(bodies[1]).not.toHaveProperty('actorUserId')
    expect(bodies[1]).not.toHaveProperty('actorProjectId')
  })
})

it('meters a Session-isolated LLM service with the runtime governance owner', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-gov-isolated-'))
  process.env.DSH_HOME = home
  policy(home, true)
  const ctx = new Context(), isolated = ctx.isolate('llm')
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(Governance)
    await isolated.plugin(LlmRuntime)
    const adapter = new Adapter('file')
    isolated.effect(() => isolated.llm.registerAdapter(['p'], adapter))
    await drain(isolated.llm.stream({ provider: 'p', model: 'm', messages: [] }))
    expect(adapter.calls).toBe(1)
    await ctx.fiber.dispose()
    const records = readdirSync(join(home, 'model-governance-outbox')).filter(name => name.endsWith('.json'))
    expect(records).toHaveLength(1)
    expect(JSON.parse(readFileSync(join(home, 'model-governance-outbox', records[0]!), 'utf8'))).toMatchObject({
      provider: 'p', model: 'm', credentialSource: 'file', credentialClass: 'personal', status: 'succeeded',
      usage: { inputTokens: 3, outputTokens: 2 },
    })
  } finally { await ctx.fiber.dispose(); rmSync(home, { recursive: true, force: true }) }
})

it('ends the active model request and commits its usage before closing the outbox', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-gov-stream-close-'))
  process.env.DSH_HOME = home
  policy(home, true)
  const ctx = new Context()
  const started = Promise.withResolvers<AbortSignal>()
  const cleaning = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const closeOutbox = vi.spyOn(UsageOutbox.prototype, 'close')
  class WaitingAdapter extends LlmAdapter {
    async *stream({ signal }: GenerateOptions): AsyncIterable<StreamChunk> {
      if (signal === undefined) throw new Error('Model lifecycle signal is missing')
      yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 }, credentialSource: 'file' }
      try {
        const cancelled = Promise.withResolvers<void>()
        signal.addEventListener('abort', () => cancelled.resolve(), { once: true })
        started.resolve(signal)
        await cancelled.promise
        signal.throwIfAborted()
      } finally {
        cleaning.resolve()
        await release.promise
      }
    }
  }

  let pending: Promise<StreamChunk[]> | undefined
  let stopping: Promise<unknown> | undefined
  try {
    await ctx.plugin(LlmRuntime)
    ctx.effect(() => ctx.llm.registerAdapter(['p'], new WaitingAdapter()))
    const governance = await ctx.plugin(Governance)
    pending = drain(ctx.llm.stream({ provider: 'p', model: 'm', messages: [] }))
    const signal = await started.promise
    stopping = governance.dispose()
    await cleaning.promise
    expect(signal.aborted).toBe(true)
    expect(closeOutbox).not.toHaveBeenCalled()
    release.resolve()
    await pending
    await stopping
    expect(closeOutbox).toHaveBeenCalledOnce()
    const dir = join(home, 'model-governance-outbox')
    const files = readdirSync(dir).filter(name => name.endsWith('.json'))
    expect(files).toHaveLength(1)
    expect(JSON.parse(readFileSync(join(dir, files[0]!), 'utf8'))).toMatchObject({
      status: 'cancelled', usage: { inputTokens: 3, outputTokens: 2 },
    })
  } finally {
    release.resolve()
    await ctx.fiber.dispose()
    await Promise.allSettled([pending, stopping])
    rmSync(home, { recursive: true, force: true })
  }
})

it('settles durable usage even when a consumer stops requesting stream chunks', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-gov-paused-stream-'))
  process.env.DSH_HOME = home
  policy(home, true)
  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime)
    ctx.effect(() => ctx.llm.registerAdapter(['p'], new Adapter()))
    const governance = await ctx.plugin(Governance)
    const iterator = ctx.llm.stream({ provider: 'p', model: 'm', messages: [] })[Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toMatchObject({ done: false, value: { type: 'usage' } })
    await governance.dispose()
    await expect(iterator.next()).resolves.toMatchObject({
      done: false, value: { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED' } } },
    })
    await expect(iterator.next()).resolves.toMatchObject({ done: true })
    const dir = join(home, 'model-governance-outbox')
    const files = readdirSync(dir).filter(name => name.endsWith('.json'))
    expect(files).toHaveLength(1)
    expect(JSON.parse(readFileSync(join(dir, files[0]!), 'utf8'))).toMatchObject({
      status: 'cancelled', usage: { inputTokens: 3, outputTokens: 2 },
    })
  } finally {
    await ctx.fiber.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

it('settles a paused request on unload after another consumer closes its stream', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-gov-sibling-stream-'))
  process.env.DSH_HOME = home
  policy(home, true)
  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime)
    const adapter = new Adapter()
    ctx.effect(() => ctx.llm.registerAdapter(['p'], adapter))
    const governance = await ctx.plugin(Governance)
    const stream = (id: string) => ctx.llm.stream({ provider: 'p', model: 'm', messages: [], sessionId: SessionId(id) })
    const paused = stream('paused')[Symbol.asyncIterator]()
    const unopened = stream('unopened')
    const dir = join(home, 'model-governance-outbox')
    const records = () => readdirSync(dir).filter(name => name.endsWith('.json'))
      .map(name => JSON.parse(readFileSync(join(dir, name), 'utf8')) as UsageRecord)
    const cancelled = { status: 'cancelled', usage: { inputTokens: 3, outputTokens: 2 } }
    try {
      await expect(paused.next()).resolves.toMatchObject({ done: false, value: { type: 'usage' } })
      for await (const chunk of stream('closed')) {
        expect(chunk.type).toBe('usage')
        break
      }
      expect(records()).toMatchObject([{ sessionId: 'closed', ...cancelled }])

      await governance.dispose()
      expect(records()).toHaveLength(2)
      expect(records()).toEqual(expect.arrayContaining([
        expect.objectContaining({ sessionId: 'closed', ...cancelled }),
        expect.objectContaining({ sessionId: 'paused', ...cancelled }),
      ]))
      expect(await drain(unopened)).toMatchObject([
        { type: 'finish', reason: { kind: 'error', failure: { code: 'MODEL_POLICY_UNAVAILABLE' } } },
      ])
      expect(adapter.calls).toBe(2)
    } finally {
      await paused.return?.()
    }
  } finally {
    await ctx.fiber.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

it('reports clearly when zero models are authorized and an unlisted fallback route is queried', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-gov-zero-models-'))
  process.env.DSH_HOME = home
  policy(home, false)
  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(Governance)
    const access = ctx.get('modelAccess')
    expect(access?.decide({ provider: 'deepseek-official', model: 'deepseek-flash' })).toEqual({
      allowed: false,
      reason: 'No models are currently authorized for this account (requested "deepseek-official/deepseek-flash" is not in the authorized catalog).',
    })
  } finally {
    await ctx.fiber.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})
