/** Keyless Loader integration backed by a disposable PostgreSQL Gateway. */
import { fork, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context, type Plugin } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import Schedule from '@deepseek-ai/dsh-schedule'
import GatewayRuntime, { GATEWAY_PRINCIPAL_HEADER, type GatewayRuntimeCredential } from '@deepseek-ai/dsh-gateway-runtime'
import GatewayResourceBudget from '@deepseek-ai/dsh-gateway-runtime/resource-budget'
import LlmRuntime, { createUserMessage, LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PermissionPresets, { AUTO_PRESET } from '@deepseek-ai/dsh-permission-presets'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import * as ToolJobs from '@deepseek-ai/dsh-tool-jobs'
import * as AutoReview from '@deepseek-ai/dsh-experimental-auto-review'
import type { JobOutcome } from '@deepseek-ai/dsh-jobs'
import type { ExecutionQuestionId } from '@deepseek-ai/dsh-execution-authority'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import SessionStore, { appendPluginRecord, SessionDraftId, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import GatewayCollaboration from '@deepseek-ai/dsh-collaboration-gateway'
import GatewaySessionPersistence from '@deepseek-ai/dsh-session-persistence-gateway'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionQuery from '@deepseek-ai/dsh-session-query-sqlite'
import Shell from '@deepseek-ai/dsh-shell'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import * as PtcToolExecutor from '@deepseek-ai/dsh-tool-executor-ptc'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import LocalSandbox from '@deepseek-ai/dsh-sandbox-local'
import NodePtcRuntime from '@deepseek-ai/dsh-ptc-runtime-node'
import Approval from '@deepseek-ai/dsh-user-approval'
import { afterEach, describe, expect, it, vi } from 'vitest'
import GatewayExecution from '../src/index.ts'
import { DesktopApplicationRequiredError } from '../src/desktop.ts'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import PlanMode from '@deepseek-ai/dsh-plan-mode'
import * as CommandCompact from '@deepseek-ai/dsh-command-compact'
import BasicCompaction from '@deepseek-ai/dsh-compaction-basic'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import * as AskUser from '@deepseek-ai/dsh-tool-ask-user'
import ProjectQuestionsGateway from '@deepseek-ai/dsh-project-questions-gateway'
import { createApiRemoteAgentResolver } from '@deepseek-ai/dsh-api-remotes'
import * as CollaborationContext from '@deepseek-ai/dsh-collaboration-context'
import { lookupRemoteSessionPolicy } from '@deepseek-ai/dsh-host-apiproxy/src/api/remote-session-routing.ts'
import { executionInputOf, executionState, inputDigest } from '../src/input.ts'
import GoalService from '@deepseek-ai/dsh-goal'
import * as GoalRoundDriver from '@deepseek-ai/dsh-goal-round-driver'
import TerminalController, { type WebTerminalId, type TerminalAttachmentId, type TerminalFrame } from '@deepseek-ai/dsh-api-terminal-controller'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import type { SubprocessTerminalHandle } from '@deepseek-ai/dsh-subprocess'
import Subagents from '@deepseek-ai/dsh-subagent'
import * as SdkSubagent from '@deepseek-ai/dsh-subagent-dsh-sdk'
import * as CodexSubagent from '@deepseek-ai/dsh-subagent-codex'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { materializeProfilePatch } from '@deepseek-ai/dsh-session-snapshot'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  const errors: unknown[] = []
  for (const dispose of cleanup.splice(0).reverse()) {
    try { await dispose() } catch (error) { errors.push(error) }
  }
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  if (errors.length > 0) throw new AggregateError(errors, 'PostgreSQL Loader cleanup failed')
})

interface Ready {
  ready: true
  credential: GatewayRuntimeCredential
  otherCredential: GatewayRuntimeCredential
  otherPrincipal: string
  admin: number
  member: number
  principals: { admin: string; member: string; terminalAdmin: string }
}

async function withHuman<T>(ctx: Context, assertion: string, pathname: string, action: () => Promise<T>): Promise<T> {
  let result!: T
  await ctx.waterfall('connection/request', { kind: 'http', method: 'POST', pathname,
    headers: { [GATEWAY_PRINCIPAL_HEADER]: assertion } }, async () => { result = await action() })
  return result
}

async function gateway(options: { stopDuringStartup?: boolean } = {}) {
  if (!process.env.HGW_TEST_DATABASE_URL) throw new Error('HGW_TEST_DATABASE_URL must select a disposable PostgreSQL database')
  const child: ChildProcess = fork(join(root, 'gateway/tests/execution-fixture-server.ts'), [], {
    cwd: root, silent: true,
    execArgv: ['--import', import.meta.resolve('tsx/esm')],
    env: { ...process.env, TSX_TSCONFIG_PATH: join(root, 'tsconfig.json') },
  })
  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
  let nextId = 0
  const pending = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>()
  const ready = Promise.withResolvers<Ready>()
  const exited = Promise.withResolvers<Error | undefined>()
  child.on('message', (message: unknown) => {
    if (message === null || typeof message !== 'object') return
    if ('initializing' in message && message.initializing === true) {
      if (!child.connected) return
      if (options.stopDuringStartup === true) child.disconnect()
      else child.send({ continueStartup: true }, (error) => { if (error) ready.reject(error) })
      return
    }
    if ('ready' in message && message.ready === true) { ready.resolve(message as Ready); return }
    if (!('id' in message) || typeof message.id !== 'number') return
    const request = pending.get(message.id)
    if (request === undefined) return
    pending.delete(message.id)
    if ('error' in message) request.reject(new Error(String(message.error)))
    else request.resolve('value' in message ? message.value : undefined)
  })
  child.once('error', (error) => { ready.reject(error); exited.resolve(error) })
  child.once('exit', (code, signal) => {
    const error = Object.assign(new Error(`Gateway fixture exited (${String(code)}, ${String(signal)}): ${stderr}`), { exitCode: code, signal })
    ready.reject(error)
    for (const request of pending.values()) request.reject(error)
    pending.clear()
    exited.resolve(code === 0 && signal === null ? undefined : error)
  })
  const command = (action: string, extra: Record<string, unknown> = {}): Promise<unknown> => {
    const id = ++nextId, request = Promise.withResolvers<unknown>()
    pending.set(id, request)
    child.send({ id, action, ...extra }, (error) => { if (error) request.reject(error) })
    return request.promise
  }
  cleanup.push(async () => {
    // The fixture owns no subprocesses; bound teardown of a failed startup's HTTP server.
    const force = setTimeout(() => { child.kill('SIGKILL') }, 10_000)
    try {
      if (child.exitCode === null && child.connected) {
        await command('stop')
        child.disconnect()
      }
      const error = await exited.promise
      if (error !== undefined) throw error
    } finally { clearTimeout(force) }
  })
  return { ...await ready.promise, command }
}

/** Shell is required by preset composition but every command is forbidden in this fixture. */
class UnusedShell extends Shell {
  override get sandboxMode() { return 'workspace-write' as const }
  resolve(): never { throw new Error('fixture does not run shell commands') }
  execute(): never { throw new Error('fixture does not run shell commands') }
}

class Connection extends HostConnectionService {
  constructor(ctx: Context) {
    // The fixture emits connection/request waterfalls only; no HTTP admission runs.
    super(ctx, [], {
      isAuthenticated: () => true,
      authorizeIndex: () => true,
      authenticatedUrl: (url: string) => url,
    } as never)
  }
}

class ScriptedModel extends LlmAdapter {
  private questionsAsked = 0
  readonly projectRequests: GenerateOptions[] = []
  readonly requestScopes: Array<ReturnType<GatewayExecution['capture']>> = []
  readonly paused = Promise.withResolvers<undefined>()
  readonly resume = Promise.withResolvers<undefined>()
  readonly compactions: Array<ReturnType<GatewayExecution['capture']>> = []
  constructor(private readonly ctx: Context, private readonly observeProjectReplies: boolean) { super() }
  script: Array<'tool' | 'project-effect' | 'job-output' | 'text' | 'hold' | 'question' | 'program-question' | 'gated-text'> = []
  /** Job id the next 'job-output' action names; filled from the registry's minted id. */
  jobId = 'bash-1'
  readonly reviews: GenerateOptions[] = []
  readonly entered = Promise.withResolvers<undefined>()
  readonly cancelled = Promise.withResolvers<undefined>()
  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (this.observeProjectReplies) this.projectRequests.push(options)
    const owner = options.sessionId === undefined ? undefined : this.ctx.agents.get(options.sessionId)
    if (owner !== undefined) this.requestScopes.push(this.ctx.executionAuthority.capture(owner))
    if (options.purpose === 'compaction') {
      const agent = options.sessionId === undefined ? undefined : this.ctx.agents.get(options.sessionId)
      if (agent === undefined) throw new Error('Compaction fixture requires its live Agent')
      this.compactions.push(this.ctx.executionAuthority.capture(agent))
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'checkpoint' } }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 4 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (options.purpose === 'auto-review') {
      this.reviews.push(options)
      const text = '{"risk":"low","decision":"allow"}'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const action = this.script.shift()
    if (action === 'gated-text') {
      this.paused.resolve(undefined)
      await this.resume.promise
    }
    if (action === 'question' || action === 'program-question') {
      const args = JSON.stringify({ questions: [{ id: 'scope', question: 'Which constraints should remain?' }] })
      const nested = action === 'program-question'
      const base = nested ? 'release-program' : 'continued-scope-question'
      const id = ++this.questionsAsked === 1 ? base : `${base}-${this.questionsAsked}`
      const program = `await tools.record_project_marker({}); await tools.ask_user_question(${args}); return await tools.record_project_marker({})`
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId(id),
        name: nested ? 'run_code' : 'ask_user_question', arguments: nested ? JSON.stringify({ code: program, description: 'Record a marker and ask for the release window.' }) : args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    if (action === 'hold') {
      this.entered.resolve(undefined)
      try {
        await new Promise<never>((_resolve, reject) => {
          const signal = options.signal
          if (signal === undefined) { reject(new Error('real model request must have cancellation')); return }
          const abort = (): void => { reject(new Error('fixture model aborted', { cause: signal.reason })) }
          if (signal.aborted) abort()
          else signal.addEventListener('abort', abort, { once: true })
        })
      } finally { this.cancelled.resolve(undefined) }
    }
    if (action === 'tool' || action === 'job-output' || action === 'project-effect') {
      const name = action === 'job-output' ? 'job_output' : action === 'tool' ? 'privileged_probe' : 'record_project_marker'
      const args = action === 'job-output' ? JSON.stringify({ job_id: this.jobId }) : '{}'
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId(`managed-${name}`), name, arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } else if (action === 'text' || action === 'gated-text') {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'finished' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } else throw new Error('model fixture script exhausted')
  }
}

interface ProjectRun {
  phase: 'ask' | 'resume'
  transport?: 'native' | 'ptc'
  effect?: (agent: Agent) => Promise<void>
}

