import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { projectConfigs } from './ts-project.ts'
import { exactScenarioFiles, loadWebTestPolicy, WEB_TESTS_ROOT } from './web-test-policy.ts'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import {
  cliGateOptions,
  ciWorkerEnvironment,
  collectDescendants,
  defaultConcurrency,
  formatGateResultReason,
  gatesForMode,
  parsePidPpidLines,
  runGate,
  runGates,
  taskkillArgs,
  type Gate,
  type GateResult,
} from './run-gates.ts'

// Graph fixtures select their own browser pool instead of inheriting the CI host's pool.
beforeEach(() => {
  vi.stubEnv('DSH_WEB_SNAPSHOT_WORKERS', undefined)
  vi.stubEnv('DSH_WEB_SCENARIOS', undefined)
  vi.stubEnv('DSH_WEB_GROUPS', undefined)
  vi.stubEnv('DSH_WEB_SHARD', undefined)
  vi.stubEnv('DSH_GATE_VERBOSE', undefined)
})
afterEach(() => vi.unstubAllEnvs())

/**
 * Capture output a gate streams through runGate's streamOutput path.
 * @returns the accumulated chunks and the stdout spy to restore in finally.
 */
function captureStreamedOutput(): { writes: string[]; write: MockInstance } {
  const writes: string[] = []
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    writes.push(String(chunk))
    return true
  })
  return { writes, write }
}

/**
 * A process has stopped executing when its /proc entry is gone, or when it
 * lingers as a zombie ('Z') — an un-reaped but dead entry still answers
 * kill(pid, 0), so existence is not a liveness check. Non-Linux falls back to
 * kill(pid, 0), whose ESRCH means the process is gone.
 */
function procStopped(pid: number): boolean {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      return /\)\s+Z\s/.test(stat)
    } catch {
      return true
    }
  }
  try {
    process.kill(pid, 0)
    return false
  } catch {
    return true
  }
}

/**
 * Wait until the captured output contains `marker` and the grandchild pid the
 * gate printed, then return that pid.
 * @param writes - chunks captured from the gate's streamed stdout.
 * @param marker - the output line that proves the gate reached the abort point.
 * @param deadline - fail the wait when exceeded.
 * @returns the grandchild pid printed by the gate script.
 */
