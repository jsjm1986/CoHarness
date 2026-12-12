import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { classifyCiPrProofs } from './ci-pr-proofs.ts'
import { classifyCiPrScope, resolveCiPrScopePlans } from './ci-pr-scope.ts'
import { requiredPrJobs, verifyPrResults } from './verify-pr-results.ts'

const commit = 'a'.repeat(40)
function plan() {
  return {
    version: 1, commit,
    scope: {
      runExpensive: false, compatMode: 'skip', pythonMode: 'skip', windowsMode: 'skip',
      gatewayMode: 'skip', adminUiMode: 'skip', androidMode: 'skip',
      coverageMode: 'skip', snapshotMode: 'skip', webGroups: [] as string[], webScenarios: [] as string[],
    },
    proofs: {
      releasePack: false, vendorPack: false, nativePack: false, sandbox: false,
      provider: false, piAi: false, nativeWindows: false,
    },
  }
}
const results = (jobs: string[]) => Object.fromEntries(jobs.map(job => [job, { result: 'success' }]))

describe('current candidate CI result admission', () => {
  it('admits a small change without requiring unrelated jobs', () => {
    const input = plan()
    const jobs = requiredPrJobs(input, commit)
    expect(jobs).toEqual(['node-24', 'node-24-bench', 'pr-scope', 'web-verification'])
    expect(verifyPrResults(input, { ...results(jobs), 'windows-native': { result: 'skipped' } }, commit)).toEqual(jobs)
    for (const bad of ['failure', 'cancelled', 'skipped', undefined] as const) {
      const outcomes = results(jobs)
      if (bad === undefined) Reflect.deleteProperty(outcomes, 'node-24-bench')
      else outcomes['node-24-bench'] = { result: bad }
      expect(() => verifyPrResults(input, outcomes, commit), `node-24-bench ${String(bad)}`).toThrow('node-24-bench:')
    }
  })

  it.each([
    {
      label: 'docs-only diff',
      paths: ['docs/architecture.md'],
      expectRunExpensive: false,
      expectSnapshotMode: 'skip',
      expectJobs: ['node-24', 'node-24-bench', 'pr-scope', 'web-verification'],
    },
    {
      label: 'Admin UI non-shared page diff',
      paths: ['gateway/admin-ui/src/pages/UsersPage.tsx'],
      expectRunExpensive: false,
      expectSnapshotMode: 'skip',
      expectJobs: ['gateway-admin-ui', 'node-24', 'node-24-bench', 'pr-scope', 'web-verification'],
    },
    {
      label: 'Admin UI shared-input diff',
      paths: ['gateway/admin-ui/src/pages/PluginsPage.tsx'],
      expectRunExpensive: false,
      expectSnapshotMode: 'focused',
      expectJobs: ['gateway-admin-ui', 'node-24', 'node-24-bench', 'pr-scope', 'web-verification'],
    },
    {
      label: 'native Android shell diff',
      paths: ['apps/android-shell/android/app/build.gradle'],
      expectRunExpensive: false,
      expectSnapshotMode: 'skip',
      expectJobs: ['android-build', 'node-24', 'node-24-bench', 'pr-scope', 'web-verification'],
    },
    {
      label: 'registered web browser scenario-only diff',
      paths: ['apps/web/tests/admin-responsive-pages.e2e.ts'],
      expectRunExpensive: false,
      expectSnapshotMode: 'focused',
      expectJobs: ['node-24', 'node-24-bench', 'pr-scope', 'web-verification'],
    },
    {
      label: 'web browser golden-only diff',
      paths: ['apps/web/tests/snapshots/skill-user-invoke/skill.expected.md'],
      expectRunExpensive: false,
      expectSnapshotMode: 'focused',
      expectJobs: ['node-24', 'node-24-bench', 'pr-scope', 'web-verification'],
    },
    {
      label: 'scoped runtime package diff',
      paths: ['packages/util/brand/src/index.ts'],
      expectRunExpensive: true,
      expectSnapshotMode: 'scoped',
      expectJobs: ['node-24', 'node-24-bench', 'node-24-consumers', 'node-24-coverage', 'pr-scope', 'web-verification'],
    },
    {
      label: 'scoped UI package plus registered browser scenario diff',
      paths: ['packages/client/ui-goal/src/row.ts', 'apps/web/tests/goal-bar.e2e.ts', 'apps/web/tests/snapshots/goal-bar/active.expected.md'],
      expectRunExpensive: true,
      expectSnapshotMode: 'focused',
      expectJobs: ['node-24', 'node-24-bench', 'node-24-consumers', 'node-24-coverage', 'node-compat', 'pr-scope', 'web-verification', 'windows'],
    },
    {
      label: 'scoped UI package plus unowned golden diff',
      paths: ['packages/client/ui-goal/src/row.ts', 'apps/web/tests/snapshots/no-such-golden/ui.expected.md'],
      expectRunExpensive: true,
      expectSnapshotMode: 'full',
      expectJobs: ['node-24', 'node-24-bench', 'node-24-consumers', 'node-24-coverage', 'node-compat', 'pr-scope', 'web-verification', 'windows'],
    },
    {
      label: 'shared web helper full-runtime diff',
      paths: ['apps/web/tests/skill-readable-text.ts'],
      expectRunExpensive: true,
      expectSnapshotMode: 'full',
      expectJobs: ['node-24', 'node-24-bench', 'node-24-consumers', 'node-24-coverage', 'node-compat', 'pr-scope', 'web-verification', 'windows'],
    },
  ])('round-trips selector validation plans through requiredPrJobs for $label', ({
    paths, expectRunExpensive, expectSnapshotMode, expectJobs,
  }) => {
    const plans = resolveCiPrScopePlans(paths, '')
    const input = {
      version: 1,
      commit,
      scope: plans.execution,
      proofs: classifyCiPrProofs(paths, undefined),
    }
    expect(input.scope.runExpensive).toBe(expectRunExpensive)
    expect(input.scope.snapshotMode).toBe(expectSnapshotMode)
    const jobs = requiredPrJobs(input, commit)
    for (const expected of expectJobs) expect(jobs).toContain(expected)
    expect(verifyPrResults(input, results(jobs), commit)).toEqual(jobs)
  })

  it('rejects scoped snapshots when runExpensive is false', () => {
    const input = plan()
    input.scope.snapshotMode = 'scoped'
    expect(() => requiredPrJobs(input, commit)).toThrow('contradict runExpensive')
  })

  it('requires installer proofs through the complete classification path', () => {
    const paths = ['.github/workflows/ci.yml', '.github/workflows/landlock-run.yml']
    const input = {
      ...plan(),
      scope: classifyCiPrScope(paths, ''),
      proofs: classifyCiPrProofs(paths, undefined, { untrustedActor: true }),
    }
    const jobs = requiredPrJobs(input, commit)
    for (const job of ['native-pack', 'windows-native', 'python-runtime']) {
      expect(jobs).toContain(job)
    }
    // Credential-bound proofs stay withheld from the untrusted actor and are
    // not required, while the installer proofs still gate admission.
    expect(jobs).not.toContain('provider-proof')
    expect(jobs).not.toContain('pi-ai-proof')
    expect(verifyPrResults(input, results(jobs), commit)).toEqual(jobs)
    for (const job of ['native-pack', 'windows-native', 'windows-native-coverage']) {
      for (const result of ['skipped', 'cancelled', 'failure', undefined] as const) {
        const outcomes = results(jobs)
        if (result === undefined) Reflect.deleteProperty(outcomes, job)
        else outcomes[job] = { result }
        expect(() => verifyPrResults(input, outcomes, commit), `${job} ${String(result)}`).toThrow(`${job}:`)
      }
    }
  })

  it('requires every selected consumer and real environment proof', () => {
    const input = plan()
    input.scope = { ...input.scope, runExpensive: true, coverageMode: 'full', snapshotMode: 'full',
      compatMode: 'full', pythonMode: 'full', windowsMode: 'full', gatewayMode: 'full', adminUiMode: 'full', androidMode: 'full' }
    for (const key of Object.keys(input.proofs) as (keyof typeof input.proofs)[]) input.proofs[key] = true
    const jobs = requiredPrJobs(input, commit)
    expect(jobs).toEqual([
      'android-build', 'gateway', 'gateway-admin-ui', 'gateway-windows', 'native-pack', 'node-24', 'node-24-bench', 'node-24-consumers', 'node-24-coverage',
      'node-compat', 'pi-ai-proof', 'pr-scope', 'provider-proof', 'python-runtime', 'python-sdk',
      'release-pack', 'sandbox-proof', 'vendor-pack', 'web-verification', 'windows', 'windows-native', 'windows-native-coverage',
    ])
    expect(verifyPrResults(input, results(jobs), commit)).toEqual(jobs)
  })

  it.each(['skipped', 'cancelled', 'failure', 'neutral', undefined])('refuses a selected proof with result %j', (result) => {
    const input = plan()
    input.proofs.provider = true
    const outcomes = results(requiredPrJobs(input, commit))
    if (result === undefined) delete outcomes['provider-proof']
    else outcomes['provider-proof'] = { result }
    expect(() => verifyPrResults(input, outcomes, commit)).toThrow('provider-proof:')
  })

  it('refuses another commit and an incomplete or malformed plan', () => {
    expect(() => requiredPrJobs(plan(), 'b'.repeat(40))).toThrow('candidate commit')
    expect(() => requiredPrJobs({ ...plan(), proofs: {} }, commit)).toThrow('proof selection')
    expect(() => requiredPrJobs({ ...plan(), scope: {} }, commit)).toThrow('runExpensive')
  })

  it('refuses unknown modes and modes that would skip selected producers', () => {
    const input = plan()
    input.scope.coverageMode = 'typo'
    expect(() => requiredPrJobs(input, commit)).toThrow('invalid coverage')
    input.scope.coverageMode = 'full'
    expect(() => requiredPrJobs(input, commit)).toThrow('contradict runExpensive')
    input.scope.runExpensive = true
    input.scope.snapshotMode = 'focused'
    expect(() => requiredPrJobs(input, commit)).toThrow('browser selection')
    input.scope.webScenarios = ['vite-entry.e2e.ts']
    expect(requiredPrJobs(input, commit)).toContain('web-verification')
    input.scope.webGroups = ['shell']
    expect(() => requiredPrJobs(input, commit)).toThrow('browser selection')
  })

  it('defers only the selected DeepSeek job until its prerequisites pass', () => {
    const input = plan()
    input.proofs.nativeWindows = true
    input.proofs.provider = true
    const before = results(requiredPrJobs(input, commit).filter(id => id !== 'provider-proof'))
    const invoke = (outcomes: unknown, sha = commit) => spawnSync(process.execPath, [
      resolve(import.meta.dirname, 'verify-pr-results.ts'), '--before-deepseek',
    ], {
      encoding: 'utf8', env: {
        ...process.env, GITHUB_SHA: sha, GITHUB_STEP_SUMMARY: '', DSH_PR_VALIDATION_PLAN: JSON.stringify(input),
        DSH_CI_RESULTS: JSON.stringify(outcomes),
      },
    })
    const accepted = invoke({ ...before, 'pi-ai-proof': { result: 'skipped' } })
    expect(accepted.status, accepted.stderr).toBe(0)
    expect(accepted.stdout).toContain('7 prerequisites passed')
    expect(() => verifyPrResults(input, before, commit)).toThrow('provider-proof: missing')
    for (const result of ['failure', 'skipped', 'cancelled', 'neutral', undefined]) {
      const rejected = invoke({ ...before, 'windows-native-coverage': result && { result } })
      expect(rejected.status, result).toBe(1)
      expect(rejected.stderr).toContain('windows-native-coverage:')
    }
    expect(invoke(before, 'b'.repeat(40)).status).toBe(1)
    input.proofs.provider = false
    expect(invoke(before).status).toBe(1)
  })

  it('accepts and rejects evidence through the public command', () => {
    const input = plan()
    const root = mkdtempSync(join(tmpdir(), 'ci-summary-'))
    onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
    const summary = join(root, 'summary.md')
    const invoke = (outcomes: unknown) => spawnSync(process.execPath, [resolve(import.meta.dirname, 'verify-pr-results.ts')], {
      encoding: 'utf8', env: {
        ...process.env, GITHUB_SHA: commit, GITHUB_STEP_SUMMARY: summary, DSH_PR_VALIDATION_PLAN: JSON.stringify(input),
        DSH_CI_RESULTS: JSON.stringify(outcomes),
      },
    })
    const accepted = invoke(results(requiredPrJobs(input, commit)))
    expect(accepted.status, accepted.stderr).toBe(0)
    expect(readFileSync(summary, 'utf8')).toContain('All 4 required jobs passed')
    rmSync(summary)
    input.proofs.nativeWindows = true
    input.proofs.provider = true
    const failed = invoke({
      ...results(requiredPrJobs(input, commit)),
      'windows-native-coverage': { result: 'failure' }, 'windows-native': { result: 'skipped' },
      'provider-proof': { result: 'failure', outputs: { data: 'private-output' } },
      'node-24': { result: 'unexpected-state-example' }, 'node-24-bench': { result: 'cancelled' },
    })
    expect(failed.status).toBe(1)
    const text = readFileSync(summary, 'utf8')
    expect(text).toContain('3 of 8 passed')
    expect(text).toContain('provider-proof / e2e')
    expect(text).toContain('windows-native-coverage: failure')
    expect(text.indexOf('windows-native-coverage: failure')).toBeLessThan(text.indexOf('windows-native: skipped'))
    expect(text).toContain('node-24-bench: cancelled')
    expect(text).toContain('node-24: invalid')
    expect(text).not.toMatch(/private-output|unexpected-state-example/)
    const rejected = invoke({})
    expect(rejected.status).toBe(1)
    expect(rejected.stderr).toContain('node-24: missing')
    expect(rejected.stderr).toContain('node-24-bench: missing')
    expect(rejected.stderr).toContain('web-verification: missing')
    const invalid = invoke(null)
    expect(invalid.status).toBe(1)
    expect(invalid.stderr).toContain('Cannot verify this commit')
  })
})
