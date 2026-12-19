/** Dedicated verification routing, human approval and cleanup without opening a socket or starting a process. */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import { afterEach, expect, it, vi } from 'vitest'
import * as plugin from '../src/index.ts'

const operations = vi.hoisted(() => ({
  connect: vi.fn(), dispose: vi.fn(), prepare: vi.fn(), describe: vi.fn(), open: vi.fn(), close: vi.fn(), confine: vi.fn(), spawn: vi.fn(),
}))

vi.mock('../src/workspace.ts', () => ({ prepareWorkspace: operations.prepare, installVerificationSources() {} }))
vi.mock('@deepseek-ai/dsh-ssh', () => ({
  SshConnection: class {
    readonly ready = Promise.resolve({ workspace: '/approved/repo' })
    constructor(_ctx: Context, config: unknown, identity: unknown) { operations.connect(config, identity) }
    async dispose() { await operations.dispose() }
  },
}))
vi.mock('@deepseek-ai/dsh-sandbox-ssh', () => ({
  SshSandboxProvider: class {
    readonly confine = operations.confine
    constructor(ctx: Context) { ctx.provide('sandbox', this as never) }
  },
}))
vi.mock('@deepseek-ai/dsh-subprocess-ssh', () => ({
  SshSubprocessRuntime: class {
    readonly spawn = operations.spawn
    constructor(ctx: Context) { ctx.provide('subprocess', this as never) }
  },
}))

const roots: Context[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose())); vi.resetAllMocks() })

const args = { target_id: 8, task: 'test', files: ['app.ts', 'removed.ts'] }
const commands = ['/usr/local/bin/pnpm', 'test']
const directory = '/tmp/isolated-copy'
const manifest = 'HEAD abcdef\nwrite app.ts 12 bytes sha256=abcd\ndelete removed.ts'
const expected = { ok: true, exitCode: 0, stdout: 'done', stderr: '', truncated: false }

async function fixture(options: {
  disabled?: boolean
  missing?: boolean
  noReviews?: boolean
  revision?: string
  readOnly?: boolean
} = {}) {
  const ctx = new Context()
  roots.push(ctx)
  const session = { id: 'one' } as Session
  const agent = { session } as Agent
  const caller = new AbortController()
  const resolve = vi.fn()
  ctx.provide('sshAuthorization', { resolve } as never)
  let definition: ToolDefinition | undefined
  if (!options.noReviews) ctx.provide('workspaceChanges', {
    removeStored: async () => {}, summary: () => undefined, diff: async () => undefined,
  })
  ctx.provide('tools', { register: (tool: ToolDefinition) => { definition = tool } } as never)
  const request = vi.fn(async (_approval: ApprovalRequest) => 'allowed-once')
  const effectivePolicy = vi.fn(() => 'ask')
  ctx.provide('approval', { effectivePolicy, request } as never)
  ctx.provide('sandboxPolicy', { resolve: () => ({
    mode: options.readOnly ? 'read-only' : 'danger-full-access', workspaceRoot: '/other', additionalWritableRoots: ['/other'],
  }) } as never)
  const grants: AbortController[] = []
  const release = vi.fn()
  const grant = {
    config: { workspace: '/approved/repo' }, userId: 7, revision: options.revision ?? 'v1', verificationId: 'dedicated-b',
    verificationTasks: [{ name: 'test', argv: [...commands] }],
  }
  const resolveForTool = vi.fn(async () => {
    const authority = new AbortController()
    grants.push(authority)
    return { ...grant, signal: authority.signal, release: () => { release(); authority.abort() } }
  })
  let invalidate = (): void => {}
  if (!options.missing) ctx.provide('verificationAuthorization', {
    resolveForTool, onInvalidated(listener: () => void) {
      invalidate = listener
      return { [Symbol.dispose]() {} }
    },
  } as never)
  operations.prepare.mockResolvedValue({ describe: operations.describe, open: operations.open, close: operations.close })
  operations.describe.mockResolvedValue({ directory, manifest })
  operations.dispose.mockResolvedValue(undefined)
  operations.confine.mockResolvedValue({ argv: ['confined-command'], enforcement: 'full' })
  operations.spawn.mockResolvedValue({
    done: Promise.resolve({ exitCode: 0, signal: null }),
    collected: {
      stdout: { readFrom: () => ({ text: 'done', lossy: false }) },
      stderr: { readFrom: () => ({ text: '', lossy: false }) },
    },
  })
  const fiber = ctx.plugin(plugin, { enabled: !options.disabled })
  await fiber
  const run = async (input: unknown = args) => {
    if (!definition) throw new Error('Verification unavailable')
    return await definition.execute(input, { callId: 'call', agent, signal: caller.signal } as ToolRunContext)
  }
  return { ctx, definition, grant, caller, session, agent, run, resolve, resolveForTool, request, grants, effectivePolicy,
    invalidate: () => { invalidate() }, release, fiber }
}