async function waitForGrandchildPid(writes: string[], marker: string, deadline: number): Promise<number> {
  let pid: number | undefined
  while ((pid === undefined || !writes.join('').includes(marker)) && Date.now() < deadline) {
    const match = writes.join('').match(/grandchild:(\d+)/)
    if (match !== null) pid = Number(match[1])
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  expect(pid ?? 0).toBeGreaterThan(0)
  expect(writes.join('')).toContain(marker)
  return pid!
}

/**
 * Abort the run and assert it settles marked aborted with the grandchild no
 * longer executing — the abort path must have signalled it from the captured
 * descendant list rather than settling over a live orphan.
 * @param promise - the pending `runGate` promise.
 * @param controller - the signal source to abort.
 * @param pid - the grandchild pid the gate script printed.
 */
async function abortAndExpectTreeStopped(promise: Promise<GateResult>, controller: AbortController, pid: number): Promise<void> {
  controller.abort()
  const result = await promise
  expect(result.aborted).toBe(true)
  const stopDeadline = Date.now() + 8000
  while (!procStopped(pid) && Date.now() < stopDeadline) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  expect(procStopped(pid)).toBe(true)
}


function gate(id: string, options: Partial<Gate> = {}): Gate {
  return {
    id,
    label: id,
    displayCommand: `run ${id}`,
    command: process.execPath,
    args: ['-e', ''],
    ...options,
  }
}

function resultFor(subject: Gate, status: GateResult['status'] = 'passed'): GateResult {
  return {
    gate: subject,
    status,
    durationMs: 10,
    output: [],
    exitCode: status === 'passed' ? 0 : 1,
    signalCode: null,
  }
}

function withPnpmEntrypoint<T>(action: () => T, entrypoint = '/private/pnpm.cjs'): T {
  const previous = process.env.npm_execpath
  process.env.npm_execpath = entrypoint
  try {
    return action()
  } finally {
    if (previous === undefined) Reflect.deleteProperty(process.env, 'npm_execpath')
    else process.env.npm_execpath = previous
  }
}

function windowsInventory(tier: 'complete' | 'required'): Gate[] {
  return withEnv('DSH_WINDOWS_REQUIRED_ONLY', tier === 'required' ? '1' : '0',
    () => withPnpmEntrypoint(() => gatesForMode('ci-windows-complete')))
}

function withEnv<T>(name: string, value: string | undefined, action: () => T): T {
  const previous = process.env[name]
  if (value === undefined) Reflect.deleteProperty(process.env, name)
  else process.env[name] = value
  try {
    return action()
  } finally {
    if (previous === undefined) Reflect.deleteProperty(process.env, name)
    else process.env[name] = previous
  }
}

describe('CI worker allocation', () => {
  it.each([1, 2, 4, 8, 16, 64])('shares a %i CPU coverage budget without multiplying pools', (cpus) => {
    const env = ciWorkerEnvironment('ci-coverage', { CI: 'true' }, cpus)
    const exempt = Math.max(1, Math.floor(cpus / 3))
    const instrumented = Number(env.DSH_COVERAGE_PARTITIONS ?? 1)
    expect(Number(env.DSH_COVERAGE_MAX_WORKERS)).toBe(cpus)
    expect(instrumented + exempt).toBe(Math.max(2, cpus))
    expect(defaultConcurrency('ci-coverage', 3, cpus, { CI: 'true' }).workers).toBe(Math.min(3, cpus))
    if (cpus <= 2) expect(env.DSH_COVERAGE_PARTITIONS).toBeUndefined()
  })

  it('bounds overlapping readers and lets the isolated browser pool use the runner', () => {
    const env = ciWorkerEnvironment('ci-consumers', { CI: 'true' }, 16)
    expect(env).toMatchObject({
      DSH_OXLINT_THREADS: '8',
      DSH_PUBLINT_CONCURRENCY: '8',
      DSH_SNAPSHOT_MAX_WORKERS: '1',
      DSH_SNAPSHOT_MAX_CONCURRENCY: '8',
      DSH_WEB_SNAPSHOT_WORKERS: '16',
    })
  })

  it('caps local defaults below the CPU count Node reports', () => {
    expect(ciWorkerEnvironment('ci-coverage', {}, 256)).toMatchObject({
      DSH_OXLINT_THREADS: '6',
      DSH_COVERAGE_MAX_WORKERS: '48',
      DSH_COVERAGE_PARTITIONS: '32',
      DSH_WEB_SNAPSHOT_WORKERS: '12',
    })
    expect(defaultConcurrency('ci-static', 60, 256, {})).toEqual({
      workers: 12,
      source: '12 local default worker(s) of 256 CPU(s)',
    })
    expect(defaultConcurrency('ci-static', 60, 8, {}).workers).toBe(8)
  })

  it('leaves the plain unit inventory with the environment pnpm run test finds', () => {
    // A 3-CPU host would otherwise receive DSH_COVERAGE_PARTITIONS=2, which
    // the inventory's own coverage-gate tests read as a partitioned lane.
    expect(ciWorkerEnvironment('ci-unit', {}, 3)).toEqual({})
    expect(ciWorkerEnvironment('ci-unit', {}, 16)).toEqual({})
    expect(ciWorkerEnvironment('ci-darwin-unit', {}, 3)).toEqual({})
    expect(ciWorkerEnvironment('ci-darwin-unit', {}, 16)).toEqual({})
  })

  it('preserves serial reference overrides on large hosts', () => {
    const inherited = {
      DSH_GATE_CONCURRENCY: '1',
      DSH_COVERAGE_MAX_WORKERS: '1',
      DSH_OXLINT_THREADS: '1',
      DSH_PUBLINT_CONCURRENCY: '1',
      DSH_SNAPSHOT_MAX_CONCURRENCY: '1',
      DSH_WEB_SNAPSHOT_WORKERS: '1',
    }
    const additions = ciWorkerEnvironment('ci-primary', inherited, 64)
    expect(additions).toEqual({ DSH_SNAPSHOT_MAX_WORKERS: '1' })
    expect(inherited.DSH_COVERAGE_MAX_WORKERS).toBe('1')
  })

  it('honors an explicit coverage budget and partition override', () => {
    expect(ciWorkerEnvironment('ci-coverage', { DSH_COVERAGE_MAX_WORKERS: '6' }, 16))
      .toHaveProperty('DSH_COVERAGE_PARTITIONS', '4')
    expect(ciWorkerEnvironment('ci-coverage', { DSH_COVERAGE_PARTITIONS: '3' }, 16))
      .not.toHaveProperty('DSH_COVERAGE_PARTITIONS')
  })

  it.each(['0', '-1', 'NaN', '2.5'])('rejects invalid worker budget %s', (raw) => {
    expect(() => ciWorkerEnvironment('ci-coverage', { DSH_COVERAGE_MAX_WORKERS: raw }, 16))
      .toThrow('DSH_COVERAGE_MAX_WORKERS must be a positive integer')
  })

  it('keeps local documentation defaults unchanged', () => {
    expect(ciWorkerEnvironment('doc-sync', {}, 64)).toEqual({})
  })
})

describe('gate graph validation', () => {
  it.each([
    'ci-primary',
    'ci-linux-primary',
    'ci-static',
    'ci-lint-contracts-ready',
    'ci-coverage',
    'ci-coverage-scoped',
    'ci-bench',
    'ci-snapshot',
    'ci-artifacts',
    'ci-consumers',
    'ci-consumers-scoped',
    'ci-web-focused',
    'ci-web-full',
    'ci-windows-blocking',
    'ci-windows-complete',
    'ci-windows-observational-ready',
    'gateway-plugins',
    'node-compat',
    'check-all',
    'hygiene',
    'doc-sync',
    'doc-quick',
  ] as const)('constructs and executes preflight for a valid non-empty %s graph', async (mode) => {
    const build = () => gatesForMode(mode)
    const subject = mode === 'ci-coverage-scoped'
      ? withEnv('DSH_SCOPED_PACKAGES', 'session/session-format', () =>
        withEnv('DSH_INCREMENTAL_BASE', 'abcdef0123', () => withPnpmEntrypoint(build)))
      : withPnpmEntrypoint(build)
    const execute = vi.fn(async (item: Gate) => resultFor(item))

    await expect(runGates(subject, subject.length, execute)).resolves.toHaveLength(subject.length)
  })

  it('checks all maintained repository references locally and in CI', () => {
    const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      scripts: Record<string, string>
    }
    for (const mode of ['doc-sync', 'doc-quick', 'ci-static'] as const) {
      const gates = withPnpmEntrypoint(() => gatesForMode(mode))
      expect(gates).toContainEqual(expect.objectContaining({
        id: 'repository-references',
        displayCommand: 'pnpm run verify-repository-references',
      }))
    }
    expect(scripts['verify-repository-references']).toBe('tsx scripts/verify-repository-references.ts')
  })

  it('keeps the public repository link policy in the documentation gate', () => {
    const ids = withPnpmEntrypoint(() => gatesForMode('doc-sync').map(subject => subject.id))

    expect(ids).toContain('public-repository-links')
  })

  it('builds the native addon before benchmarks through the ci-bench script chain', () => {
    const subject = withPnpmEntrypoint(() => gatesForMode('ci-bench'))
    const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      scripts: Record<string, string>
    }

    expect(scripts['check:ci:bench']).toBe('tsx scripts/run-gates.ts ci-bench')
    expect(subject).toHaveLength(1)
    expect(subject[0]).toMatchObject({
      id: 'bench',
      displayCommand: 'pnpm run test:bench',
      args: ['/private/pnpm.cjs', 'run', 'test:bench'],
    })
    expect(scripts['test:bench']).toBe('npm run build:bench && npm run build:web && npm run test:bench:built')
    expect(scripts['build:bench']).toBe(
      'npm run build:native-system && npm run build:lib && tsdown --config benchmarks/tsdown.config.ts',
    )
    expect(scripts['build:native-system']).toBe('tsx native/system/scripts/build.ts --host-addon-only')
    expect(scripts['test:bench:built']).toBe('vitest run --config vitest.bench.config.ts')
  })

  it('keeps the concrete terminology policy in the documentation gate', () => {
    const ids = withPnpmEntrypoint(() => gatesForMode('doc-sync').map(subject => subject.id))

    expect(ids).toContain('concrete-terms')
  })

  it('checks retrospective releases alongside the current persistence history', () => {
    for (const mode of ['doc-sync', 'ci-static'] as const) {
      const ids = withPnpmEntrypoint(() => gatesForMode(mode).map(subject => subject.id))
      expect(ids).toEqual(expect.arrayContaining(['persistence-changes', 'persistence-releases']))
    }
  })

  it('requires complete Session format references locally and in CI', () => {
    const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      scripts: Record<string, string>
    }
    for (const mode of ['doc-sync', 'doc-quick', 'ci-static'] as const) {
      expect(withPnpmEntrypoint(() => gatesForMode(mode))).toContainEqual(expect.objectContaining({
        id: 'persistence-formats',
        displayCommand: 'pnpm run verify-persistence-formats',
      }))
    }
    expect(scripts['verify-persistence-formats']).toBe('tsx scripts/persistence-formats.ts')
  })

  it('keeps package-group subsystem ownership in the documentation gate', () => {
    const ids = withPnpmEntrypoint(() => gatesForMode('doc-sync').map(subject => subject.id))

    expect(ids).toContain('subsystem-pages')
  })

  it('keeps the package README Summary limit in the documentation gate', () => {
    const ids = withPnpmEntrypoint(() => gatesForMode('doc-sync').map(subject => subject.id))

    expect(ids).toContain('package-readme-summaries')
  })

  it('derives the quick documentation aggregate from marked doc-sync leaves', () => {
    const full = withPnpmEntrypoint(() => gatesForMode('doc-sync'))
    const quick = withPnpmEntrypoint(() => gatesForMode('doc-quick'))

    expect(quick).toEqual(full.filter(gate => gate.quick === true))
  })

  it('checks the recorded npm dependency catalog in both documentation aggregates', () => {
    for (const mode of ['doc-sync', 'doc-quick'] as const) {
      expect(withPnpmEntrypoint(() => gatesForMode(mode).find(gate => gate.id === 'dependency-catalog')))
        .toMatchObject({ args: ['/private/pnpm.cjs', 'run', 'verify-dependency-catalog'] })
    }
  })

  it('keeps the hygiene aggregate aligned with the package script checks', () => {
    const ids = withPnpmEntrypoint(() => gatesForMode('hygiene').map(subject => subject.id))

    expect(ids).toEqual([
      'vendored-links', 'rescope-vendor', 'knip', 'publint', 'constraints', 'default-product-isolation', 'package-dependencies',
      'application-entrypoints', 'dsh-package-licenses', 'node-next-types',
      'optional-dependency-imports', 'client-packages', 'client-ui-i18n', 'menu-surface-backdrop', 'client-route-resolution', 'plugin-surfaces', 'no-bare-dispatcher',
      'plugin-record-callers', 'no-unknown-casts', 'cordis-config',
      'runtime-closure',
    ])
  })

  it('caps the local hygiene aggregate at eight workers', () => {
    const ids = withPnpmEntrypoint(() => gatesForMode('hygiene').map(subject => subject.id))

    expect(defaultConcurrency('hygiene', ids.length, 16, { CI: 'true' })).toEqual({
      workers: 8,
      source: '16 available CPU(s), hygiene cap 8',
    })
  })

  it('schedules the longest documentation leaves before short checks', () => {
    const ids = withPnpmEntrypoint(() => gatesForMode('doc-sync').map(subject => subject.id))

    expect(ids.slice(0, 10)).toEqual([
      'doc-typecheck', 'docs-site-build', 'doc-graphs', 'markdown-links', 'type-equivalence',
      'cordis-catalog', 'cordis-inspect-catalog', 'workflow-guest', 'mermaid', 'translation-pairing',
    ])
  })

  it('launches a native pnpm entrypoint directly', () => {
    const entrypoint = String.raw`C:\Program Files\pnpm\pnpm.exe`
    const subject = withPnpmEntrypoint(() => gatesForMode('ci-windows-blocking')[0], entrypoint)

    expect(subject).toMatchObject({
      command: entrypoint,
      args: ['run', 'build'],
    })
  })

  it.each(['ci-primary', 'ci-static', 'check-all'] as const)(
    'keeps the DSH package license policy in %s',
    (mode) => {
      const ids = withPnpmEntrypoint(() => gatesForMode(mode).map(subject => subject.id))

      expect(ids).toContain('dsh-package-licenses')
    },
  )

  it.each(['ci-primary', 'ci-static', 'check-all', 'hygiene'] as const)(
    'rejects new unknown casts in %s',
    (mode) => {
      const gate = withPnpmEntrypoint(() => gatesForMode(mode).find(subject => subject.id === 'no-unknown-casts'))

      expect(gate?.args).toContain('verify-no-unknown-casts')
      expect(gate?.allowFailure).not.toBe(true)
    },
  )

  it.each(['ci-primary', 'ci-static', 'check-all', 'hygiene'] as const)(
    'keeps package dependency enforcement in %s',
    (mode) => {
      const ids = withPnpmEntrypoint(() => gatesForMode(mode).map(subject => subject.id))

      expect(ids).toContain('package-dependencies')
    },
  )

  it.each(['ci-primary', 'ci-static', 'check-all'] as const)(
    'keeps the client dependency policy in %s',
    (mode) => {
      const ids = withPnpmEntrypoint(() => gatesForMode(mode).map(subject => subject.id))

      expect(ids).toContain('client-packages')
    },
  )

  it.each(['ci-primary', 'ci-static', 'check-all', 'hygiene'] as const)(
    'keeps hard-coded Client UI copy enforcement in %s',
    (mode) => {
      const ids = withPnpmEntrypoint(() => gatesForMode(mode).map(subject => subject.id))

      expect(ids).toContain('client-ui-i18n')
    },
  )

  it.each(['ci-primary', 'ci-static', 'check-all', 'hygiene'] as const)(
    'keeps the plugin surface audit in %s',
    (mode) => {
      const ids = withPnpmEntrypoint(() => gatesForMode(mode).map(subject => subject.id))

      expect(ids).toContain('plugin-surfaces')
    },
  )

  it('keeps native Windows coverage blocking and behind the complete build', () => {
    const complete = windowsInventory('complete')
    const observational = withPnpmEntrypoint(() => gatesForMode('ci-windows-observational-ready'))
      .filter(gate => gate.id !== 'docs-site-build')
    const byId = new Map(complete.map(subject => [subject.id, subject]))

    expect(byId.get('coverage')?.allowFailure).not.toBe(true)
    expect(byId.get('coverage')?.needs).toContain('build')
    expect(byId.get('coverage-exempt-heavy')?.allowFailure).not.toBe(true)
    expect(byId.get('coverage')?.needs).toContain('build')
    expect(byId.get('coverage-exempt-heavy')?.needs).toContain('build')
    expect(observational).not.toHaveLength(0)
    for (const gate of observational) {
      const completeGate = byId.get(gate.id)
      expect(completeGate?.allowFailure).toBe(true)
      expect(completeGate?.after).toEqual(expect.arrayContaining([
        'coverage',
        'coverage-exempt-heavy',
      ]))
      expect((completeGate?.needs ?? []).filter(id => id !== 'build')).toEqual(gate.needs ?? [])
    }
  })

  it('keeps every blocking native Windows check on pull requests', () => {
    const complete = windowsInventory('complete')
    expect(complete.some(gate => gate.allowFailure)).toBe(true)
    expect(windowsInventory('required')).toEqual(complete.filter(gate => !gate.allowFailure))
  })

  it('runs the Windows built-bin smoke after other observational gates settle', () => {
    const observational = withPnpmEntrypoint(() => gatesForMode('ci-windows-observational-ready'))
    const builtBin = observational.find(gate => gate.id === 'built-bin-smoke')

    expect(builtBin?.after).toEqual(
      observational.filter(gate => gate.id !== 'built-bin-smoke').map(gate => gate.id),
    )

    const completeBuiltBin = windowsInventory('complete')
      .find(gate => gate.id === 'built-bin-smoke')
    expect(completeBuiltBin?.after).toContain('windows-site')
    expect(completeBuiltBin?.after).not.toContain('docs-site-build')
  })

  it('reuses the Windows build without dropping diagnostics or rebuilding the workspace', () => {
    const ready = withPnpmEntrypoint(() => gatesForMode('ci-windows-observational-ready'))
    const complete = windowsInventory('complete')
    const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      scripts: Record<string, string>
    }

    expect(scripts['check:ci:windows-observational-ready']).toBe('tsx scripts/run-gates.ts ci-windows-observational-ready')
    expect(scripts).not.toHaveProperty('check:ci:windows-observational')
    const completeOnly = new Set(['build', 'windows-site', 'native-system', 'vendor-artifacts', 'coverage', 'coverage-exempt-heavy'])
    const shared = complete.filter(gate => !completeOnly.has(gate.id))
    expect(ready.map(gate => gate.id).sort()).toEqual([...shared.map(gate => gate.id), 'docs-site-build'].sort())
    expect(ready.some(gate => gate.id === 'build')).toBe(false)
    expect(ready.find(gate => gate.id === 'docs-site-build')?.displayCommand).toBe('pnpm run docs:build:mpa')
    for (const diagnostic of shared) {
      expect(ready.find(gate => gate.id === diagnostic.id)).toMatchObject({
        command: diagnostic.command,
        args: diagnostic.args,
      })
      expect(ready.find(gate => gate.id === diagnostic.id)?.env).toEqual(diagnostic.env)
    }
    expect(complete.find(gate => gate.id === 'build')).toBeDefined()
    expect(complete.find(gate => gate.id === 'coverage')).toBeDefined()
  })

  it('runs built Windows smoke after failed diagnostics settle on an existing build', async () => {
    const ready = withPnpmEntrypoint(() => gatesForMode('ci-windows-observational-ready'))
    const settled = new Set<string>()
    const results = await runGates(ready, 8, async (subject) => {
      if (subject.id === 'built-bin-smoke') {
        expect(settled.size).toBe(ready.length - 1)
        expect(settled.has('doc-graphs')).toBe(true)
      }
      settled.add(subject.id)
      return resultFor(subject, subject.id === 'doc-graphs' ? 'failed' : 'passed')
    })

    expect(results.filter(result => result.status === 'failed').map(result => result.gate.id)).toEqual(['doc-graphs'])
    expect(results.find(result => result.gate.id === 'built-bin-smoke')?.status).toBe('passed')
    expect(results.some(result => result.status === 'skipped')).toBe(false)
  })

  it('leaves the lane test budget to the inherited environment on both coverage gates', () => {
    // vitest.config.ts reads DSH_COVERAGE_TEST_TIMEOUT_MS per inline project
    // (coverageTestTimeoutOptions); a gate argument would add a second owner.
    for (const budget of ['15000', undefined]) {
      const gates = withEnv('DSH_COVERAGE_TEST_TIMEOUT_MS', budget, () =>
        windowsInventory('complete'))
      for (const id of ['coverage', 'coverage-exempt-heavy']) {
        const gate = gates.find(subject => subject.id === id)
        if (gate === undefined) throw new Error(`ci-windows-complete must define the ${id} gate`)
        expect(gate.args).not.toEqual(expect.arrayContaining([
          expect.stringMatching(/^--(?:testTimeout|expect\.poll\.timeout|hookTimeout)=/),
        ]))
        expect(gate.env ?? {}).not.toHaveProperty('DSH_COVERAGE_TEST_TIMEOUT_MS')
      }
    }
  })

  it('runs the local unit inventory after both required builds with the inherited budget', () => {
    const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      scripts: Record<string, string>
    }
    expect(scripts['check:ci:unit']).toBe('tsx scripts/run-gates.ts ci-unit')

    // Both entry points need the same build artifacts. Vitest reads the
    // inherited timeout per project, without a separate command-line flag.
    const [nativeBuild, vendorBuild, unitRun, ...rest] = (scripts.test ?? '').split(' && ')
    expect(rest).toEqual([])
    for (const budget of ['15000', undefined]) {
      const gates = withEnv('DSH_COVERAGE_TEST_TIMEOUT_MS', budget, () =>
        withPnpmEntrypoint(() => gatesForMode('ci-unit')))
      expect(gates.map(gate => gate.id)).toEqual(['native-system', 'vendor-artifacts', 'unit'])
      expect(gates[0]).toMatchObject({ displayCommand: nativeBuild })
      expect(gates[1]).toMatchObject({ displayCommand: vendorBuild })
      expect(gates[2]?.displayCommand).toBe(`pnpm exec ${unitRun}`)
      expect(gates[2]).toMatchObject({
        label: 'test',
        needs: ['native-system', 'vendor-artifacts'],
        streamOutput: true,
        args: ['/private/pnpm.cjs', 'exec', 'vitest', 'run'],
      })
      expect(gates[2]?.env ?? {}).not.toHaveProperty('DSH_COVERAGE_TEST_TIMEOUT_MS')
    }
  })

  it('runs darwin-parity unit suites after both required builds', () => {
    const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      scripts: Record<string, string>
    }
    expect(scripts['check:ci:darwin-unit']).toBe('tsx scripts/run-gates.ts ci-darwin-unit')
    const gates = withPnpmEntrypoint(() => gatesForMode('ci-darwin-unit'))
    expect(gates.map(gate => gate.id)).toEqual(['native-system', 'vendor-artifacts', 'darwin-unit'])
    expect(gates[2]).toMatchObject({
      needs: ['native-system', 'vendor-artifacts'],
      streamOutput: true,
    })
    expect(gates[2]?.args.slice(0, 4)).toEqual(['/private/pnpm.cjs', 'exec', 'vitest', 'run'])
    expect(gates[2]?.args).toContain('packages/sandbox/sandbox-local/tests/local.spec.ts')
    expect(gates[2]?.args).not.toContain('packages/client/ui-primitives/tests/markdown-math.client.spec.ts')
  })

  it('selects partitioned coverage only when explicitly configured', () => {
    const coverage = withEnv('DSH_COVERAGE_PARTITIONS', '3', () =>
      windowsInventory('complete').find(subject => subject.id === 'coverage'))

    expect(coverage).toMatchObject({
      displayCommand: 'DSH_COVERAGE_PARTITIONS=3 pnpm run test:coverage:partitioned',
      args: ['/private/pnpm.cjs', 'run', 'test:coverage:partitioned'],
      env: { DSH_COVERAGE_EXEMPT_HEAVY: '1' },
      streamOutput: true,
    })
  })

  it('rejects an invalid coverage partition count before starting a gate', () => {
    expect(() => withEnv('DSH_COVERAGE_PARTITIONS', '1', () =>
      windowsInventory('complete')))
      .toThrow('DSH_COVERAGE_PARTITIONS must be an integer greater than 1')
  })

  it.each([
    ['empty', [], /gate graph has no gates/],
    ['duplicate ids', [gate('same'), gate('same')], /duplicate gate id "same"/],
    ['unknown dependencies', [gate('subject', { needs: ['missing'] })], /depends on unknown gate "missing"/],
    ['unknown ordering predecessors', [gate('subject', { after: ['missing'] })], /waits for unknown gate "missing"/],
    ['cycles', [gate('first', { needs: ['second'] }), gate('second', { needs: ['first'] })], /dependency cycle: first -> second -> first/],
    ['mixed cycles', [gate('first', { after: ['second'] }), gate('second', { needs: ['first'] })], /dependency cycle: first -> second -> first/],
  ] as const)('rejects %s before starting a child', async (_label, invalid, message) => {
    const execute = vi.fn(async (subject: Gate) => resultFor(subject))

    await expect(runGates([...invalid], 1, execute)).rejects.toThrow(message)
    expect(execute).not.toHaveBeenCalled()
  })

  it('rejects an invalid worker count before starting a child', async () => {
    const execute = vi.fn(async (subject: Gate) => resultFor(subject))

    await expect(runGates([gate('subject')], 0, execute)).rejects.toThrow('max concurrency must be a positive integer')
    expect(execute).not.toHaveBeenCalled()
  })

  it('skips dependents after their prerequisite fails', async () => {
    const dependent = gate('dependent', { needs: ['root'] })
    const root = gate('root')
    const execute = vi.fn(async (subject: Gate) => resultFor(subject, 'failed'))

    const results = await runGates([dependent, root], 1, execute)

    expect(execute).toHaveBeenCalledOnce()
    expect(execute).toHaveBeenCalledWith(root, undefined)
    expect(results[0]).toMatchObject({ gate: dependent, status: 'skipped', error: 'dependency failed or skipped: root' })
  })

  it('runs an ordered follower after its predecessor fails', async () => {
    const follower = gate('follower', { after: ['root'] })
    const root = gate('root')
    const execute = vi.fn(async (subject: Gate) => resultFor(subject, subject === root ? 'failed' : 'passed'))

    const results = await runGates([follower, root], 2, execute)

    expect(execute.mock.calls.map(([subject]) => subject.id)).toEqual(['root', 'follower'])
    expect(results.map(result => result.status)).toEqual(['passed', 'failed'])
  })

  it('runs an ordered follower after its predecessor is skipped', async () => {
    const follower = gate('follower', { after: ['dependent'] })
    const dependent = gate('dependent', { needs: ['root'] })
    const root = gate('root')
    const execute = vi.fn(async (subject: Gate) => resultFor(subject, subject === root ? 'failed' : 'passed'))

    const results = await runGates([follower, dependent, root], 2, execute)

    expect(execute.mock.calls.map(([subject]) => subject.id)).toEqual(['root', 'follower'])
    expect(results.map(result => result.status)).toEqual(['passed', 'skipped', 'failed'])
  })
})