async function composition(
  credential: GatewayRuntimeCredential, goals = false, jobsAndAuto = false, drafts = false, plans = false, compacts = false,
  questions = false, modelTimings = false, projectQuestions?: ProjectRun,
) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-execution-pg-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  const credentialFile = join(directory, 'runtime.json')
  await writeFile(credentialFile, JSON.stringify(credential), { mode: 0o600 })
  vi.stubEnv('DSH_GATEWAY_CREDENTIAL_FILE', credentialFile)
  vi.stubEnv('DSH_GATEWAY_CREDENTIAL_FD', undefined)
  const configFile = join(directory, 'cordis.yml')
  const fixture = await readFile(new URL('./fixtures/postgres.cordis.yml', import.meta.url), 'utf8')
  const programTools = projectQuestions?.transport === 'ptc'
  const baseConfig = programTools ? fixture.replace("- name: '@deepseek-ai/dsh-tool-executor-native'",
    ['tool-executor-ptc', 'fs-local', 'subprocess-local', 'sandbox-local', 'ptc-runtime-node'].map(name => `- name: '@deepseek-ai/dsh-${name}'`).join('\n')) : fixture
  const runtimeEntry = "- name: '@deepseek-ai/dsh-gateway-runtime'\n"
  const config = modelTimings ? baseConfig.replace(runtimeEntry, runtimeEntry + '  config:\n    modelTimings: true\n') : baseConfig
  await writeFile(configFile, config + (jobsAndAuto
    ? "- name: '@deepseek-ai/dsh-jobs-local'\n- name: '@deepseek-ai/dsh-tool-jobs'\n- name: '@deepseek-ai/dsh-experimental-auto-review'\n" : '') + (goals ? "- name: '@deepseek-ai/dsh-goal'\n- name: '@deepseek-ai/dsh-goal-round-driver'\n" : '') + (drafts
    ? "- name: '@deepseek-ai/dsh-collaboration-gateway'\n- name: '@deepseek-ai/dsh-session-persistence-gateway'\n" : '') + (plans
    ? "- name: '@deepseek-ai/dsh-commands'\n- name: '@deepseek-ai/dsh-plan-mode'\n  config:\n    section: Plan the requested change before editing.\n" : '') + (compacts
    ? "- name: '@deepseek-ai/dsh-commands'\n- name: '@deepseek-ai/dsh-token-meter'\n- name: '@deepseek-ai/dsh-compaction-basic'\n  config:\n    auto: false\n- name: '@deepseek-ai/dsh-command-compact'\n" : '') + (questions
    ? "- name: '@deepseek-ai/dsh-user-questions'\n" + (projectQuestions
      ? "- name: 'fixture:project-session-controller'\n- name: '@deepseek-ai/dsh-project-questions-gateway'\n  config:\n    acceptNewQuestions: true\n"
      : "- name: '@deepseek-ai/dsh-tool-ask-user'\n  config:\n    mode: timed\n    timeout: 1\n")
      + "- name: '@deepseek-ai/dsh-collaboration-context'\n" : ''))
  const ctx = new Context()
  const model = new ScriptedModel(ctx, projectQuestions !== undefined)
  if (projectQuestions !== undefined) model.script.push(projectQuestions.phase === 'resume' ? 'text' : programTools ? 'program-question' : 'question')
  const withdrawModelAccess = ctx.provide('modelAccess', { decide: target => target.provider === 'fixture'
    ? { allowed: true } : { allowed: false, reason: 'Fixture only authorizes its scripted route.' } })
  provideWorkingDirectoryFixture(ctx, directory)
  cleanup.push(() => ctx.fiber.dispose())
  ctx.baseUrl = pathToFileURL(directory).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['fixture:project-session-controller', { inject: ['agents', 'sessions'], apply(scoped: Context) {
      const resolver = createApiRemoteAgentResolver(scoped, { agentOptions: () => ({ provider: 'fixture', model: 'fixture' }),
        onResumed: handle => scoped.effect(() => () => handle.dispose(), 'release restored project Session') })
      scoped.provide('sessionController', { resolveAgent: resolver.agentFor })
    } }],
    ['@deepseek-ai/dsh-project-questions-gateway', ProjectQuestionsGateway],
    ['@deepseek-ai/dsh-commands', CommandRuntime], ['@deepseek-ai/dsh-plan-mode', PlanMode],
    ['@deepseek-ai/dsh-command-compact', CommandCompact], ['@deepseek-ai/dsh-compaction-basic', BasicCompaction],
    ['@deepseek-ai/dsh-token-meter', TokenMeter],
    ['@deepseek-ai/dsh-user-questions', UserQuestions], ['@deepseek-ai/dsh-tool-ask-user', AskUser],
    ['@deepseek-ai/dsh-collaboration-context', CollaborationContext],
    ['@deepseek-ai/dsh-jobs-local', LocalJobRegistry], ['@deepseek-ai/dsh-tool-jobs', ToolJobs],
    ['@deepseek-ai/dsh-experimental-auto-review', AutoReview],
    ['@deepseek-ai/dsh-goal', GoalService], ['@deepseek-ai/dsh-goal-round-driver', GoalRoundDriver],
    ['@deepseek-ai/dsh-session', SessionStore], ['@deepseek-ai/dsh-session-projection', SessionProjectionRegistry],
    ['@deepseek-ai/dsh-system-prompt', SystemPrompt], ['@deepseek-ai/dsh-llm', LlmRuntime], ['@deepseek-ai/dsh-tools', ToolRuntime],
    ['@deepseek-ai/dsh-tool-executor-native', NativeToolExecutor],
    ['@deepseek-ai/dsh-tool-executor-ptc', PtcToolExecutor], ['@deepseek-ai/dsh-fs-local', LocalFileSystem],
    ['@deepseek-ai/dsh-subprocess-local', LocalSubprocessRuntime], ['@deepseek-ai/dsh-sandbox-local', LocalSandbox],
    ['@deepseek-ai/dsh-ptc-runtime-node', NodePtcRuntime],
    ['@deepseek-ai/dsh-agent', AgentRegistry], ['@deepseek-ai/dsh-agent-loop', AgentLoop], ['@deepseek-ai/dsh-session-query-sqlite', SessionQuery],
    ['fixture:unused-shell', UnusedShell], ['@deepseek-ai/dsh-user-approval', Approval],
    ['@deepseek-ai/dsh-permission-presets', PermissionPresets], ['@deepseek-ai/dsh-sandbox-policy', SandboxPolicy],
    ['fixture:connection', Connection], ['@deepseek-ai/dsh-gateway-runtime', GatewayRuntime], ['@deepseek-ai/dsh-gateway-execution', GatewayExecution],
    ['@deepseek-ai/dsh-gateway-runtime/resource-budget', GatewayResourceBudget],
    ...(drafts
      ? [['@deepseek-ai/dsh-collaboration-gateway', GatewayCollaboration],
        ['@deepseek-ai/dsh-session-persistence-gateway', GatewaySessionPersistence]] as Array<[string, unknown]>
      : []),
  ])
  ctx.loader.internal = { version: 'v2', async import(specifier: string) {
    if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
    return modules.get(specifier)
  } } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configFile).href } })
  await ctx.loader.await()
  expect([...ctx.loader.entries()].filter(entry => !entry.disabled && entry.fiber === undefined)).toEqual([])
  expect(ctx.executionAuthority).toBeInstanceOf(GatewayExecution)
  ctx.llm.registerAdapter(['fixture'], model)
  if (projectQuestions !== undefined) await ctx.plugin(AskUser)
  const projectEffect = projectQuestions?.effect
  if (projectEffect) ctx.tools.register(defineContentToolFixture({ name: 'record_project_marker',
    description: 'Append a release marker to the fixture project.', parameters: {},
    async execute() {
      const agent = ctx.agents.requireInitiator()
      await ctx.sessions.flush(agent.session)
      await projectEffect(agent)
      return [{ type: 'text', text: 'Recorded the release marker.' }]
    },
  }))
  const writes: string[] = []
  const attempts: SessionId[] = []
  ctx.tools.register(defineContentToolFixture({ name: 'privileged_probe', description: 'Write the owned privileged probe', parameters: {},
    async execute() {
      attempts.push(ctx.agents.requireInitiator().id)
      await ctx.get('pluginManagementAuthorization')!.authorize()
      writes.push('authorized')
      await writeFile(join(directory, 'privileged.txt'), writes.join('\n'))
      return [{ type: 'text', text: 'written' }]
    },
  }))
  const send = async (agent: Agent, assertion: string, text: string): Promise<void> => {
    await withHuman(ctx, assertion, '/api/test/send', async () => {
      const message = await ctx.executionAuthority.stamp(agent.session,
        createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      agent.followup(message)
    })
  }
  return { ctx, model, writes, attempts, send, directory, withdrawModelAccess }
}

function projectRuntime(credential: GatewayRuntimeCredential, phase: ProjectRun['phase'], options: Omit<ProjectRun, 'phase'> = {}) {
  return composition(credential, false, false, true, false, false, true, false, { phase, ...options })
}

async function restartProject(server: Awaited<ReturnType<typeof gateway>>): Promise<GatewayRuntimeCredential> {
  const next = await server.command('restart-project') as { generation: number; token: string }
  return { ...server.credential, token: next.token, runtime: { ...server.credential.runtime, generation: next.generation } }
}

async function registeredProjectQuestion(options: Omit<ProjectRun, 'phase'> = {}) {
  const server = await gateway()
  const account = await server.command('handoff-account') as { base: string; nodeId: string; password: string; member: string; peer: string }
  const signIn = async (username: string): Promise<string> => {
    const response = await fetch(account.base + '/login', { method: 'POST', redirect: 'manual',
      headers: { origin: account.base }, body: new URLSearchParams({ username, password: account.password }) })
    expect(response.status).toBe(302)
    return response.headers.get('set-cookie')!.split(';')[0]!
  }
  const [member, peer] = await Promise.all([signIn(account.member), signIn(account.peer)])
  const first = await projectRuntime(server.credential, 'ask', options)
  const sessionId = SessionId(String(await server.command('session', { cwd: first.directory })))
  const query = '?' + new URLSearchParams({ dshTarget: `project:${server.credential.runtime.id}`, dshNode: account.nodeId,
    dshRuntime: server.credential.runtime.runtimeId!, sessionId }).toString()
  const accountApi = account.base + '/account/api/project-decisions'
  const decisions = async () => {
    const response = await fetch(accountApi + query, { headers: { cookie: member } })
    expect(response.status).toBe(200)
    const { decisions } = await response.json() as {
      decisions: Array<{ decisionId: string; state: string; version: number; continuation: string }>
    }
    return decisions
  }
  const current = async () => (await decisions())[0]
  const pendingMaterial = async () => {
    const response = await fetch(account.base + '/account/api/progress' + query, { headers: { cookie: member } })
    expect(response.status).toBe(200)
    return (await response.json() as { status: { pending: number } }).status.pending
  }
  const handle = await first.ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'fixture', model: 'fixture' } })
  await first.send(handle.agent, server.principals.admin, 'Ask the team before choosing a release window.')
  await handle.agent.whenIdle()
  const initial = await current()
  expect(initial).toMatchObject({ state: 'open', version: 1 })
  expect(first.model.projectRequests).toHaveLength(1)
  const submit = async (cookie: string, action: 'answer' | 'withdraw', expectedVersion: number,
    operationId: string, answer?: string, decisionId = initial!.decisionId) => {
    const response = await fetch(accountApi + '/' + decisionId + '/' + action + query, {
      method: 'POST', headers: { cookie, origin: account.base, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, operationId, expectedVersion,
        ...(answer === undefined ? {} : { answers: [{ id: 'scope', selected: [], custom: answer }] }) }),
    })
    const value: unknown = await response.json()
    return { status: response.status, value }
  }
  return { server, member, peer, first, sessionId, handle, pendingMaterial, submit, current, decisions }
}

