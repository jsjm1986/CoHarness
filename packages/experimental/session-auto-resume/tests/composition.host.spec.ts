/**
 * The bundle's shipped patch composes through the profile patch path and the
 * Loader with real storage, Session persistence and projections, the production
 * Session controller, and the production agent loop: one Host run leaves a
 * Turn open, the next run resumes it with the continuation request, including
 * after a crash that left the stored Turn without its `turn/end`.
 */
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { bundlePatchPaths, loadOverlayPatches, mountRootInclude } from '@deepseek-ai/dsh-app-boot'
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as SessionAutoResume from '../src/index.ts'
import { autoResumeDomain, CONTINUATION_TEXT } from '../src/domain.ts'
import type { SessionAutoResumeView } from '../src/types.ts'

const SESSION = SessionId('interrupted-session')
const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url))
/**
 * Budget for the settle flag and marker to be committed. Loaded Windows
 * coverage workers delay those publishes behind the agent's synchronous
 * `running` event.
 */
const STORED_STATE_TIMEOUT_MS = 15_000
/** Per-test budget covering the waits one composition case performs: 15 s for the stored state and 10 s for restoration. */
const COMPOSITION_TEST_TIMEOUT_MS = 45_000
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** The patch files the package manifest ships as its bundle, parsed as the profile composer parses them. */
async function shippedPatches() {
  const manifest = JSON.parse(await readFile(join(PACKAGE_DIR, 'package.json'), 'utf8')) as { dsh: { bundle: { patch: string } } }
  return bundlePatchPaths(PACKAGE_DIR, manifest.dsh.bundle).flatMap(file => loadOverlayPatches('session-auto-resume spec', file))
}

/** One Host run over shared roots. */
async function boot(root: string, adapter: MockAdapter, settleMs: number) {
  const ctx = new Context()
  const workspace = join(root, 'workspace')
  await mkdir(workspace, { recursive: true })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(JsonlPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await mountAgentLoopTestHarness(ctx)
  ctx.llm.registerAdapter(['mock'], adapter)
  await ctx.plugin(TypertRegistry)
  ctx.provide('sessionController', {
    async resolveAgent(id) {
      const current = ctx.agents.get(id)
      if (current) return { agent: current }
      const handle = await ctx.agents.resume({ resumeSessionId: id, agentOptions: { provider: 'mock', model: 'mock' } })
      cleanups.push(() => handle.dispose())
      return { agent: handle.agent }
    },
  })
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-storage'",
    "- name: '@deepseek-ai/dsh-storage-json'",
    '  config:',
    `    root: ${JSON.stringify(join(root, 'storage'))}`,
    "- name: '@deepseek-ai/dsh-storage-domain'",
    '  config:',
    '    backend: json',
    '',
  ].join('\n'))
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-storage', Storage],
    ['@deepseek-ai/dsh-storage-json', StorageJson],
    ['@deepseek-ai/dsh-storage-domain', StorageDomain],
    ['@deepseek-ai/dsh-experimental-session-auto-resume', SessionAutoResume],
  ])
  ctx.loader.internal = {
    version: 'v2',
    import(specifier: string) {
      if (!modules.has(specifier)) return Promise.reject(new Error(`unexpected Loader import: ${specifier}`))
      return Promise.resolve(modules.get(specifier))
    },
  } as never
  // The shipped bundle layer, then a user override of the row's config, as a profile composes them.
  await mountRootInclude(ctx, configPath, [...await shippedPatches(), { id: 'session-auto-resume', config: { settleMs, policy: 'resume' } }])
  await ctx.loader.await()
  const stop = async (): Promise<void> => { await ctx.fiber.dispose() }
  cleanups.push(stop)
  return { ctx, stop, workspace }
}

function idle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') { dispose(); resolve() }
    })
  })
}

function frames(ctx: Context) {
  const controller = new AbortController()
  const seen: SessionAutoResumeView[] = []
  void (async () => { for await (const view of ctx.sessionAutoResume.watch(controller.signal)) seen.push(view) })()
  cleanups.push(() => { controller.abort(); return Promise.resolve() })
  return () => seen.at(-1)
}

const text = (content: readonly ContentBlock[]): string => content.map(block => block.type === 'text' ? block.text : block.type).join('')