describe('Oxlint gate', () => {
  it('uses the package script when no worker bound is configured', () => {
    const subject = withEnv('DSH_OXLINT_THREADS', undefined, () =>
      withPnpmEntrypoint(() => gatesForMode('ci-lint-contracts-ready')[0]))

    expect(subject).toMatchObject({
      id: 'lint',
      displayCommand: 'pnpm run lint:contracts-ready',
      command: process.execPath,
      args: ['/private/pnpm.cjs', 'run', 'lint:contracts-ready'],
    })
  })

  it('surfaces the configured worker bound on the shared package script', () => {
    const subject = withEnv('DSH_OXLINT_THREADS', '4', () =>
      withPnpmEntrypoint(() => gatesForMode('ci-lint-contracts-ready')[0]))

    expect(subject).toMatchObject({
      id: 'lint',
      displayCommand: 'DSH_OXLINT_THREADS=4 pnpm run lint:contracts-ready',
      command: process.execPath,
      args: ['/private/pnpm.cjs', 'run', 'lint:contracts-ready'],
    })
  })
})

describe('Typert contract preparation', () => {
  it('prepares primary source consumers once before they run', () => {
    const subject = withEnv('DSH_OXLINT_THREADS', undefined, () =>
      withPnpmEntrypoint(() => gatesForMode('ci-primary')))

    expect(subject.find(item => item.id === 'typert-contracts')).toMatchObject({
      displayCommand: 'pnpm run build:lib:host',
      args: ['/private/pnpm.cjs', 'run', 'build:lib:host'],
    })
    for (const [id, script] of [
      ['typecheck', 'typecheck:contracts-ready'],
      ['lint', 'lint:contracts-ready'],
      ['doc-typecheck', 'doc-typecheck:contracts-ready'],
    ] as const) {
      expect(subject.find(item => item.id === id)).toMatchObject({
        displayCommand: `pnpm run ${script}`,
        args: ['/private/pnpm.cjs', 'run', script],
        needs: ['typert-contracts'],
      })
    }
    // Ordering, not generation: an independent lint/typecheck failure must
    // not starve the build diagnostic; the writer still serializes behind
    // every declaration reader.
    expect(subject.find(item => item.id === 'build')?.after).toEqual([
      'typecheck',
      'lint',
      'doc-typecheck',
    ])
  })

  it('reuses contracts from the validated consumer build', () => {
    const subject = withPnpmEntrypoint(() => gatesForMode('ci-consumers'))

    expect(subject.find(item => item.id === 'lint-and-duplication')).toMatchObject({
      displayCommand: 'pnpm run check:ci:lint:contracts-ready',
      args: ['/private/pnpm.cjs', 'run', 'check:ci:lint:contracts-ready'],
    })
    expect(subject.find(item => item.id === 'doc-typecheck')).toMatchObject({
      displayCommand: 'pnpm run doc-typecheck:contracts-ready',
      args: ['/private/pnpm.cjs', 'run', 'doc-typecheck:contracts-ready'],
    })
  })

  it('keeps standalone doc sync responsible for preparation', () => {
    const docTypecheck = withPnpmEntrypoint(() =>
      gatesForMode('doc-sync').find(item => item.id === 'doc-typecheck'))

    expect(docTypecheck?.displayCommand).toBe('pnpm run doc-typecheck')
  })
})

