/**
 * windows-acl grant ownership through the real LocalSandboxProvider: one
 * standing capability per workspace plus one random, distinct, revocable
 * temp capability per live session/workspace pair. The Win32 grant surface
 * is mocked; native access checks live in sandbox-windows-acl's runner suite.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { classifyRunnerFailure, type SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import { SessionId } from '@deepseek-ai/dsh-session'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, mkdirSync: vi.fn(fs.mkdirSync), mkdtempSync: vi.fn(fs.mkdtempSync), rmSync: vi.fn(fs.rmSync) }
})

/** Cross-file state shared with the vi.mock factory (hoisting contract). */
const mockState = vi.hoisted(() => ({
  grants: [] as Array<{ writeSid: string; added: Array<{ path: string; standing: boolean }>; disposed: boolean }>,
  addFailure: undefined as Error | undefined,
  /** Restrict an add failure to standing (workspace) or revocable (temp). */
  addFailureStanding: undefined as boolean | undefined,
  createTempFailure: undefined as Error | undefined,
  createWorkspaceFailure: undefined as Error | undefined,
  disposeFailure: undefined as Error | undefined,
  retire: vi.fn<(path: string) => Promise<void>>(),
}))

vi.mock('@deepseek-ai/dsh-sandbox-windows-acl', () => {
  class MockAclWriteGrant {
    readonly writeSid: string
    readonly added: Array<{ path: string; standing: boolean }> = []
    disposed = false
    constructor(writeSid: string) {
      this.writeSid = writeSid
      mockState.grants.push(this)
    }
    static create(writeSid: string): MockAclWriteGrant {
      if (writeSid.startsWith('TEMP:') && mockState.createTempFailure !== undefined) throw mockState.createTempFailure
      if (!writeSid.startsWith('TEMP:') && mockState.createWorkspaceFailure !== undefined) throw mockState.createWorkspaceFailure
      return new MockAclWriteGrant(writeSid)
    }
    add(path: string, standing = false): void {
      this.added.push({ path, standing })
      if (mockState.addFailure !== undefined
        && (mockState.addFailureStanding === undefined || mockState.addFailureStanding === standing)) {
        throw mockState.addFailure
      }
    }
    dispose(): void {
      if (mockState.disposeFailure !== undefined) throw mockState.disposeFailure
      this.disposed = true
    }
  }
  return {
    registerAclDiagnosisSkill: vi.fn(),
    retireAclJobs: mockState.retire,
    AclWriteGrant: MockAclWriteGrant,
    isTempRootInsideWorkspace: (workspaceRoot: string, tempRoot: string) => {
      const workspace = realpathSync.native(workspaceRoot)
      const temp = realpathSync.native(tempRoot)
      return temp === workspace || temp.startsWith(`${workspace}${process.platform === 'win32' ? '\\' : '/'}`)
    },
    workspaceWriteSid: () => 'S-1-4-42-42',
    tempWriteSid: (path: string) => `TEMP:${path}`,
  }
})

const WORKSPACE_SID = 'S-1-4-42-42'

async function setup() {
  const ctx = new Context()
  const fiber = await ctx.plugin(LocalSandboxProvider, {})
  const sandbox = ctx.sandbox as LocalSandboxProvider
  sandbox.internals = { platform: 'win32', windowsAclRunnerArgs: ['node', 'windows-acl-runner.js'] }
  return { ctx, sandbox, fiber }
}

function workspaceRoot(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acl-grants-ws-')))
}

function flag(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name)
  return index < 0 ? undefined : argv[index + 1]
}