it.each([{ disabled: true }, { missing: true }, { noReviews: true }])('never registers through ordinary SSH or without explicit opt-in (%o)', async (options) => {
  const f = await fixture(options)
  expect(f.definition).toBeUndefined()
  expect(f.resolve).not.toHaveBeenCalled()
})

it('rejects unregistered destinations, extra command arguments, a missing task and policy escalation before connecting', async () => {
  const f = await fixture()
  for (const changes of [{ target_id: 0 }, { target_id: 1.5 }, { target_id: 'host' }, { files: [] }, { cwd: '/elsewhere' },
    { command: 'arbitrary' }, { argv: ['other'] }, { background: true }, { timeoutMs: 900_000 }]) {
    await expect(f.run({ ...args, ...changes })).rejects.toThrow()
  }
  expect(f.resolveForTool).not.toHaveBeenCalled()
  await expect(f.run({ ...args, task: 'absent' })).rejects.toThrow('Available names')
  f.grant.verificationId = ''
  await expect(f.run()).rejects.toThrow('machine identity')
  const restricted = await fixture({ readOnly: true })
  await expect(restricted.run()).rejects.toThrow('workspace write access')
  expect(operations.connect).not.toHaveBeenCalled()
  expect(f.resolve).not.toHaveBeenCalled()
  expect(f.release).toHaveBeenCalledTimes(2)
})

it('reuses only the Session target approval, confirms each exact manifest and command, and discards every temporary directory', async () => {
  const f = await fixture()
  expect(f.definition?.name).toBe('verify_on_host')
  await expect(f.run()).resolves.toEqual(expected)
  expect(f.resolveForTool).toHaveBeenCalledWith(8, { agent: f.agent, callId: 'call', action: 'verify' }, expect.any(AbortSignal))
  expect(f.request.mock.calls[0]![0]).toMatchObject({ interactiveOnly: true, userId: 7 })
  expect(f.request.mock.calls[0]![0].reason).toContain('/approved/repo')
  const approval = f.request.mock.calls[1]![0]
  expect(approval).toMatchObject({ interactiveOnly: true, userId: 7 })
  for (const fact of [JSON.stringify(commands), directory, '/approved/repo', manifest, '#8']) {
    expect(approval.reason).toContain(fact)
    expect(approval.displayReason?.['zh-CN']).toContain(fact)
  }
  expect(f.request.mock.invocationCallOrder[0]).toBeLessThan(operations.connect.mock.invocationCallOrder[0]!)
  expect(operations.connect).toHaveBeenCalledWith(f.grant.config, { verificationId: f.grant.verificationId })
  expect(f.request.mock.invocationCallOrder[1]).toBeLessThan(operations.open.mock.invocationCallOrder[0]!)
  expect(operations.confine).toHaveBeenCalledWith(commands, { mode: 'workspace-write', workspaceRoot: directory }, expect.any(AbortSignal))
  expect(operations.spawn).toHaveBeenCalledWith(expect.objectContaining({ cwd: directory, argv: ['confined-command'] }))
  await f.run()
  expect(f.request).toHaveBeenCalledTimes(3)
  f.grant.revision = 'v2'
  await f.run()
  expect(f.request).toHaveBeenCalledTimes(5)
  f.invalidate()
  await f.run()
  expect(f.request).toHaveBeenCalledTimes(7)
  expect(f.release).toHaveBeenCalledTimes(16)
  expect(operations.close).toHaveBeenCalledTimes(4)
  expect(operations.dispose).toHaveBeenCalledTimes(4)
  expect(f.resolve).not.toHaveBeenCalled()
  expect(f.session).toEqual({ id: 'one' })
})

it('refuses the target before any connection and a rejected manifest before transfer', async () => {
  const f = await fixture()
  f.request.mockResolvedValueOnce('rejected')
  await expect(f.run()).rejects.toThrow('explicit user confirmation')
  expect(operations.connect).not.toHaveBeenCalled()
  f.request.mockResolvedValueOnce('allowed-once').mockResolvedValueOnce('unavailable')
  await expect(f.run()).rejects.toThrow('each transfer')
  expect(operations.open).not.toHaveBeenCalled()
  expect(operations.spawn).not.toHaveBeenCalled()
  expect(operations.close).toHaveBeenCalledTimes(1)
  expect(operations.dispose).toHaveBeenCalledTimes(1)
})

it('refuses changed command arguments even before the verification watch catches up', async () => {
  const f = await fixture()
  f.request.mockResolvedValueOnce('allowed-once').mockImplementationOnce(async () => {
    f.grant.verificationTasks[0]!.argv[1] = 'changed'
    return 'allowed-once'
  })
  await expect(f.run()).rejects.toThrow('target or task changed')
  expect(operations.open).not.toHaveBeenCalled()
  expect(operations.spawn).not.toHaveBeenCalled()
})