describe('Node compatibility graph', () => {
  it('uses the parent build for Node 22 nested compatibility without another artifact writer', () => {
    const descriptor = Object.getOwnPropertyDescriptor(process.versions, 'node')
    if (descriptor === undefined) throw new Error('Node version property is unavailable')
    try {
      Object.defineProperty(process.versions, 'node', { ...descriptor, value: '22.19.0' })
      const parent = withPnpmEntrypoint(() => gatesForMode('ci-consumers'))
      expect(parent.find(gate => gate.id === 'node-compat')?.needs).toEqual(['build'])
      const nested = withPnpmEntrypoint(() => withEnv('DSH_NODE_COMPAT_USE_BUILD_OUTPUT', '1', () => gatesForMode('node-compat')))
      expect(nested.some(gate => gate.id === 'build' || gate.id === 'build:web' || gate.id === 'typecheck')).toBe(false)
      expect(nested.find(gate => gate.id === 'cli-lazy-search-startup-smoke')?.needs).toEqual([])
      const standalone = withPnpmEntrypoint(() => gatesForMode('node-compat'))
      expect(standalone.filter(gate => gate.id === 'build')).toHaveLength(1)
      expect(standalone.find(gate => gate.id === 'cli-lazy-search-startup-smoke')?.needs).toEqual(['build'])
    } finally { Object.defineProperty(process.versions, 'node', descriptor) }
  })
  it('runs the jsdom environment smoke on every advertised Node line', () => {
    const subject = withPnpmEntrypoint(() => gatesForMode('node-compat'))

    expect(subject.find(item => item.id === 'vitest-jsdom-smoke')).toMatchObject({
      label: 'Vitest jsdom smoke',
      args: [
        '/private/pnpm.cjs',
        'exec',
        'vitest',
        'run',
        'scripts/vitest-environment.compat.spec.ts',
      ],
    })
  })
})

