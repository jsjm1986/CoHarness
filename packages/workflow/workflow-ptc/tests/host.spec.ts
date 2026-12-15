import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { ExecutionInheritance, ExecutionInputId, ExecutionScopeId } from '@deepseek-ai/dsh-execution-authority'
import { Context } from '@deepseek-ai/cordis'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import type { PtcBindingFunction, PtcRunRequest, PtcRunResult, PtcRunSpec } from '@deepseek-ai/dsh-ptc-runtime'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import type { SubagentResult } from '@deepseek-ai/dsh-subagent'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import PtcWorkflowEngine from '../src/index.ts'
import { fakeParent } from './setup.ts'

const completed: PtcRunResult = { logs: [], value: { value: null, stopReason: 'completed', agentsStarted: 0 } }
type HostBindings = Record<string, PtcBindingFunction>

class ControlledRuntime extends PtcRuntime {
  language = 'typescript'
  readonly isolation = 'process'
  policyMode: 'read-only' | undefined = 'read-only'
  override get sandboxMode(): 'read-only' | undefined { return this.policyMode }
  execute: (spec: PtcRunSpec) => Promise<PtcRunResult> = () => Promise.resolve(completed)

  resolve(request: PtcRunRequest): PtcRunSpec {
    return { ...request, cwd: request.cwd ?? process.cwd(), timeoutMs: request.timeoutMs === undefined ? 120_000 : request.timeoutMs }
  }

  run(spec: PtcRunSpec): Promise<PtcRunResult> { return this.execute(spec) }
}

async function setup(execute?: (bindings: HostBindings, spec: PtcRunSpec) => Promise<PtcRunResult>, language = 'typescript') {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjections)
  await ctx.plugin(SandboxPolicy, { mode: 'read-only' })
  provideWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime)
  const removeProvider = ctx.subagents.registerProvider({
    name: 'stub',
    capabilities: { agentOptions: true, agentPreset: false, outputSchema: true, depthLimit: false },
    inheritsParentContext: false,
    start: async () => ({
      id: SessionId('host-child'),
      localAgent: undefined,
      result: Promise.resolve({ output: [], stopReason: 'completed' }),
      dispose: () => Promise.resolve(),
    }),
  })
  await ctx.plugin(ControlledRuntime)
  const runtime = ctx.ptcRuntime as ControlledRuntime
  runtime.language = language
  if (execute !== undefined) runtime.execute = spec => execute(spec.bindings[0]!.functions, spec)
  await ctx.plugin(PtcWorkflowEngine, { provider: 'stub' })
  const parent = fakeParent(ctx)
  const start = () => ctx.workflowEngine.start({
    script: 'return null', meta: { name: 'host-test', description: 'workflow callbacks' }, parent,
  })
  return { ctx, runtime, start, parent, removeProvider }
}

