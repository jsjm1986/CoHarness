/** Workflow child ownership and progress over the shared sandboxed PTC executor. */
import { executionAuthorityOf, type ExecutionInheritance } from '@deepseek-ai/dsh-execution-authority'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-working-directory'
import type { PtcBindingFunction, PtcJsonValue, PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { SessionId } from '@deepseek-ai/dsh-session'
import type SubagentRuntime from '@deepseek-ai/dsh-subagent'
import type { SubagentProvider, SubagentRun } from '@deepseek-ai/dsh-subagent'
import { resolveChildDepth } from '@deepseek-ai/dsh-subagent'
import { assertObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import { assertNever, snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import type { WorkflowAgentEndInfo, WorkflowAgentInfo, WorkflowMeta, WorkflowResult, WorkflowRun, WorkflowRunId } from '@deepseek-ai/dsh-workflow'
import { WorkflowError } from '@deepseek-ai/dsh-workflow'
import { WORKFLOW_GUEST_SOURCE } from './guest-source.ts'
import type { WorkflowProgress } from './guest-types.ts'
import { renderThrown } from './realm.ts'
import type { ExecutionObserver } from './runtime.ts'
import type { ChildStartRequest, WorkerInit } from './types.ts'

interface ChildRecord {
  readonly callId: number
  readonly run: SubagentRun
  reportedStart: boolean
  disposal?: Promise<void>
}

const GUEST_URL = `data:text/javascript,${encodeURIComponent(WORKFLOW_GUEST_SOURCE)}`
const PROGRAM = `const { runWorkflowGuest } = await import(${JSON.stringify(GUEST_URL)}); return await runWorkflowGuest(workflowHost);`

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('workflow binding requires an object')
  return value as Record<string, unknown>
}

function text(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new Error(`workflow ${name} must be a string`)
  return value
}

function json(value: unknown): PtcJsonValue {
  const result = snapshotJsonValue(value)
  if (result === undefined) throw new Error('workflow binding value must be lossless JSON')
  return result as PtcJsonValue
}

function childRequest(value: unknown): ChildStartRequest {
  const request = object(value)
  const prompt = text(request.prompt, 'prompt')
  const provider = request.provider === undefined ? undefined : text(request.provider, 'provider')
  const model = request.model === undefined ? undefined : text(request.model, 'model')
  let schema: ObjectJsonSchema | undefined
  if (request.schema !== undefined) {
    const candidate = object(request.schema)
    assertObjectJsonSchema(candidate)
    schema = candidate
  }
  return {
    seq: agentSequence(request.seq),
    prompt,
    ...provider === undefined ? {} : { provider },
    ...model === undefined ? {} : { model },
    ...schema === undefined ? {} : { schema },
  }
}

function agentSequence(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error('workflow agent sequence must be a positive safe integer')
  }
  return value
}

function agentInfo(value: unknown): WorkflowAgentInfo {
  const info = object(value)
  return {
    seq: agentSequence(info.seq),
    label: text(info.label, 'agent label'),
    childId: SessionId(text(info.childId, 'child id')),
    ...info.phase === undefined ? {} : { phase: text(info.phase, 'agent phase') },
  }
}

function progress(value: unknown): WorkflowProgress {
  const event = object(value)
  switch (event.type) {
    case 'phase': return { type: 'phase', title: text(event.title, 'phase') }
    case 'log': return { type: 'log', message: text(event.message, 'log') }
    case 'agent-start': return { type: 'agent-start', info: agentInfo(event.info) }
    case 'agent-end': {
      const info = object(event.info)
      if (info.outcome !== 'completed' && info.outcome !== 'failed' && info.outcome !== 'cancelled') throw new Error('invalid workflow agent outcome')
      return { type: 'agent-end', info: { ...agentInfo(info), outcome: info.outcome } }
    }
    default: throw new Error('invalid workflow progress event')
  }
}

function progressBatch(value: unknown): WorkflowProgress[] {
  if (!Array.isArray(value)) throw new Error('workflow progress requires an array of events')
  return value.map(progress)
}

function workflowResult(value: unknown): WorkflowResult {
  const result = object(value)
  if (result.stopReason !== 'completed' && result.stopReason !== 'error' && result.stopReason !== 'cancelled') throw new Error('invalid workflow stop reason')
  if (!Number.isSafeInteger(result.agentsStarted) || (result.agentsStarted as number) < 0) throw new Error('invalid workflow agent count')
  if (!Object.hasOwn(result, 'value')) throw new Error('workflow result is missing its value')
  return {
    value: result.value,
    stopReason: result.stopReason,
    agentsStarted: result.agentsStarted as number,
    ...result.error === undefined ? {} : { error: text(result.error, 'error') },
  }
}

/**
 * Holder-owned workflow. Result settlement includes initial cleanup attempts;
 * public disposal confirms child cleanup and retains failures for retry.
 * Engine unload does not invalidate captured handles. Further children require
 * the admitted provider instance to remain registered.
 */
export class PtcWorkflowRun implements WorkflowRun {
  readonly result: Promise<WorkflowResult>
  private readonly controller = new AbortController()
  private readonly executionScope: ExecutionInheritance | undefined
  private readonly reservedSequences = new Set<number>()
  private readonly children = new Map<number, ChildRecord>()
  private readonly pending = new Set<Promise<unknown>>()
  private readonly liveAgents = new Map<number, WorkflowAgentInfo>()
  private terminal = false
  private cancelReason: string | undefined
  private disposed: Promise<void> | undefined
  private readonly externalAbort: () => void
  private readonly cwd: Promise<string>
  private readonly releaseIdle: () => void

  constructor(
    private readonly ctx: Context,
    private readonly subagents: SubagentRuntime,
    private readonly runtime: PtcRuntime,
    readonly id: WorkflowRunId,
    readonly meta: WorkflowMeta,
    private readonly parent: Agent,
    private readonly init: WorkerInit,
    private readonly provider: SubagentProvider,
    private readonly policy: SandboxExecutionPolicy,
    private readonly observer: ExecutionObserver,
    private readonly signal?: AbortSignal,
  ) {
    this.executionScope = executionAuthorityOf(ctx)?.capture(parent)
    this.externalAbort = () => { this.cancel('workflow signal aborted') }
    if (signal?.aborted) this.externalAbort()
    else signal?.addEventListener('abort', this.externalAbort, { once: true })
    this.cwd = ctx.workingDirectory.ensure(parent, this.controller.signal)
    const busy = (): boolean => !this.terminal || this.pending.size > 0 || this.children.size > 0
    const releaseRuntime = ctx[Context.root].on('runtime/idle-release-check', () => busy() ? 'busy' : undefined, { global: true })
    const releaseAgent = ctx[Context.root].on('agent/idle-release-check', ({ agent }) =>
      agent === parent && busy() ? 'busy' : undefined, { global: true })
    this.releaseIdle = () => { releaseRuntime(); releaseAgent() }
    // Consumers attach durable run recording after start() returns.
    this.result = Promise.resolve().then(() => this.drive()).finally(() => { this.releaseIdleIfSettled() })
  }

  /**
   * Stop the script and abort pending and published children.
   * @param reason - Human-readable cancellation cause; the first request wins.
   */
  cancel(reason = 'workflow cancelled'): void {
    if (this.terminal || this.cancelReason !== undefined) return
    this.cancelReason = reason
    this.controller.abort(reason)
    for (const record of this.children.values()) this.requestChildDisposal(record)
  }

  /**
   * Cancel unfinished work and await the program and child cleanup.
   * @returns the shared cleanup attempt; a rejected attempt can be retried.
   */
  dispose(): Promise<void> {
    this.cancel('workflow disposed')
    return this.disposed ??= this.result.then(async () => {
      const settled = await Promise.allSettled([...this.children.values()].map(record => this.disposeChild(record)))
      const errors = settled.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : [])
      if (errors.length > 0) throw new AggregateError(errors, 'Workflow child cleanup failed.')
    }).catch((error: unknown) => { this.disposed = undefined; throw error })
  }

  retainFailedCleanup(): Promise<void> {
    return Promise.all([...this.children.values()].map(record =>
      this.subagents.retainFailedCleanup(this.parent, record.run))).then(() => this.dispose())
  }

  private requireActive(): void {
    this.controller.signal.throwIfAborted()
  }

  private track<T>(task: Promise<T>): Promise<T> {
    this.pending.add(task)
    const settled = (): void => { this.pending.delete(task); this.releaseIdleIfSettled() }
    void task.then(settled, settled)
    return task
  }

  private releaseIdleIfSettled(): void {
    if (this.terminal && this.pending.size === 0 && this.children.size === 0) this.releaseIdle()
  }

  private bindings(): Record<string, PtcBindingFunction> {
    return {
      begin: () => { this.requireActive(); return Promise.resolve(json(this.init)) },
      startChild: value => this.track(this.startChild(childRequest(value))),
      childResult: value => this.track(this.childResult(this.child(value))),
      disposeChild: async (value) => { await this.disposeChild(this.child(value)); return null },
      progress: (value) => {
        for (const event of progressBatch(value)) this.onProgress(event)
        return Promise.resolve(null)
      },
    }
  }

  private child(value: unknown): ChildRecord {
    this.requireActive()
    const callId = object(value).callId
    if (!Number.isSafeInteger(callId)) throw new Error('workflow child call id must be an integer')
    const record = this.children.get(callId as number)
    if (record === undefined) throw new Error('workflow child call is not active')
    return record
  }

  private async startChild(request: ChildStartRequest): Promise<PtcJsonValue> {
    this.requireActive()
    const callId = request.seq
    if (callId > this.init.limits.maxTotalAgents || this.reservedSequences.has(callId)) {
      throw new Error('workflow child sequence is unavailable in this run')
    }
    this.reservedSequences.add(callId)
    const start = () => {
      this.requireActive()
      if (this.subagents.getProvider(this.provider.name) !== this.provider) {
        throw new WorkflowError(`subagent provider "${this.provider.name}" changed after workflow admission; start a new workflow`, 'AGENT_START')
      }
      const maxDepth = this.subagents.resolveMaxDepth()
      resolveChildDepth(this.parent, maxDepth)
      return this.subagents.start(this.provider.name, {
        prompt: [{ type: 'text', text: request.prompt }],
        parent: this.parent,
        signal: this.controller.signal,
        ...this.provider.capabilities.depthLimit && maxDepth !== undefined ? { maxDepth } : {},
        ...request.schema === undefined ? {} : { outputSchema: request.schema },
        ...request.provider === undefined && request.model === undefined ? {} : {
          agentOptions: {
            ...request.provider === undefined ? {} : { provider: request.provider },
            ...request.model === undefined ? {} : { model: request.model },
          },
        },
      })
    }
    const authority = executionAuthorityOf(this.ctx)
    const run = await (authority === undefined || this.executionScope === undefined ? start()
      : authority.runCaptured(this.parent, this.executionScope, start))
    const record: ChildRecord = { callId, run, reportedStart: false }
    this.children.set(callId, record)
    // A provider can publish after the signal fired while startup was pending.
    if (this.controller.signal.aborted) {
      await this.disposeChild(record)
      throw new Error('workflow child started after cancellation')
    }
    return { callId, childId: run.id }
  }

  private async childResult(record: ChildRecord): Promise<PtcJsonValue> {
    const signal = this.controller.signal
    signal.throwIfAborted()
    const aborted = Promise.withResolvers<never>()
    const onAbort = (): void => { aborted.reject(signal.reason) }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      const result = await Promise.race([record.run.result, aborted.promise])
      return json({
        output: result.output,
        stopReason: result.stopReason,
        ...result.structured === undefined ? {} : { structured: result.structured },
      })
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  private disposeChild(record: ChildRecord): Promise<void> {
    if (record.disposal !== undefined) return record.disposal
    const disposal = Promise.resolve().then(() => record.run.dispose()).then(() => {
      this.children.delete(record.callId)
    }, (error: unknown) => {
      delete record.disposal
      throw error
    })
    record.disposal = disposal
    return this.track(disposal)
  }

  /** Retain failed cleanup for the run's holder while cancellation proceeds. */
  private requestChildDisposal(record: ChildRecord): void {
    void this.disposeChild(record).catch((error: unknown) => {
      this.ctx.logger.warn(`workflow-ptc: child dispose failed: ${renderThrown(error)}`)
    })
  }

  private onProgress(event: WorkflowProgress): void {
    this.requireActive()
    switch (event.type) {
      case 'phase': this.observer.phase(event.title); break
      case 'log': this.observer.log(event.message); break
      case 'agent-start': {
        const child = this.progressChild(event.info)
        if (child.reportedStart) throw new Error('workflow child start was already recorded')
        child.reportedStart = true
        const info = { ...event.info, childId: child.run.id }
        this.liveAgents.set(info.seq, info)
        this.observer.agentStart(info)
        break
      }
      case 'agent-end': {
        const child = this.progressChild(event.info)
        if (!child.reportedStart) throw new Error('workflow child has no recorded start')
        const info = this.liveAgents.get(event.info.seq)
        if (info !== undefined) this.endAgent({ ...info, outcome: event.info.outcome })
        break
      }
      /* v8 ignore next -- progress() validates the closed message union before dispatch. */
      default: assertNever(event, 'workflow progress')
    }
  }

  private progressChild(info: WorkflowAgentInfo): ChildRecord {
    const child = this.children.get(info.seq)
    if (child === undefined || child.run.id !== info.childId) {
      throw new Error('workflow child progress does not match an active child in this run')
    }
    return child
  }

  private endAgent(info: WorkflowAgentEndInfo): void {
    if (!this.liveAgents.delete(info.seq)) return
    this.observer.agentEnd(info)
  }

  private cancelled(): WorkflowResult {
    return { value: null, stopReason: 'cancelled', error: `workflow run cancelled: ${this.cancelReason}`, agentsStarted: this.reservedSequences.size }
  }

  private async drive(): Promise<WorkflowResult> {
    let result: WorkflowResult
    try {
      const cwd = await this.cwd
      this.requireActive()
      if (this.runtime.sandboxMode === undefined && this.policy.mode !== 'danger-full-access') {
        throw new Error(`workflow runtime cannot enforce the ${this.policy.mode} file policy`)
      }
      const outcome = await this.runtime.run(this.runtime.resolve({
        program: {
          'function-body': PROGRAM,
          'scoped-repl': `await (async () => {\n${PROGRAM}\n})()`,
          repl: `await (async () => {\n${PROGRAM}\n})()`,
          script: `(async () => {\n${PROGRAM}\n})()`,
        }[this.runtime.programFormat],
        bindings: [{ global: 'workflowHost', functions: this.bindings() }],
        cwd,
        ...this.runtime.sandboxMode === undefined ? {} : { sandboxPolicy: this.policy },
        timeoutMs: null,
        signal: this.controller.signal,
      }))
      this.terminal = true
      if (this.cancelReason !== undefined) result = this.cancelled()
      else if (outcome.error !== undefined) result = { value: null, stopReason: 'error', error: `workflow execution failed (${outcome.error.kind}): ${outcome.error.message}`, agentsStarted: this.reservedSequences.size }
      else result = workflowResult(outcome.value)
    } catch (error: unknown) {
      this.terminal = true
      result = this.cancelReason === undefined
        ? { value: null, stopReason: 'error', error: renderThrown(error), agentsStarted: this.reservedSequences.size }
        : this.cancelled()
    } finally {
      this.terminal = true
      this.signal?.removeEventListener('abort', this.externalAbort)
      this.controller.abort('workflow settled')
      // Disposing published children releases binding waits; pending starts may publish more.
      for (const record of this.children.values()) this.requestChildDisposal(record)
      while (this.pending.size > 0) await Promise.allSettled([...this.pending])
      for (const info of this.liveAgents.values()) this.endAgent({ ...info, outcome: 'cancelled' })
    }
    return result
  }
}
