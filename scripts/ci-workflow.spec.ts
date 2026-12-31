import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import * as yaml from 'js-yaml'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveCiPrScopePlans } from './ci-pr-scope.ts'
import { gatesForMode } from './run-gates.ts'
import { masterReleaseJobs } from './verify-coharness-ci.ts'

const root = resolve(import.meta.dirname, '..')
const runnerPrivatePnpmDestination = '${{ runner.temp }}/setup-pnpm'

describe('CI workflow', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('checks the latest master push before packaging a CoHarness tag', () => {
    const job = workflowJob(loadWorkflow('.github/workflows/coharness-release.yml'), 'verify-tag')
    if (!Array.isArray(job.steps)) throw new TypeError('Missing release verification steps')
    const step = job.steps.filter(isRecord).find(entry => entry.id === 'tag')
    expect(step?.run).toContain('--workflow ci.yml --branch master')
    expect(step?.run).toContain('--commit "$head" --event push --limit 1')
    expect(step?.run).not.toContain('--status success')
    expect(step?.run).toContain('node scripts/verify-coharness-ci.ts "$head"')
    expect(step?.run).toContain('verifyReleaseMigrations(readReleaseInputs(process.cwd()))')
    const pack = workflowJob(loadWorkflow('.github/workflows/coharness-release.yml'), 'pack')
    const draft = workflowJob(loadWorkflow('.github/workflows/coharness-release.yml'), 'draft')
    if (!Array.isArray(pack.steps) || !Array.isArray(draft.steps)) throw new TypeError('Missing release stages')
    const trial = pack.steps.filter(isRecord).map(entry => entry.run).join('\n')
    expect(trial).toContain('coharness-release.ts stage-ci $manifest')
    const download = draft.steps.filter(isRecord).find(entry => String(entry.uses).startsWith('actions/download-artifact@'))
    expect(download?.with).toMatchObject({ 'merge-multiple': false })
    const assemble = draft.steps.filter(isRecord).map(entry => entry.run).join('\n')
    expect(assemble).toContain('"$RELEASE_TAG" "$RELEASE_COMMIT" "$GITHUB_REPOSITORY" "$GITHUB_RUN_ID"')
    expect(assemble).not.toContain('/*.tar.gz')
    expect(assemble).toContain('[.assets[].name] | sort')
  })

  it('requires the root-locked plugin suites through both runtime consumer branches', () => {
    vi.stubEnv('npm_execpath', '/private/pnpm.cjs')
    const workflow = loadWorkflow('.github/workflows/ci.yml')
    if (!isRecord(workflow.jobs)) throw new TypeError('CI workflow must define jobs')
    const consumer = workflow.jobs['node-24-consumers']
    const aggregate = workflow.jobs['all-checks-passed']
    if (!isRecord(consumer) || !Array.isArray(consumer.steps) || !isRecord(aggregate)) {
      throw new TypeError('CI must define runtime consumers and the required aggregate')
    }
    expect(aggregate.needs).toContain('node-24-consumers')
    expect(consumer['continue-on-error']).not.toBe(true)
    const steps = consumer.steps.filter(isRecord)
    expect(steps.some(step => typeof step.run === 'string' && step.run.includes('pnpm install --frozen-lockfile'))).toBe(true)
    const runtime = steps.find(step => step.name === 'Run keyless compatibility, snapshot, and artifact gates')
    expect(runtime?.['continue-on-error']).not.toBe(true)
    expect(runtime?.run).toBe('pnpm run check:ci:consumers:scoped')
    const sweep = workflow.jobs['web-snapshot-sweep']
    const sweepShards = workflow.jobs['web-snapshot-sweep-shards']
    if (!isRecord(sweep) || !Array.isArray(sweep.steps) || !isRecord(sweepShards) || !Array.isArray(sweepShards.steps)) {
      throw new TypeError('CI must define the consumer sweep and its parallel web shards')
    }
    expect(sweep.steps.filter(isRecord).some(step => step.run === 'pnpm run check:ci:consumers')).toBe(true)
    expect(isRecord(sweep.env) ? sweep.env.DSH_WEB_SHARD : undefined).toBe('1/3')
    const shardMatrix = isRecord(sweepShards.strategy) && isRecord(sweepShards.strategy.matrix)
      ? sweepShards.strategy.matrix.shard : undefined
    expect(shardMatrix).toEqual(['2/3', '3/3'])
    expect(isRecord(sweepShards.env) ? sweepShards.env.DSH_WEB_SHARD : undefined).toBe('${{ matrix.shard }}')
    expect(sweepShards.steps.filter(isRecord).some(step => step.run === 'DSH_SNAPSHOT=replay pnpm run test:web:full')).toBe(true)
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
    for (const [script, mode] of [
      ['check:ci:consumers', 'ci-consumers'],
      ['check:ci:consumers:scoped', 'ci-consumers-scoped'],
    ] as const) {
      expect(manifest.scripts[script]).toBe(`tsx scripts/run-gates.ts ${mode}`)
      const plugins = gatesForMode(mode).filter(gate => gate.id.startsWith('test-dsh-'))
      expect(plugins.map(gate => gate.displayCommand)).toEqual([
        'pnpm exec vitest run --config plugins/dsh-directory-guard/vitest.config.ts',
        'pnpm exec vitest run --config plugins/dsh-model-governance/vitest.config.ts',
        'pnpm exec vitest run --config plugins/dsh-steward-tools/vitest.config.ts',
      ])
      expect(plugins.every(gate => gate.allowFailure !== true)).toBe(true)
    }
    expect(steps.some(step => typeof step.run === 'string' && /(?:npm ci|pnpm install).*plugins\//.test(step.run))).toBe(false)
  })

  it('isolates every pnpm action setup destination per runner', () => {
    const workflow: unknown = yaml.load(readFileSync(resolve(root, '.github/workflows/ci.yml'), 'utf8'))
    if (!isRecord(workflow) || !isRecord(workflow.jobs)) throw new TypeError('CI workflow must define jobs')

    const setups = Object.entries(workflow.jobs).flatMap(([jobName, job]) => {
      if (!isRecord(job) || !Array.isArray(job.steps)) return []
      return job.steps.flatMap((step) => {
        if (!isRecord(step) || typeof step.uses !== 'string' || !step.uses.startsWith('pnpm/action-setup@')) return []
        return [{ jobName, step }]
      })
    })

    expect(setups.length).toBeGreaterThan(0)
    for (const { jobName, step } of setups) {
      expect(step, `${jobName} must not share pnpm/action-setup's default destination`).toMatchObject({
        with: { dest: runnerPrivatePnpmDestination },
      })
    }
  })

  it('runs selected keyless Gateway execution with isolated PostgreSQL and one evidence upload', () => {
    const workflow = loadWorkflow('.github/workflows/ci.yml')
    const consumer = workflowJob(workflow, 'node-24-consumers')
    expect(consumer.services).toMatchObject({
      'execution-postgres': {
        image: "${{ needs.pr-scope.outputs.gateway_mode == 'full' && 'postgres:16' || '' }}",
        env: { POSTGRES_USER: 'hgw', POSTGRES_PASSWORD: 'hgw', POSTGRES_DB: 'hgw_execution_test' },
        ports: ['5432/tcp'],
      },
    })
    const steps = (consumer.steps as unknown[]).filter(isRecord)
    const install = steps.findIndex(step => step.run === 'npm ci --prefix gateway')
    const execution = steps.findIndex(step => step.id === 'gateway-execution')
    const record = steps.findIndex(step => step.name === 'Record Gateway execution evidence')
    const upload = steps.findIndex(step => step.uses === './.github/actions/gate-evidence')
    expect(execution).toBeGreaterThan(install)
    expect(record).toBeGreaterThan(execution)
    expect(upload).toBeGreaterThan(record)
    expect(steps[execution]).toMatchObject({
      if: "needs.pr-scope.outputs.gateway_mode == 'full'",
      run: 'pnpm run test:gateway:execution',
      env: { HGW_TEST_DATABASE_URL: "postgres://hgw:hgw@127.0.0.1:${{ job.services.execution-postgres.ports['5432'] }}/hgw_execution_test" },
    })
    expect(steps[execution]?.['continue-on-error']).toBeUndefined()
    const consumers = steps.findIndex(step => step.run === 'pnpm run check:ci:consumers:scoped')
    const web = steps.findIndex(step => step.name === 'Test compiled Gateway and Web lifecycle')
    expect(web).toBeGreaterThan(consumers)
    expect(steps[web]).toMatchObject({
      if: "needs.pr-scope.outputs.gateway_mode == 'full'",
      run: 'npm --prefix gateway run test:built-web-assembly\nnode gateway/tests/run-built-node-agent.mjs\n',
      env: { HGW_TEST_DATABASE_URL: "postgres://hgw:hgw@127.0.0.1:${{ job.services.execution-postgres.ports['5432'] }}/hgw_execution_test" },
    })
    expect(steps[web]?.['continue-on-error']).toBeUndefined()
    const control = steps.findIndex(step => step.name === 'Test compiled Gateway control ownership')
    expect(control).toBeGreaterThan(web)
    expect(steps[control]).toMatchObject({
      if: "needs.pr-scope.outputs.gateway_mode == 'full'",
      run: 'node gateway/tests/run-built-local-supervision.mjs\n'
        + 'node gateway/tests/run-built-systemd-control.mjs\n'
        + 'node gateway/tests/fixtures/node-configuration-health.mjs lib\n'
        + 'node gateway/tests/fixtures/local-boot-identity.mjs lib\n'
        + 'node gateway/tests/fixtures/runtime-readiness-lifecycle.mjs lib\n',
    })
    expect(steps[control]?.['continue-on-error']).toBeUndefined()
    expect(steps[record]).toMatchObject({
      if: "always() && needs.pr-scope.outputs.gateway_mode == 'full'",
      run: 'node scripts/gate-evidence.ts',
      env: {
        EVIDENCE_CHECK: 'gateway-execution',
        EVIDENCE_COMMAND: 'pnpm run test:gateway:execution',
        EVIDENCE_STATUS: "${{ steps.gateway-execution.outcome == 'skipped' && 'cancelled' || steps.gateway-execution.outcome }}",
      },
    })
    expect(steps.filter(step => step.uses === './.github/actions/gate-evidence')).toHaveLength(1)
    expect(steps.filter(step => step.run === 'npm ci --prefix gateway')).toHaveLength(1)
    expect(isRecord(consumer.env) && consumer.env.HGW_TEST_DATABASE_URL).toBeUndefined()
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
    expect(manifest.scripts['test:gateway:execution']).toBe(
      'node -e "if (!process.env.HGW_TEST_DATABASE_URL) throw new Error(\'HGW_TEST_DATABASE_URL must select a disposable test database\')"'
      + ' && npm --prefix gateway run test:built-resource-admission'
      + ' && vitest run --config vitest.e2e.config.ts packages/context/gateway-execution/tests/pg-composition.e2e.ts --retry=0',
    )
  })

  it('keeps portable pools and requires native Windows for selected platform changes', () => {
    const workflow = loadWorkflow('.github/workflows/ci.yml')
    const masterWorkflow = loadWorkflow('.github/workflows/ci-master.yml')
    if (!isRecord(workflow.jobs)
      || !isRecord(workflow.jobs.windows)
      || !isRecord(workflow.jobs['windows-native-coverage'])
      || !isRecord(workflow.jobs['windows-native'])
      || !isRecord(workflow.jobs['node-24'])
      || !isRecord(workflow.jobs['node-24-coverage'])
      || !isRecord(workflow.jobs['node-24-bench'])
      || !isRecord(workflow.jobs['node-24-consumers'])
      || !isRecord(workflow.jobs['pr-scope'])
      || !isRecord(workflow.jobs['all-checks-passed'])
      || !isRecord(masterWorkflow.jobs)
      || !isRecord(masterWorkflow.jobs['wine-apt-cache'])
      || !isRecord(masterWorkflow.jobs['serial-windows'])) {
      throw new TypeError('CI workflow must define pr-scope, windows, windows-native-coverage, windows-native, node-24, node-24-coverage, node-24-bench, node-24-consumers, and all-checks-passed jobs; ci-master must define wine-apt-cache and serial-windows')
    }

    const windows = workflow.jobs.windows
    const windowsNativeCoverage = workflow.jobs['windows-native-coverage']
    const windowsNative = workflow.jobs['windows-native']
    const wineAptCache = masterWorkflow.jobs['wine-apt-cache']
    const serialWindows = masterWorkflow.jobs['serial-windows']
    const node24 = workflow.jobs['node-24']
    const node24Coverage = workflow.jobs['node-24-coverage']
    const node24Bench = workflow.jobs['node-24-bench']
    const node24Consumers = workflow.jobs['node-24-consumers']
    const prScope = workflow.jobs['pr-scope']
    const aggregate = workflow.jobs['all-checks-passed']
    if (!Array.isArray(windows.steps)
      || !Array.isArray(aggregate.needs)
      || !isRecord(windowsNative.env)
      || !isRecord(node24Coverage.env)
      || !isRecord(node24Consumers.env)
      || !Array.isArray(node24Consumers.steps)) {
      throw new TypeError('CI worker jobs must define environment maps and steps, and the aggregate must define needs')
    }
    const commandSteps = windows.steps.filter((step): step is Record<string, unknown> & { run: string } => (
      isRecord(step) && typeof step.run === 'string'
    ))

    // Required PR job: Wine on ubuntu-latest, runs wine-windows-gates.sh.
    expect(windows['runs-on']).toBe('ubuntu-latest')
    expect(windows.name).toBe('windows node 24 / wine blocking')
    expect(windows.if).toContain("github.event_name == 'pull_request'")
    expect(windows.if).toContain('needs.pr-scope.outputs.windows_mode')
    expect(commandSteps.some(step => step.run.includes('wine-windows-gates.sh'))).toBe(true)

    // windows-native: portable standard Windows by default, optional enterprise
    // capacity, and the Windows-specific self-hosted failover switch.
    expect(typeof windowsNative['runs-on']).toBe('string')
    expect(windowsNative['runs-on']).toContain('DSH_CI_FAILOVER_WINDOWS')
    expect(windowsNative['runs-on']).not.toContain('DSH_CI_FAILOVER_LINUX')
    expect(windowsNative['runs-on']).toContain('DSH_CI_ENTERPRISE_RUNNERS_ENABLED')
    expect(windowsNative['runs-on']).toContain('github.event.pull_request.head.repo.full_name == github.repository')
    expect(windowsNative['runs-on']).toContain('self-hosted')
    expect(windowsNative['runs-on']).toContain('dsh-win-ci')
    expect(windowsNative['runs-on']).toContain('dsh-windows-2025-16core')
    expect(windowsNative['runs-on']).toContain('windows-2025')
    for (const id of ['gateway', 'gateway-admin-ui', 'node-compat', 'python-sdk', 'python-runtime', 'windows-native-coverage', 'windows-native']) {
      const job = workflow.jobs[id]
      if (!isRecord(job)) throw new TypeError(`Missing job ${id}`)
      expect(job.if).toMatch(/^!cancelled\(\) &&/)
    }
    expect(windowsNativeCoverage['runs-on']).toBe(windowsNative['runs-on'])
    expect(windowsNativeCoverage.needs).toEqual(['pr-scope', 'node-24'])
    expect(isRecord(windowsNativeCoverage.strategy) && isRecord(windowsNativeCoverage.strategy.matrix)
      ? windowsNativeCoverage.strategy.matrix.shard : undefined).toEqual(['1/2', '2/2'])
    expect(windowsNativeCoverage.env).toMatchObject({
      DSH_EVIDENCE_JOB_NAME: 'windows node 24 / coverage (${{ matrix.shard }})',
      DSH_EVIDENCE_ARTIFACT_NAME: 'gate-evidence-windows-native-coverage-${{ strategy.job-index }}-${{ github.run_attempt }}',
      DSH_COVERAGE_SHARD: '${{ matrix.shard }}',
      DSH_COVERAGE_ARTIFACTS_DIR: '.artifacts/coverage-shards',
      DSH_COVERAGE_EXEMPT_HEAVY: '1',
      DSH_COVERAGE_TEST_TIMEOUT_MS: '180000',
    })
    expect(windowsNative.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'Download Windows coverage shards',
        uses: 'actions/download-artifact@v8',
        with: {
          // Match every attempt into per-artifact subdirectories so `--failed`
          // reruns keep shards that already succeeded on an earlier attempt.
          pattern: 'windows-coverage-shard-*',
          path: '.artifacts/coverage-shards',
          'merge-multiple': false,
        },
      }),
      expect.objectContaining({
        run: 'pnpm run check:ci:windows-complete',
        env: {
          DSH_WINDOWS_REQUIRED_ONLY: "${{ github.event_name == 'pull_request' && '1' || '0' }}",
          DSH_COVERAGE_MERGE_ONLY: '1',
          DSH_COVERAGE_ARTIFACTS_DIR: '.artifacts/coverage-shards',
        },
      }),
    ]))
    expect(windowsNative.name).toBe('windows node 24 / native complete')
    // Native platform changes require the real kernel; unrelated changes keep the sweep.
    expect(windowsNative.if).toContain("github.event_name == 'schedule'")
    expect(windowsNative.if).toContain("github.ref == 'refs/heads/master'")
    expect(windowsNative.if).toContain("needs.pr-scope.outputs.proof_native_windows == 'true'")
    expect(windowsNative.if).toContain("needs.windows-native-coverage.result == 'success'")
    expect(windowsNative.needs).toEqual(['pr-scope', 'node-24', 'windows-native-coverage'])
    expect(windowsNative.if).toContain("needs.node-24.result != 'failure'")
    expect(windowsNative.if).toContain("needs.node-24.result != 'cancelled'")
    expect(windowsNative.env).toMatchObject({
      DSH_COVERAGE_TEST_TIMEOUT_MS: '180000',
    })
    expectExternalCapacityExpression(windowsNative.env.DSH_COVERAGE_PARTITIONS, '8', '4')
    expectExternalCapacityExpression(windowsNative.env.DSH_COVERAGE_MAX_WORKERS, '6', '4')
    expect(String(windowsNative.env.DSH_COVERAGE_TIMING_PROFILE))
      .toContain('selfhosted-dsh-win-ci')
    expect(String(windowsNative.env.DSH_COVERAGE_TIMING_PROFILE))
      .toContain('dsh-windows-2025-16core')
    expect(String(windowsNative.env.DSH_COVERAGE_TIMING_PROFILE))
      .toContain('github-windows-2025')
    expectExternalCapacityExpression(windowsNative.env.DSH_GATE_CONCURRENCY, '4', '1')
    expectExternalCapacityExpression(windowsNative.env.DSH_PUBLINT_CONCURRENCY, '8', '1')
    const nativeCommandSteps = (windowsNative.steps as unknown[]).filter((step): step is Record<string, unknown> & { run: string } => (
      isRecord(step) && typeof step.run === 'string'
    ))
    expect(nativeCommandSteps.map(step => step.run)).toContain('pnpm run check:ci:windows-complete')
    // Coverage scheduling weights persist across runs through the same
    // .coverage-times.json cache the Linux coverage lane uses.
    const nativeUsesSteps = (windowsNative.steps as unknown[]).filter(
      (step): step is Record<string, unknown> & { uses: string } => isRecord(step) && typeof step.uses === 'string')
    const timingStep = (action: string) => nativeUsesSteps.some(step => step.uses.startsWith(`actions/cache/${action}`)
      && JSON.stringify(step['with']).includes('.coverage-times.json'))
    expect(timingStep('restore')).toBe(true)
    expect(timingStep('save')).toBe(true)
    // The upstream sovereignty gate diffs mirrored release tags, which a
    // depth-1 clone does not carry; the same applies to serial-windows below.
    const windowsNativeCheckout = (windowsNative.steps as unknown[]).filter(isRecord)
      .find(step => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@'))
    expect(windowsNativeCheckout).toMatchObject({ with: { 'fetch-depth': 0 } })

    // wine-apt-cache: master-only, seeds the Wine apt cache.
    expect(wineAptCache.if).toBe("github.event_name == 'push' && github.ref == 'refs/heads/master'")
    expect(wineAptCache['runs-on']).toBe('ubuntu-latest')

    // serial-windows: explicitly enabled master-only standby, self-hosted, non-blocking.
    expect(serialWindows.if).toContain("github.event_name == 'push'")
    expect(serialWindows.if).toContain("github.ref == 'refs/heads/master'")
    expect(serialWindows.if).toContain("vars.DSH_CI_SELF_HOSTED_STANDBY_ENABLED == 'true'")
    expect(serialWindows['runs-on']).toEqual(['self-hosted', 'dsh-win-ci', 'windows'])
    expect(serialWindows.name).toBe('serial / windows (self-hosted standby)')
    if (!Array.isArray(serialWindows.steps)) throw new TypeError('serial-windows must define steps')
    const serialWindowsCheckout = serialWindows.steps.filter(isRecord)
      .find(step => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@'))
    expect(serialWindowsCheckout).toMatchObject({ with: { 'fetch-depth': 0 } })

    // Both Windows owners participate when selected; standby drills do not.
    expect(aggregate.needs).toContain('pr-scope')
    expect(aggregate.needs).toContain('windows')
    expect(aggregate.needs).toContain('windows-native-coverage')
    expect(aggregate.needs).toContain('windows-native')
    expect(aggregate.needs).not.toContain('serial-windows')

    // Linux uses standard hosted capacity by default, with explicit enterprise
    // opt-in and the separate Linux self-hosted failover switch.
    for (const [jobName, job] of [['node-24', node24], ['node-24-coverage', node24Coverage], ['node-24-consumers', node24Consumers]] as const) {
      expect(typeof job['runs-on']).toBe('string')
      expect(job['runs-on'], `${jobName} runs-on must use the Linux failover switch`).toContain('DSH_CI_FAILOVER_LINUX')
      expect(job['runs-on'], `${jobName} runs-on must not use the Windows failover switch`).not.toContain('DSH_CI_FAILOVER_WINDOWS')
      expect(job['runs-on']).toContain('DSH_CI_ENTERPRISE_RUNNERS_ENABLED')
      expect(job['runs-on']).toContain('github.event.pull_request.head.repo.full_name == github.repository')
      expect(job['runs-on']).toContain('vm-backup')
      expect(job['runs-on']).toContain('dsh-ubuntu-24-04-16core')
      expect(job['runs-on']).toContain('ubuntu-latest')
    }
    expect(node24Coverage.env.DSH_COVERAGE_TEST_TIMEOUT_MS).toBe('30000')
    expectExternalCapacityExpression(node24Coverage.env.DSH_COVERAGE_PARTITIONS, '4', '2')
    expectExternalCapacityExpression(node24Coverage.env.DSH_GATE_CONCURRENCY, '3', '1')
    expectExternalCapacityExpression(node24Consumers.env.DSH_GATE_CONCURRENCY, '8', '1')
    expectExternalCapacityExpression(node24Consumers.env.DSH_OXLINT_THREADS, '8', '1')
    expectExternalCapacityExpression(node24Consumers.env.DSH_PUBLINT_CONCURRENCY, '8', '1')
    expectExternalCapacityExpression(node24Consumers.env.DSH_SNAPSHOT_MAX_CONCURRENCY, '32', '1')
    expect(String(node24Consumers.env.DSH_SNAPSHOT_MAX_CONCURRENCY)).toContain("&& '12'")
    const consumerSteps = node24Consumers.steps.filter(isRecord)
    const gatewayInstallIndex = consumerSteps.findIndex(step => step.name === 'Install Gateway dependencies')
    const consumerGateIndex = consumerSteps.findIndex(step => step.name === 'Run keyless compatibility, snapshot, and artifact gates')
    expect(gatewayInstallIndex).toBeGreaterThanOrEqual(0)
    expect(consumerSteps[gatewayInstallIndex]).toMatchObject({
      run: 'npm ci --prefix gateway',
    })
    expect(consumerGateIndex).toBeGreaterThan(gatewayInstallIndex)
    expect(consumerSteps[consumerGateIndex]).toMatchObject({ run: 'pnpm run check:ci:consumers:scoped' })
    // The browser tier moved to the web-verification job; no Playwright work
    // (cache, install) stays in the consumer aggregate.
    expect(consumerSteps.some(step => typeof step.name === 'string' && step.name.includes('Playwright'))).toBe(false)

    // The benchmark lane is a required verdict input and runs alone so its
    // wall-clock budgets never share a runner with a concurrent aggregate.
    expect(aggregate.needs).toContain('node-24-bench')
    expect(node24Bench.name).toBe('node 24 / benchmarks')
    // Only the uploaded-evidence identity lives in job env: no failover or
    // capacity variables may steer the measurement lane.
    expect(node24Bench.env).toEqual({
      DSH_EVIDENCE_JOB_NAME: 'node 24 / benchmarks',
      DSH_EVIDENCE_ARTIFACT_NAME: 'gate-evidence-node-24-bench-${{ github.run_attempt }}',
    })
    const benchInstallStep = (node24Bench.steps as unknown[]).find(
      (step): step is Record<string, unknown> =>
        isRecord(step) && step.name === 'Install benchmark browser and hosted dependencies',
    )
    expect(benchInstallStep).toMatchObject({ 'timeout-minutes': 20 })
    expect(String(benchInstallStep?.run))
      .toContain('pnpm --filter @deepseek-ai/dsh-benchmarks exec playwright install --with-deps chromium')
    expect(JSON.stringify(node24Bench.steps)).not.toContain('DSH_CI_FAILOVER_LINUX')
    expect(node24Bench.steps).toContainEqual({
      name: 'Run performance benchmarks',
      env: { DSH_GATE_VERBOSE: '1' },
      run: 'pnpm run check:ci:bench',
    })

    // The dedicated web verification lane: one stable required check whose
    // steps branch on the selector's snapshot mode.
    const webVerification = workflow.jobs['web-verification']
    if (!isRecord(webVerification) || !Array.isArray(webVerification.steps) || !isRecord(webVerification.env)) {
      throw new TypeError('CI workflow must define the web-verification job with steps and environment')
    }
    expect(webVerification.if).toBe("github.event_name == 'pull_request'")
    expect(webVerification.needs).toContain('pr-scope')
    expect(String(webVerification['runs-on'])).toContain('DSH_CI_FAILOVER_LINUX')
    expectExternalCapacityExpression(webVerification.env.DSH_WEB_SNAPSHOT_WORKERS, '6', '2')
    // The Admin acceptance sweep runs its page x viewport x engine matrix
    // serially inside one file, so hosted runners narrow it to a
    // representative slice; capable runners keep the full sweep.
    expectExternalCapacityExpression(webVerification.env.DSH_ADMIN_ENGINES, 'chromium,webkit,firefox', 'chromium')
    expectExternalCapacityExpression(
      webVerification.env.DSH_ADMIN_VIEWPORTS,
      '320,360,375,390,412,430,540,667,844,872,767,768,769,839,840,841,1024,1280',
      '320,390,768,1280',
    )
    // One stable check name lets branch protection require the lane; the
    // selected tier and groups surface in the job summary instead.
    expect(webVerification.name).toBe('web verification')
    const webSteps = webVerification.steps.filter(isRecord)
    expect(webSteps.some(step => step.name === 'Record skipped web verification')).toBe(true)
    expect(webSteps.find(step => step.name === 'Record web verification tier')).toMatchObject({
      if: "needs.pr-scope.outputs.snapshot_mode == 'focused' || needs.pr-scope.outputs.snapshot_mode == 'full'",
    })
    expect(String(webSteps.find(step => step.name === 'Record web verification tier')?.run)).toContain('web_groups')
    expect(webSteps.find(step => step.name === 'Run focused web verification')).toMatchObject({
      run: 'pnpm run check:ci:web:focused',
      env: {
        DSH_WEB_GROUPS: '${{ needs.pr-scope.outputs.web_groups }}',
        DSH_WEB_SCENARIOS: "${{ needs.pr-scope.outputs.web_scenarios != '[]' && needs.pr-scope.outputs.web_scenarios || '' }}",
        DSH_WEB_SNAPSHOT_WORKERS: '2',
      },
    })
    expect(webSteps.find(step => step.name === 'Run full web verification')).toMatchObject({
      run: 'pnpm run check:ci:web:full',
    })
    expect(webSteps.filter(step => typeof step.name === 'string' && step.name.includes('Playwright')).length).toBe(2)
    // Every step beyond the skip record only runs when the selector chose a
    // browser tier, so a skipped lane spends no runner minutes on setup.
    for (const step of webSteps) {
      if (step.if === undefined || step.name === 'Record skipped web verification') continue
      const condition = typeof step.if === 'string' ? step.if : ''
      expect(condition, String(step.name)).toMatch(/snapshot_mode == '(?:focused|full)'/)
    }
    expect(aggregate.needs).toContain('web-verification')
    expect(aggregate['runs-on']).toContain('DSH_CI_FAILOVER_LINUX')
    expect(aggregate['runs-on']).toContain('github.event.pull_request.head.repo.full_name == github.repository')
    expect(aggregate['runs-on']).not.toContain('DSH_CI_FAILOVER_WINDOWS')
    expect(aggregate['runs-on']).toContain('vm-backup')
    expect(prScope.if).toBe("github.event_name == 'pull_request'")
    expect(prScope.outputs).toMatchObject({
      run_expensive: '${{ steps.scope.outputs.run_expensive }}',
      reason: '${{ steps.scope.outputs.reason }}',
      web_groups: '${{ steps.scope.outputs.web_groups }}',
      web_scenarios: '${{ steps.scope.outputs.web_scenarios }}',
      web_admin_build: '${{ steps.scope.outputs.web_admin_build }}',
    })
  })

  it.each([
    ['apps/web/tests/gateway-entry-pages.e2e.ts', 'gateway-browser-typecheck'],
    ['apps/web/tests/project-handoff-postgres.e2e.ts', 'gateway-browser-typecheck'],
    ['apps/web/tests/runtime-start-feedback.e2e.ts', 'admin-build'],
    ['apps/web/tests/plugin-administration.e2e.ts', 'admin-build'],
    ['apps/web/tests/admin-responsive-pages.e2e.ts', 'admin-build'],
    ['apps/web/tests/project-handoff.e2e.ts', undefined],
    ['apps/web/tests/toolbar-buttons.e2e.ts', undefined],
    ['packages/client/ui-workspace/src/index.ts', 'admin-build'],
    ['packages/client/ui-agent-preset/src/index.ts', 'admin-build'],
    ['packages/client/ui-attachment/src/index.ts', undefined],
  ] as const)('prepares the browser compiler and page assets selected by %s', (path, prerequisite) => {
    const plan = resolveCiPrScopePlans([path], '', root, {})
    const { snapshotMode, webGroups, webScenarios } = plan.execution
    expect(snapshotMode).toBe('focused')
    if (path.startsWith('apps/web/tests/')) {
      expect(webScenarios).toContain(path.slice('apps/web/tests/'.length))
      expect(webGroups).toEqual([])
    } else {
      expect(webGroups.length).toBeGreaterThan(0)
      expect(webScenarios).toEqual([])
    }
    vi.stubEnv('npm_execpath', '/private/pnpm.cjs')
    vi.stubEnv('DSH_WEB_GROUPS', webGroups.join(','))
    vi.stubEnv('DSH_WEB_SCENARIOS', webScenarios.length ? JSON.stringify(webScenarios) : '')
    vi.stubEnv('DSH_WEB_SHARD', undefined)
    const gates = gatesForMode('ci-web-focused')
    const extra = prerequisite === undefined ? [] : [prerequisite]
    expect(gates.map(gate => gate.id)).toEqual(['web-fixtures', 'build', ...extra, 'web-snapshot-focused'])
    expect(gates.at(-1)?.needs).toEqual(['build', ...extra])
    expect(plan.webAdminBuild).toBe(prerequisite === 'admin-build')
  })

  it('checks Gateway browser types once before building the Admin pages', () => {
    const workspace = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
    const gateway = JSON.parse(readFileSync(resolve(root, 'gateway/package.json'), 'utf8')) as { scripts: Record<string, string> }
    expect(workspace.scripts['check:ci:web:focused']).toBe('tsx scripts/run-gates.ts ci-web-focused')
    expect(workspace.scripts['check:ci:web:full']).toBe('tsx scripts/run-gates.ts ci-web-full')
    expect(workspace.scripts['build:admin']?.split(/\s*&&\s*/u)).toEqual([
      'npm --prefix gateway run typecheck:browser',
      'npm --prefix gateway/admin-ui run typecheck',
      'npm --prefix gateway/admin-ui run build',
    ])
    expect(gateway.scripts['typecheck:browser']).toBe('tsc --noEmit -p tsconfig.browser.json')
  })

  it('verifies dependency cohorts after classifier install and before scope classification', () => {
    const scope = workflowJob(loadWorkflow('.github/workflows/ci.yml'), 'pr-scope')
    const steps = (scope.steps as unknown[]).filter(isRecord)
    const install = steps.findIndex(step => step.name === 'Install scope classifier runtime')
    const cohorts = steps.findIndex(step => step.name === 'Verify dependency cohorts before lane selection')
    const classify = steps.findIndex(step => step.name === 'Classify pull-request scope')
    expect(install).toBeGreaterThanOrEqual(0)
    expect(cohorts).toBeGreaterThan(install)
    expect(classify).toBeGreaterThan(cohorts)
    // A cohort violation must fail the lane selection, never degrade to a
    // conditional or warning step.
    expect(steps[cohorts]?.['continue-on-error']).toBeUndefined()
    expect(steps[cohorts]?.if).toBeUndefined()
    expect(steps[cohorts]?.run).toBe('pnpm run verify-dependency-cohorts')
  })

  it('validates workflow contracts before selecting consumer lanes', () => {
    const workflow = loadWorkflow('.github/workflows/ci.yml')
    assertWorkflowPreflight(workflow)
    const cloned = structuredClone(workflow)
    const scope = workflowJob(cloned, 'pr-scope')
    if (!Array.isArray(scope.steps)) throw new TypeError('pr-scope must define steps')
    const contracts = scope.steps.filter(isRecord)
      .findIndex(step => step.name === 'Validate workflow contracts before lane selection')
    expect(contracts).toBeGreaterThanOrEqual(0)
    scope.steps[contracts] = { ...(scope.steps[contracts] as Record<string, unknown>), 'timeout-minutes': 2 }
    assertWorkflowPreflight(cloned)
  })

  it.each(['missing', 'conditional', 'allowed-failure', 'after-selection'] as const)('rejects %s workflow preflight', (kind) => {
    const workflow = loadWorkflow('.github/workflows/ci.yml')
    const scope = workflowJob(workflow, 'pr-scope')
    if (!Array.isArray(scope.steps)) throw new TypeError('pr-scope must define steps')
    const rawSteps: unknown[] = scope.steps
    const steps = rawSteps.filter(isRecord)
    const contracts = steps.findIndex(step => step.name === 'Validate workflow contracts before lane selection')
    const selection = steps.findIndex(step => step.id === 'scope')
    expect(contracts).toBeGreaterThanOrEqual(0)
    expect(selection).toBeGreaterThanOrEqual(0)
    switch (kind) {
      case 'missing':
        rawSteps.splice(contracts, 1)
        break
      case 'conditional':
        steps[contracts]!.if = 'false'
        break
      case 'allowed-failure':
        steps[contracts]!['continue-on-error'] = true
        break
      case 'after-selection': {
        const [contract] = rawSteps.splice(contracts, 1)
        const remaining = rawSteps.filter(isRecord)
        const laterSelection = remaining.findIndex(step => step.id === 'scope')
        rawSteps.splice(laterSelection + 1, 0, contract)
        break
      }
      default: {
        const unreachable: never = kind
        throw new Error(String(unreachable))
      }
    }
    expect(() => { assertWorkflowPreflight(workflow) }).toThrow()
  })

  it.each(browserEvidenceOwners.map(owner => owner.job))('retains browser failure evidence in %s', (job) => {
    const owner = browserEvidenceOwners.find(candidate => candidate.job === job)!
    assertBrowserFailureEvidence(loadWorkflow('.github/workflows/ci.yml'), owner)
  })

  for (const owner of browserEvidenceOwners) {
    it.each(['remove-uploader', 'success-condition', 'hide-hidden', 'flat-name', 'gates-only'] as const)(
      `rejects ${owner.job} browser evidence mutation: %s`, (kind) => {
        const mutated = structuredClone(loadWorkflow('.github/workflows/ci.yml'))
        const job = workflowJob(mutated, owner.job)
        if (!Array.isArray(job.steps)) throw new TypeError(`${owner.job} must define steps`)
        const rawSteps: unknown[] = job.steps
        const index = rawSteps.findIndex(step => isRecord(step) && step.name === 'Upload browser failure evidence')
        expect(index).toBeGreaterThanOrEqual(0)
        const uploader = rawSteps[index]
        if (!isRecord(uploader) || !isRecord(uploader.with)) throw new TypeError(`${owner.job} uploader must define fields`)
        switch (kind) {
          case 'remove-uploader':
            rawSteps.splice(index, 1)
            break
          case 'success-condition':
            uploader.if = 'success()'
            break
          case 'hide-hidden':
            uploader.with['include-hidden-files'] = false
            break
          case 'flat-name':
            uploader.with.name = 'failure-evidence'
            break
          case 'gates-only':
            uploader.with.path = '.artifacts/gates/'
            break
          default: {
            const unreachable: never = kind
            throw new Error(String(unreachable))
          }
        }
        expect(() => { assertBrowserFailureEvidence(mutated, owner) }).toThrow()
      },
    )
  }

  it('keeps the native-pack proof on the checked-in platform matrix', () => {
    const workflow = loadWorkflow('.github/workflows/landlock-run.yml')
    const matrix = workflowJob(workflow, 'matrix')
    const matrixSteps = (matrix.steps as unknown[]).filter(isRecord)
    expect(matrixSteps.some(step =>
      typeof step.run === 'string' && step.run.includes('node ./scripts/github-matrix.mjs ci'))).toBe(true)
    const native = workflowJob(workflow, 'native')
    expect(native.needs).toBe('matrix')
    expect(native.strategy).toMatchObject({ matrix: '${{ fromJson(needs.matrix.outputs.ci) }}' })
    const generated = spawnSync(process.execPath,
      [resolve(root, 'native/system/scripts/github-matrix.mjs'), 'ci'], { encoding: 'utf8' })
    expect(generated.error).toBeUndefined()
    expect(generated.signal).toBeNull()
    expect(generated.status, generated.stderr).toBe(0)
    const legs = JSON.parse(generated.stdout) as { include: { platform: string; runner: string }[] }
    expect(legs.include.map(leg => leg.platform).sort())
      .toEqual(['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'])
  })

  it('exempts push from cancellation, so one master merge does not cancel the running drill', () => {
    const workflow = loadWorkflow('.github/workflows/ci.yml')
    const masterWorkflow = loadWorkflow('.github/workflows/ci-master.yml')
    if (!isRecord(workflow.jobs) || !isRecord(workflow.concurrency)
      || !isRecord(masterWorkflow.jobs) || !isRecord(masterWorkflow.concurrency)) {
      throw new TypeError('CI workflows must define jobs and workflow-level concurrency blocks')
    }

    // Cancellation applies to the whole superseded RUN, so this has to be
    // decided at workflow level and gated on the event: a job-level group
    // cannot exempt its job from its run being cancelled. Only push is exempt —
    // a drill takes longer than the interval between master merges. The negated
    // form is load-bearing: `== 'pull_request'` would also stop cancelling
    // workflow_dispatch, and a re-dispatched runner benchmark holds up to 12
    // larger runners for 15 minutes in ci-master's same group on master. The
    // expression is evaluated against the NEWLY TRIGGERED run, so a dispatch on
    // master still cancels a mid-flight drill; the runbook records that bound.
    // ci-master.yml holds the master-only drills and benchmarks, so it carries
    // the same push exemption.
    expect(workflow.concurrency.group).toContain("github.event_name == 'schedule'")
    expect(workflow.concurrency.group).toContain("github.event_name == 'workflow_dispatch'")
    expect(workflow.concurrency['cancel-in-progress']).toBe("${{ github.event_name != 'push' }}")
    expect(masterWorkflow.concurrency['cancel-in-progress']).toBe("${{ github.event_name != 'push' }}")

    // Neither drill may carry a job-level group: it would not exempt the job
    // from run-scoped cancellation.
    for (const name of ['serial-linux-selfhosted', 'serial-windows']) {
      const job = masterWorkflow.jobs[name]
      if (!isRecord(job)) throw new TypeError(`${name} must be defined`)
      expect(job.concurrency).toBeUndefined()
      // Both stay master-push-only and require explicit standby enablement.
      expect(job.if).toContain("github.event_name == 'push'")
      expect(job.if).toContain("github.ref == 'refs/heads/master'")
      expect(job.if).toContain("vars.DSH_CI_SELF_HOSTED_STANDBY_ENABLED == 'true'")
    }

    // What bounds the cost of exempting push: a master push carries the
    // native Windows inventory and the browser sweep in ci.yml, plus the cache
    // seeder, the two drills, and the non-PR Python runtime matrix in
    // ci-master.yml. Any job reachable on push starts accumulating
    // uncancelled runs, so the set is pinned here. `windows-native` and
    // `web-snapshot-sweep` were deliberately added when those two inventories
    // moved off the pull-request path: they are the compensating post-merge
    // sweeps, and the nightly schedule covers a quiet master.
    //
    // Classification is an exact allowlist of the conditions in use, not a
    // substring match: `github.event_name != 'pull_request'` mentions
    // `pull_request` yet IS push-reachable, so matching on the event name alone
    // would silently misclassify it as gated.
    const NOT_PUSH_REACHABLE = new Set([
      "!cancelled() && !failure() && github.event_name == 'pull_request' && needs.pr-scope.outputs.proof_provider == 'true'",
      "!cancelled() && github.event_name == 'pull_request' && needs.provider-prerequisites.result == 'success'",
      ...['release_pack', 'vendor_pack', 'native_pack', 'sandbox', 'pi_ai'].map(proof =>
        `github.event_name == 'pull_request' && needs.pr-scope.outputs.proof_${proof} == 'true'`),
      ...['compat', 'python', 'gateway', 'admin_ui'].map(mode =>
        `!cancelled() && ((github.event_name == 'workflow_dispatch' && inputs.suite == 'full-audit') || (github.event_name == 'pull_request' && needs.pr-scope.outputs.${mode}_mode == 'full'))`),
      "github.event_name == 'workflow_dispatch' && inputs.suite == 'android-audit'",
      "!cancelled() && ((github.event_name == 'workflow_dispatch' && inputs.suite == 'android-audit') || (github.event_name == 'pull_request' && needs.pr-scope.outputs.android_mode == 'full'))",
      "github.event_name == 'pull_request'",
      "github.event_name == 'pull_request' && needs.pr-scope.outputs.run_expensive == 'true'",
      "github.event_name == 'pull_request' && needs.pr-scope.outputs.compat_mode == 'full'",
      "github.event_name == 'pull_request' && needs.pr-scope.outputs.python_mode == 'full'",
      "github.event_name == 'pull_request' && needs.pr-scope.outputs.windows_mode == 'full'",
      "github.event_name == 'pull_request' && needs.pr-scope.outputs.gateway_mode == 'full'",
      "github.event_name == 'pull_request' && needs.pr-scope.outputs.admin_ui_mode == 'full'",
      "always() && github.event_name == 'pull_request'",
      "github.event_name == 'workflow_dispatch' && inputs.suite == 'larger-runner-benchmark' && vars.DSH_CI_ENTERPRISE_RUNNERS_ENABLED == 'true'",
      "github.event_name == 'workflow_dispatch' && inputs.suite == 'consolidated-runner-benchmark' && vars.DSH_CI_ENTERPRISE_RUNNERS_ENABLED == 'true'",
      "github.event_name == 'workflow_dispatch' && inputs.suite == 'full-audit'",
    ])
    const pushReachableOf = (loaded: Record<string, unknown>): string[] => (
      Object.entries(isRecord(loaded.jobs) ? loaded.jobs : {})
        .filter(([, job]) => {
          if (!isRecord(job)) return false
          if (job.if === undefined) return true // unconditional: runs on every event
          if (job.if === false) return false // `if: false` parses as a boolean
          if (typeof job.if !== 'string') return true // unrecognized shape: surface it
          return !NOT_PUSH_REACHABLE.has(job.if.trim())
        })
        .map(([name]) => name)
        .sort()
    )
    const pushJobs = pushReachableOf(workflow)
    const releaseJobs = pushJobs.flatMap((id) => {
      const { name, strategy } = workflowJob(workflow, id)
      if (typeof name !== 'string') throw new TypeError(`Missing master job name for ${id}`)
      if (strategy === undefined) return [name]
      if (!isRecord(strategy) || !isRecord(strategy.matrix) || Object.keys(strategy.matrix).length !== 1) {
        throw new TypeError(`Expected a single matrix axis for ${id}`)
      }
      const [axis] = Object.keys(strategy.matrix)
      if (!axis) throw new TypeError(`Missing matrix axis for ${id}`)
      const values = strategy.matrix[axis]
      if (!Array.isArray(values) || !values.every(value => typeof value === 'string')) {
        throw new TypeError(`Expected a string matrix for ${id}`)
      }
      return values.map(value => name.replace('${{ matrix.' + axis + ' }}', value))
    })
    expect(releaseJobs.sort()).toEqual([...masterReleaseJobs].sort())
    expect(pushJobs).toEqual([
      'gateway-windows',
      'web-admin-sweep',
      'web-snapshot-sweep',
      'web-snapshot-sweep-shards',
      'windows-native',
      'windows-native-coverage',
    ])
    expect(pushReachableOf(masterWorkflow)).toEqual(['python-runtime', 'serial-linux-selfhosted', 'serial-windows', 'wine-apt-cache'])

    // The browser sweep is the other compensating post-merge lane. The browser
    // suite only ran on pull requests, and a red pull request stays mergeable,
    // so the workbench tree change broke ~15 e2e files on master without
    // anything surfacing it.
    const browserSweep = workflow.jobs['web-snapshot-sweep']
    if (!isRecord(browserSweep)) throw new TypeError('web-snapshot-sweep must be defined')
    expect(browserSweep.if).toContain("github.event_name == 'schedule'")
    expect(browserSweep.if).toContain("github.ref == 'refs/heads/master'")
    expect(browserSweep.if).toContain("inputs.suite == 'web-sweep'")
    expect(browserSweep.if).not.toContain('pull_request')
    expect(browserSweep.needs).toBeUndefined()
    const sweepSteps = (browserSweep.steps as unknown[]).filter(isRecord)
    const sweepRuns = sweepSteps.filter((step): step is Record<string, unknown> & { run: string } => (
      typeof step.run === 'string'
    ))
    expect(sweepRuns.some(step => step.run.includes('check:ci:consumers'))).toBe(true)

    const adminSweep = workflow.jobs['web-admin-sweep']
    if (!isRecord(adminSweep)) throw new TypeError('web-admin-sweep must be defined')
    expect(adminSweep.if).toBe(browserSweep.if)
    expect(adminSweep.needs).toBeUndefined()
    expect(isRecord(browserSweep.env) ? browserSweep.env.DSH_ADMIN_ENGINES : undefined).toBe('chromium')
    expect(isRecord(adminSweep.strategy) && isRecord(adminSweep.strategy.matrix)
      ? adminSweep.strategy.matrix.engine : undefined).toEqual(['webkit', 'firefox'])

    // Why workflow_dispatch must keep cancelling: each benchmark fans out to a
    // dozen larger runners at once, in this same group on master. If it stopped
    // cancelling, a re-dispatch would queue ahead of a drill instead of
    // replacing the stale measurement.
    for (const name of ['larger-runner-benchmark', 'consolidated-runner-benchmark']) {
      const job = masterWorkflow.jobs[name]
      if (!isRecord(job) || !isRecord(job.strategy)) {
        throw new TypeError(`${name} must define a matrix strategy`)
      }
      expect(job.if).toContain("vars.DSH_CI_ENTERPRISE_RUNNERS_ENABLED == 'true'")
      expect(job.strategy['max-parallel']).toBe(12)
      expect(job['timeout-minutes']).toBe(15)
    }
  })

  it('keeps supported LSP source under native Windows coverage', () => {
    const config = readFileSync(resolve(root, 'vitest.config.ts'), 'utf8')

    expect(config).not.toContain('packages/lsp/lsp-stdio/src/connection.ts')
    expect(config).not.toContain('packages/lsp/lsp-stdio/src/index.ts')
    expect(config).not.toContain('packages/lsp/lsp-stdio/src/instance.ts')
  })

  it('installs chromium, webkit, and firefox across every browser-matrix lane and installs Admin UI deps for focused admin scenarios', () => {
    const workflow = loadWorkflow('.github/workflows/ci.yml')
    const webVerification = workflowJob(workflow, 'web-verification')
    const fullAudit = workflowJob(workflow, 'full-audit')
    const sweep = workflowJob(workflow, 'web-snapshot-sweep')
    const adminSweep = workflowJob(workflow, 'web-admin-sweep')

    for (const [name, job, expectedBrowsers] of [
      ['web-verification', webVerification, 'chromium webkit firefox'],
      ['full-audit', fullAudit, 'chromium webkit firefox'],
      ['web-snapshot-sweep', sweep, 'chromium webkit firefox'],
      ['web-admin-sweep', adminSweep, '${{ matrix.engine }}'],
    ] as const) {
      const steps = (job.steps as unknown[]).filter(isRecord)
      const playwrightSteps = steps.filter(step => typeof step.name === 'string' && step.name.includes('Playwright'))
      expect(playwrightSteps.length, name).toBeGreaterThan(0)
      for (const step of playwrightSteps) {
        expect(String(step.run), `${name}: ${String(step.name)}`).toContain('playwright install')
        expect(String(step.run), `${name}: ${String(step.name)}`).toContain(expectedBrowsers)
      }
    }

    const adminInstall = (webVerification.steps as unknown[]).filter(isRecord)
      .find(step => step.name === 'Install Admin browser dependencies')
    expect(adminInstall?.run).toBe('npm ci --prefix gateway/admin-ui')
    expect(String(adminInstall?.if).replace(/\s+/gu, ' ').trim()).toBe(
      "needs.pr-scope.outputs.snapshot_mode == 'full' || (needs.pr-scope.outputs.snapshot_mode == 'focused' && needs.pr-scope.outputs.web_admin_build == 'true')",
    )

    expect(isRecord(fullAudit.env) ? fullAudit.env.DSH_ADMIN_VIEWPORTS : undefined).toBeUndefined()
    expect(isRecord(sweep.env) ? sweep.env.DSH_ADMIN_VIEWPORTS : undefined).toBeUndefined()
    expect(isRecord(adminSweep.env) ? adminSweep.env.DSH_ADMIN_VIEWPORTS : undefined).toBeUndefined()
    expect(fullAudit['timeout-minutes']).toBe(240)
    expect(sweep['timeout-minutes']).toBe(120)
    expect(adminSweep['timeout-minutes']).toBe(120)
  })

  it('gates packaging, sandbox and pi-ai on node-24 static acceptance', () => {
    const workflow = loadWorkflow('.github/workflows/ci.yml')
    for (const id of ['release-pack', 'vendor-pack', 'native-pack', 'sandbox-proof', 'pi-ai-proof']) {
      const job = workflowJob(workflow, id)
      expect(job.needs, id).toEqual(['pr-scope', 'node-24'])
    }
  })

  it('runs DeepSeek once after the other selected PR checks pass for the same commit', () => {
    const workflow = loadWorkflow('.github/workflows/ci.yml')
    const prerequisite = workflowJob(workflow, 'provider-prerequisites')
    const provider = workflowJob(workflow, 'provider-proof')
    const final = workflowJob(workflow, 'all-checks-passed')
    if (!Array.isArray(final.needs)) throw new TypeError('The final verdict must declare its inputs')
    expect(final.needs).toContain('provider-proof')
    expect(prerequisite.needs).toEqual(final.needs.filter(id => id !== 'provider-proof'))
    expect(prerequisite.if).toContain("github.event_name == 'pull_request'")
    expect(prerequisite.if).toContain("needs.pr-scope.outputs.proof_provider == 'true'")
    expect(prerequisite.if).toContain('!cancelled() && !failure()')
    expect(prerequisite).not.toHaveProperty('secrets')
    const inputs = {
      DSH_PR_VALIDATION_PLAN: '${{ needs.pr-scope.outputs.validation_plan }}',
      DSH_CI_RESULTS: '${{ toJSON(needs) }}',
    }
    for (const [job, command] of [
      [prerequisite, 'node scripts/verify-pr-results.ts --before-deepseek'],
      [final, 'node scripts/verify-pr-results.ts'],
    ] as const) {
      expect(job.steps).toContainEqual(expect.objectContaining({ env: inputs, run: command }))
    }
    expect(provider).toMatchObject({
      needs: 'provider-prerequisites',
      if: "!cancelled() && github.event_name == 'pull_request' && needs.provider-prerequisites.result == 'success'",
      uses: './.github/workflows/e2e.yml',
      with: { required_proof: true },
      secrets: { DEEPSEEK_API_KEY_EXTERNAL: '${{ secrets.DEEPSEEK_API_KEY_EXTERNAL }}' },
    })
  })

  it('keeps the post-merge consumer sweep bounded like the pull-request lane', () => {
    const workflow = loadWorkflow('.github/workflows/ci.yml')
    const sweep = workflowJob(workflow, 'web-snapshot-sweep')
    if (!isRecord(sweep.env)) throw new TypeError('web-snapshot-sweep must define an environment map')
    expect(sweep.env).toMatchObject({
      DSH_GATE_CONCURRENCY: '1',
      DSH_NODE_COMPAT_SKIP_TYPECHECK: '1',
      DSH_OXLINT_THREADS: '1',
      DSH_PUBLINT_CONCURRENCY: '1',
      DSH_SNAPSHOT_MAX_CONCURRENCY: '1',
    })
    const consumers = workflowJob(workflow, 'node-24-consumers')
    const nodeCompat = (consumers.steps as unknown[]).find(step => isRecord(step) && step.name === 'Run keyless compatibility, snapshot, and artifact gates')
    expect(nodeCompat).toBeDefined()

    // The consumer inventory spawns built bins; a step-level DSH_SNAPSHOT would
    // leak the replay config swap into their children and kill them at boot.
    // Every snapshot consumer defaults to replay on its own.
    const consumerStep = (sweep.steps as unknown[]).find(step =>
      isRecord(step) && typeof step.run === 'string' && step.run.includes('check:ci:consumers'))
    if (!isRecord(consumerStep)) throw new TypeError('web-snapshot-sweep must run check:ci:consumers')
    expect(!isRecord(consumerStep.env) || consumerStep.env.DSH_SNAPSHOT === undefined).toBe(true)
  })

  it('runs the independent Gateway checks only for their own selected mode', () => {
    const workflow = loadWorkflow('.github/workflows/ci.yml')
    const gateway = workflowJob(workflow, 'gateway')
    const adminUi = workflowJob(workflow, 'gateway-admin-ui')
    expect(gateway.if).toContain("needs.pr-scope.outputs.gateway_mode == 'full'")
    expect(adminUi.if).toContain("needs.pr-scope.outputs.admin_ui_mode == 'full'")
    expect(gateway.env).toMatchObject({
      HGW_TEST_DATABASE_URL: 'postgres://hgw:hgw@127.0.0.1:5432/hgw_test',
    })
    expect(gateway.services).toHaveProperty('postgres')
    const gatewayRuns = (gateway.steps as unknown[]).filter(isRecord).flatMap(step => typeof step.run === 'string' ? [step.run] : [])
    expect(gatewayRuns).toEqual(expect.arrayContaining([
      'npm run typecheck --prefix gateway',
      'npm run build:check --prefix gateway',
      'npm test --prefix gateway',
      'npm run test:postgres --prefix gateway',
    ]))
    const gatewaySteps = (gateway.steps as unknown[]).filter(isRecord)
    const unitIndex = gatewaySteps.findIndex(step => step.run === 'npm test --prefix gateway')
    const postgresIndex = gatewaySteps.findIndex(step => step.run === 'npm run test:postgres --prefix gateway')
    const evidenceIndex = gatewaySteps.findIndex(step => step.name === 'Preserve gate evidence')
    expect(postgresIndex).toBeGreaterThan(unitIndex)
    expect(evidenceIndex).toBeGreaterThan(postgresIndex)
    expect(gatewaySteps[postgresIndex]?.if).toBeUndefined()
    expect(gatewaySteps[postgresIndex]?.['continue-on-error']).toBeUndefined()
    expect(gatewaySteps[evidenceIndex]?.with).toMatchObject({
      external: 'gateway',
      command: 'npm test --prefix gateway && npm run test:postgres --prefix gateway',
    })
    const manifest = JSON.parse(readFileSync(resolve(root, 'gateway/package.json'), 'utf8')) as { scripts: Record<string, string> }
    expect(manifest.scripts['test:postgres']).toContain('--no-file-parallelism')
    for (const suite of ['postgres', 'browser-profiles-postgres', 'access-invalidation', 'execution', 'ssh', 'webhook', 'maintenance', 'deployment-restore']) {
      expect(manifest.scripts['test:postgres']).toContain(`tests/${suite}.spec.ts`)
      expect(manifest.scripts.test).toContain(`--exclude tests/${suite}.spec.ts`)
    }
    expect(gatewaySteps[postgresIndex]?.env).toMatchObject({
      HGW_TEST_PG_DUMP_COMMAND: '["docker","exec","-i","${{ job.services.postgres.id }}","/usr/local/bin/hgw-pg-client","/usr/lib/postgresql/17/bin/pg_dump"]',
      HGW_TEST_PG_RESTORE_COMMAND: '["docker","exec","-i","${{ job.services.postgres.id }}","/usr/local/bin/hgw-pg-client","/usr/lib/postgresql/17/bin/pg_restore"]',
    })
  })

  it('limits release and sandbox workflows to relevant changes while retaining manual or scheduled runs', () => {
    for (const [file, expected] of [
      ['.github/workflows/release.yml', 'apps/**'],
      ['.github/workflows/release-vendor.yml', 'vendor/**'],
      ['.github/workflows/sandbox.yml', 'native/**'],
    ] as const) {
      const workflow = loadWorkflow(file)
      const trigger = workflow.on
      if (!isRecord(trigger)) throw new TypeError(`${file} must define trigger mappings`)
      expect(isRecord(trigger.workflow_call)).toBe(true)
      expect(trigger.pull_request).toBeUndefined()
      const push = trigger.push
      if (isRecord(push)) {
        const paths = push.paths
        expect(paths).toContain(expected)
      }
      if (file.endsWith('sandbox.yml')) {
        expect(trigger.schedule).toBeDefined()
        expect(trigger.workflow_dispatch).toBeDefined()
        const sandboxJob = workflowJob(workflow, 'sandbox-e2e')
        const strategy = isRecord(sandboxJob.strategy) ? sandboxJob.strategy : undefined
        const matrix = isRecord(strategy?.matrix) ? strategy.matrix : undefined
        const include = Array.isArray(matrix?.include) ? matrix.include.filter(isRecord) : []
        const seatbeltLeg = include.find(entry => entry.runner === 'seatbelt')
        expect(seatbeltLeg).toMatchObject({ os: 'macos-15-intel', runner: 'seatbelt' })
        const steps = Array.isArray(sandboxJob.steps) ? sandboxJob.steps.filter(isRecord) : []
        const darwinUnit = steps.find(step => step.name === 'Unit tests (darwin parity)')
        expect(darwinUnit).toMatchObject({
          if: "matrix.runner == 'seatbelt'",
          run: 'pnpm run check:ci:darwin-unit',
        })
      }
    }
  })

  it('requires release-shaped Python runtime targets on every pull request', () => {
    const workflow = loadWorkflow('.github/workflows/ci.yml')
    const pythonRuntime = workflowJob(workflow, 'python-runtime')
    const aggregate = workflowJob(workflow, 'all-checks-passed')
    if (!Array.isArray(aggregate.needs)) {
      throw new TypeError('CI aggregate must define required job dependencies')
    }

    expect(pythonRuntime).toMatchObject({
      name: 'python runtime / release-shaped matrix',
      uses: './.github/workflows/build-exe-for-python-sdk.yml',
      with: {
        targets: 'node24-linux-x64,node24-win-x64',
        ci: true,
      },
    })
    expect(pythonRuntime.if).toContain("github.event_name == 'pull_request'")
    expect(pythonRuntime.if).toContain('needs.pr-scope.outputs.python_mode')
    expect(aggregate.needs).toContain('python-runtime')
  })

  it('runs required benchmarks on standard hosted Linux independently of failover', () => {
    const workflow = loadWorkflow('.github/workflows/ci.yml')
    const benchmark = workflowJob(workflow, 'node-24-bench')
    const aggregate = workflowJob(workflow, 'all-checks-passed')

    expect(benchmark['runs-on']).toBe('ubuntu-24.04')
    expect(benchmark.if).toBe("github.event_name == 'pull_request'")
    expect(benchmark.needs).toBeUndefined()
    expect(benchmark['continue-on-error']).toBeUndefined()
    expect(benchmark.env).toEqual({
      DSH_EVIDENCE_JOB_NAME: 'node 24 / benchmarks',
      DSH_EVIDENCE_ARTIFACT_NAME: 'gate-evidence-node-24-bench-${{ github.run_attempt }}',
    })
    expect(aggregate.needs).toContain('node-24-bench')
  })

  it('bounds the complete benchmark job to twenty minutes', () => {
    const benchmark = workflowJob(loadWorkflow('.github/workflows/ci.yml'), 'node-24-bench')

    expect(benchmark['timeout-minutes']).toBe(20)
    expect(benchmark.steps).toContainEqual({
      name: 'Run performance benchmarks',
      env: { DSH_GATE_VERBOSE: '1' },
      run: 'pnpm run check:ci:bench',
    })
  })

  it('always restores the hosted benchmark pnpm cache', () => {
    const benchmark = workflowJob(loadWorkflow('.github/workflows/ci.yml'), 'node-24-bench')
    if (!Array.isArray(benchmark.steps)) throw new TypeError('benchmark job must define steps')
    const caches = benchmark.steps.filter(step => isRecord(step) && step.uses === 'actions/cache/restore@v6.1.0')

    expect(caches).toHaveLength(1)
    expect(caches[0]).not.toHaveProperty('if')
    expect(caches[0]).toMatchObject({
      with: {
        path: '${{ steps.pnpm-store.outputs.path }}',
        key: "${{ runner.os }}-node-${{ env.PRIMARY_NODE_VERSION }}-pnpm-${{ hashFiles('pnpm-lock.yaml') }}",
      },
    })
  })

  it('keeps every Vitest project process-isolated on native Windows', () => {
    const config = readFileSync(resolve(root, 'vitest.config.ts'), 'utf8')

    expect(config).not.toContain("pool: process.platform === 'win32' ? 'threads' : 'forks'")
    expect(config.match(/pool: 'forks'/g)).toHaveLength(2)
  })
})