it('rechecks the registration after a transfer before starting the process', async () => {
  const f = await fixture()
  operations.open.mockImplementationOnce(async () => { f.grant.revision = 'v2' })
  await expect(f.run()).rejects.toThrow('target or task changed')
  expect(operations.spawn).not.toHaveBeenCalled()
  expect(operations.close).toHaveBeenCalledOnce()
})

it('rejects partial confinement even with full Session permissions', async () => {
  const f = await fixture()
  operations.confine.mockResolvedValueOnce({ argv: ['denied'], enforcement: 'partial' })
  await expect(f.run()).rejects.toThrow('full file sandbox')
  expect(operations.confine.mock.calls[0]![0]).toEqual(commands)
  expect(operations.spawn).not.toHaveBeenCalled()
  expect(operations.close).toHaveBeenCalledTimes(1)
  expect(operations.dispose).toHaveBeenCalledTimes(1)
})

it('stops on revocation between manifest approval and upload without waiting for another operation', async () => {
  const f = await fixture()
  f.request.mockResolvedValueOnce('allowed-once').mockImplementationOnce(async () => {
    operations.dispose.mockRejectedValueOnce(new Error('interrupted shutdown'))
    f.grants[0]!.abort(new Error('access revoked'))
    return 'allowed-once'
  })
  await expect(f.run()).rejects.toThrow('access revoked')
  expect(operations.open).not.toHaveBeenCalled()
  expect(operations.spawn).not.toHaveBeenCalled()
  expect(operations.dispose).toHaveBeenCalled()
  expect(f.release).toHaveBeenCalledTimes(2)
  expect(operations.dispose).toHaveBeenCalledTimes(2)
})

it('requires a valid timeout configuration, calling agent and a registered task list', async () => {
  const f = await fixture()
  expect(() => { plugin.apply(f.ctx, plugin.Config({ enabled: true, timeoutMs: 200, maxTimeoutMs: 100 })) }).toThrow('timeoutMs')
  await expect(f.definition!.execute(args, { signal: f.caller.signal } as ToolRunContext)).rejects.toThrow('calling agent')
  Reflect.deleteProperty(f.grant, 'verificationTasks')
  await expect(f.run()).rejects.toThrow('Available names: []')
  expect(f.request).not.toHaveBeenCalled()
  expect(operations.connect).not.toHaveBeenCalled()
})

it('checks the helper repository before describing a credential-backed target', async () => {
  const f = await fixture()
  f.ctx.provide('credentials', { resolve: vi.fn() } as never)
  f.grant.config.workspace = '/another/repo'
  await expect(f.run()).rejects.toThrow('registered verification directory')
  expect(operations.describe).not.toHaveBeenCalled()
  expect(operations.dispose).toHaveBeenCalledOnce()
})

it('reports signal termination and truncated stderr, and refuses a missing output stream', async () => {
  const f = await fixture()
  const done = Promise.resolve({ exitCode: null, signal: 'SIGTERM' })
  const stdout = { readFrom: () => ({ text: '', lossy: false }) }
  const stderr = { readFrom: () => ({ text: 'tail', lossy: true }) }
  operations.spawn.mockResolvedValueOnce({ done, collected: { stdout, stderr } })
    .mockResolvedValueOnce({ done, collected: { stdout } })
  const result = { ok: false, signal: 'SIGTERM', stdout: '', stderr: 'tail', truncated: true }
  await expect(f.run()).resolves.toEqual(result)
  expect(f.definition?.output.render(args, result)).toEqual([{ type: 'text', text: JSON.stringify(result) }])
  await expect(f.run()).rejects.toThrow('output is unavailable')
  expect(operations.close).toHaveBeenCalledTimes(2)
})

it('requires the interactive policy to remain active while the user reviews a manifest', async () => {
  const f = await fixture()
  f.request.mockResolvedValueOnce('allowed-once').mockImplementationOnce(async () => {
    f.effectivePolicy.mockReturnValue('never')
    return 'allowed-once'
  })
  await expect(f.run()).rejects.toThrow('interactive approval')
  expect(operations.open).not.toHaveBeenCalled()
  expect(operations.spawn).not.toHaveBeenCalled()
  expect(operations.close).toHaveBeenCalledOnce()
  expect(f.release).toHaveBeenCalledTimes(2)
})

it('stops before the command when policy changes during a transfer', async () => {
  const f = await fixture()
  operations.open.mockImplementationOnce(async () => { f.effectivePolicy.mockReturnValue('never') })
  await expect(f.run()).rejects.toThrow('interactive approval')
  expect(operations.spawn).not.toHaveBeenCalled()
  expect(operations.close).toHaveBeenCalledOnce()
  expect(operations.dispose).toHaveBeenCalledOnce()
  expect(f.release).toHaveBeenCalledTimes(3)
})