describe('Node 24 lane ownership', () => {
  it('keeps the static lane source-only', () => {
    const subject = withPnpmEntrypoint(() => gatesForMode('ci-static'))

    expect(subject.map(item => item.id)).not.toContain('build')
    expect(subject.map(item => item.id)).not.toContain('doc-typecheck')
  })

  it('owns the build and orders its artifact consumers', () => {
    const subject = withPnpmEntrypoint(() => gatesForMode('ci-consumers'))

    expect(defaultConcurrency('ci-consumers', subject.length, 4)).toEqual({
      workers: subject.length,
      source: 'ci-consumers gate count',
    })
    expect(subject.map(item => item.id)).toEqual([
      'web-fixtures',
      'test-dsh-directory-guard',
      'test-dsh-model-governance',
      'test-dsh-steward-tools',
      'build',
      'node-compat',
      'publint',
      'lint-and-duplication',
      'snapshot',
      'expected-output',
      'keyless-e2e',
      'admin-build',
      'web-snapshot',
      'doc-typecheck',
      'node-next-types',
      'built-bin-smoke',
    ])
    expect(subject.find(item => item.id === 'publint')?.needs).toEqual(['build'])
    expect(subject.find(item => item.id === 'build')?.env).toEqual({
      DSH_BUILD_CLIENT_PROFILE: 'coharness',
    })
    expect(subject.find(item => item.id === 'node-compat')?.env).toEqual({
      DSH_BUILD_CLIENT_PROFILE: 'coharness',
      DSH_NODE_COMPAT_SKIP_TYPECHECK: '1',
      DSH_NODE_COMPAT_USE_BUILD_OUTPUT: '1',
    })
    expect(subject.find(item => item.id === 'lint-and-duplication')?.needs).toEqual(['build'])
    for (const id of [
      'snapshot',
      'expected-output',
      'keyless-e2e',
      'doc-typecheck',
      'node-next-types',
      'built-bin-smoke',
    ]) {
      expect(subject.find(item => item.id === id)?.needs).toEqual(id === 'web-snapshot' ? ['build', 'web-fixtures', 'admin-build'] : ['build'])
    }
    expect(subject.find(item => item.id === 'web-snapshot')?.needs).toEqual(['build', 'web-fixtures', 'admin-build'])
    expect(subject.find(item => item.id === 'snapshot')?.env).toEqual({ DSH_EXAMPLE_MODE: 'lib' })
    expect(subject.find(item => item.id === 'expected-output')?.env).toEqual({ DSH_EXAMPLE_MODE: 'lib' })
    expect(subject.find(item => item.id === 'keyless-e2e')?.env).toEqual({ DSH_EXAMPLE_MODE: 'lib' })
    expect(subject.find(item => item.id === 'built-bin-smoke')?.env).toEqual({ DSH_EXAMPLE_MODE: 'lib' })
    expect(subject.find(item => item.id === 'doc-typecheck')?.env).toEqual({
      DSH_DOC_TYPECHECK_USE_BUILD_OUTPUT: '1',
    })
    expect(subject.find(item => item.id === 'built-bin-smoke')?.args).toEqual(
      expect.arrayContaining([
        'apps/cli/tests/profiles/web/tests/web-default-isolation.expected.e2e.ts',
        'packages/subprocess/subprocess-local/tests/spawn-runner-built.e2e.ts',
        'packages/subagent/subagent-codex/tests/loader-composition.e2e.ts',
        'packages/subagent/subagent-claude-code/tests/loader-composition.e2e.ts',
        'packages/experimental/agent-team/tests/built-lib.e2e.ts',
      ]),
    )
    expect(subject.find(item => item.id === 'web-snapshot')).toMatchObject({
      displayCommand: 'DSH_SNAPSHOT=replay pnpm run test:web:built',
      env: { DSH_SNAPSHOT: 'replay' },
      after: [
        'publint',
        'lint-and-duplication',
        'snapshot',
        'expected-output',
        'keyless-e2e',
        'doc-typecheck',
        'node-next-types',
        'built-bin-smoke',
      ],
    })
  })
})

describe('plugin test gates', () => {
  it.each(['gateway-plugins', 'ci-primary', 'ci-linux-primary', 'ci-consumers', 'ci-consumers-scoped', 'check-all'] as const)(
    'runs the source plugin suites as required gates in %s', (mode) => {
      const gates = withPnpmEntrypoint(() => gatesForMode(mode))
      for (const plugin of ['dsh-directory-guard', 'dsh-model-governance', 'dsh-steward-tools']) {
        const subject = gates.find(item => item.id === `test-${plugin}`)
        expect(subject).toMatchObject({
          args: ['/private/pnpm.cjs', 'exec', 'vitest', 'run', '--config', `plugins/${plugin}/vitest.config.ts`],
        })
        expect(subject?.needs ?? []).toEqual([])
        expect(subject?.allowFailure).not.toBe(true)
      }
    },
  )

  it.each(['dsh-directory-guard', 'dsh-model-governance', 'dsh-steward-tools'])('reports a failing %s process as a required failure', async (plugin) => {
    const gates = withPnpmEntrypoint(() => gatesForMode('gateway-plugins'))
    expect(gates).toHaveLength(3)
    const results = await runGates(gates, 2, subject => runGate({
      ...subject,
      command: process.execPath,
      args: ['-e', `process.exit(${subject.id === `test-${plugin}` ? 7 : 0})`],
    }))
    expect(results.find(item => item.gate.id === `test-${plugin}`)).toMatchObject({ status: 'failed', exitCode: 7 })
    expect(results.filter(item => item.gate.allowFailure !== true && item.status === 'failed')).toHaveLength(1)
  })
})