/** Run one Host whose Session stays in its model request until the Host stops. */
async function interruptedRun(root: string, settleMs: number, beforeRequest = false, crashRoot?: string): Promise<void> {
  const first = await boot(root, new MockAdapter(['hang']), settleMs)
  const domain = first.ctx.storageDomain.get(autoResumeDomain.name)
  if (domain === undefined) throw new Error('the first Host has no open session auto-resume domain')
  const handle = await first.ctx.agents.create({ sessionId: SESSION, meta: { cwd: first.workspace }, agentOptions: { provider: 'mock', model: 'mock' } })
  cleanups.push(() => handle.dispose())
  const requested = new Promise<void>((resolve) => {
    const dispose = first.ctx.on('agent/status', ({ status }) => { if (status === 'running') { dispose(); resolve() } })
  })
  if (beforeRequest) {
    first.ctx.on('agent/message-entered', async ({ agent }) => { agent.cancel({ kind: 'disposed' }) })
  }
  handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Write the release notes' }], source: { kind: 'user' } }))
  await requested
  if (beforeRequest) {
    await handle.agent.whenIdle()
    expect(await first.ctx.sessions.flush(handle.agent.session)).toBe(true)
    await vi.waitFor(() => { expect(domain.table('running').get(SESSION)).toHaveProperty('readyInput') })
  }
  // Stopping drops queued writes, so wait until the settle flag and the Turn's marker are committed: the domain
  // changes a record only after the backend has replaced the unit file. The file stays unread while the Host runs,
  // because on Windows Node's rename fails with EPERM instead of replacing a file that any handle holds open.
  await vi.waitFor(() => {
    expect(domain.global.get()).toEqual({ settled: settleMs === 0 })
    expect(domain.table('running').get(SESSION)).toBeDefined()
  }, { timeout: STORED_STATE_TIMEOUT_MS })
  if (crashRoot !== undefined) {
    // Capture only committed bytes in an independent root, before shutdown appends its end marker.
    expect(await first.ctx.sessions.flush(handle.agent.session)).toBe(true)
    await cp(join(root, 'sessions'), join(crashRoot, 'sessions'), {
      recursive: true,
      filter: file => !file.endsWith('.lock'),
    })
    await cp(join(root, 'storage'), join(crashRoot, 'storage'), { recursive: true })
  }
  await first.stop()
  // No writer remains, so the published unit file holds the state the next Host reads.
  const stored = await readFile(join(root, 'storage', `${autoResumeDomain.name}.json`), 'utf8')
  expect(stored).toMatch(new RegExp(`"settled":\\s*${String(settleMs === 0)}`))
  expect(stored).toContain(SESSION)
}

it('continues once after orderly disposal before the first model request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-auto-resume-loader-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  await interruptedRun(root, 0, true)

  const adapter = new MockAdapter([textResponse('Continuing the release notes.')])
  const second = await boot(root, adapter, 60_000)
  const latest = frames(second.ctx)
  await vi.waitFor(() => { expect(latest()?.items).toEqual([{ sessionId: SESSION, status: 'resumed' }]) }, { timeout: 10_000 })
  const agent = second.ctx.agents.get(SESSION)
  if (agent === undefined) throw new Error('the resumed Session has no live Agent')
  if (agent.status !== 'idle') await idle(second.ctx, agent)

  expect(adapter.requests).toHaveLength(1)
  // Runtime context from the working-directory service is another producer's input.
  const users = adapter.requests[0]!.messages.filter(message => message.role === 'user' && message.source?.kind !== 'runtime-context')
  expect(users.map(message => [message.source?.kind, text(message.content)])).toEqual([
    ['user', 'Write the release notes'],
    ['session-auto-resume', CONTINUATION_TEXT],
  ])
  const events = agent.session.snapshotEvents()
  const continuation = events.find(event => event.type === 'user/message' && event.data.source.kind === 'session-auto-resume')
  expect(continuation).toBeDefined()
  expect(events.filter(event => event.type === 'turn/end').map(event => event.data.reason.kind)).toEqual(['aborted', 'completed'])
}, COMPOSITION_TEST_TIMEOUT_MS)

it('resumes a Session whose stored Turn a crash left open', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-auto-resume-loader-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const previous = await mkdtemp(join(tmpdir(), 'dsh-session-auto-resume-previous-'))
  cleanups.push(() => rm(previous, { recursive: true, force: true }))
  await interruptedRun(previous, 0, false, root)

  const adapter = new MockAdapter([textResponse('Continuing after the crash.')])
  const second = await boot(root, adapter, 60_000)
  const latest = frames(second.ctx)
  await vi.waitFor(() => { expect(latest()?.items).toEqual([{ sessionId: SESSION, status: 'awaiting-decision' }]) })
  expect(adapter.requests).toHaveLength(0)
  second.ctx.sessionAutoResume.decide({ resume: [SESSION], dismiss: [] })
  second.ctx.sessionAutoResume.decide({ resume: [SESSION], dismiss: [] })
  await vi.waitFor(() => { expect(latest()?.items).toEqual([{ sessionId: SESSION, status: 'resumed' }]) }, { timeout: 10_000 })
  const agent = second.ctx.agents.get(SESSION)
  if (agent === undefined) throw new Error('the resumed Session has no live Agent')
  if (agent.status !== 'idle') await idle(second.ctx, agent)
  const events = agent.session.snapshotEvents()
  // Opening the Session closed the crashed Turn as interrupted, which the projection reported before the continuation.
  expect(events.filter(event => event.type === 'turn/end').map(event => event.data.reason.kind)).toEqual(['interrupted', 'completed'])
  expect(adapter.requests).toHaveLength(1)
  expect(events.some(event => event.type === 'user/message' && event.data.source.kind === 'session-auto-resume')).toBe(true)
}, COMPOSITION_TEST_TIMEOUT_MS)

it('asks before resuming after a run that stopped before settling', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-auto-resume-loader-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  await interruptedRun(root, 60_000)

  const adapter = new MockAdapter([textResponse('Continuing after the decision.')])
  const second = await boot(root, adapter, 60_000)
  const latest = frames(second.ctx)
  await vi.waitFor(() => {
    expect(latest()).toMatchObject({ previousRun: 'unsettled', items: [{ sessionId: SESSION, status: 'awaiting-decision' }] })
  }, { timeout: 10_000 })
  expect(adapter.requests).toEqual([])
  second.ctx.sessionAutoResume.decide({ resume: [SESSION], dismiss: [] })
  await vi.waitFor(() => { expect(latest()?.items).toEqual([{ sessionId: SESSION, status: 'resumed' }]) }, { timeout: 10_000 })
  await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
}, COMPOSITION_TEST_TIMEOUT_MS)