describe('DeepSeek e2e workflow', () => {
  it('prepares bubblewrap from the pinned payload without a package transaction', () => {
    const workflow = loadWorkflow('.github/workflows/e2e.yml')
    const e2e = workflowJob(workflow, 'e2e')
    if (!Array.isArray(e2e.steps)) throw new TypeError('DeepSeek e2e workflow must define steps')

    const steps = e2e.steps.filter(isRecord)
    expect(e2e.if).toContain("github.repository == 'jsjm1986/CoHarness'")
    expect(e2e.if).toContain("vars.DSH_REAL_API_E2E_ENABLED == 'true'")
    expect(e2e.if).toContain("github.event_name == 'workflow_dispatch' || vars.DSH_REAL_API_E2E_ENABLED == 'true'")
    expect(e2e.if).toContain('github.event.pull_request.head.repo.fork')
    expect(e2e.if).toContain("github.event.pull_request.user.login == 'dependabot[bot]'")
    expect(JSON.stringify(workflow)).not.toContain('pull_request_target')
    expect(steps.find(step => step.name === 'Preflight (require DEEPSEEK_API_KEY)')).toMatchObject({
      env: { DEEPSEEK_API_KEY: '${{ secrets.DEEPSEEK_API_KEY_EXTERNAL }}' },
    })
    expect(steps.find(step => step.name === 'Prepare bubblewrap (unrestrict userns)')).toMatchObject({
      run: 'bash scripts/prepare-ci-bubblewrap.sh',
    })
    expect(JSON.stringify(steps)).not.toContain('apt-get')
  })
})