describe('windows-acl write grants (LocalSandboxProvider)', () => {
  const scratch: string[] = []

  beforeEach(() => {
    mockState.grants = []
    mockState.retire.mockReset().mockResolvedValue(undefined)
    mockState.addFailure = undefined
    mockState.addFailureStanding = undefined
    mockState.createTempFailure = undefined
    mockState.createWorkspaceFailure = undefined
    mockState.disposeFailure = undefined
    vi.mocked(mkdirSync).mockReset()
    vi.mocked(mkdtempSync).mockReset()
    vi.mocked(rmSync).mockReset()
  })

  const cleanup = () => {
    for (const grant of mockState.grants) {
      for (const added of grant.added) {
        if (!added.standing) {
          rmSync(added.path, { recursive: true, force: true })
          rmSync(`${added.path}.jobs`, { recursive: true, force: true })
        }
      }
    }
    for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
  }

  it('does not create grants for a cancelled confinement request', async () => {
    const { sandbox, fiber } = await setup()
    try {
      const ws = workspaceRoot()
      scratch.push(ws)
      const reason = new Error('cancel before grant creation')
      await expect(sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: ws, sessionId: SessionId('cancelled'),
      }, AbortSignal.abort(reason))).rejects.toBe(reason)
      expect(mockState.grants).toEqual([])
    } finally { await fiber.dispose(); cleanup() }
  })

  it('reports a startup-report directory creation failure without launching', async () => {
    const { sandbox, fiber } = await setup()
    const failure = new Error('temporary volume unavailable')
    vi.mocked(mkdtempSync).mockImplementationOnce(() => { throw failure })
    try {
      await expect(sandbox.confine(['true'], { mode: 'read-only', workspaceRoot: '/ws' },
        undefined, { reportStartupFailure: true })).rejects.toMatchObject({
        cause: failure,
        message: expect.stringContaining('runner report directory creation failed') as string,
      })
    } finally { await fiber.dispose() }
  })

  it.each(['not a regular file', 'exceeds its size limit'])('discards Windows ACL diagnostics when the report %s', async (problem) => {
    const { sandbox, fiber } = await setup()
    try {
      const confined = await sandbox.confine(['true'], { mode: 'read-only', workspaceRoot: '/ws' },
        undefined, { reportStartupFailure: true })
      const report = flag(confined.argv, '--failure-report')!
      scratch.push(dirname(report))
      if (problem === 'not a regular file') mkdirSync(report)
      else writeFileSync(report, 'x'.repeat(6145))
      const rmCalls = vi.mocked(rmSync)
      rmCalls.mockImplementationOnce(() => { throw new Error('directory removal temporarily unavailable') })
      expect(classifyRunnerFailure(127, '', confined.runnerFailureRules)).toBeUndefined()
      expect(existsSync(dirname(report))).toBe(true)
      confined.releaseStartupFailureReport?.()
      expect(existsSync(dirname(report))).toBe(false)
    } finally { await fiber.dispose(); cleanup() }
  })

  it('workspace-write materializes one standing workspace grant and one private temp capability, then reuses both', async () => {
    try {
      const { sandbox, fiber } = await setup()
      const ws = workspaceRoot()
      scratch.push(ws)
      const policy: SandboxPolicy = { mode: 'workspace-write', workspaceRoot: ws, sessionId: SessionId('sess-1') }

      const confined = await sandbox.confine(['pwsh', '/Command', 'x'], policy, undefined, { reportStartupFailure: true })
      const tempDir = flag(confined.argv, '--temp')
      const tempSid = flag(confined.argv, '--temp-write-sid')
      const report = flag(confined.argv, '--failure-report')!
      scratch.push(dirname(report))
      expect(dirname(report)).not.toBe(flag(confined.argv, '--job-control'))
      expect(tempDir).toBeDefined()
      expect(basename(tempDir ?? '')).toMatch(/^dsh-[A-Za-z0-9_-]{6}$/u)
      expect(tempSid).toBe(`TEMP:${tempDir}`)
      expect(tempSid).not.toBe(WORKSPACE_SID)
      expect(confined.argv).toEqual([
        'node', 'windows-acl-runner.js',
        '--failure-report', report,
        '--workspace', ws,
        '--temp', tempDir,
        '--mode', 'workspace-write',
        '--write-sid', WORKSPACE_SID,
        '--temp-write-sid', tempSid,
        '--job-control', `${tempDir}.jobs`,
        '--',
        'pwsh', '/Command', 'x',
      ])
      expect(mockState.grants).toEqual([
        expect.objectContaining({ writeSid: WORKSPACE_SID, added: [{ path: ws, standing: true }], disposed: false }),
        expect.objectContaining({ writeSid: tempSid, added: [{ path: tempDir, standing: false }], disposed: false }),
      ])
      expect(existsSync(tempDir ?? '')).toBe(true)

      const extra = workspaceRoot()
      scratch.push(extra)
      const next = await sandbox.confine(['pwsh', '/Command', 'x'], {
        ...policy, additionalWritableRoots: [extra],
      }, undefined, { reportStartupFailure: true })
      scratch.push(dirname(flag(next.argv, '--failure-report')!))
      expect(next.argv.slice(4)).toEqual(confined.argv.slice(4))
      expect(flag(next.argv, '--failure-report')).not.toBe(report)
      expect(mockState.grants).toHaveLength(2)
      expect(mockState.grants.flatMap(grant => grant.added.map(added => added.path))).toEqual([ws, tempDir])

      await fiber.dispose()
      expect(mockState.grants.every(grant => grant.disposed)).toBe(true)
      expect(existsSync(tempDir ?? '')).toBe(false)
      expect(existsSync(`${tempDir}.jobs`)).toBe(false)
      writeFileSync(report, 'startup rejected', { flag: 'wx' })
      expect(classifyRunnerFailure(127, '', confined.runnerFailureRules)).toEqual({ detail: 'startup rejected' })
      expect(existsSync(dirname(report))).toBe(false)
      next.releaseStartupFailureReport?.()
    } finally {
      cleanup()
    }
  })

  it('keeps the temporary grant until the native Job owner confirms it is empty', async () => {
    const { sandbox, fiber } = await setup()
    const ws = workspaceRoot()
    scratch.push(ws)
    const policy = { mode: 'workspace-write', workspaceRoot: ws, sessionId: SessionId('drain') } as const
    const prepared = await sandbox.confine(['true'], policy)
    const dir = flag(prepared.argv, '--temp')!
    const admissionClosed = Promise.withResolvers<undefined>(), jobEmpty = Promise.withResolvers<undefined>()
    mockState.retire.mockImplementationOnce(async () => { admissionClosed.resolve(undefined); await jobEmpty.promise })
    const disposing = fiber.dispose()
    try {
      await admissionClosed.promise
      expect(mockState.retire).toHaveBeenCalledWith(`${dir}.jobs`)
      expect(mockState.grants.at(-1)?.disposed).toBe(false)
      expect(existsSync(dir)).toBe(true)
      await expect(sandbox.confine(['true'], policy)).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' })
    } finally { jobEmpty.resolve(undefined); await disposing; cleanup() }
    expect(mockState.grants.at(-1)?.disposed).toBe(true)
    expect(existsSync(dir)).toBe(false)
  })

  it('retains the temporary grant and its records when retirement cannot confirm quiescence', async () => {
    const { ctx, sandbox, fiber } = await setup()
    const ws = workspaceRoot()
    scratch.push(ws)
    const policy = { mode: 'workspace-write', workspaceRoot: ws, sessionId: SessionId('blocked-drain') } as const
    const prepared = await sandbox.confine(['true'], policy)
    const dir = flag(prepared.argv, '--temp')!
    const records = flag(prepared.argv, '--job-control')!
    const fail = new Error('Job ownership did not settle')
    mockState.retire.mockRejectedValueOnce(fail)
    try {
      await fiber.dispose()
      expect(mockState.grants.at(-1)?.disposed).toBe(false)
      expect(existsSync(dir)).toBe(true)
      expect(existsSync(records)).toBe(true)
      await expect(sandbox.confine(['true'], policy)).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' })
    } finally {
      rmSync(records, { recursive: true, force: true })
      await ctx.fiber.dispose()
      cleanup()
    }
  })

  it('read-only materializes no capability; upgrade creates them and downgrade leaves them reusable', async () => {
    try {
      const { sandbox, fiber } = await setup()
      const ws = workspaceRoot()
      scratch.push(ws)
      const readOnly: SandboxPolicy = { mode: 'read-only', workspaceRoot: ws, sessionId: SessionId('switch') }
      const workspaceWrite: SandboxPolicy = { mode: 'workspace-write', workspaceRoot: ws, sessionId: SessionId('switch') }

      expect((await sandbox.confine(['true'], readOnly)).argv).toEqual([
        'node', 'windows-acl-runner.js',
        '--workspace', ws,
        '--temp', tmpdir(),
        '--mode', 'read-only',
        '--',
        'true',
      ])
      expect(mockState.grants).toHaveLength(0)

      const upgraded = await sandbox.confine(['true'], workspaceWrite)
      expect(flag(upgraded.argv, '--temp-write-sid')).not.toBe(WORKSPACE_SID)
      expect(mockState.grants).toHaveLength(2)
      await sandbox.confine(['true'], readOnly)
      expect(mockState.grants).toHaveLength(2)
      expect(mockState.grants.every(grant => !grant.disposed)).toBe(true)
      expect((await sandbox.confine(['true'], workspaceWrite)).argv.slice(4)).toEqual(upgraded.argv.slice(4))

      await fiber.dispose()
    } finally {
      cleanup()
    }
  })

  it('a fresh provider gives a resumed session a new temp path and SID, so crash residue cannot collide', async () => {
    try {
      const ws = workspaceRoot()
      scratch.push(ws)
      const policy: SandboxPolicy = { mode: 'workspace-write', workspaceRoot: ws, sessionId: SessionId('resumed') }
      const first = await setup()
      const firstConfined = await first.sandbox.confine(['true'], policy)
      const firstTemp = flag(firstConfined.argv, '--temp') ?? ''

      // The first provider remains live: model an unclean prior process whose
      // temp directory and ACE survived. A new provider must still proceed.
      const second = await setup()
      const secondConfined = await second.sandbox.confine(['true'], policy)
      const secondTemp = flag(secondConfined.argv, '--temp') ?? ''
      expect(secondTemp).not.toBe(firstTemp)
      expect(flag(secondConfined.argv, '--temp-write-sid')).not.toBe(flag(firstConfined.argv, '--temp-write-sid'))
      expect(existsSync(firstTemp)).toBe(true)
      expect(existsSync(secondTemp)).toBe(true)

      await second.fiber.dispose()
      await first.fiber.dispose()
    } finally {
      cleanup()
    }
  })

  it('forks and workspace changes receive distinct temp capabilities while each workspace grant is reused', async () => {
    try {
      const { sandbox, fiber } = await setup()
      const wsA = workspaceRoot()
      const wsB = workspaceRoot()
      scratch.push(wsA, wsB)
      const parent = await sandbox.confine(['true'], { mode: 'workspace-write', workspaceRoot: wsA, sessionId: SessionId('parent') })
      const child = await sandbox.confine(['true'], { mode: 'workspace-write', workspaceRoot: wsA, sessionId: SessionId('child') })
      const moved = await sandbox.confine(['true'], { mode: 'workspace-write', workspaceRoot: wsB, sessionId: SessionId('parent') })

      expect(flag(child.argv, '--temp')).not.toBe(flag(parent.argv, '--temp'))
      expect(flag(child.argv, '--temp-write-sid')).not.toBe(flag(parent.argv, '--temp-write-sid'))
      expect(flag(moved.argv, '--temp')).not.toBe(flag(parent.argv, '--temp'))
      expect(mockState.grants).toHaveLength(5) // workspace A + two temps + workspace B + one temp

      await fiber.dispose()
    } finally {
      cleanup()
    }
  })

  it('workspace grant failure disposes its SID, aggregates cleanup failure, and never creates a temp directory', async () => {
    try {
      const { sandbox } = await setup()
      const ws = workspaceRoot()
      scratch.push(ws)
      mockState.addFailureStanding = true
      mockState.addFailure = new Error('workspace grant exploded')
      await expect(sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: ws, sessionId: SessionId('workspace-fail'),
      })).rejects.toMatchObject({
        name: 'SandboxPreparationError',
        code: 'SANDBOX_PREPARATION_FAILED',
        cause: mockState.addFailure,
        message: expect.stringContaining('workspace grant failed: Error: workspace grant exploded') as string,
      })
      expect(mockState.grants).toHaveLength(1)
      expect(mockState.grants[0]!.disposed).toBe(true)

      mockState.disposeFailure = new Error('workspace cleanup exploded')
      await expect(sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: ws, sessionId: SessionId('workspace-cleanup-fail'),
      })).rejects.toMatchObject({
        name: 'SandboxPreparationError',
        code: 'SANDBOX_PREPARATION_FAILED',
        message: expect.stringMatching(/workspace grant failed and its cleanup also failed/u) as string,
        cause: { errors: [mockState.addFailure, mockState.disposeFailure] },
      })
      expect(mockState.grants).toHaveLength(2)
    } finally {
      cleanup()
    }
  })

  it('codes a workspace SID allocation failure and an unresolvable workspace before any grant', async () => {
    const { sandbox } = await setup()
    try {
      const ws = workspaceRoot()
      scratch.push(ws)
      mockState.createWorkspaceFailure = new Error('ConvertStringSidToSidW failed (Win32 1337)')
      await expect(sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: ws, sessionId: SessionId('sid-fail'),
      })).rejects.toMatchObject({ name: 'SandboxPreparationError', code: 'SANDBOX_PREPARATION_FAILED', cause: mockState.createWorkspaceFailure })
      await expect(sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: join(ws, 'missing'), sessionId: SessionId('missing'),
      })).rejects.toMatchObject({
        name: 'SandboxPreparationError',
        code: 'SANDBOX_PREPARATION_FAILED',
        message: expect.stringContaining('workspace and temp directory resolution failed') as string,
        cause: { code: 'ENOENT' },
      })
      expect(mockState.grants).toHaveLength(0)
    } finally {
      cleanup()
    }
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('codes a private temp directory that cannot be created', async () => {
    const { sandbox } = await setup()
    const ws = workspaceRoot()
    const lockedTemp = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-acl-locked-temp-')))
    scratch.push(ws, lockedTemp)
    const previous = process.env.TMPDIR
    chmodSync(lockedTemp, 0o500)
    process.env.TMPDIR = lockedTemp
    try {
      await expect(sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: ws, sessionId: SessionId('mkdtemp-fail'),
      })).rejects.toMatchObject({
        name: 'SandboxPreparationError',
        code: 'SANDBOX_PREPARATION_FAILED',
        message: expect.stringContaining('private temp directory creation failed') as string,
        cause: { code: 'EACCES' },
      })
    } finally {
      if (previous === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previous
      chmodSync(lockedTemp, 0o700)
      cleanup()
    }
  })

  it('rejects a workspace containing the ambient temp root before any ACL mutation', async () => {
    const { sandbox } = await setup()
    await expect(sandbox.confine(['true'], {
      mode: 'workspace-write', workspaceRoot: realpathSync.native(tmpdir()), sessionId: SessionId('overlap'),
    })).rejects.toMatchObject({
      name: 'SandboxPreparationError',
      code: 'SANDBOX_INVALID_TEMP_ROOT',
      message: expect.stringMatching(/temp root must be outside the workspace/u) as string,
    })
    expect(mockState.grants).toHaveLength(0)
  })

  it('removes the private temp when creation of its Job control directory fails', async () => {
    const { sandbox, fiber } = await setup()
    try {
      const ws = workspaceRoot()
      scratch.push(ws)
      const failure = new Error('Job control directory creation failed')
      let jobs: string | undefined
      vi.mocked(mkdirSync).mockImplementationOnce((path) => {
        jobs = String(path)
        scratch.push(jobs.slice(0, -'.jobs'.length))
        throw failure
      })
      await expect(sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: ws, sessionId: SessionId('control-create-fail'),
      })).rejects.toMatchObject({ cause: failure })
      expect(jobs).toMatch(/\.jobs$/u)
      expect(existsSync(jobs!.slice(0, -'.jobs'.length))).toBe(false)
      expect(mockState.grants).toHaveLength(1)
    } finally { await fiber.dispose(); cleanup() }
  })

  it('temp grant creation/add failures remove the random directory; cleanup failures aggregate', async () => {
    try {
      const { sandbox } = await setup()
      const ws = workspaceRoot()
      scratch.push(ws)

      mockState.createTempFailure = new Error('temp SID creation exploded')
      await expect(sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: ws, sessionId: SessionId('create-fail'),
      })).rejects.toMatchObject({ code: 'SANDBOX_PREPARATION_FAILED', cause: mockState.createTempFailure })
      expect(mockState.grants).toHaveLength(1) // workspace only; random temp was removed

      mockState.createTempFailure = undefined
      mockState.addFailureStanding = false
      mockState.addFailure = new Error('temp add exploded')
      await expect(sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: ws, sessionId: SessionId('add-fail'),
      })).rejects.toMatchObject({ name: 'SandboxPreparationError', code: 'SANDBOX_PREPARATION_FAILED', cause: mockState.addFailure })
      const failedTempGrant = mockState.grants.at(-1)
      expect(failedTempGrant?.disposed).toBe(true)
      expect(failedTempGrant?.added).toHaveLength(1)
      expect(existsSync(failedTempGrant?.added[0]?.path ?? '')).toBe(false)

      mockState.addFailureStanding = false
      mockState.addFailure = new Error('temp add exploded')
      sandbox.internals.rmTempDir = () => { throw new Error('temp rm exploded') }
      await expect(sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: ws, sessionId: SessionId('rm-fail'),
      })).rejects.toThrow(/temp grant materialization failed and its cleanup also failed/u)
      delete sandbox.internals.rmTempDir

      mockState.addFailureStanding = false
      mockState.addFailure = new Error('temp add exploded')
      mockState.disposeFailure = new Error('temp cleanup exploded')
      const controlFailure = new Error('Job control directory cleanup failed')
      vi.mocked(rmSync).mockImplementationOnce(() => { throw controlFailure })
      await expect(sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: ws, sessionId: SessionId('aggregate-fail'),
      })).rejects.toMatchObject({
        message: expect.stringMatching(/temp grant materialization failed and its cleanup also failed/u) as string,
        cause: { errors: [mockState.addFailure, mockState.disposeFailure, controlFailure] },
      })
    } finally {
      cleanup()
    }
  })

  it('reports control directory removal failures after retiring the Jobs', async () => {
    const { sandbox, fiber } = await setup()
    try {
      const ws = workspaceRoot()
      scratch.push(ws)
      const confined = await sandbox.confine(['true'], { mode: 'workspace-write', workspaceRoot: ws, sessionId: SessionId('control-cleanup') })
      const jobs = flag(confined.argv, '--job-control')!
      scratch.push(jobs)
      const failure = new Error('cannot remove empty Job control directory')
      sandbox.internals.rmTempDir = (path) => { rmSync(path, { recursive: true, force: true }) }
      const remove = vi.mocked(rmSync)
      const removeNormally = remove.getMockImplementation()!
      remove.mockImplementation((...args) => {
        if (args[0] === jobs) throw failure
        removeNormally(...args)
      })
      try { await fiber.dispose() } finally { remove.mockReset() }
      expect(mockState.retire).toHaveBeenCalledWith(jobs)
      expect(existsSync(jobs)).toBe(true)
    } finally { cleanup() }
  })

  it('agentless calls pass a temp root and no capabilities; the runner owns the private child lifecycle', async () => {
    try {
      const { sandbox, fiber } = await setup()
      const confined = await sandbox.confine(['pwsh', '/Command', 'x'], { mode: 'workspace-write', workspaceRoot: '/ws' })
      expect(confined.argv).toEqual([
        'node', 'windows-acl-runner.js',
        '--workspace', '/ws',
        '--temp', tmpdir(),
        '--mode', 'workspace-write',
        '--',
        'pwsh', '/Command', 'x',
      ])
      expect(mockState.grants).toHaveLength(0)
      expect(classifyRunnerFailure(127, 'ordinary child diagnostics', confined.runnerFailureRules)).toBeUndefined()
      await fiber.dispose()
    } finally {
      cleanup()
    }
  })

  it('provider teardown reports grant and directory cleanup failures without aborting teardown', async () => {
    try {
      const { ctx, sandbox, fiber } = await setup()
      const ws = workspaceRoot()
      scratch.push(ws)
      const confined = await sandbox.confine(['true'], {
        mode: 'workspace-write', workspaceRoot: ws, sessionId: SessionId('dispose'),
      })
      const tempDir = flag(confined.argv, '--temp') ?? ''
      mockState.disposeFailure = new Error('revoke exploded')
      sandbox.internals.rmTempDir = () => { throw new Error('rm exploded') }
      const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)

      await fiber.dispose()
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('cleanup completed with 3 failure(s)'))
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ message: 'revoke exploded' }))
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ message: 'rm exploded' }))
      expect(existsSync(tempDir)).toBe(true) // injected removal failed; test cleanup reclaims it
    } finally {
      cleanup()
    }
  })
})