describe('web verification lanes', () => {
  it.each(['ci-web-focused', 'ci-web-full'] as const)(
    'runs the complete build before the %s browser gate',
    (mode) => {
      const subject = withPnpmEntrypoint(() => gatesForMode(mode))
      const browser = subject.find(item => item.id.startsWith('web-snapshot'))
      const includesAdmin = mode === 'ci-web-full'
      expect(subject.map(item => item.id)).toEqual(['web-fixtures', 'build', ...includesAdmin ? ['admin-build'] : [], browser?.id])
      expect(browser?.needs).toEqual(['build', ...includesAdmin ? ['admin-build'] : []])
      if (includesAdmin) expect(subject.find(item => item.id === 'admin-build')?.needs).toEqual(['build'])
      expect(subject.find(item => item.id === 'build')?.needs).toEqual(['web-fixtures'])
      expect(subject.some(item => item.id === 'build:web')).toBe(false)
    },
  )

  it('checks each registered Gateway browser project scenario exactly once before replay', () => {
    const root = resolve(import.meta.dirname, '..')
    const policy = loadWebTestPolicy(root)
    const config = projectConfigs(resolve(root, 'gateway/tsconfig.browser.json'))
    const inputs = new Set(config.root.fileNames.map(file => resolve(file)))
    const scenarios = Object.keys(policy.scenarios).filter(file => inputs.has(resolve(root, WEB_TESTS_ROOT, file)))
    expect(scenarios.length).toBeGreaterThan(0)
    for (const scenario of scenarios) {
      vi.stubEnv('DSH_WEB_SCENARIOS', JSON.stringify(exactScenarioFiles(policy, [scenario])))
      const gates = withPnpmEntrypoint(() => gatesForMode('ci-web-focused'))
      const compilers = gates.filter(gate => gate.id === 'admin-build' || gate.id === 'gateway-browser-typecheck')
      expect(compilers, scenario).toHaveLength(1)
      expect(compilers[0]?.needs).toEqual(['build'])
      expect(gates.at(-1)?.needs).toEqual(['build', compilers[0]?.id])
    }
  })

  it.each([
    ['shell,workbench', 'gateway-browser-typecheck', ['exec', 'npm', '--prefix', 'gateway', 'run', 'typecheck:browser']],
    ['lifecycle', 'admin-build', ['run', 'build:admin']],
    ['shell,lifecycle,settings', 'admin-build', ['run', 'build:admin']],
  ] as const)('blocks focused %s replay on prerequisite failure', async (groups, prerequisite, args) => {
    vi.stubEnv('DSH_WEB_GROUPS', groups)
    const gates = withPnpmEntrypoint(() => gatesForMode('ci-web-focused'))
    expect(gates.map(gate => gate.id)).toEqual(['web-fixtures', 'build', prerequisite, 'web-snapshot-focused'])
    expect(gates[2]).toMatchObject({
      command: process.execPath, args: ['/private/pnpm.cjs', ...args], needs: ['build'],
    })
    expect(gates[2]?.allowFailure).not.toBe(true)
    const started: string[] = []
    const results = await runGates(gates, 3, async (gate) => {
      started.push(gate.id)
      return resultFor(gate, gate.id === prerequisite ? 'failed' : 'passed')
    })
    expect(started).toEqual(['web-fixtures', 'build', prerequisite])
    expect(results.at(-1)).toMatchObject({ gate: { id: 'web-snapshot-focused' }, status: 'skipped' })
  })

  it('does not build or start a browser after recorded input admission fails', async () => {
    const subject = withPnpmEntrypoint(() => gatesForMode('ci-web-full'))
    const started: string[] = []
    const results = await runGates(subject, 3, async (gate) => {
      started.push(gate.id)
      return { gate, status: 'failed', durationMs: 1, output: [], exitCode: 1, signalCode: null }
    })
    expect(started).toEqual(['web-fixtures'])
    expect(results.map(result => [result.gate.id, result.status])).toEqual([
      ['web-fixtures', 'failed'], ['build', 'skipped'], ['admin-build', 'skipped'], ['web-snapshot', 'skipped'],
    ])
  })

  it('does not read generated declarations before the complete local build', () => {
    const subject = withPnpmEntrypoint(() => gatesForMode('check-all'))
    expect(subject.find(gate => gate.id === 'lint')?.needs).toEqual(['build'])
    expect(subject.find(gate => gate.id === 'build')?.needs ?? []).not.toContain('lint')
  })
})

describe('scoped coverage lane', () => {
  beforeEach(() => {
    vi.stubEnv('DSH_INCREMENTAL_BASE', undefined)
    vi.stubEnv('DSH_SCOPED_PACKAGES', undefined)
  })

  it('runs the changed packages and the incremental gate in the scoped coverage lane', () => {
    const gates = withPnpmEntrypoint(() => withEnv('DSH_SCOPED_PACKAGES', 'session/session-format,core/session', () =>
      withEnv('DSH_INCREMENTAL_BASE', 'abcdef0123', () =>
        withEnv('DSH_COVERAGE_MAX_WORKERS', '2', () =>
          withEnv('DSH_COVERAGE_TEST_TIMEOUT_MS', '30000', () => gatesForMode('ci-coverage-scoped'))))))

    expect(gates.map(subject => subject.id)).toEqual(['coverage', 'coverage-incremental'])
    expect(gates[0]).toMatchObject({
      label: 'test:coverage (scoped)',
      args: ['/private/pnpm.cjs', 'exec', 'vitest', 'run', '--coverage', '--coverage.reporter=json',
        'packages/session/session-format/tests', 'packages/core/session/tests',
        '--maxWorkers=1'],
      env: { DSH_COVERAGE_SCOPED_MODE: '1' },
    })
    expect(gates[1]).toMatchObject({
      needs: ['coverage'],
      args: ['/private/pnpm.cjs', 'exec', 'tsx', 'scripts/incremental-coverage.ts', 'abcdef0123'],
    })
  })

  it('rejects the scoped coverage lane without a base ref or changed packages', () => {
    expect(() => withPnpmEntrypoint(() => gatesForMode('ci-coverage-scoped')))
      .toThrow('DSH_SCOPED_PACKAGES must list the changed packages')
    expect(() => withPnpmEntrypoint(() => withEnv('DSH_SCOPED_PACKAGES', 'session/session-format', () =>
      gatesForMode('ci-coverage-scoped'))))
      .toThrow('DSH_INCREMENTAL_BASE must name the pull-request base ref')
  })

  it('leaves browser verification and its fixture admission to the dedicated lane', () => {
    const full = withPnpmEntrypoint(() => gatesForMode('ci-consumers'))
    const scoped = withPnpmEntrypoint(() => gatesForMode('ci-consumers-scoped'))

    expect(full.map(subject => subject.id)).toContain('web-snapshot')
    expect(scoped.map(subject => subject.id)).not.toContain('web-snapshot')
    expect(full.filter(subject => !['web-snapshot', 'admin-build', 'web-fixtures'].includes(subject.id)).map(subject => subject.id))
      .toEqual(scoped.map(subject => subject.id))
  })

  it('keeps the consumer compatibility smoke source-only', () => {
    const gate = withPnpmEntrypoint(() => gatesForMode('ci-consumers').find(subject => subject.id === 'node-compat'))
    expect(gate).toMatchObject({
      env: {
        DSH_BUILD_CLIENT_PROFILE: 'coharness',
        DSH_NODE_COMPAT_SKIP_TYPECHECK: '1',
      },
    })
  })
})

describe('Linux primary graph', () => {
  it('adds the same compare-only web gate after built client artifacts', () => {
    const subject = withPnpmEntrypoint(() => gatesForMode('ci-linux-primary'))
    const web = subject.find(item => item.id === 'web-snapshot')

    expect(web).toMatchObject({
      displayCommand: 'DSH_SNAPSHOT=replay pnpm run test:web:built',
      env: { DSH_SNAPSHOT: 'replay' },
      needs: ['build', 'web-fixtures', 'admin-build'],
    })
  })
})