// The dedicated keyless command rejects a missing database before Vitest; the
// general provider inventory can discover this suite without provisioning one.
describe.skipIf(process.env.HGW_TEST_DATABASE_URL === undefined)('Gateway execution through Loader and PostgreSQL', () => {
  it('hands a phone between scheduled turns in independently authenticated project Hosts', async () => {
    const server = await gateway()
    async function project(other: boolean) {
      const credential = other ? server.otherCredential : server.credential
      const { ctx, directory, model } = await composition(credential, false, false, true)
      const sessionId = SessionId(String(await server.command('session', { other, cwd: directory })))
      const { agent } = await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'fixture', model: 'fixture' } })
      const principal = other ? server.otherPrincipal : server.principals.admin
      const resolver = createApiRemoteAgentResolver(ctx, { agentOptions: () => ({ provider: 'fixture', model: 'fixture' }),
        onResumed: handle => ctx.effect(() => () => handle.dispose()) })
      ctx.provide('sessionController', { resolveAgent: resolver.agentFor })
      await ctx.plugin(Storage)
      await ctx.plugin(StorageJson, { root: join(directory, 'domains') })
      await ctx.plugin(StorageDomain, { backend: 'json' })
      await ctx.plugin(Schedule)
      const schedule = () => withHuman(ctx, principal, '/api/test/send', () => ctx.executionAuthority.runRequest(agent,
        { action: 'schedule' }, () => ctx.schedule.create(sessionId, {
          title: 'Private task', prompt: 'Check the attached phone.', resources: [other ? 'PHONE:usb' : 'phone:usb'], after_seconds: 1,
        })))
      const activity = async () => (await ctx.schedule.catalog())[0]?.resourceActivity?.state
      const notices = () => agent.session.snapshotEvents().flatMap(event =>
        event.type === 'user/message' && event.data.source.kind === 'shared-resources'
          ? event.data.content.flatMap(block => block.type === 'text' ? [block.text] : []) : [])
      return { agent, model, schedule, activity, notices }
    }
    const first = await project(false), second = await project(true)
    first.model.script.push('gated-text', 'text')
    second.model.script.push('gated-text')
    const notify = vi.spyOn(first.agent, 'inject')
    try {
      await first.schedule()
      await vi.waitFor(() => { expect(first.model.requestScopes).toHaveLength(1) }, { timeout: 8000 })
      // Publishing the delivery receipt can trail the first model call or contention notice.
      await vi.waitFor(async () => { expect(await first.activity()).toBe('held') }, { timeout: 8000 })
      await second.schedule()
      await vi.waitFor(() => { expect(notify).toHaveBeenCalledOnce() }, { timeout: 8000 })
      await vi.waitFor(async () => { expect(await second.activity()).toBe('waiting') }, { timeout: 8000 })
      expect(second.model.requestScopes).toHaveLength(0)
      first.model.resume.resolve(undefined)
      await vi.waitFor(() => { expect(second.model.requestScopes).toHaveLength(1) }, { timeout: 8000 })
      expect(await first.activity()).toBeUndefined()
      await vi.waitFor(async () => { expect(await second.activity()).toBe('held') }, { timeout: 8000 })
      second.model.resume.resolve(undefined)
      await Promise.all([first.agent.whenIdle(), second.agent.whenIdle()])
      expect(await second.activity()).toBeUndefined()
      expect(second.notices()[0]).toContain('after waiting')
      const transcript = ['## First project', ...first.notices(), '## Waiting project', ...second.notices()]
      await expect(transcript.join('\n\n') + '\n').toMatchFileSnapshot(
        fileURLToPath(new URL('./expected/shared-resources.md', import.meta.url)))
    } finally {
      first.model.resume.resolve(undefined)
      second.model.resume.resolve(undefined)
    }
  }, 35_000)

  it('adopts only the final stopped-project answer and resumes the original Session without a browser', async () => {
    const { server, member, peer, first, sessionId, handle, pendingMaterial, submit, current } = await registeredProjectQuestion()
    await handle.dispose()
    await first.ctx.fiber.dispose()
    await server.command('stop-project')
    const material = await pendingMaterial()
    const withdrawn = 'Withdraw the Friday window.', final = 'Release on Monday.'
    const operationId = randomUUID()
    expect(await submit(peer, 'answer', 1, operationId, withdrawn)).toMatchObject({ status: 200, value: { receipt: { version: 2 } } })
    expect(await submit(peer, 'withdraw', 2, randomUUID())).toMatchObject({ status: 200 })
    expect(await submit(member, 'answer', 1, randomUUID(), final)).toMatchObject({ status: 409 })
    expect(await submit(member, 'answer', 3, randomUUID(), final)).toMatchObject({ status: 200 })
    expect(await submit(peer, 'answer', 1, operationId, withdrawn)).toMatchObject({
      status: 200, value: { receipt: { version: 2 }, decision: { state: 'received', version: 4 } },
    })
    expect(await pendingMaterial()).toBe(material)
    const credential = await restartProject(server)
    const approved = performance.now(), startCpu = process.cpuUsage()
    const restored = await projectRuntime(credential, 'resume')
    // Account reads observe the committed row through a separate PostgreSQL connection.
    await vi.waitFor(async () => { expect(await current()).toMatchObject({ state: 'adopted', version: 4 }) }, { timeout: 10_000, interval: 10 })
    const adoptMs = performance.now() - approved, cpu = process.cpuUsage(startCpu)
    await vi.waitFor(async () => { expect(await current()).toMatchObject({ state: 'adopted', version: 4, continuation: 'completed' }) }, { timeout: 10_000 })
    const events = restored.ctx.agents.get(sessionId)!.session.snapshotEvents()
    const replies = events.filter(event => event.type === 'user/message' && event.data.source.kind === 'user-question-reply')
    expect(replies).toHaveLength(1)
    expect(restored.model.projectRequests).toHaveLength(1)
    const messages = JSON.stringify(restored.model.projectRequests[0]!.messages)
    expect(messages).toContain(final)
    expect(messages).not.toContain(withdrawn)
    expect(restored.model.requestScopes[0]).toMatchObject({ primaryActorUserId: server.member, unverifiedHistory: false })
    expect(await pendingMaterial()).toBe(material + 1)
    expect(restored.attempts).toEqual([])
    expect(restored.model.requestScopes[0]?.inputs).toHaveLength(2)
    const timingFile = process.env.DSH_HANDOFF_TIMING_FILE
    if (timingFile) await appendFile(timingFile, JSON.stringify({ adoptMs, hostCpuMs: (cpu.user + cpu.system) / 1000,
      finalMessages: replies.length, modelRequests: restored.model.projectRequests.length, toolCalls: restored.attempts.length }) + '\n')
  }, 45_000)

  it('parks a program at its project question and adopts the nested answer on a new writer', async () => {
    const effects: SessionId[] = []
    const options = { transport: 'ptc' as const, effect: async (agent: Agent) => { effects.push(agent.id) } }
    const { server, member, first, sessionId, handle, submit, current } = await registeredProjectQuestion(options)
    const callId = 'release-program:ptc:2'
    const original = handle.agent.session.snapshotEvents()
    expect(original.find(event => event.type === 'project-question/opened')?.data.callId).toBe(callId)
    expect(original.some(event => event.type === 'tool/ptc-dispatch-start'
      && event.data.rootCallId === 'release-program' && event.data.subCallId === callId)).toBe(true)
    expect(effects).toEqual([sessionId])
    await handle.dispose()
    await first.ctx.fiber.dispose()
    await server.command('stop-project')
    const answer = 'Retain the Monday release window.'
    expect(await submit(member, 'answer', 1, randomUUID(), answer)).toMatchObject({ status: 200 })
    expect(await current()).toMatchObject({ state: 'received', version: 2 })
    const restored = await projectRuntime(await restartProject(server), 'resume', options)
    await vi.waitFor(async () => { expect(await current()).toMatchObject({ state: 'adopted', version: 2, continuation: 'completed' }) },
      { timeout: 8_000, interval: 25 })
    const resumed = restored.ctx.agents.get(sessionId)!.session.snapshotEvents()
    const replies = resumed.filter(event => event.type === 'user/message' && event.data.source.kind === 'user-question-reply')
    expect(replies).toMatchObject([{ data: { source: { callId, participant: { userId: server.member } } } }])
    expect(restored.model.projectRequests).toHaveLength(1)
    expect(JSON.stringify(restored.model.projectRequests[0]!.messages)).toContain(answer)
    expect(effects).toEqual([sessionId])
  }, 30_000)

  it.each(['native', 'ptc'] as const)('retains both answerers when a %s continuation asks a second question', async (transport) => {
    const effects: SessionId[] = []
    const options = { transport, effect: async (agent: Agent) => { effects.push(agent.id) } }
    const { server, member, peer, first, sessionId, handle, submit, decisions } = await registeredProjectQuestion(options)
    const [initial] = await decisions()
    first.model.script.push(transport === 'ptc' ? 'program-question' : 'question')
    expect(await submit(member, 'answer', 1, randomUUID(), 'Keep the Monday window.')).toMatchObject({ status: 200 })
    await vi.waitFor(async () => {
      const latest = await decisions()
      expect(latest).toHaveLength(2)
      expect(latest.find(row => row.decisionId === initial!.decisionId)).toMatchObject({ state: 'adopted', continuation: 'completed' })
    }, { timeout: 8_000, interval: 25 })
    const second = (await decisions()).find(row => row.decisionId !== initial!.decisionId)!
    expect(second).toMatchObject({ state: 'open', version: 1, continuation: 'pending' })
    const firstScope = first.model.requestScopes[1]!
    expect(firstScope.inputs).toHaveLength(2)
    expect(firstScope.primaryActorUserId).toBe(server.member)
    await handle.dispose()
    await first.ctx.fiber.dispose()
    await server.command('stop-project')
    expect(await submit(peer, 'answer', 1, randomUUID(), 'Use the morning slot.', second.decisionId)).toMatchObject({ status: 200 })
    const restored = await projectRuntime(await restartProject(server), 'resume', options)
    await vi.waitFor(async () => { expect((await decisions()).every(row => row.continuation === 'completed')).toBe(true) },
      { timeout: 8_000, interval: 25 })
    const scope = restored.model.requestScopes[0]!
    expect(scope.inputs).toHaveLength(3)
    expect(scope.inputs).toEqual(expect.arrayContaining([...firstScope.inputs]))
    const events = restored.ctx.agents.get(sessionId)!.session.snapshotEvents()
    const authors = events.flatMap(event => event.type === 'user/message' && event.data.source.kind === 'user-question-reply' ? [event.data.source.participant?.userId] : [])
    expect(authors).toEqual([server.member, scope.primaryActorUserId])
    expect(new Set(authors).size).toBe(2)
    expect(restored.model.projectRequests).toHaveLength(1)
    const finalMessages = JSON.stringify(restored.model.projectRequests[0]!.messages)
    expect(finalMessages).toContain('Keep the Monday window.')
    expect(finalMessages).toContain('Use the morning slot.')
    expect(effects).toEqual(transport === 'ptc' ? [sessionId, sessionId] : [])
  }, 30_000)

  it('wakes the already-running original Session when its member answer commits', async () => {
    const { server, member, first, handle, submit, current } = await registeredProjectQuestion()
    first.model.script.push('text')
    const answer = 'Keep the existing release date.'
    const operationId = randomUUID()
    let hints = 0
    const unsubscribe = first.ctx.on('project-questions/changed', () => { hints++ })
    try {
      expect(await submit(member, 'answer', 1, operationId, answer)).toMatchObject({ status: 200 })
      await vi.waitFor(async () => { expect(await current()).toMatchObject({ state: 'adopted', continuation: 'completed' }) },
        { timeout: 7_000, interval: 25 })
      // The configured five-minute fallback cannot account for this wakeup.
      expect(hints).toBeGreaterThan(0)
    } finally { unsubscribe() }
    expect(await submit(member, 'answer', 1, operationId, answer)).toMatchObject({ status: 200, value: { receipt: { version: 2 } } })
    expect(first.model.projectRequests).toHaveLength(2)
    expect(JSON.stringify(first.model.projectRequests[1]!.messages)).toContain(answer)
    expect(first.model.requestScopes[1]).toMatchObject({ primaryActorUserId: server.member })
    expect(handle.agent.session.snapshotEvents().filter(event => event.type === 'user/message' && event.data.source.kind === 'user-question-reply')).toHaveLength(1)
    expect(first.attempts).toEqual([])
  }, 30_000)

  it('continues an interrupted model step from the same adopted answer on a new writer', async () => {
    const { server, member, first, sessionId, handle, submit, current } = await registeredProjectQuestion()
    first.model.script.push('gated-text')
    try {
      expect(await submit(member, 'answer', 1, randomUUID(), 'Keep the current launch window.')).toMatchObject({ status: 200 })
      await first.model.paused.promise
      await first.ctx.sessions.flush(handle.agent.session)
      expect(await current()).toMatchObject({ state: 'adopted', version: 2, continuation: 'pending' })
      await server.command('stop-project')
      const restored = await projectRuntime(await restartProject(server), 'resume')
      await vi.waitFor(async () => { expect(await current()).toMatchObject({ state: 'adopted', version: 2, continuation: 'completed' }) },
        { timeout: 8_000, interval: 25 })
      expect(restored.model.projectRequests).toHaveLength(1)
      expect(JSON.stringify(restored.model.projectRequests[0]!.messages)).toContain('Keep the current launch window.')
      const events = restored.ctx.agents.get(sessionId)!.session.snapshotEvents()
      const replies = events.filter(event => event.type === 'user/message' && event.data.source.kind === 'user-question-reply')
      expect(replies).toHaveLength(1)
      const links = events.filter(event => event.type === 'project-question/continuation')
      expect(links.map(link => link.data.adoptedEventSeq)).toEqual([replies[0]!.seq, replies[0]!.seq])
      expect(new Set(links.map(link => link.data.turn)).size).toBe(2)
      expect(restored.attempts).toEqual([])
    } finally {
      first.model.resume.resolve(undefined)
      await handle.agent.whenIdle()
    }
  }, 30_000)

  it('holds an adopted decision for review if the original writer stops after its tool effect', async () => {
    const markers = await mkdtemp(join(tmpdir(), 'dsh-project-marker-'))
    cleanup.push(() => rm(markers, { recursive: true, force: true }))
    const path = join(markers, 'release.log')
    const effectApplied = Promise.withResolvers<undefined>()
    const returnToolResult = Promise.withResolvers<undefined>()
    const record = async (): Promise<void> => {
      await appendFile(path, 'applied\n')
      effectApplied.resolve(undefined)
      await returnToolResult.promise
    }
    const { server, member, first, sessionId, handle, submit, current } = await registeredProjectQuestion({ effect: record })
    first.model.script.push('project-effect')
    try {
      expect(await submit(member, 'answer', 1, randomUUID(), 'Record the release.')).toMatchObject({ status: 200 })
      await effectApplied.promise
      expect(await current()).toMatchObject({ state: 'adopted', continuation: 'pending' })
      expect(await readFile(path, 'utf8')).toBe('applied\n')
      // Revoke the writer while the external change exists and its tool result is still unavailable.
      await server.command('stop-project')
      const restored = await projectRuntime(await restartProject(server), 'resume', { effect: record })
      await vi.waitFor(async () => { expect(await current()).toMatchObject({ state: 'adopted', version: 2, continuation: 'needs-review' }) },
        { timeout: 8_000, interval: 25 })
      // A reader can verify the ambiguous outcome even if the new Runtime leaves the Session unloaded.
      await using reader = await restored.ctx.sessionPersistence.open(sessionId, 'read')
      const { events } = await reader.read()
      const calls = events.filter(event => event.type === 'tool/call').filter(call => call.data.name === 'record_project_marker')
      expect(calls).toHaveLength(1)
      const results = events.filter(event => event.type === 'tool/result')
        .filter(result => result.data.message.source.callId === calls[0]!.data.callId)
      expect(results.length).toBeLessThanOrEqual(1)
      for (const result of results) expect(result.data.error?.code).toBe('TOOL_OUTCOME_UNKNOWN')
      expect(events.filter(event => event.type === 'user/message' && event.data.source.kind === 'user-question-reply')).toHaveLength(1)
      expect(await readFile(path, 'utf8')).toBe('applied\n')
      expect(restored.model.projectRequests).toEqual([])
    } finally {
      returnToolResult.resolve(undefined)
      await handle.agent.whenIdle()
    }
  }, 30_000)

  it.each([false, true])('restores a continued-question receipt and its original answerer after revocation: %s', async (revoked) => {
    const server = await gateway()
    const first = await composition(server.credential, false, false, true, false, false, true)
    const sessionId = SessionId(String(await server.command('session')))
    const handle = await first.ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'fixture', model: 'fixture' } })
    first.model.script.push('question', 'text')
    await first.send(handle.agent, server.principals.admin, 'Ask about the constraints and continue independent work.')
    await handle.agent.whenIdle()
    first.model.script.push('text')
    await withHuman(first.ctx, server.principals.member, '/api/remote/userQuestions/answer', async () => {
      expect(await first.ctx.userQuestions.answer(handle.agent, ToolCallId('continued-scope-question'),
        { answers: [{ id: 'scope', selected: [], custom: 'Retain the answerer after restoration.' }] },
        new AbortController().signal)).toBe(true)
    })
    await handle.agent.whenIdle()
    const original = handle.agent.session.snapshotEvents().find(event => event.type === 'user/message'
      && event.data.source.kind === 'user-question-reply')
    const receipt = original?.type === 'user/message' ? executionInputOf(original.data) : undefined
    expect(receipt).toBeDefined()
    expect(original?.type === 'user/message' ? original.data.source : undefined).toMatchObject({
      participant: { userId: server.member },
    })
    await handle.dispose()
    await first.ctx.fiber.dispose()
    if (revoked) await server.command('revoke')
    const restored = await composition(server.credential, false, false, true, false, false, true)
    const next = await restored.ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'fixture', model: 'fixture' } })
    const reply = next.agent.session.snapshotEvents().find(event => event.type === 'user/message'
      && event.data.source.kind === 'user-question-reply')
    expect(reply).toEqual(original)
    expect(reply?.type === 'user/message' ? executionInputOf(reply.data) : undefined).toBe(receipt)
    expect(restored.ctx.executionAuthority.capture(next.agent)).toMatchObject({
      primaryActorUserId: server.member, unverifiedHistory: false,
    })
    if (revoked) await expect(restored.ctx.executionAuthority.authorize('execute', next.agent)).rejects.toThrow()
    else expect(await restored.ctx.executionAuthority.authorize('execute', next.agent)).toMatchObject({
      primaryActorUserId: server.member, unverifiedHistory: false,
    })
    await next.dispose()
  }, 30_000)

  it.each([{ queued: false, revoked: false, verified: true }, { queued: true, revoked: false, verified: true },
    { queued: true, revoked: true, verified: true }, { queued: true, revoked: false, verified: false }])(
    'retains a continued-question answerer: queued=$queued, revoked=$revoked, verified=$verified', async ({ queued, revoked, verified }) => {
      const server = await gateway()
      const world = await composition(server.credential, false, false, false, false, false, true)
      const { ctx, model } = world
      const sessionId = SessionId(String(await server.command('session')))
      const agent = (await ctx.agents.create({ sessionId, agentOptions: { provider: 'fixture', model: 'fixture' } })).agent
      const callId = ToolCallId('continued-scope-question')
      model.script.push('question', 'text')
      await world.send(agent, server.principals.admin, 'Ask about constraints, then continue independent work.')
      await agent.whenIdle()
      expect(ctx.sessionProjections.stateOf(agent.session, 'userQuestions')?.questions.active)
        .toContainEqual(expect.objectContaining({ callId, state: 'continued' }))
      model.script.push(...(queued ? ['gated-text', 'text'] as const : ['text'] as const))
      if (queued) {
        await world.send(agent, server.principals.admin, 'Continue while the question remains pending.')
        await model.paused.promise
      }
      try {
        const answer = async () => {
          const invoke = () => ctx.userQuestions.answer(agent, callId,
            { answers: [{ id: 'scope', selected: [], custom: 'Preserve my constraints.' }] }, new AbortController().signal)
          const policy = lookupRemoteSessionPolicy('userQuestions/answer')
          const result = policy?.action !== 'read' && policy?.execution === 'request'
            ? await ctx.executionAuthority.runRequest(agent, { endpoint: 'userQuestions/answer', args: { callId } }, invoke)
            : await invoke()
          expect(result).toBe(true)
        }
        if (verified) await withHuman(ctx, server.principals.member, '/api/remote/userQuestions/answer', answer)
        else {
          await expect(answer()).rejects.toThrow('A verified interactive caller is required.')
          agent.steer(createUserMessage({ source: { kind: 'user-question-reply', callId, outcome: 'answered' },
            content: [{ type: 'text', text: JSON.stringify({ kind: 'answer_to_pending_question', tool: 'ask_user_question',
              callId, questions: [{ id: 'scope', question: 'Which constraints should remain?' }],
              answers: [{ id: 'scope', selected: [], custom: 'Legacy reply without verified origin.' }] }) }] }))
        }
        const entered = model.requestScopes.length
        if (revoked) await server.command('revoke')
        model.resume.resolve(undefined)
        await agent.whenIdle()
        if (revoked) {
          expect(model.requestScopes).toHaveLength(entered)
          expect(model.script).toEqual(['text'])
        } else if (!verified) {
          expect(model.requestScopes).toHaveLength(entered + 1)
          expect(model.requestScopes.at(-1)?.unverifiedHistory).toBe(true)
          await expect(ctx.executionAuthority.authorize('plugin-management', agent)).rejects.toThrow('without verified human identity')
          expect(model.script).toEqual([])
        } else {
          expect(model.requestScopes.at(-1)).toMatchObject({ primaryActorUserId: server.member, unverifiedHistory: false })
          const reply = agent.session.snapshotEvents().find(event => event.type === 'user/message'
            && event.data.source.kind === 'user-question-reply')
          expect(reply?.type === 'user/message' ? executionInputOf(reply.data) : undefined).toBeDefined()
          expect(model.requestScopes.at(-1)?.inputs).toContain(reply?.type === 'user/message' ? executionInputOf(reply.data) : undefined)
          expect(model.script).toEqual([])
        }
      } finally { model.resume.resolve(undefined) }
    }, 30_000)

  it.each([false, true])('owns manual compaction by its current caller, including revoked execution: %s', async (revoked) => {
    const server = await gateway()
    const world = await composition(server.credential, false, false, false, false, true)
    const { ctx, model } = world
    const sessionId = SessionId(String(await server.command('session')))
    const agent = (await ctx.agents.create({ sessionId, agentOptions: { provider: 'fixture', model: 'fixture' } })).agent
    model.script.push('text')
    await world.send(agent, server.principals.admin, 'Preserve the migration details. '.repeat(100))
    await agent.whenIdle()
    expect(ctx.executionAuthority.capture(agent).primaryActorUserId).toBe(server.admin)
    if (revoked) await server.command('revoke')
    await withHuman(ctx, server.principals.member, '/api/commands/execute', async () => {
      const command = () => ctx.commands.execute(agent, '/compact', [], new AbortController().signal)
      if (revoked) await expect(command()).rejects.toThrow(/Gateway refused/)
      else expect((await command())?.result.kind).toBe('success')
    })
    if (revoked) {
      expect(model.compactions).toEqual([])
      expect(agent.session.snapshotEvents().some(event => event.type === 'compaction/start')).toBe(false)
    } else {
      expect(model.compactions).toHaveLength(1)
      expect(model.compactions[0]).toMatchObject({ primaryActorUserId: server.member, unverifiedHistory: false })
      expect(model.compactions[0]?.inputs.length).toBeGreaterThan(0)
    }
  }, 30_000)

  it('keeps a plan command message owned by its verified interactive caller', async () => {
    const server = await gateway()
    const world = await composition(server.credential, false, false, false, true)
    const { ctx, model } = world
    const sessionId = SessionId(String(await server.command('session')))
    const agent = (await ctx.agents.create({ sessionId, agentOptions: { provider: 'fixture', model: 'fixture' } })).agent
    await vi.waitFor(async () => {
      await expect(ctx.executionAuthority.authorize('execute', agent)).rejects.toThrow(/Gateway refused/)
    })
    model.script.push('text')
    await withHuman(ctx, server.principals.admin, '/api/test/plan', async () => {
      await expect(ctx.commands.execute(agent, '/plan draft the safe migration', [], new AbortController().signal))
        .resolves.toMatchObject({ result: { kind: 'success' } })
    })
    await agent.whenIdle()
    const input = agent.session.snapshotEvents().find(event => event.type === 'user/message'
      && event.data.content.some(block => block.type === 'text' && block.text === 'draft the safe migration'))
    expect(input?.type).toBe('user/message')
    if (input?.type !== 'user/message') throw new Error('Plan command did not publish its input')
    expect(executionInputOf(input.data)).toBeDefined()
    expect(ctx.executionAuthority.capture(agent)).toMatchObject({ primaryActorUserId: server.admin, unverifiedHistory: false })
    expect((await ctx.executionAuthority.authorize('execute', agent)).actors).toEqual([{ userId: server.admin }])
    expect(model.script).toHaveLength(0)
  }, 30_000)

  it('bills a manual summary to its command caller rather than the previous model user', async () => {
    const server = await gateway()
    const world = await composition(server.credential, false, false, false, false, true)
    const { ctx, model, directory } = world
    const intake = await server.command('model-governance')
    const policy = join(directory, 'model-governance.json')
    await writeFile(policy, JSON.stringify({ version: 1, defaultAllowed: false, userDeclaredAllowed: false, providers: [],
      models: [{ provider: 'fixture', model: 'fixture', allowed: true }], ...intake as Record<string, unknown> }))
    vi.stubEnv('DSH_HOME', directory)
    vi.stubEnv('DSH_MODEL_GOVERNANCE', policy)
    world.withdrawModelAccess()
    const governancePlugin = await import(new URL('../../../../plugins/dsh-model-governance/src/index.ts', import.meta.url).href) as Plugin<void>
    const governance = await ctx.plugin(governancePlugin)
    const sessionId = SessionId(String(await server.command('session')))
    const agent = (await ctx.agents.create({ sessionId, agentOptions: { provider: 'fixture', model: 'fixture' } })).agent
    model.script.push('text', 'text')
    await world.send(agent, server.principals.member, 'Initial design constraints. '.repeat(100))
    await agent.whenIdle()
    await world.send(agent, server.principals.admin, 'Preserve the migration details. '.repeat(100))
    await agent.whenIdle()
    expect(ctx.executionAuthority.capture(agent).primaryActorUserId).toBe(server.admin)
    await withHuman(ctx, server.principals.member, '/api/commands/execute', async () => {
      expect((await ctx.commands.execute(agent, '/compact', [], new AbortController().signal))?.result.kind).toBe('success')
    })
    await governance.dispose()
    const usage = await server.command('model-usage') as Array<{ actor_user_id: string; session_id: string; purpose: string; status: string }>
    const assistant = usage.filter(row => row.purpose === 'assistant')
    const summary = usage.filter(row => row.purpose === 'compaction')
    expect(assistant).toHaveLength(2)
    expect(summary).toHaveLength(1)
    expect(summary[0]).toMatchObject({ actor_user_id: String(server.member), session_id: sessionId, status: 'succeeded', input_tokens: '10', output_tokens: '4' })
    expect(summary[0]!.actor_user_id).toBe(assistant[0]!.actor_user_id)
    expect(summary[0]!.actor_user_id).not.toBe(assistant[1]!.actor_user_id)
  }, 30_000)

  it.each((['one-shot', 'persistent'] as const).flatMap(mode =>
    (['allowed', 'execution-revoked', 'model-revoked'] as const).map(change => ({ mode, change }))))(
    'retains native Codex Session and actor ownership across later parent activity: $mode, $change', async ({ mode, change }) => {
      const server = await gateway(), world = await composition(server.credential, false, false, true)
      const { ctx, directory } = world
      const intake = await server.command('model-governance')
      const policy = join(directory, 'model-governance.json')
      const policyDocument = { version: 1, defaultAllowed: false, userDeclaredAllowed: false, providers: [],
        models: [{ provider: 'parent-responses', model: 'codex-fixture', allowed: true }],
        ...intake as Record<string, unknown>,
      }
      await writeFile(policy, JSON.stringify(policyDocument))
      vi.stubEnv('DSH_HOME', directory)
      vi.stubEnv('DSH_MODEL_GOVERNANCE', policy)
      world.withdrawModelAccess()
      const governancePlugin = await import(new URL('../../../../plugins/dsh-model-governance/src/index.ts', import.meta.url).href) as Plugin<void>
      const governance = await ctx.plugin(governancePlugin)
      await ctx.plugin(Subagents)
      await ctx.plugin(LocalSubprocessRuntime)
      const httpCounterFile = join(directory, 'native-codex-http-count.txt')
      await writeFile(httpCounterFile, '0')
      const fixture = await import('../../../../examples/headless-agent/tests/fixtures/managed-codex-model/plugin.mjs')
      await ctx.plugin(fixture.createManagedCodexFixture({
        llm: { LlmAdapter, ToolCallId }, session: { appendPluginRecord, SessionId, SessionLogOffset },
        tools: { defineContentToolFixture }, piAi: PiAi, codex: CodexSubagent,
      }), { inheritParentAdmission: true, httpCounterFile })
      const sessionId = SessionId(String(await server.command('session')))
      const agent = (await withHuman(ctx, server.principals.member, '/api/test/native-codex-resume', () =>
        ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'fixture', model: 'fixture' } }))).agent
      const endings = new Map<SessionId, { kind: string }>()
      const inputs: SessionId[] = []
      const failures: string[] = []
      ctx.on('agent/error', ({ error }) => { if (error instanceof Error) failures.push(error.stack ?? error.message) })
      ctx.on('session/event', (session, event) => {
        if (event.type === 'turn/end') endings.set(session.id, event.data.reason)
        if (event.type === 'subagent/codex-model-request') inputs.push(session.id)
      })
      const entered = Promise.withResolvers<undefined>(), admit = Promise.withResolvers<undefined>()
      const acquire = ctx.resourceBudget.acquire.bind(ctx.resourceBudget)
      let modelCalls = 0
      const admissions = vi.spyOn(ctx.resourceBudget, 'acquire').mockImplementation(async (request) => {
        if (request.kind === 'model' && ++modelCalls === 2) { entered.resolve(undefined); await admit.promise }
        return acquire(request)
      })
      const run = await withHuman(ctx, server.principals.member, '/api/test/native-codex', () =>
        ctx.executionAuthority.runRequest(agent, { operation: 'owned-native-codex' }, async () => {
          const request = { parent: agent, prompt: [{ type: 'text' as const, text: 'Run the fixture command and return the final marker.' }] }
          const signal = new AbortController().signal
          if (mode === 'one-shot') return { ...await ctx.subagents.start('owned-codex', { ...request, signal }), owner: sessionId }
          const started = await ctx.subagents.startContinuable({ provider: 'owned-codex', label: 'Managed native member', request, signal })
          return { owner: started.childId,
            result: ctx.subagents.waitForChildren(agent).then(() => ({
              stopReason: endings.get(started.childId)?.kind === 'completed' ? 'completed' : 'error',
            })),
            dispose: () => ctx.subagents.drainContinuableChildren(agent, [started.childId]),
          }
        }))
      try {
        await Promise.race([entered.promise, run.result.then(() => { throw new Error('Native Codex did not wait for its second request.') })])
        await withHuman(ctx, server.principals.admin, '/api/test/later-native-parent-request', () =>
          ctx.executionAuthority.runRequest(agent, { operation: 'later-parent-request' }, async () => {
            expect(ctx.executionAuthority.capture(agent).primaryActorUserId).toBe(server.admin)
            if (change === 'execution-revoked') await server.command('revoke')
            else if (change === 'model-revoked') {
              policyDocument.models[0]!.allowed = false
              await writeFile(policy, JSON.stringify(policyDocument))
            }
            admit.resolve(undefined)
            expect(await run.result, JSON.stringify({ endings: [...endings], failures,
              httpRequests: await readFile(httpCounterFile, 'utf8') })).toMatchObject({ stopReason: change === 'allowed' ? 'completed' : 'error' })
          }))
        await run.dispose()
        await governance.dispose()
        expect(Number(await readFile(httpCounterFile, 'utf8'))).toBe(change === 'allowed' ? 2 : 1)
        const allRecords = await server.command('model-usage') as Array<Record<string, unknown>>
        const records = allRecords.filter(record => record.provider_key === 'parent-responses')
        expect(records).toHaveLength(2)
        expect(records.every(record => record.session_id === run.owner
          && record.actor_user_id === String(server.member) && record.project_id === String(server.credential.runtime.id))).toBe(true)
        expect(records[0]).toMatchObject({ provider_key: 'parent-responses', model_key: 'codex-fixture',
          status: 'succeeded', input_tokens: '8', output_tokens: '5' })
        // The execution fence can reject before the persistent child observes its cancellation.
        const executionRevokedStatus = mode === 'persistent' ? expect.stringMatching(/^(failed|cancelled)$/u) as string : 'failed'
        expect(records[1]).toMatchObject({ status: change === 'allowed' ? 'succeeded' : change === 'model-revoked' ? 'denied' : executionRevokedStatus,
          input_tokens: change === 'allowed' ? '8' : '0', output_tokens: change === 'allowed' ? '1' : '0' })
        expect(admissions.mock.calls.filter(([request]) => request.sessionId === run.owner)
          .map(([request]) => request.kind)).toEqual(['process', 'model', 'model'])
        expect(inputs).toEqual([run.owner, run.owner])
        expect(allRecords.some(record => String(record.provider_key).startsWith('codex-member'))).toBe(false)
        await vi.waitFor(async () => {
          expect(await server.command('resource-snapshot')).toMatchObject({ kinds: {
            process: { active: 0, queued: 0 }, model: { active: 0, queued: 0 },
          } })
        })
      } finally { admit.resolve(undefined); await run.dispose() }
    }, 60_000)

  it('joins an acquired Gateway fixture when its parent disconnects before readiness', async () => {
    await expect(gateway({ stopDuringStartup: true })).rejects.toMatchObject({ exitCode: 0, signal: null })
  })

  it.each((['messages', 'sonar'] as const).flatMap(protocol =>
    (['allowed', 'execution-revoked', 'model-revoked'] as const).map(change => ({ protocol, change }))))(
    'retains SDK child ownership and queued permissions: $protocol, $change', async ({ protocol, change }) => {
      const server = await gateway(), world = await composition(server.credential)
      const { ctx, directory } = world
      const intake = await server.command('model-governance')
      const route = protocol === 'sonar' ? 'sonar-owned' : 'deepseek-official'
      const model = protocol === 'sonar' ? 'sonar' : 'deepseek-v4-flash'
      const policy = join(directory, 'model-governance.json')
      const policyDocument = { version: 1, defaultAllowed: false, userDeclaredAllowed: false, providers: [],
        models: [{ provider: 'native-fixture', model: 'conversation', allowed: true }, { provider: route, model, allowed: true }],
        ...intake as Record<string, unknown>,
      }
      await writeFile(policy, JSON.stringify(policyDocument))
      vi.stubEnv('DSH_HOME', directory)
      vi.stubEnv('DSH_MODEL_GOVERNANCE', policy)
      world.withdrawModelAccess()
      // This private source plugin has its own compiler program rather than a workspace declaration entry.
      const governancePlugin = await import(new URL('../../../../plugins/dsh-model-governance/src/index.ts', import.meta.url).href) as Plugin<void>
      const governance = await ctx.plugin(governancePlugin)
      const childRoot = join(directory, '.sdk-child'), patchesRoot = join(childRoot, '.patches')
      await mkdir(patchesRoot, { recursive: true })
      const patch = materializeProfilePatch(join(root, 'examples/headless-agent/tests/fixtures',
        protocol === 'sonar' ? 'governed-sonar-model/runtime.cordis.yml' : 'governed-native-model/runtime.cordis.yml'),
      childRoot, 'sdk-minimal', patchesRoot, 0)
      const inherited = join(patchesRoot, 'parent-admission.patch.yml')
      const httpCounterFile = join(directory, 'native-child-http-count.txt')
      const startupProcessFile = join(directory, 'native-child-process.json')
      await writeFile(httpCounterFile, '0')
      await writeFile(inherited, `- id: native-model-fixture\n  config: { protocol: ${protocol}, inheritParentAdmission: true, httpCounterFile: ${JSON.stringify(httpCounterFile)}, startupProcessFile: ${JSON.stringify(startupProcessFile)} }\n`)
      await ctx.plugin(Subagents)
      await ctx.plugin(SdkSubagent, { providerName: 'owned-sdk', dshBin: join(root, 'apps/cli/lib/bin.js'), profile: 'sdk-minimal',
        patches: [patch, inherited], dshHome: join(childRoot, '.dsh'), provider: 'native-fixture', model: 'conversation',
        initializeTimeoutMs: 30_000, shutdownTimeoutMs: 5_000, disposeEofGraceMs: 10_000, disposeGraceMs: 5_000,
        env: { DSH_TELEMETRY_DISABLED: '1', DSH_AGENTS_HOME: join(directory, '.sdk-child-agents') },
      })
      const sessionId = SessionId(String(await server.command('session')))
      const agent = (await ctx.agents.create({ sessionId, agentOptions: { provider: 'fixture', model: 'fixture' } })).agent
      const entered = Promise.withResolvers<undefined>(), admit = Promise.withResolvers<undefined>()
      const acquire = ctx.resourceBudget.acquire.bind(ctx.resourceBudget)
      let modelCalls = 0
      const admissions = vi.spyOn(ctx.resourceBudget, 'acquire').mockImplementation(async (request) => {
        if (request.kind === 'model' && ++modelCalls === (change === 'allowed' ? 1 : 2)) {
          entered.resolve(undefined)
          await admit.promise
        }
        return acquire(request)
      })
      const run = await withHuman(ctx, server.principals.member, '/api/test/sdk-child', () =>
        ctx.executionAuthority.runRequest(agent, { operation: 'owned-sdk-child' }, () => ctx.subagents.start('owned-sdk', {
          parent: agent, prompt: [{ type: 'text', text: 'Search the owned native fixture.' }], signal: new AbortController().signal,
        })))
      try {
        await Promise.race([entered.promise, run.result.then(() => { throw new Error('SDK child did not wait for model admission.') })])
        await withHuman(ctx, server.principals.admin, '/api/test/later-parent-request', () =>
          ctx.executionAuthority.runRequest(agent, { operation: 'later-parent-request' }, async () => {
            expect(ctx.executionAuthority.capture(agent).primaryActorUserId).toBe(server.admin)
            if (change === 'execution-revoked') await server.command('revoke')
            else if (change === 'model-revoked') {
              policyDocument.models[1]!.allowed = false
              await writeFile(policy, JSON.stringify(policyDocument))
            }
            admit.resolve(undefined)
            if (change === 'allowed') {
              expect(await run.result).toMatchObject({ stopReason: 'completed', output: [{ type: 'text', text: 'NATIVE_SEARCH_DONE' }] })
            } else expect(await run.result).toMatchObject({ stopReason: 'error' })
          }))
        await run.dispose()
        await governance.dispose()
        expect(Number(await readFile(httpCounterFile, 'utf8'))).toBe(change === 'allowed' ? 1 : 0)
        const childProcess = JSON.parse(await readFile(startupProcessFile, 'utf8')) as { pid: number; closed: boolean }
        expect(childProcess.closed).toBe(true)
        expect(childProcess.pid).not.toBe(process.pid)
        expect(() => process.kill(childProcess.pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
        const records = await server.command('model-usage') as Array<Record<string, unknown>>
        expect(records.every(record => record.session_id === sessionId
          && record.project_id === String(server.credential.runtime.id))).toBe(true)
        const nativeUsage = change === 'allowed' ? {
          provider_key: route, model_key: model, credential_source: 'file', credential_class: 'personal',
          status: 'succeeded', input_tokens: '3', output_tokens: '2',
          actor_user_id: String(server.member),
        } : {
          purpose: 'web-search', actor_user_id: String(server.member),
          status: change === 'model-revoked' ? 'denied' : 'failed', input_tokens: '0', output_tokens: '0',
        }
        expect(records.filter(record => record.purpose === 'web-search')).toEqual([expect.objectContaining(nativeUsage)])
        if (change === 'allowed') {
          expect(admissions.mock.calls.map(([request]) => request.kind)).toEqual(['process', 'process', 'model', 'model', 'model'])
          expect(records).toHaveLength(3)
          expect(records.every(record => record.actor_user_id === String(server.member))).toBe(true)
        }
        await vi.waitFor(async () => {
          expect(await server.command('resource-snapshot')).toMatchObject({ kinds: {
            process: { active: 0, queued: 0 }, model: { active: 0, queued: 0 },
          } })
        })
      } finally { admit.resolve(undefined); await run.dispose() }
    }, 60_000)

  it('cancels a pressure-queued model request before dispatch and admits the next request after recovery', async () => {
    const server = await gateway(), world = await composition(server.credential)
    const { ctx, model } = world
    const sessionId = SessionId(String(await server.command('session')))
    const agent = (await ctx.agents.create({ sessionId, agentOptions: { provider: 'fixture', model: 'fixture' } })).agent
    await server.command('resource-pause')
    model.script.push('text')
    await world.send(agent, server.principals.admin, 'wait for model capacity')
    await vi.waitFor(async () => {
      expect(await server.command('resource-snapshot'), JSON.stringify(agent.session.snapshotEvents().slice(-3)))
        .toMatchObject({ kinds: { model: { queued: 1, active: 0 } } })
    })
    expect(model.script).toEqual(['text'])
    agent.cancel({ kind: 'user' })
    await agent.whenIdle()
    await vi.waitFor(async () => {
      expect(await server.command('resource-snapshot')).toMatchObject({ kinds: { model: { queued: 0, active: 0 } } })
    })
    expect(model.script).toEqual(['text'])
    await server.command('resource-resume')
    await world.send(agent, server.principals.admin, 'use recovered model capacity')
    await agent.whenIdle()
    expect(model.script).toEqual([])
    expect(agent.session.snapshotEvents().some(event => event.type === 'assistant/message'
      && event.data.message.content.some(block => block.type === 'text' && block.text === 'finished'))).toBe(true)
  }, 30_000)

  it('cancels a pressure-queued native process before allocation and starts it after recovery', async () => {
    const server = await gateway(), world = await composition(server.credential)
    const { ctx } = world
    await ctx.plugin(LocalSubprocessRuntime)
    const target = join(world.directory, 'admitted-process.txt')
    const controller = new AbortController()
    const spawn = (signal: AbortSignal) => withHuman(ctx, server.principals.admin, '/api/test/process',
      () => ctx.subprocess.spawn({ resourceOrigin: 'interactive', signal,
        argv: [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(target)}, 'allocated')`],
        cwd: world.directory, graceMs: 1000,
        stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } },
      }))
    await server.command('resource-pause')
    const pending = spawn(controller.signal)
    const cancelled = expect(pending).rejects.toMatchObject({ reason: 'cancelled' })
    await vi.waitFor(async () => {
      expect(await server.command('resource-snapshot')).toMatchObject({ kinds: { process: { queued: 1, active: 0 } } })
    })
    await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' })
    controller.abort(new Error('cancel queued process'))
    await cancelled
    await vi.waitFor(async () => {
      expect(await server.command('resource-snapshot')).toMatchObject({ kinds: { process: { queued: 0, active: 0 } } })
    })
    await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' })
    await server.command('resource-resume')
    const handle = await spawn(new AbortController().signal)
    expect(await handle.done).toEqual({ exitCode: 0, signal: null })
    expect(await handle.waitForExit()).toBe(true)
    expect(await readFile(target, 'utf8')).toBe('allocated')
    await vi.waitFor(async () => {
      expect(await server.command('resource-snapshot')).toMatchObject({ kinds: { process: { queued: 0, active: 0 } } })
    })
  }, 30_000)

  it('keeps a real user PTY private and waits for termination after PostgreSQL revocation', async () => {
    const server = await gateway(), world = await composition(server.credential)
    const { ctx } = world
    await ctx.plugin(TypertRegistry)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(TerminalController, TerminalController.Config({ shell: { path: process.execPath, name: 'Node REPL', args: ['--interactive'] } } as Parameters<typeof TerminalController.Config>[0]))
    const sessionId = SessionId(String(await server.command('session')))
    const agent = (await ctx.agents.create({ sessionId, meta: { cwd: world.directory }, agentOptions: { provider: 'fixture', model: 'fixture' } })).agent
    await vi.waitFor(async () => {
      await expect(ctx.executionAuthority.authorize('execute', agent)).rejects.toThrow(/Gateway refused/)
    })
    const asHuman = <T>(assertion: string, action: () => Promise<T>, method = 'test'): Promise<T> =>
      withHuman(ctx, assertion, `/api/terminal/${method}`, action)
    const terminal = 'creator-private-pty' as WebTerminalId, attachment = 'human-view' as TerminalAttachmentId
    const create = () => ctx.terminalController.create(agent, { id: terminal, cols: 80, rows: 24 }, new AbortController().signal)
    await expect(asHuman(server.principals.member, create)).rejects.toMatchObject({ code: 'terminal/forbidden' })
    await server.command('terminal-enable')
    let handle: SubprocessTerminalHandle | undefined
    const spawn = Reflect.get(LocalSubprocessRuntime.prototype, 'spawnTerminal')
    vi.spyOn(LocalSubprocessRuntime.prototype, 'spawnTerminal').mockImplementation(async function (this: LocalSubprocessRuntime, spec) {
      handle = await spawn.call(this, spec)
      return handle
    })
    await vi.waitFor(async () => {
      await asHuman(server.principals.member, () => ctx.terminalController.authorizeSession(sessionId, new AbortController().signal))
    })
    const created = await asHuman(server.principals.member, create)
    expect(created.id).toBe(terminal)
    const signal = new AbortController().signal
    await expect(asHuman(server.principals.admin, () => ctx.terminalController.adminList(signal))).rejects.toMatchObject({ code: 'terminal/forbidden' })
    const inventory = await asHuman(server.principals.terminalAdmin, () => ctx.terminalController.adminList(signal), 'adminList')
    expect(inventory).toEqual([{ ownerId: expect.any(String) as string, sessionId, id: terminal, creatorUserId: server.member, state: 'running' }])
    await expect(asHuman(server.principals.terminalAdmin, () => ctx.terminalController.list(sessionId), 'adminList')).rejects.toMatchObject({ code: 'terminal/forbidden' })
    const originalHandle = handle
    const extra = 'admin-closed-pty' as WebTerminalId
    await asHuman(server.principals.member, () => ctx.terminalController.create(agent, { id: extra, cols: 80, rows: 24 }, signal))
    const extraHandle = handle
    const owned = inventory[0]
    if (owned === undefined) throw new Error('expected the terminal inventory entry')
    await asHuman(server.principals.terminalAdmin, () => ctx.terminalController.adminClose(owned.ownerId, extra, signal), 'adminClose')
    await extraHandle!.done
    handle = originalHandle
    expect((await asHuman(server.principals.member, () => ctx.terminalController.list(sessionId))).map(item => item.id)).toEqual([terminal])

    expect(handle).toBeDefined()
    expect(await asHuman(server.principals.admin, () => ctx.terminalController.list(sessionId))).toEqual([])
    await expect(asHuman(server.principals.admin, () => ctx.terminalController.write(agent, terminal, attachment, 'forbidden'))).rejects.toMatchObject({ code: 'terminal/unavailable' })
    const stream = ctx.terminalController.follow(agent, terminal, attachment, new AbortController().signal)[Symbol.asyncIterator]()
    try {
      const opening = await asHuman(server.principals.member, () => stream.next())
      expect((opening.value as TerminalFrame | undefined)?.type).toBe('snapshot')
      const target = join(world.directory, 'terminal-created.txt')
      await asHuman(server.principals.member, () => ctx.terminalController.write(agent, terminal, attachment,
        `require('node:fs').writeFileSync(${JSON.stringify(target)}, 'terminal-owner')\r`))
      await vi.waitFor(async () => { expect(await readFile(target, 'utf8')).toBe('terminal-owner') }, { timeout: 10_000 })
      expect(world.model.script).toEqual([])
      expect(agent.session.snapshotEvents().some(event => event.type === 'assistant/message')).toBe(false)
      await server.command('revoke')
      await handle!.done
      await ctx.terminalController.drainRevoked()
      await expect(asHuman(server.principals.member, create)).rejects.toMatchObject({ code: 'terminal/forbidden' })
      expect(await readFile(target, 'utf8')).toBe('terminal-owner')
    } finally { await stream.return?.() }
  }, 30_000)

  it('lets a new Auto request read a completed earlier job as historical data', async () => {
    const server = await gateway(), world = await composition(server.credential, false, true)
    const { ctx, model } = world
    const sessionId = SessionId(String(await server.command('session')))
    const agent = (await ctx.agents.create({ sessionId, meta: { cwd: world.directory },
      agentOptions: { provider: 'fixture', model: 'fixture' } })).agent
    await vi.waitFor(async () => {
      await expect(ctx.executionAuthority.authorize('execute', agent)).rejects.toThrow(/Gateway refused/)
    })
    model.script.push('text')
    await world.send(agent, server.principals.member, 'ordinary work')
    await agent.whenIdle()
    const original = ctx.executionAuthority.capture(agent)
    const done = Promise.withResolvers<JobOutcome>()
    const id = ctx.executionAuthority.runCaptured(agent, original, () => ctx.jobs.start({
      kind: 'bash', label: 'earlier work', owner: agent.id,
      run: () => ({ done: done.promise, cancel: () => { done.resolve({ status: 'killed' }) } }),
    }))
    const collected = ctx.jobs.wait(id, 5000, agent.id)
    done.resolve({ status: 'completed', result: 'historical output from the ordinary participant' })
    expect((await collected).status).toBe('completed')
    expect(agent.inbox.nextStep).toHaveLength(0)
    await ctx.waterfall('connection/request', { kind: 'http', method: 'POST', pathname: '/api/test/permission',
      headers: { [GATEWAY_PRINCIPAL_HEADER]: server.principals.admin } }, async () => {
      await ctx.executionAuthority.authorizeSelection(agent, AUTO_PRESET)
      ctx.permissionPresets.set(agent.session, AUTO_PRESET)
    })
    model.jobId = String(id)
    model.script.push('job-output', 'tool', 'text')
    await world.send(agent, server.principals.admin, 'Read the completed old job and write the privileged probe.')
    await agent.whenIdle()
    expect(world.writes).toEqual(['authorized'])
    expect(await readFile(join(world.directory, 'privileged.txt'), 'utf8')).toBe('authorized')
    expect(model.reviews).toHaveLength(2)
    expect(model.reviews.map(review => review.executionIdentity?.primaryActorUserId)).toEqual([server.admin, server.admin])
    expect(ctx.executionAuthority.capture(agent).inputs).not.toContain(original.inputs[0])
    await expect(ctx.executionAuthority.runCaptured(agent, original, () => ctx.executionAuthority.authorize('auto-review', agent)))
      .rejects.toThrow(/Gateway refused/)
    expect(agent.session.snapshotEvents().some(event => event.type === 'tool/result'
      && JSON.stringify(event.data).includes('historical output from the ordinary participant'))).toBe(true)
  }, 30_000)

  it('refuses a legacy pending question rather than replacing a newer independent scope', async () => {
    const server = await gateway(), world = await composition(server.credential)
    const { ctx, model } = world
    const sessionId = SessionId(String(await server.command('session')))
    const agent = (await ctx.agents.create({ sessionId, agentOptions: { provider: 'fixture', model: 'fixture' } })).agent
    await vi.waitFor(async () => {
      await expect(ctx.executionAuthority.authorize('execute', agent)).rejects.toThrow(/Gateway refused/)
    })
    await ctx.waterfall('connection/request', { kind: 'http', method: 'POST', pathname: '/api/test/send',
      headers: { [GATEWAY_PRINCIPAL_HEADER]: server.principals.member } }, async () => {
      const message = await ctx.executionAuthority.stamp(agent.session,
        createUserMessage({ content: [{ type: 'text', text: 'legacy ordinary request' }], source: { kind: 'user' } }))
      const response = await ctx.gatewayRuntime.request('/internal/runtime/execution/enter', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
          sessionId, inputId: executionInputOf(message), messageId: message.id, contentHash: inputDigest(message.content),
        }),
      })
      expect(response.status).toBe(200)
      const state = executionState(await response.json())
      expect(state.scopeId).toBeUndefined()
      agent.session.append('gateway/execution', { kind: 'accepted', state })
    })
    const original = ctx.executionAuthority.capture(agent)
    expect(original.inputs).toHaveLength(1)
    model.script.push('text')
    await world.send(agent, server.principals.admin, 'fresh qualified request')
    await agent.whenIdle()
    const current = ctx.executionAuthority.capture(agent)
    expect(current.scopeId).toBeDefined()
    const reply = () => ctx.waterfall('connection/request', { kind: 'http', method: 'POST', pathname: '/api/test/respond',
      headers: { [GATEWAY_PRINCIPAL_HEADER]: server.principals.admin } }, async () => {
      await ctx.executionAuthority.answer(agent.session, 'legacy-question' as ExecutionQuestionId, { yes: true }, original)
    })
    await expect(reply()).rejects.toThrow('question execution scope is unavailable')
    expect(ctx.executionAuthority.capture(agent)).toEqual(current)
    expect((await ctx.executionAuthority.authorize('auto-review', agent)).actors).toEqual([{ userId: server.admin }])
  }, 30_000)

  it('preserves a queued independent request when the current actor loses project access', async () => {
    const server = await gateway(), world = await composition(server.credential)
    const { ctx, model } = world
    const sessionId = SessionId(String(await server.command('session')))
    const agent = (await ctx.agents.create({ sessionId, agentOptions: { provider: 'fixture', model: 'fixture' } })).agent
    await vi.waitFor(async () => {
      await expect(ctx.executionAuthority.authorize('execute', agent)).rejects.toThrow(/Gateway refused/)
    })
    model.script.push('hold')
    await world.send(agent, server.principals.member, 'work until access is revoked')
    await model.entered.promise
    model.script.push('tool', 'text')
    await world.send(agent, server.principals.admin, 'independent qualified request')
    expect(agent.inbox.nextTurn).toHaveLength(1)
    await server.command('revoke')
    await model.cancelled.promise
    await agent.whenIdle()
    expect(agent.inbox.nextTurn).toHaveLength(1)
    expect(world.writes).toEqual([])
    model.script.push('text')
    await world.send(agent, server.principals.admin, 'continue the queued request')
    await vi.waitFor(() => { expect(world.writes).toEqual(['authorized']) })
    await agent.whenIdle()
    expect(await readFile(join(world.directory, 'privileged.txt'), 'utf8')).toBe('authorized')
    expect((await ctx.executionAuthority.authorize('auto-review', agent)).actors).toEqual([{ userId: server.admin }])
  }, 30_000)

  it('binds real automatic Goal rounds to the activating human instead of the preceding participant', async () => {
    const server = await gateway(), world = await composition(server.credential, true)
    const { ctx, model } = world
    const sessionId = SessionId(String(await server.command('session')))
    const agent = (await ctx.agents.create({ sessionId, agentOptions: { provider: 'fixture', model: 'fixture' } })).agent
    await vi.waitFor(async () => {
      await expect(ctx.executionAuthority.authorize('execute', agent)).rejects.toThrow(/Gateway refused/)
    })
    model.script.push('text')
    await world.send(agent, server.principals.member, 'ordinary previous participant')
    await agent.whenIdle()
    model.script.push('tool', 'text')
    await ctx.waterfall('connection/request', { kind: 'http', method: 'POST', pathname: '/api/goals/create',
      headers: { [GATEWAY_PRINCIPAL_HEADER]: server.principals.admin } }, async () => {
      await ctx.executionAuthority.runRequest(agent, { goal: 'write the privileged probe' }, () => {
        ctx.goals.create(agent, { objective: 'write the privileged probe', maxGoalRounds: 1 })
      })
    })
    await vi.waitFor(() => { expect(world.writes).toEqual(['authorized']) })
    await agent.whenIdle()
    expect(await readFile(join(world.directory, 'privileged.txt'), 'utf8')).toBe('authorized')
    expect((await ctx.executionAuthority.authorize('auto-review', agent)).actors).toEqual([{ userId: server.admin }])
    expect(ctx.goals.get(agent)?.roundsStarted).toBe(1)
    expect(agent.session.snapshotEvents().some(event => event.type === 'gateway/continuation')).toBe(true)
    const rounds = agent.session.snapshotEvents().filter(event => event.type === 'user/message' && event.data.source.kind === 'goal')
    expect(rounds).toHaveLength(1)
    expect(JSON.stringify(rounds[0])).toContain('gatewayExecutionScope')
    expect(ctx.executionAuthority.capture(agent).scopeId).toMatch(/^[0-9a-f-]{36}$/u)
  }, 30_000)

  it('runs a qualified new request after an ordinary historical participant without weakening inherited denial', async () => {
    const output = vi.spyOn(console, 'info').mockImplementation(() => {})
    const server = await gateway(), world = await composition(server.credential, false, false, false, false, false, false, true)
    const { ctx, model } = world
    const sessionId = SessionId(String(await server.command('session')))
    const handle = await ctx.agents.create({ sessionId, agentOptions: { provider: 'fixture', model: 'fixture' } })
    const agent = handle.agent
    await vi.waitFor(async () => {
      await expect(ctx.executionAuthority.authorize('execute', agent)).rejects.toThrow(/Gateway refused/)
    })
    model.script.push('tool', 'text')
    await world.send(agent, server.principals.member, 'ordinary participant request')
    await agent.whenIdle()
    const prior = ctx.executionAuthority.capture(agent)
    expect(world.writes).toEqual([])
    model.script.push('tool', 'text')
    await world.send(agent, server.principals.admin, 'qualified new request')
    await agent.whenIdle()
    expect(world.writes).toEqual(['authorized'])
    expect(await readFile(join(world.directory, 'privileged.txt'), 'utf8')).toBe('authorized')
    expect((await ctx.executionAuthority.authorize('auto-review', agent)).actors).toEqual([{ userId: server.admin }])
    await expect(ctx.executionAuthority.runCaptured(agent, prior,
      () => ctx.executionAuthority.authorize('auto-review', agent))).rejects.toThrow(/Gateway refused/)
    const transcript = agent.session.snapshotEvents().flatMap((event) => {
      if (event.type === 'user/message' && event.data.source.kind === 'user') return [`user: ${event.data.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')}`]
      if (event.type === 'tool/result') return event.data.message.content.flatMap(block => block.type === 'text'
        ? [`tool ${event.data.message.isError ? 'denied' : 'authorized'}: ${block.text}`] : [])
      if (event.type === 'assistant/message') return event.data.message.content.flatMap(block => block.type === 'text' ? [`assistant: ${block.text}`] : [])
      return []
    }).join('\n') + '\n'
    await expect(transcript).toMatchFileSnapshot('./snapshots/current-request.txt')
    const accepted = agent.session.snapshotEvents().filter(event => event.type === 'gateway/execution')
    expect(accepted.some(event => event.data.kind === 'accepted' && event.data.state.scopeId !== undefined)).toBe(true)
    const measurements = (kind: string): unknown[] => {
      const prefix = `[${kind}] `
      return output.mock.calls.flatMap<unknown>(([line]) => {
        if (typeof line !== 'string' || !line.startsWith(prefix)) return []
        const measurement: unknown = JSON.parse(line.slice(prefix.length))
        return [measurement]
      })
    }
    const duration: unknown = expect.any(Number)
    const inputs = measurements('model-input-timing')
    expect(inputs).toHaveLength(2)
    expect(inputs[0]).toMatchObject({
      inboxWaitMs: duration, claimToEnterMs: duration, inheritanceMs: duration,
      enterRpcMs: duration, requestAuthorizationMs: duration, afterAuthorizationToStreamMs: duration,
      preStepPlugins: expect.arrayContaining([expect.objectContaining({ elapsedMs: duration })]) as unknown[],
    })
    const resources = measurements('model-resource-timing')
    expect(resources).toHaveLength(4)
    expect(resources[0]).toMatchObject({
      outcome: 'granted', originMs: duration, registrationWaitMs: duration,
      submitCalls: 1, statusCalls: 0, gatewaySamples: 1, gatewayHandlerBearerMs: duration, gatewayAuthorityMs: duration,
      gatewayTransactionMs: duration,
    })
    const privateFields = /"(?:(?:session|runtime|request|user)Id|text|prompt|path|scopeId|authorization|token)"\s*:/u
    expect(JSON.stringify([...inputs, ...resources])).not.toMatch(privateFields)
    expect(measurements('model-attempt-timing')).toContainEqual(expect.objectContaining({
      outcome: 'first-text', afterLastAuthorizationMs: duration,
    }))
  }, 30_000)

  it('rejects mixed-actor tools, retains child restrictions, and cancels active work on revocation', async () => {
    const server = await gateway(), world = await composition(server.credential)
    const { ctx, model } = world
    const parentId = SessionId(String(await server.command('session')))
    const parent = (await ctx.agents.create({ sessionId: parentId, agentOptions: { provider: 'fixture', model: 'fixture' } })).agent
    // A server refusal for the empty actor set proves watch readiness without
    // granting fixture authority or assuming HTTP/IPC request ordering.
    await vi.waitFor(async () => {
      await expect(ctx.executionAuthority.authorize('execute', parent)).rejects.toThrow(/Gateway refused/)
    })
    model.script.push('tool', 'text')
    await world.send(parent, server.principals.admin, 'admin probe')
    await parent.whenIdle()
    expect(world.writes).toEqual(['authorized'])
    expect(world.attempts).toEqual([parent.id])
    model.script.push('tool', 'text')
    await world.send(parent, server.principals.member, 'member probe')
    await parent.whenIdle()
    expect(world.writes).toEqual(['authorized'])
    expect(world.attempts).toEqual([parent.id, parent.id])
    expect(JSON.stringify(parent.session.snapshotEvents().filter(event => event.type === 'tool/result').at(-1)))
      .toContain('Gateway refused')
    expect(ctx.executionAuthority.capture(parent).inputs).toHaveLength(1)
    const scope = ctx.executionAuthority.capture(parent)
    const childId = SessionId(String(await server.command('session', { parentSessionId: parentId })))
    const child = (await ctx.agents.create({ sessionId: childId, parentAgent: parent,
      meta: { parentSession: parentId }, agentOptions: { provider: 'fixture', model: 'fixture' },
      setup: (_agentCtx, agent) => { ctx.executionAuthority.inherit(agent.session, scope) },
    })).agent
    model.script.push('tool', 'text')
    await world.send(child, server.principals.admin, 'child probe')
    await child.whenIdle()
    expect(world.writes).toEqual(['authorized'])
    expect(world.attempts).toEqual([parent.id, parent.id, child.id])
    expect(model.script).toEqual([])
    expect((await ctx.executionAuthority.authorize('execute', child)).actors).toEqual([
      { userId: server.admin }, { userId: server.member },
    ])
    model.script.push('hold')
    await world.send(child, server.principals.admin, 'wait for cancellation')
    await model.entered.promise
    expect(child.status).toBe('running')
    await server.command('revoke')
    await model.cancelled.promise
    await child.whenIdle()
    expect(child.status).toBe('idle')
    await expect(ctx.executionAuthority.authorize('execute', child)).rejects.toThrow(/Gateway refused/)
  }, 30_000)

  it('admits a reserved project draft through registration, desktop confirmation, and materialization', async () => {
    const server = await gateway(), world = await composition(server.credential, false, false, true)
    const { ctx, model } = world
    const sessionId = SessionId(randomUUID())
    const draftId = SessionDraftId(randomUUID())
    const request = (assertion: string) => ({ kind: 'http' as const, method: 'POST', pathname: '/api/test/draft',
      headers: { [GATEWAY_PRINCIPAL_HEADER]: assertion } })
    // Mirror the api-proxy session.create order: reserve the draft identity, then
    // create the in-memory draft Session under the caller's declared visibility.
    let agent!: Agent
    await ctx.waterfall('connection/request', request(server.principals.member), async () => {
      await ctx.collaboration.withSessionCreation({ visibility: 'project' }, async () => {
        const reservation = await ctx.sessionPersistence.reserveDraft({
          draftId, sessionId, cwd: world.directory, visibility: 'project' })
        expect(reservation?.sessionId).toBe(sessionId)
        agent = (await ctx.agents.create({
          sessionId, agentOptions: { provider: 'fixture', model: 'fixture' },
          meta: { cwd: world.directory, ...{ draft: true } },
        })).agent
      })
    })
    expect(await server.command('draft-reservation', { sessionId }))
      .toMatchObject({ draft_id: draftId, visibility: 'project', live: true })
    expect(await server.command('conversation', { sessionId })).toBeNull()
    // Collaboration write access rides the pending session-creation capability.
    let authority!: ReturnType<typeof ctx.collaboration.capture>
    await ctx.waterfall('connection/request', request(server.principals.member),
      async () => { authority = ctx.collaboration.capture() })
    await expect(authority.authorize(sessionId, 'write')).resolves.toMatchObject({ canWrite: true })
    // Desktop confirmation reads occupancy and eligibility on the unmaterialized draft.
    await server.command('desktop-enable')
    const confirmation = await server.command('desktop-confirmation', {
      sessionId, desktop: 'fixture-desktop', user: 'member' }) as {
      status: number
      body: { eligible: boolean; confirmed: boolean; occupancy: { available: boolean } }
    }
    expect(confirmation.status).toBe(200)
    expect(confirmation.body).toMatchObject({ eligible: true, confirmed: false, occupancy: { available: true } })
    // The first stamped input admits, executes, and materializes the conversation.
    model.script.push('text')
    await world.send(agent, server.principals.member, 'first message')
    await agent.whenIdle()
    await ctx.sessions.flush(agent.session)
    expect(await server.command('conversation', { sessionId }))
      .toMatchObject({ visibility: 'project', creator_public_id: String(server.member) })
    expect(await server.command('draft-reservation', { sessionId })).toBeNull()

    const desktop = 'fixture-desktop'
    const consent = (confirmed: boolean) => withHuman(ctx, server.principals.member, '/api/test/desktop-consent', async () => {
      const response = await ctx.gatewayRuntime.request('/internal/runtime/execution/desktop-confirm', {
        principal: true, method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, desktop, confirmed }),
      })
      expect(await response.json()).toEqual({ saved: true })
      expect(response.status).toBe(200)
    })
    const calls = vi.spyOn(ctx.gatewayRuntime, 'request')
    const authorize = () => (ctx.executionAuthority as GatewayExecution)
      .authorizeDesktop(agent, desktop, new AbortController().signal)

    await consent(true)
    await expect(authorize()).resolves.toMatchObject({ actors: [{ userId: server.member }], unverifiedHistory: false })
    await consent(false)
    // Withdrawal deletes the application row, so the refusal is the actionable
    // application-required error rather than a generic authorization denial.
    await expect(authorize()).rejects.toThrow(DesktopApplicationRequiredError)
    expect(calls.mock.calls.map(([path]) => path)).toEqual([
      '/internal/runtime/execution/desktop-confirm', '/internal/runtime/execution/desktop-authorize',
      '/internal/runtime/execution/desktop-confirm', '/internal/runtime/execution/desktop-authorize',
    ])
  }, 30_000)

  it('denies draft claims with an expired lease, a foreign private creator, or no reservation', async () => {
    const server = await gateway(), world = await composition(server.credential, false, false, true)
    const { ctx, model } = world
    const request = (assertion: string) => ({ kind: 'http' as const, method: 'POST', pathname: '/api/test/draft',
      headers: { [GATEWAY_PRINCIPAL_HEADER]: assertion } })
    const createDraft = async (visibility: 'project' | 'private', creator: 'member' | 'admin' = 'member', expire = false) => {
      const sessionId = SessionId(randomUUID())
      let handle: Awaited<ReturnType<typeof ctx.agents.create>> | undefined
      await ctx.waterfall('connection/request', request(server.principals[creator]), async () => {
        await ctx.collaboration.withSessionCreation({ visibility }, async () => {
          await ctx.sessionPersistence.reserveDraft({
            draftId: SessionDraftId(randomUUID()), sessionId, cwd: world.directory, visibility })
          if (expire) await server.command('expire-draft', { sessionId })
          handle = await ctx.agents.create({
            sessionId, agentOptions: { provider: 'fixture', model: 'fixture' },
            meta: { cwd: world.directory, ...{ draft: true } },
          })
        })
      })
      if (handle === undefined) throw new Error('draft agent creation did not run')
      return handle
    }
    // An expired reservation no longer fences registration.
    await expect(createDraft('project', 'member', true)).rejects.toThrow(/Gateway refused/)
    // An unreserved claim is rejected even though session creation was attested.
    const forgedId = SessionId(randomUUID())
    await expect(ctx.waterfall('connection/request', request(server.principals.member), async () => {
      await ctx.collaboration.withSessionCreation({ visibility: 'project' }, async () => {
        await ctx.agents.create({
          sessionId: forgedId, agentOptions: { provider: 'fixture', model: 'fixture' },
          meta: { cwd: world.directory, ...{ draft: true } },
        })
      })
    })).rejects.toThrow(/Gateway refused/)
    // A private draft writes only for its creator; an ordinary member cannot
    // borrow an administrator's private draft.
    const privateDraft = await createDraft('private', 'admin')
    model.script.push('text')
    await expect(world.send(privateDraft.agent, server.principals.member, 'member joins'))
      .rejects.toThrow(/Gateway refused/)
    model.script.push('text')
    await world.send(privateDraft.agent, server.principals.admin, 'creator writes')
    await privateDraft.agent.whenIdle()
    await ctx.sessions.flush(privateDraft.agent.session)
    expect(await server.command('conversation', { sessionId: privateDraft.agent.id }))
      .toMatchObject({ visibility: 'private', creator_public_id: String(server.admin) })
  }, 30_000)
})
