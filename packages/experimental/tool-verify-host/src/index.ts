/** A single foreground verification task on a separately administered verification machine. */
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import schema from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-credentials'
import type { SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { SshSandboxProvider } from '@deepseek-ai/dsh-sandbox-ssh'
import { SshConnection, type SshResolvedTarget, type VerificationAuthorization } from '@deepseek-ai/dsh-ssh'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { SshSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-ssh'
import { defineTool, ToolContextUnavailableError, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { TargetApprovals } from '@deepseek-ai/dsh-user-approval'
import { z } from 'zod'
import { installVerificationSources, prepareWorkspace, type VerificationWorkspace } from './workspace.ts'

export const name = 'tool-verify-host'
export const inject = ['tools']

/** Deployment limits for a single verification. No connection or task can be configured through the tool arguments. */
export interface Config {
  /** Expose the tool only when the managed verification and approval services are present. */
  enabled: boolean
  /** Maximum number of changed files in one approved transfer. */
  maxFiles: number
  /** Maximum bytes of a single changed file. */
  maxFileBytes: number
  /** Maximum total bytes of the selected files. */
  maxTotalBytes: number
  /** Default foreground verification deadline, in milliseconds. */
  timeoutMs: number
  /** Maximum caller-selected deadline, in milliseconds. */
  maxTimeoutMs: number
  /** Bytes retained separately from the end of each output stream. */
  maxOutputBytes: number
  /** Grace period before terminating a cancelled process, in milliseconds. */
  graceMs: number
}

export const Config: schema<Partial<Config>, Config> = schema.object({
  enabled: schema.boolean().default(false),
  maxFiles: schema.natural().min(1).max(1024).default(50),
  maxFileBytes: schema.natural().min(1).max(8 * 1024 * 1024).default(1024 * 1024),
  maxTotalBytes: schema.natural().min(1).max(8 * 1024 * 1024).default(4 * 1024 * 1024),
  timeoutMs: schema.natural().min(1).max(2_147_483_647).default(120_000),
  maxTimeoutMs: schema.natural().min(1).max(2_147_483_647).default(600_000),
  maxOutputBytes: schema.natural().min(1).default(64 * 1024),
  graceMs: schema.natural().min(1).max(2_147_483_647).default(2_000),
})

const requestSchema = z.object({
  target_id: z.number().int().positive(),
  task: z.string().trim().min(1),
  files: z.array(z.string().min(1)).min(1),
  timeoutMs: z.number().int().positive().optional(),
}).strict()

interface Selection {
  readonly agent: Agent
  readonly callId: ToolRunContext['callId']
  readonly target: string
  readonly verificationId: string
  readonly task: string
  readonly argv: readonly string[]
  readonly timeoutMs: number
  readonly workspace: VerificationWorkspace
  readonly recheck: (signal: AbortSignal) => Promise<void>
}

const toolName = 'verify_on_host'

function requirePermission(ctx: Context, agent: Agent): void {
  if (ctx.approval.effectivePolicy(agent.session) !== 'ask' || ctx.sandboxPolicy.resolve({ session: agent.session }).mode === 'read-only') {
    throw new Error('Verification requires interactive approval and workspace write access')
  }
}

function fixedTask(grant: SshResolvedTarget, task: string): readonly string[] {
  const tasks = grant.verificationTasks ?? []
  const matches = tasks.filter(candidate => candidate.name === task)
  const match = matches[0]
  if (!match || matches.length !== 1 || !match.argv[0]) {
    throw new Error('Select one configured verification task. Available names: ' + JSON.stringify(tasks.map(item => item.name)))
  }
  return Object.freeze([...match.argv])
}

/** The tool holds only the bounded tail. It never requests spills or a background process. */
async function resultOf(process: SubprocessHandle, signal: AbortSignal) {
  const done = await process.done
  signal.throwIfAborted()
  const stdout = process.collected.stdout?.readFrom(0), stderr = process.collected.stderr?.readFrom(0)
  if (!stdout || !stderr) throw new Error('Verification output is unavailable')
  return {
    ok: done.exitCode === 0 && done.signal === null,
    ...done.exitCode === null ? {} : { exitCode: done.exitCode },
    ...done.signal === null ? {} : { signal: done.signal },
    stdout: stdout.text, stderr: stderr.text, truncated: stdout.lossy || stderr.lossy,
  }
}

async function executeTask(
  remote: Context, selection: Selection, directory: string, policy: SandboxPolicy, config: Config, caller: AbortSignal,
) {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(selection.timeoutMs)])
  signal.throwIfAborted()
  const confined = await remote.sandbox.confine(selection.argv, policy, signal)
  signal.throwIfAborted()
  if (confined.enforcement !== 'full') throw new Error('Verification requires full file sandbox enforcement')
  await selection.recheck(signal)
  signal.throwIfAborted()
  const output = { maxBytes: config.maxOutputBytes }
  const child = await remote.subprocess.spawn({
    argv: confined.argv, cwd: directory, signal, graceMs: config.graceMs,
    stdio: { stdin: 'ignore', stdout: output, stderr: output },
  })
  return await resultOf(child, signal)
}

/** A fresh Cordis root prevents any remote process, permission or filesystem service from escaping the call. */
async function verify(ctx: Context, grant: SshResolvedTarget, selection: Selection, config: Config, signal: AbortSignal) {
  const { agent, target, task, callId, workspace, argv, timeoutMs } = selection
  const remote = new Context()
  try {
    signal.throwIfAborted()
    const credentials = ctx.get('credentials')
    if (credentials) remote.provide('credentials', credentials)
    requirePermission(ctx, agent)
    const connection = new SshConnection(remote, grant.config, { verificationId: selection.verificationId })
    const cancel = (): void => {
      // The awaited disposal below reports cleanup errors, including those from an interrupted handshake.
      void connection.dispose().catch(() => undefined)
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const hello = await connection.ready
      signal.throwIfAborted()
      if (hello.workspace !== grant.config.workspace) throw new Error('The registered verification directory changed')
      new SshSubprocessRuntime(remote)
      new SshSandboxProvider(remote)
      const { directory, manifest } = await workspace.describe(remote, signal)
      try {
        signal.throwIfAborted()
        const command = JSON.stringify(argv), location = JSON.stringify(directory)
        const repo = JSON.stringify(grant.config.workspace)
        const reason = [
          'Send only the listed Session changes to verification host ' + target + ' and run the fixed task ' + JSON.stringify(task) + '?',
          'Repository: ' + repo, 'Temporary directory: ' + location, 'Command arguments: ' + command,
          'Timeout (ms): ' + String(timeoutMs), manifest,
        ].join('\n')
        const zh = [
          '允许将下列会话改动临时发送到验证主机 ' + target + ' 并执行预设任务 ' + JSON.stringify(task) + ' 吗？',
          '仓库目录：' + repo, '临时目录：' + location, '命令参数：' + command, '超时（毫秒）：' + String(timeoutMs), manifest,
        ].join('\n')
        const decision = await ctx.approval.request({
          agent, callId, toolName, interactiveOnly: true, userId: grant.userId, reason, displayReason: { en: reason, 'zh-CN': zh }, signal,
        })
        signal.throwIfAborted()
        if (decision !== 'allowed-once') throw new Error('Verification requires explicit approval for each transfer and command')
        requirePermission(ctx, agent)
        await selection.recheck(signal)
        signal.throwIfAborted()
        const policy: SandboxPolicy = { mode: 'workspace-write', workspaceRoot: directory }
        await workspace.open(remote, signal)
        signal.throwIfAborted()
        requirePermission(ctx, agent)
        return await executeTask(remote, selection, directory, policy, config, signal)
      } finally {
        // Revocation closes the helper. Its connection cleanup owns abandoned workspaces.
        if (!signal.aborted) await workspace.close(remote)
      }
    } finally {
      signal.removeEventListener('abort', cancel)
      await connection.dispose()
    }
  } finally {
    await remote.fiber.dispose()
  }
}

function register(ctx: Context, config: Config, authority: VerificationAuthorization): void {
  installVerificationSources(ctx)
  const approvals = new TargetApprovals(ctx)
  const pending = new Set<Promise<unknown>>()
  const owner = new AbortController()
  let generation = new AbortController()
  ctx.effect(() => {
    const listener = authority.onInvalidated(() => {
      generation.abort()
      generation = new AbortController()
    })
    return async () => {
      owner.abort()
      listener[Symbol.dispose]()
      await Promise.allSettled(pending)
    }
  }, 'verification access')
  const run = async (input: unknown, exec: ToolRunContext) => {
    const { callId, agent } = exec
    if (!agent) throw new ToolContextUnavailableError('Verification requires a calling agent')
    const request = requestSchema.parse(input)
    const timeoutMs = request.timeoutMs ?? config.timeoutMs
    if (timeoutMs > config.maxTimeoutMs || request.files.length > config.maxFiles) throw new Error('Verification limits exceeded')
    const lifetime = generation.signal
    const caller = AbortSignal.any([exec.signal, owner.signal, lifetime])
    caller.throwIfAborted()
    requirePermission(ctx, agent)
    const grant = await authority.resolveForTool(request.target_id, { agent, callId, action: 'verify' }, caller)
    try {
      const signal = AbortSignal.any([caller, grant.signal])
      signal.throwIfAborted()
      if (!grant.verificationId || !grant.revision) throw new Error('Verification machine identity is unavailable')
      const argv = fixedTask(grant, request.task)
      // An interactive decision may outlive access. Re-read the current grant even if its change notification is still in transit.
      const recheck = async (active: AbortSignal) => {
        const current = await authority.resolveForTool(request.target_id, { agent, callId, action: 'verify' }, active)
        try {
          active.throwIfAborted()
          current.signal.throwIfAborted()
          requirePermission(ctx, agent)
          if (current.userId !== grant.userId || current.verificationId !== grant.verificationId || current.revision !== grant.revision
            || !isDeepStrictEqual(current.config, grant.config) || !isDeepStrictEqual(fixedTask(current, request.task), argv)) {
            throw new Error('The approved verification target or task changed. Request a new verification.')
          }
        } finally {
          current.release?.()
        }
      }
      const target = '#' + String(request.target_id)
      const workspace = await prepareWorkspace(ctx, agent, request.files, grant.config.workspace, signal, config)
      signal.throwIfAborted()
      await approvals.confirm({
        agent, callId, toolName, userId: grant.userId, target, directory: grant.config.workspace, signal, lifetime,
        generation: JSON.stringify([grant.verificationId, grant.revision]),
      })
      signal.throwIfAborted()
      await recheck(signal)
      signal.throwIfAborted()
      const result = await verify(ctx, grant, {
        agent, callId, target, verificationId: grant.verificationId, task: request.task, argv, workspace, timeoutMs, recheck,
      }, config, signal)
      signal.throwIfAborted()
      return result
    } finally {
      grant.release?.()
    }
  }
  ctx.tools.register(defineTool({
    name: toolName,
    description: 'Verify selected changes from this Session on a dedicated administrator-registered host. Choose a fixed task by name and list only changed workspace-relative files, including deletions. The user must confirm the manifest, destination and command. Runs in a temporary copy and returns the bounded foreground output.',
    parameters: {
      target_id: { type: 'integer', required: true, description: 'Positive verification host ID from the administrator.' },
      task: { type: 'string', required: true, description: 'Exact task name configured for that host.' },
      files: { type: 'array', items: { type: 'string' }, required: true, description: 'Changed paths relative to this Session workspace.' },
      timeoutMs: { type: 'integer', description: 'Optional positive foreground deadline in milliseconds.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false, properties: {
          ok: { type: 'boolean', required: true }, exitCode: { type: 'integer' }, signal: { type: 'string' },
          stdout: { type: 'string', required: true }, stderr: { type: 'string', required: true }, truncated: { type: 'boolean', required: true },
        },
      },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
    },
    async execute(args, exec) {
      const operation = run(args, exec)
      pending.add(operation)
      try { return await operation } finally { pending.delete(operation) }
    },
  }))
}

/**
 * Register dedicated verification only during an explicit managed deployment.
 * @param ctx - owning tool registry.
 * @param config - administrator limits and opt-in.
 */
export function apply(ctx: Context, config: Config): void {
  if (!config.enabled) return
  if (config.timeoutMs > config.maxTimeoutMs) throw new Error('timeoutMs exceeds maxTimeoutMs')
  ctx.effect(() => ctx.inject(['verificationAuthorization', 'approval', 'sandboxPolicy', 'workspaceChanges'], (scope) => {
    const authority = scope.get('verificationAuthorization')
    assert(authority, 'Dedicated verification requires the injected authorization service')
    register(scope, config, authority)
  }).dispose)
}