describe('gate process outcomes', () => {
  it('bounds buffered diagnostics while preserving stream ownership and the final error', async () => {
    const result = await runGate(gate('verbose diagnostic', { args: ['-e',
      "process.stdout.write('before\\n' + 'x'.repeat(256 * 1024), () => process.stderr.write('错误终点\\n')); process.exitCode = 1",
    ] }))
    expect(result.status).toBe('failed')
    const body = result.output.map(chunk => chunk.text).join('')
    expect(Buffer.byteLength(body)).toBeLessThan(70 * 1024)
    expect(body).toMatch(/bytes omitted/)
    expect(body).not.toContain('before')
    expect(result.output.at(-1)).toEqual({ stream: 'stderr', text: '错误终点\n' })
  })

  it('streams full verbose diagnostics without retaining them', async () => {
    vi.stubEnv('DSH_GATE_VERBOSE', '1')
    const initialDrainListeners = process.stdout.listenerCount('drain')
    const drained = Promise.withResolvers<boolean>()
    let bytes = 0
    let waiting = false
    let writesWhileWaiting = 0
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      const first = bytes === 0
      bytes += Buffer.byteLength(chunk)
      if (waiting) writesWhileWaiting++
      if (!first) return true
      waiting = true
      setImmediate(() => {
        drained.resolve(process.stdout.listenerCount('drain') > initialDrainListeners)
        waiting = false
        process.stdout.emit('drain')
      })
      return false
    })
    try {
      const result = await runGate(gate('full verbose', { args: ['-e', "process.stdout.write('a'.repeat(1024 * 1024))"] }))
      expect(result.status).toBe('passed')
      expect(result.output).toEqual([])
      expect(await drained.promise).toBe(true)
      expect(writesWhileWaiting).toBe(0)
      expect(bytes).toBe(1024 * 1024)
    } finally { spy.mockRestore() }
  })

  it('streams selected gate output without retaining it', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    try {
      const result = await runGate(gate('streamed', {
        args: ['-e', "process.stdout.write('live output')"],
        streamOutput: true,
      }))

      expect(result.status).toBe('passed')
      expect(result.output).toEqual([])
      expect(write).toHaveBeenCalledWith('live output')
    } finally {
      write.mockRestore()
    }
  })

  it.skipIf(process.platform === 'win32')('reports signal termination independently from exit status', async () => {
    const result = await runGate(gate('terminated', {
      args: ['-e', "process.kill(process.pid, 'SIGTERM')"],
    }))

    expect(result.status).toBe('failed')
    expect(result.exitCode).toBeNull()
    expect(result.signalCode).toBe('SIGTERM')
    expect(formatGateResultReason(result)).toBe('signal SIGTERM')
  })
})

