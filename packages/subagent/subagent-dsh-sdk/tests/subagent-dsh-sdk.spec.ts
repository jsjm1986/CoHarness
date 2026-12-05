/**
 * Keyless integration tests for the SDK subagent backend. Each spawns a REAL
 * subprocess — the SDK client package's scripted fake runtime — and drives it
 * through the REAL backend over real stdio JSON-RPC, so the handshake, the
 * turn round-trip, stop-reason mapping, cancellation, env scrubbing, and
 * quiescent disposal are all exercised end to end. No model, no key.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import SubagentRuntime, { snapshotSubagentDescriptor } from '@deepseek-ai/dsh-subagent'
import * as sdk from '../src/index.ts'
import {
  DEFAULT_DISPOSE_EOF_GRACE_MS,
  DEFAULT_DISPOSE_GRACE_MS,
  DEFAULT_INITIALIZE_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  sdkChildOutcome,
  startSdkRun,
  type SdkRunSpec,
} from '../src/run.ts'
import { provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { parentAgent } from './agent-fixture.ts'
import { ResourceAdmissionError, type ResourceRequest } from '@deepseek-ai/dsh-resource-budget'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'

const fakeRuntime = fileURLToPath(new URL('../../../sdk/client/tests/fake-runtime.ts', import.meta.url))

/** A parent Agent whose session header cwd is the effective workspace the child inherits. */
const fakeParent = parentAgent(process.cwd())

function request(ctx: Context = fakeParent.ctx, text = 'p', signal = new AbortController().signal) {
  return { label: text, prompt: [{ type: 'text' as const, text }], parent: { ...fakeParent, ctx }, signal }
}

/** Every setup() Context, disposed after each test (dispose is idempotent). */
const contexts: Context[] = []
const providers = new WeakMap<Context, Awaited<ReturnType<Context['plugin']>>>()
const homes: string[] = []
function isolatedHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'sdk-test-home-'))
  homes.push(home)
  return home
}
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

/** Mount the SDK backend pointed at the fake runtime, scripted by `fakeEnv`. */
async function setup(fakeEnv: Record<string, string> = {}, config: Partial<sdk.Config> = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  provideWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime)
  // The Config type models the post-validation shape, so the default registry
  // name is stated here; the Loader-composition fixture omits providerName and
  // exercises the schemastery default end to end.
  const fiber = await ctx.plugin(sdk, {
    providerName: 'dsh-sdk',
    dshBin: fakeRuntime,
    profile: 'sdk', patches: [], dshHome: isolatedHome(),
    provider: 'fake-provider',
    model: 'fake-model',
    env: fakeEnv,
    ...config,
  })
  providers.set(ctx, fiber)
  return ctx
}

function text(blocks: readonly { type: string; text?: string }[]): string {
  return blocks.filter(b => b.type === 'text').map(b => b.text).join('')
}

/**
 * Poll until `file` exists (the fake touches it once the probed state is
 * reached), so cancel tests wait on a CONDITION rather than an arbitrary
 * timeout. Fails loud if the child never signals readiness.
 */
async function waitForFile(file: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`fake runtime never became ready (${file})`)
    await new Promise(r => setTimeout(r, 10))
  }
}

describe('sdkChildOutcome', () => {
  it('maps each known child turn-end reason once', () => {
    expect(sdkChildOutcome({ kind: 'completed' })).toEqual({ stopReason: 'completed' })
    expect(sdkChildOutcome({ kind: 'max-tokens' })).toEqual({ stopReason: 'max-tokens' })
    expect(sdkChildOutcome({ kind: 'aborted', reason: { kind: 'user' } })).toEqual({ stopReason: 'aborted' })
    expect(sdkChildOutcome({ kind: 'aborted', reason: { kind: 'disposed' } })).toEqual({
      stopReason: 'aborted',
      diagnostic: 'Subagent failure (provider: DSH SDK; stage: session-run; category: child-disposed)',
    })
    expect(sdkChildOutcome({ kind: 'blocked' })).toEqual({ stopReason: 'refusal' })
    expect(sdkChildOutcome({ kind: 'error', error: { message: 'x', code: 'UNKNOWN' } })).toEqual({
      stopReason: 'error',
      diagnostic: 'Subagent failure (provider: DSH SDK; stage: session-run; category: child-error)',
    })
    expect(sdkChildOutcome({ kind: 'interrupted' })).toEqual({ stopReason: 'error' })
  })

  it('treats an absent or unknown reason as an error', () => {
    expect(sdkChildOutcome(undefined)).toEqual({
      stopReason: 'error',
      diagnostic: 'Subagent failure (provider: DSH SDK; stage: session-run; category: missing-terminal)',
    })
    expect(sdkChildOutcome({ kind: 'something-new' } as never)).toEqual({
      stopReason: 'error',
      diagnostic: 'Subagent failure (provider: DSH SDK; stage: session-run; category: child-unknown)',
    })
  })
})