describe('workflow host callback validation', () => {
  it('confirms retained child cleanup through the original subagent service', async () => {
    let allowCleanup = false
    const f = await setup(async (bindings) => {
      await bindings.startChild!({ seq: 1, prompt: 'owned child' })
      return completed
    })
    f.removeProvider()
    let starts = 0
    f.ctx.subagents.registerProvider({ name: 'stub', inheritsParentContext: false,
      capabilities: { agentOptions: true, agentPreset: false, outputSchema: true, depthLimit: true },
      start: async () => ({ id: SessionId(`retained-child-${++starts}`), localAgent: undefined,
        result: Promise.resolve({ output: [], stopReason: 'completed' }),
        dispose: async () => { if (!allowCleanup) throw new Error('child remains live') } }) })
    const run = f.start()
    try {
      await run.result
      await expect(run.dispose()).rejects.toThrow('cleanup')
      const retained = run.retainFailedCleanup()
      allowCleanup = true
      const next = await f.ctx.subagents.start('stub', { parent: f.parent,
        signal: new AbortController().signal, prompt: [{ type: 'text', text: 'next' }] })
      await retained
      await run.retainFailedCleanup()
      await next.dispose()
      expect(starts).toBe(2)
    } finally {
      allowCleanup = true
      await run.dispose()
    }
  })

  it.each(['inheriting', 'fresh', 'removed'] as const)('refuses a %s provider change before its first child', async (change) => {
    const entered = Promise.withResolvers<undefined>(), proceed = Promise.withResolvers<undefined>()
    const f = await setup(async (bindings) => {
      entered.resolve(undefined)
      await proceed.promise
      await bindings.startChild!({ seq: 1, prompt: 'fresh child' })
      return completed
    })
    const selected = f.ctx.subagents.getProvider('stub')!
    const oldStart = vi.spyOn(selected, 'start')
    const replacementStart = vi.fn(selected.start.bind(selected))
    const replacement = { ...selected, inheritsParentContext: change === 'inheriting', start: replacementStart }
    const run = f.start()
    try {
      await entered.promise
      f.removeProvider()
      if (change !== 'removed') f.ctx.subagents.registerProvider(replacement)
      proceed.resolve(undefined)
      const result = await run.result
      expect(result.stopReason).toBe('error')
      expect(result.error).toContain('changed after workflow admission')
      expect(oldStart).not.toHaveBeenCalled()
      expect(replacementStart).not.toHaveBeenCalled()
    } finally {
      proceed.resolve(undefined)
      await run.dispose()
    }
  })

  it.each(['inheriting', 'fresh', 'removed'] as const)('finishes an owned child but refuses the next on a %s provider change', async (change) => {
    const entered = Promise.withResolvers<undefined>(), proceed = Promise.withResolvers<undefined>()
    const f = await setup(async (bindings) => {
      await bindings.startChild!({ seq: 1, prompt: 'admitted child' })
      entered.resolve(undefined)
      await proceed.promise
      await bindings.childResult!({ callId: 1 })
      await bindings.disposeChild!({ callId: 1 })
      await bindings.startChild!({ seq: 2, prompt: 'next child' })
      return completed
    })
    const selected = f.ctx.subagents.getProvider('stub')!
    const oldStart = vi.spyOn(selected, 'start')
    const replacementStart = vi.fn(selected.start.bind(selected))
    const replacement = { ...selected, inheritsParentContext: change === 'inheriting', start: replacementStart }
    const run = f.start()
    try {
      await entered.promise
      f.removeProvider()
      if (change !== 'removed') f.ctx.subagents.registerProvider(replacement)
      proceed.resolve(undefined)
      const result = await run.result
      expect(result.stopReason).toBe('error')
      expect(result.error).toContain('changed after workflow admission')
      expect(oldStart).toHaveBeenCalledOnce()
      expect(replacementStart).not.toHaveBeenCalled()
      await run.dispose()
      if (change === 'removed') f.ctx.subagents.registerProvider(replacement)
      f.runtime.execute = async (spec) => {
        await spec.bindings[0]!.functions.startChild!({ seq: 1, prompt: 'new workflow child' })
        return completed
      }
      const freshRun = f.start()
      try {
        expect((await freshRun.result).stopReason).toBe('completed')
        expect(replacementStart).toHaveBeenCalledOnce()
      } finally { await freshRun.dispose() }
    } finally {
      proceed.resolve(undefined)
      await run.dispose()
    }
  })

  it('joins cancellation with an in-flight worker child disposal', async () => {
    const entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
    let active = true
    const childDispose = vi.fn(async () => {
      entered.resolve(undefined)
      await release.promise
      active = false
    })
    const f = await setup(async (bindings) => {
      await bindings.startChild!({ seq: 1, prompt: 'owned child' })
      await bindings.disposeChild!({ callId: 1 })
      return completed
    })
    vi.spyOn(f.ctx.subagents, 'start').mockResolvedValue({
      id: SessionId('overlapping-cleanup-child'), localAgent: undefined,
      result: Promise.resolve({ output: [], stopReason: 'completed' }), dispose: childDispose,
    })
    const run = f.start()
    try {
      await entered.promise
      run.cancel('cancel during child disposal')
      let settled = false
      const stopping = run.dispose().then(() => { settled = true })
      await nextTurn()
      expect(childDispose).toHaveBeenCalledOnce()
      expect(settled).toBe(false)
      expect(active).toBe(true)
      release.resolve(undefined)
      await stopping
      expect(active).toBe(false)
      expect((await run.result).stopReason).toBe('cancelled')
    } finally {
      release.resolve(undefined)
      await run.dispose()
    }
  })

  it('retains failed child cleanup for shared disposal retries', async () => {
    const f = await setup(async (bindings) => {
      await bindings.startChild!({ seq: 1, prompt: 'owned child' })
      return completed
    })
    let allowCleanup = false, active = true
    const childDispose = vi.fn(async () => {
      if (!allowCleanup) throw new Error('child cleanup remains unconfirmed')
      active = false
    })
    vi.spyOn(f.ctx.subagents, 'start').mockResolvedValue({
      id: SessionId('cleanup-owned-child'), localAgent: undefined,
      result: Promise.resolve({ output: [], stopReason: 'completed' }), dispose: childDispose,
    })
    const run = f.start()
    try {
      expect((await run.result).stopReason).toBe('completed')
      const first = run.dispose()
      expect(run.dispose()).toBe(first)
      await expect(first).rejects.toThrow(/cleanup/i)
      expect(active).toBe(true)
      allowCleanup = true
      const retry = run.dispose()
      expect(retry).not.toBe(first)
      await retry
      expect(active).toBe(false)
      expect(run.dispose()).toBe(retry)
    } finally {
      allowCleanup = true
      await run.dispose()
      await childDispose()
    }
  })

  it('preserves a failed explicit child disposal for the next worker request', async () => {
    let allowCleanup = false, active = true
    const childDispose = vi.fn(async () => {
      if (!allowCleanup) throw new Error('child cleanup remains unconfirmed')
      active = false
    })
    const f = await setup(async (bindings) => {
      await bindings.startChild!({ seq: 1, prompt: 'owned child' })
      await expect(bindings.disposeChild!({ callId: 1 })).rejects.toThrow('child cleanup remains unconfirmed')
      expect(active).toBe(true)
      allowCleanup = true
      await bindings.disposeChild!({ callId: 1 })
      return completed
    })
    vi.spyOn(f.ctx.subagents, 'start').mockResolvedValue({
      id: SessionId('explicit-cleanup-child'), localAgent: undefined,
      result: Promise.resolve({ output: [], stopReason: 'completed' }), dispose: childDispose,
    })
    const run = f.start()
    try {
      expect((await run.result).stopReason).toBe('completed')
      expect(active).toBe(false)
      expect(childDispose).toHaveBeenCalledTimes(2)
    } finally {
      allowCleanup = true
      await run.dispose()
      await childDispose()
    }
  })

  it('runs an unconfined provider under full access without forwarding a sandbox policy', async () => {
    const { runtime, parent, start } = await setup(async (_bindings, spec) => {
      expect(spec.sandboxPolicy).toBeUndefined()
      return completed
    })
    runtime.policyMode = undefined
    setSandboxMode(parent.session, 'danger-full-access')
    const handle = start()
    try {
      expect(await handle.result).toEqual({ value: null, stopReason: 'completed', agentsStarted: 0 })
    } finally { await handle.dispose() }
  })

  it('settles a failed directory lookup when the runtime cannot confine execution', async () => {
    const { ctx, runtime, start } = await setup()
    runtime.policyMode = undefined
    const ensureDirectory = vi.spyOn(ctx.workingDirectory, 'ensure').mockRejectedValue(new Error('selected directory is unavailable'))
    const execute = vi.spyOn(runtime, 'run')
    const run = start()
    try {
      const result = await run.result
      expect(result.stopReason).toBe('error')
      expect(result.error).toContain('selected directory is unavailable')
      expect(execute).not.toHaveBeenCalled()
    } finally {
      await run.dispose()
      ensureDirectory.mockRestore()
      execute.mockRestore()
    }
  })

  it('retains its selected directory for the process when the parent moves', async () => {
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    let launched: PtcRunSpec | undefined
    const { ctx, start, parent } = await setup(async (bindings, spec) => {
      launched = spec
      entered.resolve(undefined)
      await release.promise
      await bindings.startChild!({ seq: 1, prompt: 'child' })
      return completed
    })
    const initial = `${process.cwd()}/selected`
    const ensureDirectory = vi.spyOn(ctx.workingDirectory, 'ensure').mockResolvedValue(initial)
    const childStart = vi.spyOn(ctx.subagents, 'start')
    const run = start()
    try {
      await entered.promise
      ensureDirectory.mockResolvedValue(`${process.cwd()}/later`)
      release.resolve(undefined)
      expect((await run.result).stopReason).toBe('completed')
      expect(launched?.cwd).toBe(initial)
      expect(launched?.sandboxPolicy?.workspaceRoot).toBe(parent.session.header.cwd)
      expect(childStart).toHaveBeenCalledOnce()
      // The engine resolves once at launch; startChild resolves again so the
      // child inherits the parent's directory as moved after launch.
      expect(ensureDirectory).toHaveBeenCalledTimes(2)
    } finally {
      release.resolve(undefined)
      await run.dispose()
    }
  })

  it('binds delayed worker child requests to the workflow initiator', async () => {
    const entered = Promise.withResolvers<undefined>(), resume = Promise.withResolvers<undefined>()
    const f = await setup(async (bindings) => {
      entered.resolve(undefined)
      await resume.promise
      await bindings.startChild!({ seq: 1, prompt: 'delegated after another human request' })
      return completed
    })
    const original: ExecutionInheritance = { parentSessionId: f.parent.id,
      scopeId: '10000000-0000-4000-8000-000000000001' as ExecutionScopeId,
      inputs: ['00000000-0000-4000-8000-000000000001' as ExecutionInputId], primaryActorUserId: 1, unverifiedHistory: false }
    let current = original
    const bind = vi.fn((_agent: unknown, scope: ExecutionInheritance, work: () => unknown) => {
      expect(scope).toEqual(original)
      const latest = current
      current = scope
      try { return work() } finally { current = latest }
    })
    f.ctx.provide('executionAuthority', { capture: () => current, runCaptured: bind } as never)
    const run = f.start()
    await entered.promise
    current = { ...original, primaryActorUserId: 2 }
    resume.resolve(undefined)
    try {
      expect((await run.result).stopReason).toBe('completed')
      expect(bind).toHaveBeenCalledOnce()
    } finally { await run.dispose() }
  })

  it.each([
    ['startChild', null, 'requires an object'],
    ['startChild', [], 'requires an object'],
    ['startChild', { prompt: 7 }, 'prompt must be a string'],
    ['startChild', { prompt: 'p', provider: 7 }, 'provider must be a string'],
    ['startChild', { prompt: 'p', model: false }, 'model must be a string'],
    ['progress', {}, 'requires an array of events'],
    ['progress', [{ type: 'phase', title: null }], 'phase must be a string'],
    ['progress', [{ type: 'agent-start', info: { seq: 0 } }], 'sequence must be a positive safe integer'],
    ['progress', [{ type: 'agent-end', info: { outcome: 'unknown' } }], 'invalid workflow agent outcome'],
    ['progress', [{ type: 'unknown' }], 'invalid workflow progress event'],
    ['childResult', { callId: '1' }, 'call id must be an integer'],
    ['disposeChild', { callId: 99 }, 'child call is not active'],
  ] as const)('rejects malformed %s callback data %j', async (name, input, message) => {
    const { start } = await setup(async (bindings) => {
      await expect(Promise.resolve().then(() => bindings[name]!(input))).rejects.toThrow(message)
      return completed
    })
    const handle = start()
    try { expect((await handle.result).stopReason).toBe('completed') }
    finally { await handle.dispose() }
  })

  it('does not emit duplicate agent-end notifications', async () => {
    const { ctx, start } = await setup(async (bindings) => {
      const child = await bindings.startChild!({ seq: 1, prompt: 'child' })
      const info = { seq: 1, label: 'child', childId: (child as { childId: string }).childId }
      await bindings.progress!([{ type: 'agent-start', info }])
      await bindings.progress!([{ type: 'agent-end', info: { ...info, outcome: 'failed' } }])
      await bindings.progress!([{ type: 'agent-end', info: { ...info, outcome: 'cancelled' } }])
      return completed
    })
    const ended = vi.fn()
    ctx.on('workflow/agent-end', ended)
    const handle = start()
    try {
      expect((await handle.result).stopReason).toBe('completed')
      expect(ended).toHaveBeenCalledOnce()
    } finally { await handle.dispose() }
  })

  it('requires a started child for progress and keeps the admitted child record stable', async () => {
    const { ctx, start } = await setup(async (bindings) => {
      const child = await bindings.startChild!({ seq: 1, prompt: 'child' })
      const info = { seq: 1, label: 'child', childId: (child as { childId: string }).childId }
      await expect(async () => bindings.progress!([{ type: 'agent-end', info: { ...info, outcome: 'completed' } }]))
        .rejects.toThrow('no recorded start')
      await expect(async () => bindings.progress!([{ type: 'agent-start', info: { ...info, childId: 'unknown' } }]))
        .rejects.toThrow('does not match an active child')
      await bindings.progress!([{ type: 'agent-start', info }])
      await expect(async () => bindings.progress!([{ type: 'agent-start', info }])).rejects.toThrow('already recorded')
      await bindings.progress!([{ type: 'agent-end', info: { ...info, label: 'ignored', outcome: 'completed' } }])
      return completed
    })
    const started = vi.fn(), ended = vi.fn()
    ctx.on('workflow/agent-start', started)
    ctx.on('workflow/agent-end', ended)
    const run = start()
    try {
      expect((await run.result).stopReason).toBe('completed')
      expect(started).toHaveBeenCalledOnce()
      expect(ended).toHaveBeenCalledOnce()
      expect(ended.mock.calls[0]?.[1]).toMatchObject({ label: 'child', outcome: 'completed' })
    } finally { await run.dispose() }
  })

  it('applies the deployment depth limit before admitting a workflow child', async () => {
    const { ctx, start } = await setup(async (bindings) => {
      await bindings.startChild!({ seq: 1, prompt: 'owned child' })
      return completed
    })
    vi.spyOn(ctx.subagents, 'resolveMaxDepth').mockReturnValue(0)
    const child = vi.spyOn(ctx.subagents.getProvider('stub')!, 'start')
    const run = start()
    try {
      const result = await run.result
      expect(result.stopReason).toBe('error')
      expect(result.error).toContain('subagent depth 1 exceeds maxDepth 0')
      expect(child).not.toHaveBeenCalled()
    } finally { await run.dispose() }
  })

  it.each([true, false])('carries Session cwd and an unlimited deadline with confinement capability %s', async (confined) => {
    const { ctx, runtime, parent, start } = await setup(async (bindings, spec) => {
      expect(spec.timeoutMs).toBeNull()
      expect(spec.cwd).toBe(parent.session.header.cwd)
      expect(spec.sandboxPolicy).toEqual(confined ? ctx.sandboxPolicy.resolve({ session: parent.session }) : undefined)
      expect(await bindings.begin!({})).toMatchObject({ body: 'return null', meta: { name: 'host-test' } })
      return completed
    })
    runtime.policyMode = confined ? 'read-only' : undefined
    const handle = start()
    try {
      const result = await handle.result
      expect(result.stopReason, result.error).toBe(confined ? 'completed' : 'error')
      if (!confined) expect(result.error).toContain('cannot enforce the read-only file policy')
    } finally { await handle.dispose() }
  })
})