describe('fail-fast scheduling', () => {
  it('aborts the aggregate at the first blocking failure', async () => {
    const slow = gate('slow')
    const fast = gate('fast')
    const dependent = gate('dependent', { needs: ['slow'] })
    const execute = vi.fn(async (subject: Gate, signal?: AbortSignal) => {
      if (subject.id === 'fast') {
        return new Promise<GateResult>((resolve) => {
          signal?.addEventListener('abort', () => {
            // The real runGate marks a gate the abort terminated; the drain
            // must then record it skipped rather than keep the failure.
            resolve({ ...resultFor(subject, 'failed'), aborted: true })
          }, { once: true })
        })
      }
      return resultFor(subject, subject.id === 'slow' ? 'failed' : 'passed')
    })

    const results = await runGates([slow, fast, dependent], 2, execute, () => {}, { failFast: true })

    expect(execute.mock.calls.map(([subject]) => subject.id)).toEqual(['slow', 'fast'])
    expect(results.map(result => result.status)).toEqual(['failed', 'skipped', 'skipped'])
    expect(results[1]).toMatchObject({
      status: 'skipped',
      error: 'aborted by fail-fast: slow failed',
    })
    expect(results[2]).toMatchObject({
      status: 'skipped',
      error: 'aborted by fail-fast: slow failed',
    })
  })

  it('does not abort on a non-blocking gate failure', async () => {
    const observational = gate('observational', { allowFailure: true })
    const root = gate('root')
    const execute = vi.fn(async (subject: Gate) => (
      resultFor(subject, subject.id === 'observational' ? 'failed' : 'passed')
    ))

    const results = await runGates([observational, root], 2, execute, () => {}, { failFast: true })

    expect(execute).toHaveBeenCalledTimes(2)
    expect(results.map(result => result.status)).toEqual(['failed', 'passed'])
  })

  it('runs independent gates to completion when fail-fast is disabled', async () => {
    const root = gate('root')
    const sibling = gate('sibling')
    const execute = vi.fn(async (subject: Gate) => (
      resultFor(subject, subject.id === 'root' ? 'failed' : 'passed')
    ))

    const results = await runGates([root, sibling], 2, execute, () => {}, { failFast: false })

    expect(execute).toHaveBeenCalledTimes(2)
    expect(results.map(result => result.status)).toEqual(['failed', 'passed'])
  })

  it('kills the child when the abort signal fires', async () => {
    const controller = new AbortController()
    const promise = runGate(gate('killable', { args: ['-e', 'setInterval(() => {}, 1000)'] }), controller.signal)
    controller.abort()
    const result = await promise

    expect(result.status).toBe('failed')
    expect(result.aborted).toBe(true)
    if (process.platform !== 'win32') expect(result.signalCode).toBe('SIGTERM')
  })

  it.skipIf(process.platform === 'win32')('marks a zero-exit child as aborted when the signal fired', async () => {
    const { writes, write } = captureStreamedOutput()
    try {
      const controller = new AbortController()
      const child = gate('traps-signal', {
        args: ['-e', "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000); process.stdout.write('trap-ready\\n')"],
        streamOutput: true,
      })
      const promise = runGate(child, controller.signal)
      // Wait for the child to register its SIGTERM trap before aborting, so
      // the signal is caught and the child really exits zero.
      const deadline = Date.now() + 5000
      while (!writes.join('').includes('trap-ready') && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      const armed = writes.join('').includes('trap-ready')
      controller.abort()
      const result = await promise
      expect(armed).toBe(true)

      // The child trapped the signal and exited zero; the drain must not
      // report this gate passed, so the raw outcome carries the abort mark.
      expect(result.status).toBe('passed')
      expect(result.aborted).toBe(true)
    } finally {
      write.mockRestore()
    }
  })

  it.skipIf(process.platform === 'win32')('kills the whole gate process tree when the abort signal fires', async () => {
    const { writes, write } = captureStreamedOutput()
    const controller = new AbortController()
    let promise: Promise<GateResult> | undefined
    try {
      const script = [
        "const { spawn } = require('node:child_process')",
        // Detached, so the grandchild leads its own process group: the gate
        // group signal cannot reach it, and only the descendant enumeration in
        // treeKill does — the shape of a nested run-gates' leaf gates.
        "const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true })",
        "process.stdout.write('grandchild:' + grandchild.pid + '\\n')",
        'setInterval(() => {}, 1000)',
      ].join(';')
      promise = runGate(gate('tree', { args: ['-e', script], streamOutput: true }), controller.signal)
      const deadline = Date.now() + 5000
      let pid: number | undefined
      while (pid === undefined && Date.now() < deadline) {
        const match = writes.join('').match(/grandchild:(\d+)/)
        if (match !== null) pid = Number(match[1])
        else await new Promise(resolve => setTimeout(resolve, 20))
      }
      expect(pid ?? 0).toBeGreaterThan(0)
      controller.abort()
      const result = await promise
      expect(result.status).toBe('failed')
      // The descendant enumeration signals the detached grandchild at the same
      // time as the group signal reaches the direct child; the direct child's
      // own death closes the gate pipes, so poll for the grandchild to stop
      // executing rather than asserting on a fixed instant.
      const stopDeadline = Date.now() + 5000
      while (!procStopped(pid!) && Date.now() < stopDeadline) {
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      expect(procStopped(pid!)).toBe(true)
    } finally {
      // A failed wait or assertion must not leave the forever-looping detached
      // grandchild behind on the host: abort the gate and wait for the
      // process tree to settle before restoring the spy.
      controller.abort()
      await promise
      write.mockRestore()
    }
  })

  it('forwards host interruption signals to the abort path', async () => {
    const slow = gate('slow')
    const sibling = gate('sibling')
    const execute = vi.fn(async (subject: Gate, signal?: AbortSignal) => {
      if (subject.id === 'slow') {
        return new Promise<GateResult>((resolve) => {
          signal?.addEventListener('abort', () => {
            // A child can trap the signal and exit zero; the drain must still
            // record the gate skipped so the interrupted run fails.
            resolve({ ...resultFor(subject, 'passed'), aborted: true })
          }, { once: true })
        })
      }
      return resultFor(subject)
    })

    const promise = runGates([slow, sibling], 1, execute, () => {}, { failFast: true, forwardProcessSignals: true })
    // The first loop iteration starts `slow` synchronously, so its abort
    // listener is registered before the signal is emitted.
    process.emit('SIGTERM')
    const results = await promise

    expect(execute).toHaveBeenCalledOnce()
    expect(results.map(result => result.status)).toEqual(['skipped', 'skipped'])
    expect(results[0]).toMatchObject({
      status: 'skipped',
      error: 'aborted by fail-fast: host interruption',
    })
  })

  it('pairs host signal forwarding with fail-fast at the CLI entrypoint', () => {
    expect(cliGateOptions(true)).toEqual({ failFast: true, forwardProcessSignals: true })
    expect(cliGateOptions(false)).toEqual({ failFast: false, forwardProcessSignals: false })
  })

  it('rejects host signal forwarding without fail-fast', async () => {
    const execute = vi.fn(async (subject: Gate) => resultFor(subject))

    await expect(runGates([gate('subject')], 1, execute, () => {}, { forwardProcessSignals: true }))
      .rejects.toThrow('forwardProcessSignals requires failFast')
    expect(execute).not.toHaveBeenCalled()
  })

  it('leaves an un-aborted child running to completion', async () => {
    const result = await runGate(gate('settles', { args: ['-e', ''] }), new AbortController().signal)

    expect(result.status).toBe('passed')
    expect(result.aborted).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('kills a detached descendant that outlived the child when the abort arrives later', async () => {
    const writes: string[] = []
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      writes.push(String(chunk))
      return true
    })
    const controller = new AbortController()
    let promise: Promise<GateResult> | undefined
    try {
      const script = [
        "const { spawn } = require('node:child_process')",
        // Detached with inherited stdio: the grandchild leads its own process
        // group (the gate group signal misses it) and holds the gate's
        // stdout write end (so `close` stays pending past the child exit).
        "const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'inherit' })",
        "process.stdout.write('grandchild:' + grandchild.pid + '\\n')",
        // Outlive the first descendant-sampler tick with margin so the cache
        // holds the grandchild even on a loaded runner, then exit normally
        // before the abort arrives.
        "setTimeout(() => { process.stdout.write('child-exit\\n'); process.exit(0) }, 8000)",
      ].join(';')
      promise = runGate(gate('late-abort', { args: ['-e', script], streamOutput: true }), controller.signal)
      const pid = await waitForGrandchildPid(writes, 'child-exit', Date.now() + 10000)
      // terminate must not re-enumerate over the sampler cache now that the
      // child is gone; the detached grandchild is killed from the cached list.
      await abortAndExpectTreeStopped(promise, controller, pid)
    } finally {
      // A failed wait or assertion must not leave the forever-looping detached
      // grandchild behind on the host: abort the gate and wait for the
      // process tree to settle before restoring the spy.
      controller.abort()
      await promise
      write.mockRestore()
    }
  }, 20000)

  it.skipIf(process.platform === 'win32')('keeps a reparented detached descendant tracked across a sampler tick', async () => {
    const { writes, write } = captureStreamedOutput()
    const controller = new AbortController()
    let promise: Promise<GateResult> | undefined
    try {
      const script = [
        "const { spawn } = require('node:child_process')",
        // Wrapper spawns a detached grandchild with inherited stdio (its own
        // process group, holding the gate's stdout write end), prints the pid,
        // then exits after 7 seconds — after the first sampler tick, before
        // the second. From then on the grandchild is reparented and
        // unreachable by parent id.
        "const wrapper = spawn(process.execPath, ['-e', \"const { spawn } = require('node:child_process'); const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'inherit' }); process.stdout.write('grandchild:' + grandchild.pid + '\\\\n'); setTimeout(() => process.exit(0), 7000)\"], { stdio: 'inherit' })",
        "wrapper.on('exit', () => process.stdout.write('wrapper-exited\\n'))",
        // Keep the root child alive past the abort with a heartbeat so the
        // test can abort while it is still running.
        "setInterval(() => process.stdout.write('hb\\n'), 1000)",
      ].join(';')
      promise = runGate(gate('sampler-merge', { args: ['-e', script], streamOutput: true }), controller.signal)
      const pid = await waitForGrandchildPid(writes, 'wrapper-exited', Date.now() + 15000)
      // Wait past the second sampler tick (t=10) with margin: a replacing tick
      // would drop the reparented grandchild from the cache, after which the
      // abort cannot reach it. The root child keeps running throughout.
      const tickDeadline = Date.now() + 10000
      const wrapperExitedAt = Date.now()
      while (Date.now() - wrapperExitedAt < 5000 && Date.now() < tickDeadline) {
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      expect(Date.now() - wrapperExitedAt).toBeGreaterThanOrEqual(5000)
      await abortAndExpectTreeStopped(promise, controller, pid)
    } finally {
      // A failed wait or assertion must not leave the forever-looping detached
      // grandchild behind on the host: abort the gate and wait for the
      // process tree to settle before restoring the spy.
      controller.abort()
      await promise
      write.mockRestore()
    }
  }, 30000)
})

describe('process-table parsing', () => {
  it('excludes the root when a parent link returns to it', () => {
    expect(collectDescendants(100, [[200, 100], [100, 200], [300, 200]]))
      .toEqual([200, 300])
  })

  it('visits duplicate and cyclic descendant links only once', () => {
    expect(collectDescendants(100, [
      [200, 100], [200, 100], [300, 100], [200, 200], [400, 200], [200, 400], [500, 300], [900, 800],
    ])).toEqual([200, 300, 400, 500])
  })

  it('returns no descendants for an isolated or self-parented root', () => {
    expect(collectDescendants(100, [])).toEqual([])
    expect(collectDescendants(100, [[100, 100]])).toEqual([])
  })

  it('walks a wide child set without spreading it into call arguments', () => {
    const children = Array.from({ length: 150_000 }, (_, i): [number, number] => [i + 3, 2])
    const descendants = collectDescendants(1, [[2, 1], ...children])
    expect(descendants).toHaveLength(children.length + 1)
    expect(descendants[0]).toBe(2)
    expect(descendants.at(-1)).toBe(150_002)
  })

  it('parses `pid ppid` rows from a POSIX ps dump', () => {
    expect(parsePidPpidLines('  123   1\n456 123\n  789 456\n')).toEqual([[123, 1], [456, 123], [789, 456]])
  })

  it('parses Windows PowerShell Get-CimInstance output of the same shape', () => {
    expect(parsePidPpidLines(' 123 1\r\n456 123\r\n')).toEqual([[123, 1], [456, 123]])
  })

  it('drops blank and malformed lines', () => {
    expect(parsePidPpidLines('  123   1\n\ncommand not found\n999 abc\n')).toEqual([[123, 1]])
  })
})

describe('Windows tree termination', () => {
  it('targets the root first and each captured descendant after it', () => {
    expect(taskkillArgs(100, [201, 302, 403])).toEqual([
      ['/PID', '100', '/T', '/F'],
      ['/PID', '201', '/T', '/F'],
      ['/PID', '302', '/T', '/F'],
      ['/PID', '403', '/T', '/F'],
    ])
  })

  it('terminates the root alone when no descendant was captured', () => {
    expect(taskkillArgs(100, [])).toEqual([['/PID', '100', '/T', '/F']])
  })
})

it('builds Admin artifacts only for focused groups that execute its browser scenario', () => {
  for (const [groups, included] of [['settings', true], ['settings,conversation', true], ['conversation', false]] as const) {
    const gates = withPnpmEntrypoint(() => withEnv('DSH_WEB_GROUPS', groups, () => gatesForMode('ci-web-focused')))
    expect(gates.some(gate => gate.id === 'admin-build')).toBe(included)
    expect(gates.find(gate => gate.id === 'web-snapshot-focused')?.needs).toEqual(['build', ...included ? ['admin-build'] : []])
  }
})

it('builds Admin artifacts for focused admin-* scenarios even when web_groups is empty', () => {
  const smoke = ['built-boot.snapshot.ts', 'cold-blank-session.e2e.ts', 'scaffold-hermetic.e2e.ts', 'shipped-composition.e2e.ts', 'vite-entry.e2e.ts']
  for (const [scenario, included] of [
    ['admin-responsive-pages.e2e.ts', true],
    ['plugin-administration.e2e.ts', true],
    ['toolbar-buttons.e2e.ts', false],
  ] as const) {
    const gates = withPnpmEntrypoint(() => withEnv('DSH_WEB_SCENARIOS', JSON.stringify([...smoke, scenario]), () => gatesForMode('ci-web-focused')))
    expect(gates.some(gate => gate.id === 'admin-build'), scenario).toBe(included)
    expect(gates.find(gate => gate.id === 'web-snapshot-focused')?.needs, scenario).toEqual(['build', ...included ? ['admin-build'] : []])
  }
})
