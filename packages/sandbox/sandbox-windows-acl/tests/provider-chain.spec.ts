/**
 * The win32 chain's argv contract, denial dialect, and runner-failure rules,
 * exercised through the REAL LocalSandboxProvider.confine() with an injected
 * platform and runner argv prefix. Platform-independent assertions: they run
 * in every CI lane (Windows included, where sandbox-local's own POSIX-only
 * suites are excluded) — the end-to-end runner behavior lives in
 * runner.spec.ts on win32 hosts.
 */

import { tmpdir } from 'node:os'
import { existsSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { classifyRunnerFailure, type SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'

const RO: SandboxPolicy = { mode: 'read-only', workspaceRoot: '/ws' }
const WW: SandboxPolicy = { mode: 'workspace-write', workspaceRoot: '/ws' }

async function setup(internals: LocalSandboxProvider['internals']) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const fiber = await ctx.plugin(LocalSandboxProvider, {})
  const sandbox = ctx.sandbox as LocalSandboxProvider
  sandbox.internals = internals
  return { sandbox, fiber }
}

async function prepareReport(sandbox: LocalSandboxProvider) {
  const confined = await sandbox.confine(['true'], RO, undefined, { reportStartupFailure: true })
  onTestFinished(() => { confined.releaseStartupFailureReport?.() })
  return confined
}

describe('windows-acl win32 chain (LocalSandboxProvider)', () => {
  it('agentless workspace-write: runner argv prefix, temp root, mode flag, partial enforcement, ACL denial dialect', async () => {
    const probeWindowsAcl = vi.fn(() => true)
    const { sandbox } = await setup({
      platform: 'win32',
      windowsAclRunnerArgs: ['node', 'windows-acl-runner.js'],
      probeWindowsAcl,
    })
    const confined = await sandbox.confine(['pwsh', '/Command', 'x'], WW)
    expect(confined.argv).toEqual([
      'node', 'windows-acl-runner.js',
      '--workspace', '/ws',
      '--temp', tmpdir(),
      '--mode', 'workspace-write',
      '--',
      'pwsh', '/Command', 'x',
    ])
    expect(confined.enforcement).toBe('partial')
    expect(confined.denialSignatures).toEqual(['access is denied', 'access to the path', 'permission denied', 'operation not permitted'])
    expect(confined.runnerFailureRules).toEqual([])
    expect(confined.releaseStartupFailureReport).toBeUndefined()
    // A sole candidate is selected unprobed.
    expect(probeWindowsAcl).not.toHaveBeenCalled()
  })

  it('read-only: same runner and contract, read-only mode flag', async () => {
    const { sandbox } = await setup({ platform: 'win32', windowsAclRunnerArgs: ['node', 'windows-acl-runner.js'] })
    const confined = await prepareReport(sandbox)
    expect(confined.argv.slice(-4)).toEqual(['--mode', 'read-only', '--', 'true'])
    expect(confined.enforcement).toBe('partial')
    expect(confined.runnerFailureRules).toMatchObject([{ allowedExitCodes: [127], fatalSignatures: [] }])
    expect(confined.runnerFailureRules[0]?.readStartupFailure).toBeTypeOf('function')
  })

  it('uses fresh private startup evidence for each launch and shares its result with repeated observers', async () => {
    const { sandbox } = await setup({ platform: 'win32', windowsAclRunnerArgs: ['node', 'windows-acl-runner.js'] })
    const failed = await prepareReport(sandbox)
    const pending = await prepareReport(sandbox)
    const report = failed.argv[3]!
    expect(pending.argv[3]).not.toBe(report)
    writeFileSync(report, 'fixture runner startup refused', { flag: 'wx' })

    expect(classifyRunnerFailure(127, '', failed.runnerFailureRules)).toEqual({ detail: 'fixture runner startup refused' })
    expect(existsSync(dirname(report))).toBe(false)
    expect(classifyRunnerFailure(127, '', failed.runnerFailureRules)).toEqual({ detail: 'fixture runner startup refused' })
    expect(classifyRunnerFailure(127, 'windows-acl-run: cleanup: ordinary child diagnostics', pending.runnerFailureRules)).toBeUndefined()
  })

  it('preserves admitted runner startup evidence while the provider is withdrawn', async () => {
    const { sandbox, fiber } = await setup({ platform: 'win32', windowsAclRunnerArgs: ['node', 'windows-acl-runner.js'] })
    const confined = await prepareReport(sandbox)
    const report = confined.argv[3]!
    await fiber.dispose()
    writeFileSync(report, 'fixture runner startup refused', { flag: 'wx' })

    expect(classifyRunnerFailure(127, '', confined.runnerFailureRules)).toEqual({ detail: 'fixture runner startup refused' })
    expect(existsSync(dirname(report))).toBe(false)
  })

  it('releases unused private evidence if a caller abandons a prepared launch', async () => {
    const { sandbox } = await setup({ platform: 'win32', windowsAclRunnerArgs: ['node', 'windows-acl-runner.js'] })
    const confined = await prepareReport(sandbox)
    const directory = dirname(confined.argv[3]!)
    expect(existsSync(directory)).toBe(true)
    confined.releaseStartupFailureReport?.()
    confined.releaseStartupFailureReport?.()
    expect(existsSync(directory)).toBe(false)
  })
})