describe('Python release workflows', () => {
  it('keeps complete wheel validation separate from protected public publication', () => {
    const workflow = loadWorkflow('.github/workflows/python-release.yml')
    const dispatch = workflowEvent(workflow, 'workflow_dispatch')
    const pullRequest = workflowEvent(workflow, 'pull_request')
    const build = workflowJob(workflow, 'build')
    const pythonCompat = workflowJob(workflow, 'python-compat')
    const validate = workflowJob(workflow, 'validate')
    const publishCompanions = workflowJob(workflow, 'publish-runtime-companions')
    const publishRuntime = workflowJob(workflow, 'publish-runtime')
    const publishSdk = workflowJob(workflow, 'publish-sdk')
    if (!isRecord(dispatch.inputs)
      || !isRecord(dispatch.inputs.publish)
      || !Array.isArray(pythonCompat.steps)
      || !Array.isArray(validate.steps)
      || !Array.isArray(publishRuntime.steps)
      || !Array.isArray(publishSdk.steps)) {
      throw new TypeError('Python release workflow must define publish input and release steps')
    }

    expect(dispatch.inputs.publish).toMatchObject({ type: 'boolean', default: false })
    expect(pullRequest).toEqual({ types: ['labeled'] })
    expect(build).toMatchObject({
      if: "github.event_name == 'workflow_dispatch' || github.event.label.name == 'python-release-dry-run'",
      uses: './.github/workflows/build-exe-for-python-sdk.yml',
      with: {
        targets: 'node24-linux-x64,node24-linux-arm64,node24-macos-arm64,node24-macos-x64,node24-win-x64',
        release: true,
      },
    })
    expect(pythonCompat.strategy).toMatchObject({ matrix: { python: ['3.10', '3.14'] } })
    const pythonCompatSteps = JSON.stringify(pythonCompat.steps)
    expect(pythonCompatSteps).toContain('dist/deepseek_harness_sdk-$VERSION-py3-none-any.whl')
    expect(pythonCompat.steps.filter(isRecord)
      .find(step => step.name === 'Install local release wheels and run the public entry path')?.run)
      .toContain('dist/deepseek_harness_runtime_*-"$VERSION"-py3-none-manylinux_2_28_x86_64.whl')
    expect(pythonCompatSteps).toContain('--installed-wheel --scenario sdk-mcp')
    expect(pythonCompatSteps).not.toContain('--find-links')
    const validateSteps = JSON.stringify(validate.steps)
    const authorize = validate.steps.filter(isRecord).find(step => step.name === 'Authorize publication request')
    if (!isRecord(authorize) || typeof authorize.run !== 'string') {
      throw new TypeError('Python release validation must authorize publication requests')
    }
    expect(validateSteps).toContain('PUBLIC_PYPI_RELEASE_ENABLED')
    expect(authorize).toMatchObject({
      env: {
        PYPI_PUBLISHER_REPOSITORY: '${{ vars.PYPI_PUBLISHER_REPOSITORY }}',
        REPOSITORY: '${{ github.repository }}',
      },
    })
    expect(authorize.run).toContain('[ "$REPOSITORY" = "$PYPI_PUBLISHER_REPOSITORY" ]')
    expect(validateSteps).toContain('python scripts/build-python-release.py --check-wheelhouse dist')
    expect(publishCompanions).toMatchObject({
      if: "github.event_name == 'workflow_dispatch' && inputs.publish",
      needs: 'validate',
      environment: 'pypi-runtime',
      permissions: { contents: 'read', 'id-token': 'write' },
      strategy: { 'fail-fast': false, matrix: { component: ['office', 'tools', 'python'] } },
      env: { RUNTIME_COMPONENT: '${{ matrix.component }}' },
      steps: publishRuntime.steps,
    })
    expect(publishRuntime).toMatchObject({
      if: "github.event_name == 'workflow_dispatch' && inputs.publish",
      needs: ['validate', 'publish-runtime-companions'],
      environment: 'pypi-runtime',
      permissions: { contents: 'read', 'id-token': 'write' },
      env: { RUNTIME_COMPONENT: 'bin' },
    })
    expect(publishSdk).toMatchObject({
      if: "github.event_name == 'workflow_dispatch' && inputs.publish",
      needs: ['validate', 'publish-runtime'],
      environment: 'pypi',
      permissions: { contents: 'read', 'id-token': 'write' },
    })
    const runtimeSteps = publishRuntime.steps.filter(isRecord)
    const sdkSteps = publishSdk.steps.filter(isRecord)
    const runtimePublish = runtimeSteps.find(step => step.name === 'Publish runtime wheels')
    const sdkPublish = sdkSteps.find(step => step.name === 'Publish SDK wheel')
    const runtimeHashes = runtimeSteps.find(step => step.name === 'Verify release artifact hashes')
    const sdkHashes = sdkSteps.find(step => step.name === 'Verify release artifact hashes')
    // Source checkout supplies the shared readiness guard; publication still consumes downloaded wheels.
    for (const steps of [runtimeSteps, sdkSteps]) {
      expect(steps.some(step => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@'))).toBe(true)
      expect(steps.some(step => typeof step.run === 'string' && /(?:pnpm|npm) run build/.test(step.run))).toBe(false)
      expect(steps.some(step => typeof step.run === 'string' && step.run.includes('release:prepare'))).toBe(true)
    }
    expect([...runtimeSteps, ...sdkSteps].filter(
      step => typeof step.uses === 'string' && /^pypa\/gh-action-pypi-publish@[0-9a-f]{40}$/.test(step.uses),
    )).toHaveLength(2)
    expect(runtimePublish).toMatchObject({
      with: { 'packages-dir': 'dist/runtime/', attestations: false },
    })
    expect(sdkPublish).toMatchObject({
      with: { 'packages-dir': 'dist/sdk/', attestations: false },
    })
    expect(runtimeHashes).toMatchObject({ run: 'cd dist && sha256sum -c SHA256SUMS' })
    expect(sdkHashes).toMatchObject({ run: 'cd dist && sha256sum -c SHA256SUMS' })
  })

  it('exposes the native wheel builder to the release caller with normalized versions', () => {
    const workflow = loadWorkflow('.github/workflows/build-exe-for-python-sdk.yml')
    const call = workflowEvent(workflow, 'workflow_call')
    const plan = workflowJob(workflow, 'plan')
    const build = workflowJob(workflow, 'build')
    if (!isRecord(call.inputs) || !Array.isArray(plan.steps) || !Array.isArray(build.steps)) {
      throw new TypeError('Python wheel builder must define workflow_call inputs and plan steps')
    }

    const buildSteps: unknown[] = build.steps
    const manylinuxAddon = buildSteps.find(step => isRecord(step) && step.name === 'Rebuild Linux node-pty against manylinux 2.28')
    const macosCheck = buildSteps.find(step => isRecord(step) && step.name === 'Check macOS deployment target')
    const manylinuxSmoke = buildSteps.find(step => isRecord(step) && step.name === 'Run wheel in a manylinux 2.28 container')
    expect(call.inputs).toHaveProperty('targets')
    expect(call.inputs).toMatchObject({
      ci: { type: 'boolean', default: false },
      release: { type: 'boolean', default: false },
    })
    expect(workflow.concurrency).toMatchObject({
      group: 'build-single-exe-${{ github.workflow }}-${{ github.ref }}',
    })
    expect(plan.if).toContain('inputs.ci')
    expect(plan.if).toContain('inputs.release')
    expect(JSON.stringify(plan.steps)).toContain('pep440_version')
    const workflowJson = JSON.stringify(workflow)
    expect(workflowJson).toContain('macosx_15_0_arm64')
    expect(workflowJson).toContain('node24-win-x64')
    expect(workflowJson).toContain('windows-2025')
    expect(workflowJson).toContain('win_amd64')
    expect(workflowJson).toContain('deepseek-harness-sdk-runtime-win-x64.exe')
    expect(workflowJson).toContain('dist-python/$SDK_WHEEL')
    expect(workflowJson).toContain('dist-python/deepseek_harness_runtime_*.whl')
    expect(workflowJson).toContain('/work/dist-python/$SDK_WHEEL')
    expect(workflowJson).toContain('/work/dist-python/deepseek_harness_runtime_*.whl')
    expect(workflowJson).toContain('--check-wheelhouse dist-python')
    expect(workflowJson).not.toContain('--find-links dist-python')
    expect(workflowJson).not.toContain('--find-links /work/dist-python')
    expect(manylinuxAddon).toMatchObject({ if: "runner.os == 'Linux'" })
    expect(JSON.stringify(manylinuxAddon)).toContain('manylinux_2_28_x86_64')
    expect(JSON.stringify(manylinuxAddon)).toContain('manylinux_2_28_aarch64')
    assertInstalledNodePtyInstallCommand(workflow)
    const missingBypass = structuredClone(workflow)
    const missingBuild = workflowJob(missingBypass, 'build')
    if (!Array.isArray(missingBuild.steps)) throw new TypeError('Python wheel builder build must define steps')
    const missingStep = missingBuild.steps.filter(isRecord)
      .find(step => step.name === 'Rebuild Linux node-pty against manylinux 2.28')
    if (missingStep === undefined || typeof missingStep.run !== 'string') {
      throw new TypeError('Python wheel builder build must define the manylinux node-pty rebuild')
    }
    missingStep.run = missingStep.run.replace('pnpm --config.verify-deps-before-run=false run install', 'pnpm run install')
    expect(() => { assertInstalledNodePtyInstallCommand(missingBypass) }).toThrow()
    expect(JSON.stringify(manylinuxAddon)).toContain('$HOME/setup-pnpm:$HOME/setup-pnpm:ro')
    expect(JSON.stringify(manylinuxAddon)).toContain('node-pty-glibc-versions.txt')
    expect(JSON.stringify(manylinuxAddon)).toContain('le 2.28')
    expect(macosCheck).toMatchObject({ if: "runner.os == 'macOS'" })
    expect(JSON.stringify(macosCheck)).toContain('scripts/check-macos-deployment-target.py')
    expect(JSON.stringify(macosCheck)).toContain('--sea')
    expect(JSON.stringify(macosCheck)).toContain('$EXE-spawn-helper')
    expect(manylinuxSmoke).toMatchObject({ if: "runner.os == 'Linux'" })
    expect(JSON.stringify(manylinuxSmoke)).toContain('-e DSH_TELEMETRY_DISABLED')
  })

  it('uses the shared macOS deployment-target check in GitLab', () => {
    const workflow = loadWorkflow('.gitlab-ci.yml')
    const runtimeWheel = workflow['.runtime-wheel']
    if (!isRecord(runtimeWheel) || !Array.isArray(runtimeWheel.script)) {
      throw new TypeError('GitLab CI must define the runtime wheel script')
    }
    const runtimeScript: unknown[] = runtimeWheel.script
    const macosCheck = runtimeScript.find(
      step => typeof step === 'string' && step.includes('PLATFORM" = macos-arm64'),
    )
    if (typeof macosCheck !== 'string') {
      throw new TypeError('GitLab CI must check the macOS deployment target')
    }

    expect(macosCheck).toContain('scripts/check-macos-deployment-target.py')
    expect(macosCheck).toContain('--platform "$PLATFORM" --sea "$EXE" "$EXE" "$EXE-rg" "$EXE-spawn-helper"')
  })
})

describe('Issue lifecycle workflow', () => {
  it('uses explicit review handoff events without rerunning when a draft becomes ready', () => {
    const lifecycle = loadWorkflow('.github/workflows/issue-lifecycle.yml')
    const lifecyclePullRequest = workflowEvent(lifecycle, 'pull_request')
    const lifecycleReview = workflowEvent(lifecycle, 'pull_request_review')
    const lifecycleJob = workflowJob(lifecycle, 'lifecycle')
    const policy = loadWorkflow('.github/workflows/issue-policy.yml')
    const policyPullRequest = workflowEvent(policy, 'pull_request')

    expect(lifecyclePullRequest.types).not.toContain('ready_for_review')
    expect(lifecyclePullRequest.types).toContain('review_requested')
    expect(lifecycleReview.types).toEqual(['submitted'])
    expect(lifecycleJob.if).toContain("github.repository == 'jsjm1986/CoHarness'")
    expect(lifecycleJob.if).toContain("vars.DSH_ISSUE_AUTOMATION_ENABLED == 'true'")
    expect(lifecycleJob.if).toContain('github.event.pull_request.head.repo.fork')
    expect(lifecycleJob.if).toContain("github.event.pull_request.user.login == 'dependabot[bot]'")
    expect(lifecycleJob.if).toContain("github.event.review.state == 'changes_requested'")
    expect(policyPullRequest.types).toContain('ready_for_review')

    const policyJobDefinition = workflowJob(policy, 'policy')
    expect(policyJobDefinition.if).toContain("github.repository == 'jsjm1986/CoHarness'")
    expect(policyJobDefinition.if).toContain("vars.DSH_ISSUE_AUTOMATION_ENABLED == 'true'")
    expect(policyJobDefinition.if).toContain('github.event.pull_request.head.repo.fork')
    expect(policyJobDefinition.if).toContain("github.event.pull_request.user.login == 'dependabot[bot]'")
    expect(policyJobDefinition.permissions).toBeUndefined()
    expect(policy.permissions).toMatchObject({ contents: 'read', issues: 'read', 'pull-requests': 'read' })
    expect(JSON.stringify(lifecycle)).toContain('"owner":"jsjm1986"')
    expect(JSON.stringify(lifecycle)).toContain('"repositories":"CoHarness"')
    expect(JSON.stringify(policy)).toContain('"owner":"jsjm1986"')
    expect(JSON.stringify(policy)).toContain('"repositories":"CoHarness"')
    expect(JSON.stringify(policy)).toContain('"GH_TOKEN":"${{ steps.app-token.outputs.token }}"')
    expect(JSON.stringify(policy)).not.toContain('"GITHUB_TOKEN":"${{ github.token }}"')
  })
})

describe('Documentation workflow', () => {
  it('publishes only through an explicit release dispatch and verifies the release tag', () => {
    const workflow = loadWorkflow('.github/workflows/docs-pages.yml')
    expect(workflow.on).toEqual({ workflow_dispatch: null })

    const build = workflowJob(workflow, 'build')
    if (!Array.isArray(build.steps)) throw new TypeError('Documentation build must define steps')
    const steps = build.steps.filter(isRecord)
    const checkout = steps.find(step => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@'))
    const verify = steps.find(step => step.name === 'Verify release version')

    expect(checkout).toMatchObject({
      with: { 'fetch-depth': 0, 'persist-credentials': false },
    })
    // Tag verification only: the docs deployment proves the tag names a
    // releasable candidate but produces no publish-path readiness report.
    expect(verify).toMatchObject({
      env: { RELEASE_VERIFY_TAG: 'true' },
      run: 'pnpm run release:verify --family dsh',
    })
  })
})

describe('Workflow hygiene across .github/workflows', () => {
  it('declares explicit timeout-minutes on every non-reusable job, avoids actions/cache@v4, and keeps master pushes uncancellable', () => {
    const workflowFiles = readdirSync(resolve(root, '.github/workflows'))
      .filter(file => file.endsWith('.yml'))
      .sort()
    expect(workflowFiles.length).toBeGreaterThan(0)
    for (const file of workflowFiles) {
      const raw = readFileSync(resolve(root, '.github/workflows', file), 'utf8')
      expect(raw, `${file} must not pin legacy actions/cache@v4`).not.toContain('actions/cache@v4')
      const workflow = loadWorkflow(`.github/workflows/${file}`)
      if (!isRecord(workflow.jobs)) continue
      for (const [jobId, job] of Object.entries(workflow.jobs)) {
        if (!isRecord(job) || typeof job.uses === 'string') continue
        const timeout = job['timeout-minutes']
        const validTimeout = (typeof timeout === 'number' && Number.isInteger(timeout) && timeout > 0)
          || (typeof timeout === 'string' && /^\$\{\{\s*matrix\.[a-zA-Z0-9_.-]+\s*\}\}$/.test(timeout))
        expect(validTimeout, `${file} job ${jobId} must set positive integer or matrix timeout-minutes`).toBe(true)
      }
    }
    for (const file of ['.github/workflows/sandbox.yml', '.github/workflows/landlock-run.yml']) {
      const workflow = loadWorkflow(file)
      const concurrency = isRecord(workflow.concurrency) ? workflow.concurrency : undefined
      expect(concurrency?.['cancel-in-progress'], `${file} must not unconditionally cancel master push runs`).toBe("${{ github.event_name != 'push' }}")
    }
  })
})

describe('Git hooks', () => {
  it('leaves frozen Agent Note sidecars to the archive verifier', () => {
    const lefthook = loadWorkflow('lefthook.yml')

    for (const hookName of ['pre-commit', 'pre-merge-commit']) {
      const hook = lefthook[hookName]
      if (!isRecord(hook) || !Array.isArray(hook.jobs)) {
        throw new TypeError(`lefthook must define ${hookName} jobs`)
      }
      const pairing: unknown = hook.jobs.find(
        (job: unknown) => isRecord(job) && job.name === 'translation pairing (staged records)',
      )

      expect(pairing).toMatchObject({ exclude: ['.agents/notes/archived/**'] })
    }
  })

  it('enforces human-only commit attribution on commit-msg and in PR workflows', () => {
    const lefthook = loadWorkflow('lefthook.yml')
    const commitMsg = lefthook['commit-msg']
    if (!isRecord(commitMsg) || !Array.isArray(commitMsg.jobs)) {
      throw new TypeError('lefthook must define commit-msg jobs')
    }
    expect(commitMsg.jobs.filter(isRecord)).toContainEqual(expect.objectContaining({
      name: 'human-only commit attribution',
      run: 'node_modules/.bin/tsx scripts/verify-human-attribution.ts --commit-msg {1}',
    }))

    const ci = loadWorkflow('.github/workflows/ci.yml')
    const prScope = workflowJob(ci, 'pr-scope')
    expect(prScope.permissions).toMatchObject({ contents: 'read', 'pull-requests': 'read' })
    const prScopeSteps = (prScope.steps as unknown[]).filter(isRecord)
    const attributionIndex = prScopeSteps.findIndex(step => step.name === 'Verify human-only commit and PR attribution')
    const scopeIndex = prScopeSteps.findIndex(step => step.id === 'scope')
    expect(attributionIndex).toBeGreaterThanOrEqual(0)
    expect(attributionIndex).toBeLessThan(scopeIndex)
    expect(prScopeSteps[attributionIndex]).toMatchObject({
      run: 'pnpm run verify-human-attribution --pr',
    })
    expect(prScopeSteps[attributionIndex]?.if).toBeUndefined()
    expect(prScopeSteps[attributionIndex]?.['continue-on-error']).toBeUndefined()

    const prAttribution = loadWorkflow('.github/workflows/pr-attribution.yml')
    const pullRequestEvent = workflowEvent(prAttribution, 'pull_request')
    expect(pullRequestEvent.types).toEqual(['opened', 'edited', 'synchronize', 'reopened', 'labeled', 'unlabeled'])
    expect(prAttribution.permissions).toMatchObject({ contents: 'read', 'pull-requests': 'read' })
    const job = workflowJob(prAttribution, 'human-attribution')
    const steps = (job.steps as unknown[]).filter(isRecord)
    const verifyStep = steps.find(step => step.name === 'Verify human-only commit and PR attribution')
    expect(verifyStep).toMatchObject({
      run: 'node scripts/verify-human-attribution.ts --pr',
    })
    expect(verifyStep?.if).toBeUndefined()
    expect(verifyStep?.['continue-on-error']).toBeUndefined()
  })
})

function loadWorkflow(path: string): Record<string, unknown> {
  const workflow: unknown = yaml.load(readFileSync(resolve(root, path), 'utf8'))
  if (!isRecord(workflow)) throw new TypeError(`${path} must define a workflow`)
  return workflow
}

function workflowEvent(workflow: Record<string, unknown>, event: string): Record<string, unknown> {
  if (!isRecord(workflow.on) || !isRecord(workflow.on[event])) {
    throw new TypeError(`workflow must define the ${event} event`)
  }
  return workflow.on[event]
}

function workflowJob(workflow: Record<string, unknown>, job: string): Record<string, unknown> {
  if (!isRecord(workflow.jobs) || !isRecord(workflow.jobs[job])) {
    throw new TypeError(`workflow must define the ${job} job`)
  }
  return workflow.jobs[job]
}

function expectExternalCapacityExpression(value: unknown, external: string, portable: string): void {
  expect(typeof value).toBe('string')
  if (typeof value !== 'string') throw new TypeError('capacity expression must be a string')
  expect(value).toContain('DSH_CI_ENTERPRISE_RUNNERS_ENABLED')
  expect(value).toContain(`&& '${external}'`)
  expect(value).toContain(`|| '${portable}'`)
}

const browserEvidenceOwners = [
  {
    job: 'web-verification',
    artifact: 'web-failure-evidence-${{ github.run_attempt }}',
    condition: "failure() && (needs.pr-scope.outputs.snapshot_mode == 'focused' || needs.pr-scope.outputs.snapshot_mode == 'full')",
    consumers: ['Run focused web verification', 'Run full web verification'],
  },
  {
    job: 'full-audit',
    artifact: 'full-audit-failure-evidence-${{ github.run_attempt }}',
    condition: 'failure() || cancelled()',
    consumers: ['Run full Linux audit'],
  },
  {
    job: 'web-snapshot-sweep',
    artifact: 'web-sweep-failure-evidence-${{ github.run_attempt }}',
    condition: 'failure() || cancelled()',
    consumers: ['Run the consumer inventory with the browser snapshot'],
  },
  {
    job: 'web-snapshot-sweep-shards',
    artifact: 'web-sweep-failure-evidence-shard-${{ strategy.job-index }}-${{ github.run_attempt }}',
    condition: 'failure() || cancelled()',
    consumers: ['Run web browser snapshot shard (${{ matrix.shard }})'],
  },
  {
    job: 'web-admin-sweep',
    artifact: 'web-admin-sweep-failure-evidence-${{ matrix.engine }}-${{ github.run_attempt }}',
    condition: 'failure() || cancelled()',
    consumers: ['Run Admin and Gateway entry sweep (${{ matrix.engine }})'],
  },
] as const
type BrowserEvidenceOwner = typeof browserEvidenceOwners[number]

function assertBrowserFailureEvidence(workflow: unknown, owner: BrowserEvidenceOwner): void {
  if (!isRecord(workflow)) throw new TypeError('workflow must be an object')
  const job = workflowJob(workflow, owner.job)
  if (!Array.isArray(job.steps)) throw new TypeError(`${owner.job} must define steps`)
  const steps = job.steps.filter(isRecord)
  const index = steps.findIndex(step => step.name === 'Upload browser failure evidence')
  expect(index).toBeGreaterThanOrEqual(0)
  for (const consumer of owner.consumers) {
    const consumerIndex = steps.findIndex(step => step.name === consumer)
    expect(consumerIndex).toBeGreaterThanOrEqual(0)
    expect(consumerIndex).toBeLessThan(index)
  }
  const uploader = steps[index]!
  expect(uploader.uses).toBe('actions/upload-artifact@v7')
  expect(uploader.if).toBe(owner.condition)
  expect(uploader.with).toMatchObject({
    name: owner.artifact,
    path: '.artifacts/',
    'include-hidden-files': true,
    'if-no-files-found': 'warn',
    'retention-days': 14,
  })
}

function assertWorkflowPreflight(workflow: unknown): void {
  if (!isRecord(workflow)) throw new TypeError('workflow must be an object')
  const scope = workflowJob(workflow, 'pr-scope')
  if (!Array.isArray(scope.steps)) throw new TypeError('pr-scope must define steps')
  const steps = scope.steps.filter(isRecord)
  const install = steps.findIndex(step => step.name === 'Install scope classifier runtime')
  const cohorts = steps.findIndex(step => step.name === 'Verify dependency cohorts before lane selection')
  const contracts = steps.findIndex(step => step.name === 'Validate workflow contracts before lane selection')
  const selection = steps.findIndex(step => step.id === 'scope')
  expect(install).toBeGreaterThanOrEqual(0)
  expect(cohorts).toBeGreaterThan(install)
  expect(contracts).toBeGreaterThan(cohorts)
  expect(selection).toBeGreaterThan(contracts)
  expect(steps[contracts]).toMatchObject({
    name: 'Validate workflow contracts before lane selection',
    run: 'pnpm exec vitest run scripts/ci-workflow.spec.ts scripts/ci-pr-proofs.spec.ts scripts/e2e-tier-separation.spec.ts scripts/verify-pr-results.spec.ts',
  })
  expect(steps[contracts]?.if).toBeUndefined()
  expect(steps[contracts]?.['continue-on-error']).toBeUndefined()
}

function assertInstalledNodePtyInstallCommand(workflow: unknown): void {
  if (!isRecord(workflow) || !isRecord(workflow.jobs)) throw new TypeError('Python wheel builder must define jobs')
  const build = workflowJob(workflow, 'build')
  if (!Array.isArray(build.steps)) throw new TypeError('Python wheel builder build must define steps')
  const step = build.steps.filter(isRecord).find(entry => entry.name === 'Rebuild Linux node-pty against manylinux 2.28')
  if (step === undefined || typeof step.run !== 'string') {
    throw new TypeError('Python wheel builder build must define the manylinux node-pty rebuild')
  }
  expect(step.run).toContain('npm_config_build_from_source=true pnpm --config.verify-deps-before-run=false run install')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