describe('workflow runtime outcomes', () => {
  it.each([
    [null, 'requires an object'],
    [{ value: null, stopReason: 'unknown', agentsStarted: 0 }, 'invalid workflow stop reason'],
    [{ value: null, stopReason: 'cancelled', agentsStarted: -1 }, 'invalid workflow agent count'],
    [{ stopReason: 'completed', agentsStarted: 0 }, 'missing its value'],
    [{ value: null, stopReason: 'error', agentsStarted: 0, error: 5 }, 'error must be a string'],
  ] as const)('maps an invalid terminal result %j to a workflow error', async (value, message) => {
    const { start } = await setup(() => Promise.resolve({ logs: [], value }))
    const handle = start()
    try {
      const result = await handle.result
      expect(result.stopReason).toBe('error')
      expect(result.error).toContain(message)
    } finally { await handle.dispose() }
  })

  it('preserves cancellation when the runtime rejects during cancellation', async () => {
    const entered = Promise.withResolvers<undefined>()
    const failure = Promise.withResolvers<PtcRunResult>()
    const { start } = await setup(() => { entered.resolve(undefined); return failure.promise })
    const handle = start()
    try {
      await entered.promise
      handle.cancel('stop requested')
      failure.reject(new Error('execution provider failed while stopping'))
      const result = await handle.result
      expect(result.stopReason).toBe('cancelled')
      expect(result.error).toContain('stop requested')
    } finally {
      failure.reject(new Error('test cleanup'))
      await handle.dispose()
    }
  })

  it('rejects a non-TypeScript runtime while loading the workflow provider', async () => {
    await expect(setup(undefined, 'python')).rejects.toThrow('requires the Node TypeScript PTC runtime')
  })

  it('stops waiting for child output after disposal releases the child resources', async () => {
    const childResult = Promise.withResolvers<SubagentResult>()
    const disposed = vi.fn(() => Promise.resolve())
    let outputWait: Promise<unknown> | undefined
    const { ctx, start } = await setup(async (bindings) => {
      const child = await bindings.startChild!({ seq: 1, prompt: 'child' })
      outputWait = bindings.childResult!(child)
      void outputWait.catch(() => {})
      return completed
    })
    vi.spyOn(ctx.subagents.getProvider('stub')!, 'start').mockResolvedValue({
      id: SessionId('output-pending'), localAgent: undefined, result: childResult.promise, dispose: disposed,
    })
    const handle = start()
    let settled = false
    void handle.result.then(() => { settled = true })
    try {
      await new Promise(resolve => setImmediate(resolve))
      expect(settled).toBe(true)
      expect(disposed).toHaveBeenCalledOnce()
      await expect(outputWait).rejects.toBe('workflow settled')
      expect((await handle.result).stopReason).toBe('completed')
    } finally {
      childResult.resolve({ output: [], stopReason: 'aborted' })
      await handle.dispose()
    }
  })
})