describe('dsh-subagent-dsh-sdk provider', () => {
  it.each([undefined, ReasoningEffortId('max')])('forwards the configured reasoning effort with request override %s', async (requested) => {
    const root = isolatedHome(), record = join(root, 'initialize.jsonl')
    const ctx = await setup({ FAKE_RECORD_INIT: record }, { reasoningEffort: ReasoningEffortId('high') })
    const run = await ctx.subagents.start('dsh-sdk', { ...request(ctx),
      ...requested === undefined ? {} : { agentOptions: { reasoningEffort: requested } },
    })
    try {
      await run.result
      const lines = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
      expect(lines).toEqual([expect.objectContaining({ reasoningEffort: requested ?? 'high' })])
    } finally { await run.dispose() }
  })
  it('runs a child turn end to end with a parent-unique run id', async () => {
    const ctx = await setup({ FAKE_TEXT: 'hello from sdk child' })
    const run = await ctx.subagents.start('dsh-sdk', request(ctx, 'do X'))
    expect(run.localAgent).toBeUndefined()
    const result = await run.result
    expect(result.stopReason).toBe('completed')
    expect(text(result.output)).toBe('hello from sdk child')
    // dispose is idempotent (one memoized teardown).
    const disposal = run.dispose()
    expect(run.dispose()).toBe(disposal)
    await disposal

    const nextRun = await ctx.subagents.start('dsh-sdk', request(ctx, 'again'))
    expect(nextRun.id).not.toBe(run.id)
    await nextRun.result
    await nextRun.dispose()
    await ctx.fiber.dispose()
  })

  it('initializes the child with the configured provider/model/maxTokens and the parent cwd', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'subagent-dsh-sdk-init-'))
    const recordFile = join(tmp, 'init.jsonl')
    try {
      const ctx = await setup({ FAKE_RECORD_INIT: recordFile }, { maxTokens: 4096 })
      const run = await ctx.subagents.start('dsh-sdk', request(ctx))
      await run.result
      await run.dispose()
      const { readFileSync } = await import('node:fs')
      const records = readFileSync(recordFile, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
      expect(records).toEqual([{
        cwd: process.cwd(),
        provider: 'fake-provider',
        model: 'fake-model',
        maxTokens: 4096,
      }])
      await ctx.fiber.dispose()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('scrubs ambient credentials but forwards explicit config env', async () => {
    process.env.DSH_TEST_AMBIENT_SECRET_KEY = 'leak-me-not'
    try {
      const ctx = await setup({
        FAKE_ECHO_ENV: 'DSH_TEST_AMBIENT_SECRET_KEY,DEEPSEEK_API_KEY',
        DEEPSEEK_API_KEY: 'explicit-child-key',
        FAKE_TEXT: 'done',
      })
      const run = await ctx.subagents.start('dsh-sdk', request(ctx))
      const result = await run.result
      const answer = text(result.output)
      expect(answer).toContain('DSH_TEST_AMBIENT_SECRET_KEY=\n')
      expect(answer).toContain('DEEPSEEK_API_KEY=explicit-child-key')
      await run.dispose()
      await ctx.fiber.dispose()
    } finally {
      delete process.env.DSH_TEST_AMBIENT_SECRET_KEY
    }
  })

  it('maps a max-tokens child turn end', async () => {
    const ctx = await setup({ FAKE_REASON_KIND: 'max-tokens' })
    const run = await ctx.subagents.start('dsh-sdk', request(ctx))
    expect((await run.result).stopReason).toBe('max-tokens')
    await run.dispose()
    await ctx.fiber.dispose()
  })

  it('flattens a child turn error into stopReason error and keeps partial text', async () => {
    const ctx = await setup({ FAKE_REASON_KIND: 'error', FAKE_TEXT: 'partial answer' })
    const run = await ctx.subagents.start('dsh-sdk', request(ctx))
    const result = await run.result
    expect(result.stopReason).toBe('error')
    expect(result.diagnostic).toBe('Subagent failure (provider: DSH SDK; stage: session-run; category: child-error)')
    expect(text(result.output)).toBe('partial answer')
    await run.dispose()
    await ctx.fiber.dispose()
  })

  it('maps a blocked child turn to the shared refusal stop reason', async () => {
    const ctx = await setup({ FAKE_REASON_KIND: 'blocked' })
    const run = await ctx.subagents.start('dsh-sdk', request(ctx))
    const result = await run.result
    expect(result.stopReason).toBe('refusal')
    expect(result.diagnostic).toBeUndefined()
    await run.dispose()
    await ctx.fiber.dispose()
  })

  it('uses a fixed fallback for an unknown child terminal reason', async () => {
    const ctx = await setup({ FAKE_REASON_KIND: 'something-new' })
    const run = await ctx.subagents.start('dsh-sdk', request(ctx))
    const result = await run.result
    expect(result.stopReason).toBe('error')
    expect(result.diagnostic).toBe('Subagent failure (provider: DSH SDK; stage: session-run; category: child-unknown)')
    await run.dispose()
    await ctx.fiber.dispose()
  })

  it('classifies a malformed turn/end reason as a protocol failure', async () => {
    const ctx = await setup({ FAKE_MALFORMED_REASON: 'aborted' })
    const run = await ctx.subagents.start('dsh-sdk', request(ctx))
    const result = await run.result
    expect(result.stopReason).toBe('error')
    expect(result.diagnostic).toBe('Subagent failure (provider: DSH SDK; stage: session-run; category: protocol)')
    await run.dispose()
    await ctx.fiber.dispose()
  })

  it('classifies a turn/end with no data member as a protocol failure', async () => {
    const ctx = await setup({ FAKE_MALFORMED_REASON: 'no-data' })
    const run = await ctx.subagents.start('dsh-sdk', request(ctx))
    const result = await run.result
    expect(result.stopReason).toBe('error')
    expect(result.diagnostic).toBe('Subagent failure (provider: DSH SDK; stage: session-run; category: protocol)')
    await run.dispose()
    await ctx.fiber.dispose()
  })

  it('maps a child-side disposed abort to aborted with a child-disposed diagnostic', async () => {
    const ctx = await setup({ FAKE_REASON_KIND: 'aborted', FAKE_ABORT_REASON_KIND: 'disposed' })
    const run = await ctx.subagents.start('dsh-sdk', request(ctx))
    const result = await run.result
    expect(result.stopReason).toBe('aborted')
    expect(result.diagnostic).toBe('Subagent failure (provider: DSH SDK; stage: session-run; category: child-disposed)')
    await run.dispose()
    await ctx.fiber.dispose()
  })

  it('keeps streamed text when a malformed final message prevents completion', async () => {
    const ctx = await setup({ FAKE_MALFORMED_MESSAGE: '1', FAKE_TEXT: 'stream-only answer' })
    const run = await ctx.subagents.start('dsh-sdk', request(ctx))
    const result = await run.result

    expect(result.stopReason).toBe('error')
    expect(text(result.output)).toBe('stream-only answer')
    await run.dispose()
    await ctx.fiber.dispose()
  })

  it('keeps streamed text when the terminal message is an empty usage-only step', async () => {
    // The child streams its answer, then emits an empty-content
    // assistant/message (the harness loop appends one to host usage on a
    // max-tokens step that assembled no text blocks). The empty message is
    // not assistant output and must not erase the streamed answer.
    const ctx = await setup({ FAKE_EMPTY_MESSAGE: '1', FAKE_REASON_KIND: 'max-tokens' })
    const run = await ctx.subagents.start('dsh-sdk', request(ctx))
    const result = await run.result
    expect(result.stopReason).toBe('max-tokens')
    expect(text(result.output)).toBe('hello from fake runtime')
    await run.dispose()
    await ctx.fiber.dispose()
  })

  it('reports a settled-without-turn child as an error', async () => {
    const ctx = await setup({ FAKE_REASON_KIND: 'none' })
    const run = await ctx.subagents.start('dsh-sdk', request(ctx))
    const result = await run.result
    expect(result.stopReason).toBe('error')
    expect(result.diagnostic).toBe('Subagent failure (provider: DSH SDK; stage: session-run; category: missing-terminal)')
    await run.dispose()
    await ctx.fiber.dispose()
  })

  it('aborting the required signal settles a hung child as aborted', async () => {
    const ctx = await setup({ FAKE_HANG_PROMPT: '1' }, { disposeEofGraceMs: 200, disposeGraceMs: 200 })
    const controller = new AbortController()
    const run = await ctx.subagents.start('dsh-sdk', request(ctx, 'p', controller.signal))
    controller.abort('test')
    const result = await run.result
    expect(result.stopReason).toBe('aborted')
    // The hung child streamed nothing, so the aborted result has no output.
    expect(result.output).toEqual([])
    await run.dispose()
    await ctx.fiber.dispose()
  })

  it('cancelling between handshake and publish rejects start after reap', async () => {
    // The abort lands while the child is INSIDE initialize (ready-file
    // handshake window): the fake touches READY, we abort, then GO lets the
    // handshake complete — so the post-race `flags.cancelled` recheck must
    // reject even though the handshake itself succeeded.
    const tmp = mkdtempSync(join(tmpdir(), 'subagent-dsh-sdk-midcancel-'))
    const ready = join(tmp, 'ready')
    const go = join(tmp, 'go')
    try {
      const controller = new AbortController()
      const spec: SdkRunSpec = {
        dshBin: fakeRuntime,
        profile: 'sdk', patches: [], dshHome: isolatedHome(),
        cwd: process.cwd(),
        provider: 'p',
        model: 'm',
        env: { FAKE_INIT_READY: ready, FAKE_INIT_GO: go },
        initializeTimeoutMs: DEFAULT_INITIALIZE_TIMEOUT_MS,
        shutdownTimeoutMs: 100,
        disposeEofGraceMs: 200,
        disposeGraceMs: 200,
      }
      const pending = startSdkRun(request(undefined, 'p', controller.signal), spec)
      await waitForFile(ready)
      controller.abort('mid-handshake')
      const { writeFileSync } = await import('node:fs')
      writeFileSync(go, 'go\n')
      await expect(pending).rejects.toThrow('aborted before the SDK child started')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('does not attribute streamed text when prompt acceptance is malformed', async () => {
    // The fake streams one text-delta chunk but never returns the MessageId
    // needed to establish this run's durable inbox receipt. The text therefore
    // lies outside an owned activity interval and cannot become its output.
    const ctx = await setup({ FAKE_STREAM_THEN_MALFORMED: '1' }, { shutdownTimeoutMs: 100, disposeEofGraceMs: 200, disposeGraceMs: 200 })
    const run = await ctx.subagents.start('dsh-sdk', request(ctx))
    const result = await run.result
    expect(result.stopReason).toBe('error')
    expect(result.output).toEqual([])
    await run.dispose()
    await ctx.fiber.dispose()
  })

  it('dispose cancels a hung child locally and reaps it', async () => {
    const ctx = await setup({ FAKE_HANG_PROMPT: '1' }, { shutdownTimeoutMs: 100, disposeEofGraceMs: 200, disposeGraceMs: 200 })
    const run = await ctx.subagents.start('dsh-sdk', request(ctx))
    await run.dispose()
    expect((await run.result).stopReason).toBe('aborted')
    await ctx.fiber.dispose()
  })

  it('rejects WITHOUT spawning when the signal is already aborted', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'subagent-dsh-sdk-preabort-'))
    const sentinel = join(tmp, 'spawned')
    const sentinelBin = join(tmp, 'sentinel.mjs')
    writeFileSync(sentinelBin, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(sentinel)}, 'spawned')\n`)
    try {
      const controller = new AbortController()
      controller.abort()
      await expect(startSdkRun(
        request(undefined, 'p', controller.signal),
        // The private executable writes the sentinel immediately if spawned.
        {
          dshBin: sentinelBin, profile: 'sdk', patches: [], dshHome: isolatedHome(),
          cwd: tmp,
          provider: 'p',
          model: 'm',
          env: {},
          initializeTimeoutMs: DEFAULT_INITIALIZE_TIMEOUT_MS,
          shutdownTimeoutMs: DEFAULT_SHUTDOWN_TIMEOUT_MS,
          disposeEofGraceMs: DEFAULT_DISPOSE_EOF_GRACE_MS,
          disposeGraceMs: DEFAULT_DISPOSE_GRACE_MS,
        },
      )).rejects.toThrow('aborted before the SDK child started')
      expect(existsSync(sentinel)).toBe(false)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('rejects after reaping when the child dies before the handshake', async () => {
    const ctx = await setup({ FAKE_EXIT_BEFORE_INIT: '1', FAKE_STDERR: 'scripted boot failure' })
    const failure = await ctx.subagents.start('dsh-sdk', request(ctx)).then(
      () => { throw new Error('start unexpectedly succeeded') },
      (error: unknown) => error,
    )
    // The wire carries fixed safe facts; the raw child failure stays on the
    // cause chain for host logs rather than the model-visible message.
    expect(String(failure)).toContain('Subagent failure (provider: DSH SDK; stage: initialize; category: transport)')
    expect(String((failure as Error).cause)).toContain('exit code: 3')
    await ctx.fiber.dispose()
  })

  it('cancelling mid-handshake rejects start after reaping the child', async () => {
    const controller = new AbortController()
    const spec: SdkRunSpec = {
      dshBin: fakeRuntime,
      profile: 'sdk', patches: [], dshHome: isolatedHome(),
      cwd: process.cwd(),
      provider: 'p',
      model: 'm',
      env: { FAKE_HANG_INIT: '1' },
      initializeTimeoutMs: DEFAULT_INITIALIZE_TIMEOUT_MS,
      shutdownTimeoutMs: 100,
      disposeEofGraceMs: 200,
      disposeGraceMs: 200,
    }
    const pending = startSdkRun(request(undefined, 'p', controller.signal), spec)
    controller.abort('now')
    await expect(pending).rejects.toThrow('aborted before the SDK child started')
  })

  it('routes a post-publication child failure through onError and settles error', async () => {
    const seen: string[] = []
    const spec: SdkRunSpec = {
      dshBin: fakeRuntime,
      profile: 'sdk', patches: [], dshHome: isolatedHome(),
      cwd: process.cwd(),
      provider: 'p',
      model: 'm',
      // The fake dies as soon as the prompt arrives: FAKE_HANG_PROMPT plus a
      // short-lived process is simulated by killing via dispose below instead;
      // here use FAKE_MALFORMED to make the prompt reply violate the protocol.
      env: { FAKE_MALFORMED_PROMPT: '1' },
      initializeTimeoutMs: DEFAULT_INITIALIZE_TIMEOUT_MS,
      shutdownTimeoutMs: 100,
      disposeEofGraceMs: 200,
      disposeGraceMs: 200,
      onError: (error) => {
        seen.push(error.message)
        throw new Error('sink failure must be contained')
      },
    }
    const run = await startSdkRun(request(), spec)
    const result = await run.result
    expect(result.stopReason).toBe('error')
    expect(seen).toHaveLength(1)
    await run.dispose()
  })

  it('routes provider-level onError through ctx.logger.warn', async () => {
    const ctx = await setup({ FAKE_MALFORMED_PROMPT: '1' })
    const warnings: string[] = []
    ctx.logger.warn = ((message: unknown) => { warnings.push(String(message)) }) as typeof ctx.logger.warn
    const run = await ctx.subagents.start('dsh-sdk', request(ctx))
    expect((await run.result).stopReason).toBe('error')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('subagent-dsh-sdk "dsh-sdk": child run failed (error)')
    await run.dispose()
    await ctx.fiber.dispose()
  })

  it('registers under the configured provider name and unregisters on fiber dispose (HMR safety)', async () => {
    const ctx = new Context()
    provideWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    const fiber = await ctx.plugin(sdk, {
      providerName: 'sdk-hmr',
      dshBin: fakeRuntime,
      profile: 'sdk', patches: [], dshHome: isolatedHome(),
      provider: 'p',
      model: 'm',
      env: {},
    })
    expect(ctx.subagents.getProvider('sdk-hmr')?.name).toBe('sdk-hmr')
    expect(ctx.subagents.getProvider('sdk-hmr')?.inheritsParentContext).toBe(false)
    expect(ctx.subagents.getProvider('sdk-hmr')?.capabilities).toEqual({
      agentOptions: true,
      agentPreset: false,
      outputSchema: false,
      depthLimit: false,
    })
    await fiber.dispose()
    expect(ctx.subagents.getProvider('sdk-hmr')).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('rejects non-positive timing bounds at load', async () => {
    const ctx = new Context()
    provideWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    const base = { providerName: 'sdk', dshBin: fakeRuntime, profile: 'sdk', patches: [], dshHome: isolatedHome(), provider: 'p', model: 'm', env: {} }
    await expect(ctx.plugin(sdk, { ...base, initializeTimeoutMs: 0 })).rejects.toThrow('initializeTimeoutMs must be a positive finite number')
    await expect(ctx.plugin(sdk, { ...base, shutdownTimeoutMs: 0 })).rejects.toThrow('shutdownTimeoutMs must be a positive finite number')
    await expect(ctx.plugin(sdk, { ...base, disposeEofGraceMs: -1 })).rejects.toThrow('disposeEofGraceMs must be a positive finite number')
    await expect(ctx.plugin(sdk, { ...base, disposeGraceMs: Number.NaN })).rejects.toThrow('disposeGraceMs must be a positive finite number')
    await ctx.fiber.dispose()
  })

  it.each(['initializeTimeoutMs', 'shutdownTimeoutMs', 'disposeEofGraceMs', 'disposeGraceMs'])(
    'rejects a %s above the Node timer range at load', async (field) => {
      const ctx = new Context()
      provideWorkingDirectoryFixture(ctx)
      await ctx.plugin(SubagentRuntime)
      try {
        await expect(ctx.plugin(sdk, {
          providerName: 'sdk', dshBin: fakeRuntime, profile: 'sdk', patches: [], dshHome: isolatedHome(),
          provider: 'p', model: 'm', env: {},
          [field]: 2_147_483_648,
        })).rejects.toThrow(`${field} must be no greater than 2147483647`)
      } finally {
        await ctx.fiber.dispose()
      }
    },
  )

  it.each([0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid maxTokens %s at load',
    async (maxTokens) => {
      const ctx = new Context()
      provideWorkingDirectoryFixture(ctx)
      await ctx.plugin(SubagentRuntime)
      await expect(ctx.plugin(sdk, {
        providerName: 'sdk',
        dshBin: fakeRuntime, profile: 'sdk', patches: [], dshHome: isolatedHome(),
        provider: 'p',
        model: 'm',
        maxTokens,
        env: {},
      })).rejects.toThrow('maxTokens')
      await ctx.fiber.dispose()
    },
  )

  it.each([0, 1.5])(
    'defensively rejects invalid maxTokens %s when apply is called directly',
    async (maxTokens) => {
      const ctx = new Context()
      provideWorkingDirectoryFixture(ctx)
      await ctx.plugin(SubagentRuntime)
      expect(() => { sdk.apply(ctx, {
        providerName: 'sdk',
        dshBin: fakeRuntime, profile: 'sdk', patches: [], dshHome: isolatedHome(),
        provider: 'p',
        model: 'm',
        maxTokens,
        env: {},
        initializeTimeoutMs: DEFAULT_INITIALIZE_TIMEOUT_MS,
        shutdownTimeoutMs: DEFAULT_SHUTDOWN_TIMEOUT_MS,
        disposeEofGraceMs: DEFAULT_DISPOSE_EOF_GRACE_MS,
        disposeGraceMs: DEFAULT_DISPOSE_GRACE_MS,
      }) }).toThrow('maxTokens must be a positive safe integer')
      await ctx.fiber.dispose()
    },
  )

  it('rejects a missing request cwd at start', async () => {
    const ctx = await setup()
    await expect(ctx.subagents.start('dsh-sdk', {
      label: 'p', prompt: [{ type: 'text' as const, text: 'p' }], parent: fakeParent,
      cwd: '/nonexistent/dsh-sdk-child-workspace', signal: new AbortController().signal,
    }))
      .rejects.toThrow('Subagent failure (provider: DSH SDK; stage: initialize; category: configuration)')
    await ctx.fiber.dispose()
  })

  it('uses the request-selected directory instead of the parent session cwd', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'subagent-dsh-sdk-cwd-'))
    try {
      const ctx = await setup({ FAKE_ECHO_CWD: '1', FAKE_TEXT: 'done' })
      const run = await ctx.subagents.start('dsh-sdk', { ...request(ctx), cwd: tmp })
      const result = await run.result
      const { realpathSync } = await import('node:fs')
      expect(text(result.output)).toContain(`cwd=${realpathSync(tmp)}`)
      await run.dispose()
      await ctx.fiber.dispose()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('keeps named plugin exports with no default export (loader shape)', () => {
    expect(sdk.name).toBe('subagent-dsh-sdk')
    expect(sdk.inject).toEqual(['subagents'])
    expect(typeof sdk.apply).toBe('function')
    expect(typeof sdk.Config).toBe('function')
    expect((sdk as Record<string, unknown>).default).toBeUndefined()
  })
})


describe('managed SDK child process admission', () => {
  it('closes a completed one-shot SDK process before returning its permit without requiring caller disposal', async () => {
    const root = isolatedHome(), pidFile = join(root, 'pid'), released = Promise.withResolvers<undefined>()
    const ctx = await setup({ FAKE_PID_FILE: pidFile })
    let releases = 0
    ctx.provide('resourceBudget', { async acquire() {
      return { signal: new AbortController().signal, async release() {
        const pid = Number(readFileSync(pidFile, 'utf8'))
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
        releases += 1
        released.resolve(undefined)
      }, async uncertain() { throw new Error('Completed SDK process cleanup must be confirmed.') } }
    } })
    const run = await ctx.subagents.start('dsh-sdk', request(ctx))
    try {
      expect((await run.result).stopReason).toBe('completed')
      await released.promise
      expect(releases).toBe(1)
    } finally { await run.dispose() }
  })

  it('refuses the real SDK launch before any subprocess entrypoint executes', async () => {
    const root = isolatedHome(), marker = join(root, 'spawned'), entry = join(root, 'child.mjs')
    writeFileSync(entry, `import { writeFileSync } from 'node:fs';writeFileSync(${JSON.stringify(marker)},'spawned')\n`)
    const ctx = await setup({}, { dshBin: entry })
    let acquisitions = 0
    ctx.provide('resourceBudgetRequired', true)
    ctx.provide('resourceBudget', { async acquire() {
      acquisitions += 1
      throw new ResourceAdmissionError('refused', 'Owned SDK process budget is full.')
    } })
    await expect(ctx.subagents.start('dsh-sdk', request(ctx))).rejects.toMatchObject({ reason: 'refused' })
    expect(acquisitions).toBe(1)
    expect(existsSync(marker)).toBe(false)
  })

  it.for(['lease-withdrawal', 'provider-unload'] as const)('releases the real SDK process permit only after exit during %s', async (mode) => {
    const root = isolatedHome(), pidFile = join(root, 'pid'), cancellation = new AbortController()
    const released = Promise.withResolvers<undefined>()
    const ctx = await setup({ FAKE_PID_FILE: pidFile, FAKE_HANG_PROMPT: '1' })
    let acquisitions = 0, releases = 0, uncertain = 0
    ctx.provide('resourceBudgetRequired', true)
    ctx.provide('resourceBudget', { async acquire(input: ResourceRequest) {
      expect(input).toMatchObject({ kind: 'process', origin: 'execution', sessionId: fakeParent.id })
      acquisitions += 1
      return { signal: cancellation.signal, async release() {
        const pid = Number(readFileSync(pidFile, 'utf8'))
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
        releases += 1
        released.resolve(undefined)
      }, async uncertain() { uncertain += 1 } }
    } })
    const run = await ctx.subagents.start('dsh-sdk', request(ctx))
    try {
      const pid = Number(readFileSync(pidFile, 'utf8'))
      expect(process.kill(pid, 0)).toBe(true)
      expect(releases).toBe(0)
      if (mode === 'lease-withdrawal') cancellation.abort('Owned process permit withdrawn.')
      else {
        const provider = providers.get(ctx)
        if (provider === undefined) throw new Error('The SDK provider fiber is missing.')
        await provider.dispose()
      }
      await released.promise
      await run.dispose()
      expect((await run.result).stopReason).toBe('aborted')
      expect({ acquisitions, releases, uncertain }).toEqual({ acquisitions: 1, releases: 1, uncertain: 0 })
    } finally { await run.dispose() }
  })
})


it('refuses a retained SDK provider callback after caller cancellation', async () => {
  const ctx = await setup(), controller = new AbortController()
  const provider = ctx.subagents.getProvider('dsh-sdk')
  if (provider === undefined) throw new Error('The SDK provider is missing.')
  controller.abort('caller stopped')
  await expect(Promise.resolve().then(() => provider.start({ ...request(ctx, 'p', controller.signal), cwd: process.cwd(),
    descriptor: snapshotSubagentDescriptor({ mode: 'one-shot', provider: 'dsh-sdk' }),
  }))).rejects.toThrow('aborted before the SDK child started')
})

it('validates owned profile patch files and isolated homes before registering an SDK provider', async () => {
  const ctx = new Context(), root = isolatedHome(), patch = join(root, 'owned.patch.yml')
  contexts.push(ctx)
  provideWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime)
  const base = { providerName: 'sdk-files', profile: 'sdk', patches: [], dshHome: root, provider: 'p', model: 'm', env: {} }
  await expect(ctx.plugin(sdk, { ...base, dshHome: 'relative-home' })).rejects.toThrow('dshHome must be an absolute path')
  await expect(ctx.plugin(sdk, { ...base, patches: [join(root, 'missing.patch.yml')] })).rejects.toThrow('patches[0] must name an existing file')
  await expect(ctx.plugin(sdk, { ...base, patches: [root] })).rejects.toThrow('patches[0] must name an existing file')
  writeFileSync(patch, '# Owned empty profile patch.\n')
  const provider = await ctx.plugin(sdk, { ...base, patches: [patch] })
  expect(ctx.subagents.getProvider('sdk-files')).toBeDefined()
  await provider.dispose()
})

it('reaps an SDK-compatible transport that does not install required managed startup', async () => {
  const marker = join(isolatedHome(), 'unsupported-child.pid')
  const ctx = await setup({ FAKE_SKIP_PARENT_CONTROL: '1', FAKE_PID_FILE: marker })
  let released = false
  ctx.provide('resourceBudgetRequired', true)
  ctx.provide('resourceBudget', { async acquire() {
    return { signal: new AbortController().signal, async release() {
      const pid = Number(readFileSync(marker, 'utf8'))
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
      released = true
    }, async uncertain() { throw new Error('Unsupported transport cleanup was not confirmed.') } }
  } })
  await expect(ctx.subagents.start('dsh-sdk', request(ctx))).rejects.toThrow('stage: initialize')
  expect(released).toBe(true)
})

it('refuses an SSH-bound owner before allocating a local SDK runtime', async () => {
  const marker = join(isolatedHome(), 'ssh-owner-child.pid')
  const ctx = await setup({ FAKE_PID_FILE: marker })
  const parent = parentAgent(process.cwd(), 'ssh-owner', ctx)
  Object.defineProperty(parent.session, 'header', { value: { ...parent.session.header, sshTarget: 17 } })
  const provider = ctx.subagents.getProvider('dsh-sdk')!
  const outcome = await Promise.resolve().then(() => provider.start({ ...request(ctx), parent, cwd: process.cwd(),
    descriptor: snapshotSubagentDescriptor({ mode: 'one-shot', provider: 'dsh-sdk' }),
  })).then(async (run) => { try { await run.result } finally { await run.dispose() } }).catch((error: unknown) => error)
  expect(existsSync(marker)).toBe(false)
  expect(outcome).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' })
})
