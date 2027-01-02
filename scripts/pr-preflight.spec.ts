import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveOxlintInvocation } from './run-oxlint.ts'
import { gatesForMode } from './run-gates.ts'
import { planPrPreflight, runPrPreflight, type PrPreflightReport } from './pr-preflight.ts'

const repository = resolve(import.meta.dirname, '..')
const cli = resolve(import.meta.dirname, 'pr-preflight.ts')
const tsx = createRequire(import.meta.url).resolve('tsx/cli')
const roots: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function write(root: string, path: string, data: unknown): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n')
}
function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}
function commit(root: string): string {
  git(root, 'add', '.')
  git(root, 'commit', '-qm', 'fixture')
  return git(root, 'rev-parse', 'HEAD')
}

function fixture(): { root: string; base: string } {
  const root = mkdtempSync(join(tmpdir(), 'pr-preflight-'))
  roots.push(root)
  git(root, 'init', '-q')
  git(root, 'config', 'user.name', 'Preflight fixture')
  git(root, 'config', 'user.email', 'preflight@example.invalid')
  git(root, 'config', 'commit.gpgsign', 'false')
  const hooks = join(root, '.git/empty-hooks')
  mkdirSync(hooks)
  git(root, 'config', 'core.hooksPath', hooks)
  write(root, '.gitignore', 'node_modules\n.artifacts/\n')
  mkdirSync(join(root, 'packages'))
  const scripts = Object.fromEntries(Object.keys((JSON.parse(readFileSync(join(repository, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts)
    .map(name => [name, 'node scripts/product-check.mjs']))
  write(root, 'package.json', { type: 'module', scripts })
  write(root, 'scripts/product-check.mjs', "import {writeFileSync} from 'node:fs'; writeFileSync('.product-check-ran', 'unexpected')\n")
  const policy = JSON.parse(readFileSync(join(repository, 'scripts/ci-consumer-relations.json'), 'utf8')) as {
    lanes: Record<string, { manifest: string; scripts: string[]; workflow: string; jobs: string[]; sources: string[] }>
  }
  write(root, 'scripts/ci-consumer-relations.json', policy)
  const workflows = new Map<string, Record<string, unknown>>()
  for (const lane of Object.values(policy.lanes)) {
    if (lane.manifest !== 'package.json') write(root, lane.manifest, { scripts: Object.fromEntries(lane.scripts.map(script => [script, 'node -e "void 0"'])) })
    const jobs = workflows.get(lane.workflow) ?? {}
    for (const job of lane.jobs) jobs[job] = { steps: [{ uses: 'pnpm/action-setup@v6.0.9' }] }
    workflows.set(lane.workflow, jobs)
    for (const path of lane.sources) if (!existsSync(join(root, path))) write(root, path, '// fixture entry\n')
  }
  for (const [path, jobs] of workflows) write(root, path, { jobs })
  for (const file of ['release.yml', 'release-vendor.yml', 'landlock-run.yml', 'sandbox.yml', 'e2e.yml', 'pi-ai-provider-e2e.yml']) {
    write(root, `.github/workflows/${file}`, readFileSync(join(repository, '.github/workflows', file), 'utf8'))
  }
  // The fixture supplies only mechanical check commands; product checks expose accidental execution.
  for (const path of [
    'scripts/ci-consumer-relations.ts', 'scripts/run-web-snapshots.ts', 'scripts/verify-translation-pairing.ts',
    'scripts/gen-tsconfig-paths.ts', 'scripts/gen-third-party-notices.ts', 'scripts/gen-cordis-catalog.ts',
    'scripts/gen-cordis-inspect-catalog.ts', 'scripts/gen-config-catalog.ts', 'scripts/gen-client-catalog.ts',
    'scripts/gen-tool-catalog.ts', 'scripts/gen-persistence-catalog.ts', 'scripts/gen-session-format-catalog.ts',
    'scripts/gen-plugin-packages.ts', 'scripts/gen-dependency-catalog.ts', 'scripts/gen-workflow-guest.ts',
    'scripts/gen-doc-graphs.ts', 'scripts/gen-module-graph.ts', 'scripts/run-oxlint.ts',
    'scripts/verify-no-unknown-casts.ts', 'scripts/verify-export-jsdoc.ts', 'scripts/check-workspace-constraints.ts',
    'scripts/verify-coverage-exclusions.ts', 'scripts/verify-test-honesty.ts', 'scripts/verify-release-migrations.ts',
    'scripts/verify-agent-note-format.ts', 'scripts/verify-agent-note-classification.ts',
  ]) {
    write(root, path, "process.stdout.write('mechanical check\\n')\n")
  }
  write(root, 'scripts/web-test-policy.json', { version: 1, groups: ['smoke', 'conversation'],
    scenarios: { 'smoke.e2e.ts': 'smoke', 'subject.e2e.ts': 'conversation' }, packages: {}, sharedInputs: {}, fullPrefixes: [], webInfraPrefixes: [],
    smokeScenarios: ['smoke.e2e.ts'], unknown: 'full' })
  write(root, 'apps/web/tests/smoke.e2e.ts', '// smoke\n')
  write(root, 'apps/web/tests/subject.e2e.ts', "const golden = 'snapshots/subject'; const aria = 'expected/subject/screen.aria.md'\n")
  write(root, 'scripts/translation-pairing.manifest.json', { excluded: [] })
  write(root, 'docs/guide.md', '# Guide\n')
  write(root, 'docs/guide.zh.md', '# 指南\n')
  write(root, 'docs/guide.i18n.yaml', 'fixture record\n')
  const base = commit(root)
  return { root, base }
}

function invoke(root: string, args: string[]) {
  // The fixture owns the Git state. The CLI imports workspace sources even before a Host build.
  return spawnSync(process.execPath, [tsx, '--tsconfig', join(repository, 'tsconfig.json'), cli, ...args], { cwd: root, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env }, maxBuffer: 8 * 1024 * 1024 })
}
function plan(base: string, root: string): PrPreflightReport {
  return planPrPreflight(base, root, {})
}
function state(root: string): { head: string; index: string; status: string } {
  return { head: git(root, 'rev-parse', 'HEAD'), index: readFileSync(join(root, '.git/index')).toString('base64'), status: git(root, 'status', '--porcelain=v2', '-z') }
}

describe('local PR preflight', () => {
  it('selects one migration check for a deleted SQL file and an untracked replacement', { timeout: 60_000 }, () => {
    const { root } = fixture()
    symlinkSync(join(repository, 'node_modules'), join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
    const old = 'gateway/deploy/postgres/migrations/001_old.sql'
    write(root, old, 'SELECT 1;\n')
    const base = commit(root)
    rmSync(join(root, old))
    for (const replacement of [false, true]) {
      if (replacement) write(root, 'gateway/deploy/node-content/migrations/001_new.sql', 'SELECT 2;\n')
      const { report } = runPrPreflight(['--base', base, '--check'], root)
      expect(report.diagnostics).toEqual([])
      expect(report.executedChecks.filter(check => check.id === 'release-migrations')).toHaveLength(1)
    }
  })

  it('selects test honesty for the replay corpus without a conventional test suffix', { timeout: 60_000 }, () => {
    const { root, base } = fixture()
    symlinkSync(join(repository, 'node_modules'), join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
    write(root, 'scripts/session-snapshot-corpus.corpus.ts', 'it.skip("case", fn)')
    const { report } = runPrPreflight(['--base', base, '--check'], root)
    expect(report.diagnostics).toEqual([])
    expect(report.executedChecks.map(check => check.id)).toContain('test-honesty')
  })

  it('identifies untracked keyless smoke tests that would land in the provider suite', () => {
    const { root, base } = fixture()
    const path = 'apps/cli/tests/alternate/keyless-smoke.e2e.ts'
    write(root, path, "const env = { DEEPSEEK_API_KEY: 'fixture-no-call' }\n")
    expect(planPrPreflight(base, root).diagnostics).toContainEqual(expect.objectContaining({
      code: 'unrouted-keyless-suite', path,
    }))
  })

  it('requires an explicit unambiguous base through the actual CLI', { timeout: 30_000 }, () => {
    const { root } = fixture()
    for (const args of [[], ['--base', 'absent'], ['--base', 'HEAD', '--check', '--fix-generated']]) {
      const before = state(root)
      const result = invoke(root, args)
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('pr-preflight:')
      expect(state(root)).toEqual(before)
    }
  })

  it('includes committed, staged, unstaged and untracked inputs without changing repository state', () => {
    const { root, base } = fixture()
    write(root, 'committed-runtime.unknown', 'committed\n')
    commit(root)
    write(root, 'staged-runtime.unknown', 'staged\n')
    git(root, 'add', 'staged-runtime.unknown')
    write(root, 'docs/guide.md', '# Revised guide\n')
    write(root, 'untracked-runtime.unknown', 'untracked\n')
    const before = state(root)
    const report = plan(base, root)
    expect(report.scope.paths).toMatchObject({ committed: ['committed-runtime.unknown'], staged: ['staged-runtime.unknown'], unstaged: ['docs/guide.md'], untracked: ['untracked-runtime.unknown'] })
    expect(report.paths).toEqual(['committed-runtime.unknown', 'docs/guide.md', 'staged-runtime.unknown', 'untracked-runtime.unknown'])
    expect(report.runtimeSelection).toMatchObject({ reason: 'full', coverageMode: 'full' })
    const coverage = report.requiredCommands.find(command => command.id === 'coverage')
    expect(coverage?.args).toEqual(['run', 'check:ci:coverage'])
    expect(coverage?.env).toEqual({})
    expect(report.validation).toEqual({ mechanical: 'not-run', productChecks: 'not-run' })
    expect(report.localEvidence.reusable).toBe(false)
    expect(state(root)).toEqual(before)
  })

  it('feeds the scoped coverage planner the resolved base and only runtime packages', () => {
    const { root, base: mergeBase } = fixture()
    const base = git(root, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'divergent base')
    git(root, 'branch', 'preflight-base', base)
    write(root, 'packages/util/timeout/src/index.ts', 'export const limit = 1\r\n')
    for (const name of ['docs/testing', 'packages/util/other/tests/guide']) {
      write(root, name + '.md', '# Guide\n')
      write(root, name + '.zh.md', '# 指南\n')
      write(root, name + '.i18n.yaml', 'fixture record\n')
    }
    commit(root)
    const report = planPrPreflight('refs/heads/preflight-base', root, { DSH_INCREMENTAL_BASE: 'wrong', DSH_SCOPED_PACKAGES: 'wrong' })
    expect(report.scope.resolved).toMatchObject({ baseSha: base, mergeBaseSha: mergeBase })
    expect(report.diagnostics).toEqual([])
    const command = report.requiredCommands.find(item => item.id === 'coverage')
    expect(command?.args).toEqual(['run', 'check:ci:coverage:scoped'])
    expect(command?.env.DSH_SCOPED_PACKAGES).toBe('["util/timeout"]')
    try {
      vi.stubEnv('npm_execpath', '/fixture/pnpm.cjs')
      vi.stubEnv('DSH_INCREMENTAL_BASE', undefined)
      vi.stubEnv('DSH_SCOPED_PACKAGES', command?.env.DSH_SCOPED_PACKAGES)
      expect(() => gatesForMode('ci-coverage-scoped')).toThrow('DSH_INCREMENTAL_BASE')
      vi.stubEnv('DSH_INCREMENTAL_BASE', command?.env.DSH_INCREMENTAL_BASE)
      const gates = gatesForMode('ci-coverage-scoped')
      expect(gates.find(gate => gate.id === 'coverage')?.args).toContain('packages/util/timeout/tests')
      expect(gates.find(gate => gate.id === 'coverage-incremental')?.args.at(-1)).toBe(base)
    } finally {
      vi.unstubAllEnvs()
    }
    expect(existsSync(join(root, '.product-check-ran'))).toBe(false)
  })

  it('distinguishes uncommitted inputs from committed test-only scoped coverage', () => {
    const { root, base } = fixture()
    write(root, 'packages/util/timeout/tests/index.spec.ts', 'export {}\n')
    const dirty = plan(base, root)
    expect(dirty.scope.paths.committed).toEqual([])
    const command = dirty.requiredCommands.find(item => item.id === 'coverage')
    expect(command?.env).toEqual({ DSH_INCREMENTAL_BASE: base, DSH_SCOPED_PACKAGES: '["util/timeout"]' })
    expect(command?.reason).toContain('Uncommitted')
    commit(root)
    const clean = plan(base, root)
    expect(clean.runtimeSelection?.changedSourceFiles).toEqual([])
    const coverage = clean.requiredCommands.find(item => item.id === 'coverage')
    expect(coverage?.env).toEqual({ DSH_INCREMENTAL_BASE: base, DSH_SCOPED_PACKAGES: '["util/timeout"]' })
    expect(coverage?.reason).toContain('base...HEAD')
    expect(coverage?.reason).not.toContain('Uncommitted')
    expect(clean.validation.productChecks).toBe('not-run')

    const source = 'packages/util/brand/src/index.ts'
    write(root, source, 'export const brand = 1\n')
    git(root, 'add', source)
    write(root, source, 'export const brand = 2\n')
    const mixed = plan(base, root)
    expect(mixed.scope.paths).toMatchObject({ staged: [source], unstaged: [source] })
    const selected = mixed.requiredCommands.find(item => item.id === 'coverage')
    expect(selected?.reason).toContain('Uncommitted')
    expect(selected?.env.DSH_SCOPED_PACKAGES).toBe('["util/brand","util/timeout"]')
  })

  it('keeps documentation-only paths narrow and reports complete named pairs', () => {
    const { root, base } = fixture()
    write(root, 'docs/guide.md', '# Revised guide\n')
    const report = plan(base, root)
    expect(report.diagnostics).toEqual([])
    expect(report.runtimeSelection).toMatchObject({ reason: 'docs-only', coverageMode: 'skip', windowsMode: 'skip' })
    expect(report.requiredCommands.map(command => command.id)).not.toContain('coverage')
    expect(report.translationPairs).toEqual([{ source: 'docs/guide.md', zh: 'docs/guide.zh.md', meta: 'docs/guide.i18n.yaml', missing: [] }])
  })

  it('checks the workflow guest when the bundled model entry changes, including import ordering', () => {
    const { root, base } = fixture()
    write(root, 'packages/client/ui-sample/src/index.ts', 'export const sample = 1\n')
    expect(plan(base, root).generated.map(item => item.id)).not.toContain('workflow-guest')
    write(root, 'packages/llm/llm/src/index.ts', "export * from './discovery.ts'\n")
    expect(plan(base, root).generated.map(item => item.id)).toContain('workflow-guest')
  })

  it('reports all missing entries and scripts together rather than stopping at the first consumer', () => {
    const { root, base } = fixture()
    rmSync(join(root, 'gateway/tests/runtime-api.spec.ts'))
    rmSync(join(root, 'gateway/tests/server.spec.ts'))
    rmSync(join(root, 'docs/guide.zh.md'))
    write(root, 'docs/guide.md', '# Changed guide\n')
    const manifest = JSON.parse(readFileSync(join(root, 'gateway/package.json'), 'utf8')) as { scripts: Record<string, string> }
    delete manifest.scripts.typecheck
    delete manifest.scripts.test
    write(root, 'gateway/package.json', manifest)
    const report = plan(base, root)
    expect(report.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'missing-entry', path: 'gateway/tests/runtime-api.spec.ts' }),
      expect.objectContaining({ code: 'missing-entry', path: 'gateway/tests/server.spec.ts' }),
      expect.objectContaining({ code: 'missing-script', message: 'Missing public script typecheck.' }),
      expect.objectContaining({ code: 'missing-script', message: 'Missing public script test.' }),
      expect.objectContaining({ code: 'missing-translation-pair', path: 'docs/guide.zh.md' }),
    ]))
  })

  it('rejects nested missing scripts and missing mechanical entries through the real CLI', { timeout: 30_000 }, () => {
    const { root, base } = fixture()
    write(root, 'docs/guide.md', '# Changed guide\n')
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
    manifest.scripts['test:docs'] = 'npm run nonexistent-doc-check'
    write(root, 'package.json', manifest)
    rmSync(join(root, 'scripts/verify-translation-pairing.ts'))
    const result = invoke(root, ['--base', base])
    expect(result.status).toBe(1)
    const report = JSON.parse(result.stdout) as PrPreflightReport
    expect(report.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'missing-script', message: 'Missing public script nonexistent-doc-check.' }),
      expect.objectContaining({ code: 'missing-entry', path: 'scripts/verify-translation-pairing.ts' }),
    ]))
    expect(existsSync(join(root, '.product-check-ran'))).toBe(false)
  })

  it('keeps browser-only expectations out of the consumer plan until runtime inputs change', () => {
    const { root, base } = fixture()
    write(root, 'apps/web/tests/expected/subject/screen.aria.md', 'changed\n')
    const report = plan(base, root)
    expect(report.runtimeSelection).toMatchObject({ runExpensive: false, snapshotMode: 'focused' })
    const web = report.requiredCommands.find(command => command.id === 'web')
    expect(JSON.parse(web?.env.DSH_WEB_SCENARIOS ?? 'null')).toEqual(['smoke.e2e.ts', 'subject.e2e.ts'])
    expect(report.requiredCommands.map(command => command.id)).not.toContain('consumers')
    write(root, 'apps/web/src/main.ts', 'export {}\n')
    const runtime = plan(base, root)
    expect(runtime.runtimeSelection?.runExpensive).toBe(true)
    expect(runtime.requiredCommands.map(command => command.id)).toContain('consumers')
  })

  it('prints the literal Web expectation path and its owner in a real Git summary', { timeout: 30_000 }, () => {
    const { root, base } = fixture()
    const file = 'apps/web/tests/expected/subject/中文.aria.md'
    git(root, 'config', 'core.quotePath', 'true')
    write(root, file, 'updated\n')
    commit(root)
    const result = execFileSync(process.execPath, [tsx, resolve(import.meta.dirname, 'summarize-expected-changes.ts'), '--base', base], {
      cwd: root, encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: '' },
    })
    expect(result).toContain(`| ${file} | subject.e2e.ts |`)
  })

  it('uses exact browser owners and smoke scenarios from the shared selector', () => {
    const { root, base } = fixture()
    write(root, 'apps/web/tests/snapshots/subject/output.md', 'changed expected output\n')
    const report = plan(base, root)
    expect(report.runtimeSelection?.snapshotMode).toBe('focused')
    const web = report.requiredCommands.find(command => command.id === 'web')
    expect(JSON.parse(web?.env.DSH_WEB_SCENARIOS ?? 'null')).toEqual(['smoke.e2e.ts', 'subject.e2e.ts'])
  })

  it('checks mechanical inputs without executing product checks or recording translations', { timeout: 30_000 }, () => {
    const { root, base } = fixture()
    symlinkSync(join(repository, 'node_modules'), join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
    write(root, 'docs/guide.md', '# Revised guide\n')
    const before = state(root)
    const record = readFileSync(join(root, 'docs/guide.i18n.yaml'), 'utf8')
    const result = invoke(root, ['--base', base, '--check'])
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    const report = JSON.parse(result.stdout) as PrPreflightReport
    expect(report.validation).toEqual({ mechanical: 'passed', productChecks: 'not-run' })
    expect(report.executedChecks.map(check => check.id)).toEqual(['consumer-references', 'translation-pairing'])
    expect(existsSync(join(root, '.product-check-ran'))).toBe(false)
    expect(readFileSync(join(root, 'docs/guide.i18n.yaml'), 'utf8')).toBe(record)
    expect(state(root)).toEqual(before)
  })

  it('uses candidate selection by default in a fresh worktree without requiring historical migration baselines', () => {
    const { root, base } = fixture()
    write(root, 'docs/guide.md', '# Revised guide\n')
    const report = planPrPreflight(base, root, {})
    expect(report.diagnostics).toEqual([])
    expect(report.selectionPlans).toMatchObject({ policy: 'candidate',
      executionSource: 'candidate', candidate: { reason: 'docs-only', coverageMode: 'skip' }, execution: { coverageMode: 'skip' } })
    expect(report.runtimeSelection).toEqual(report.selectionPlans?.execution)
    expect(report.requiredCommands.some(command => command.id === 'coverage')).toBe(false)
  })

  it('rejects a stale generated alias, then repairs only the registered output when explicitly requested', { timeout: 30_000 }, () => {
    const { root } = fixture()
    symlinkSync(join(repository, 'node_modules'), join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
    write(root, 'packages/util/probe/package.json', { name: '@deepseek-ai/dsh-probe' })
    write(root, 'packages/util/probe/src/index.ts', 'export const probe = true\n')
    write(root, 'tsconfig.base.json', '{\n  "compilerOptions": {\n    "paths": {\n      // BEGIN generated package aliases — pnpm run gen-tsconfig-paths\n      // END generated package aliases\n    }\n  }\n}\n')
    const source = readFileSync(join(repository, 'scripts/gen-tsconfig-paths.ts'), 'utf8')
    write(root, 'scripts/gen-tsconfig-paths.ts', source)
    const base = commit(root)
    write(root, 'scripts/gen-tsconfig-paths.ts', source + '\n// fixture input changed\n')
    const index = readFileSync(join(root, '.git/index')).toString('base64')
    const refused = invoke(root, ['--base', base, '--check'])
    expect(refused.status).toBe(1)
    const failed = JSON.parse(refused.stdout) as PrPreflightReport
    expect(failed.generated).toEqual([expect.objectContaining({ id: 'tsconfig-paths', status: 'failed' })])
    const repaired = invoke(root, ['--base', base, '--fix-generated'])
    expect(repaired.stderr).toBe('')
    expect(repaired.status).toBe(0)
    const report = JSON.parse(repaired.stdout) as PrPreflightReport
    expect(report.repairedGenerators.map(result => result.id)).toEqual(['tsconfig-paths'])
    expect(report.generated).toEqual([expect.objectContaining({ id: 'tsconfig-paths', status: 'passed' })])
    expect(report.scope.paths.unstaged).toContain('tsconfig.base.json')
    expect(readFileSync(join(root, 'tsconfig.base.json'), 'utf8')).toContain('@deepseek-ai/dsh-probe')
    expect(readFileSync(join(root, '.git/index')).toString('base64')).toBe(index)
    expect(existsSync(join(root, '.product-check-ran'))).toBe(false)
  })

  it.each([undefined, 'true', '1'])('runs mechanical checks with filtered typed-lint targets when CI=%s', { timeout: 120_000 }, (ci) => {
    vi.stubEnv('CI', ci)
    const { root } = fixture()
    symlinkSync(join(repository, 'node_modules'), join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
    write(root, 'packages/client/ui-sample/src/index.ts', 'export const sample = 1\n')
    write(root, 'packages/client/ui-sample/tests/sample.spec.ts', 'export const testSample = 1\n')
    write(root, 'packages/client/ui-sample/package.json', { name: '@deepseek-ai/dsh-ui-sample' })
    write(root, 'vendor/cordis/src/fiber.ts', 'export class Fiber {}\n')
    write(root, '.agents/notes/implemented/process/2026-12-06-sample.md', '# Agent Note: sample\n')
    write(root, '.agents/notes/implemented/process/2026-12-06-sample.zh.md', '# Agent Note: sample\n')
    write(root, '.agents/notes/implemented/process/2026-12-06-sample.i18n.yaml', 'fixture\n')
    // Record invoked args in a marker file so we verify exact typed-lint target filtering.
    write(root, 'scripts/run-oxlint.ts', "import { writeFileSync } from 'node:fs'\nwriteFileSync('.oxlint-args.json', JSON.stringify(process.argv.slice(2)))\n")
    const base = commit(root)
    write(root, 'packages/client/ui-sample/src/index.ts', 'export const sample = 2\n')
    write(root, 'packages/client/ui-sample/tests/sample.spec.ts', 'export const testSample = 2\n')
    write(root, 'packages/client/ui-sample/package.json', { name: '@deepseek-ai/dsh-ui-sample', version: '0.0.1' })
    write(root, 'vendor/cordis/src/fiber.ts', 'export class Fiber { generation = 1 }\n')
    write(root, '.agents/notes/implemented/process/2026-12-06-sample.md', '# Agent Note: sample revised\n')

    const { report, exitCode } = runPrPreflight(['--base', base, '--check'], root)
    expect(exitCode).toBe(0)
    expect(report.generated.map(item => item.id)).toEqual(expect.arrayContaining([
      'tsconfig-paths', 'third-party-notices', 'cordis-catalog', 'cordis-inspect-catalog',
      'config-catalog', 'client-catalog', 'persistence-catalog', 'plugin-packages', 'doc-graphs', 'module-graph',
    ]))
    expect(report.executedChecks.map(check => check.id)).toEqual(expect.arrayContaining([
      'typed-lint', 'no-unknown-casts', 'export-jsdoc', 'workspace-constraints',
      'coverage-exclusions', 'test-honesty', 'agent-note-format', 'agent-note-classification',
    ]))
    const lintArgs = JSON.parse(readFileSync(join(root, '.oxlint-args.json'), 'utf8')) as string[]
    const severity = '--report-unused-disable-directives-severity=error'
    if (ci === undefined) expect(lintArgs[0]).toBe(severity)
    else expect(lintArgs).not.toContain(severity)
    const resolved = resolveOxlintInvocation(lintArgs, { CI: ci })
    expect(resolved.args.filter(arg => arg.startsWith('--report-unused-disable-directives'))).toEqual([severity])
    expect(lintArgs).toContain('packages/client/ui-sample/src/index.ts')
    expect(lintArgs).toContain('packages/client/ui-sample/tests/sample.spec.ts')
    expect(lintArgs).not.toContain('vendor/cordis/src/fiber.ts')
  })

  it('repairs stale catalog generators and prunes retired unknown-cast baseline entries in --fix-generated', { timeout: 120_000 }, () => {
    const { root } = fixture()
    symlinkSync(join(repository, 'node_modules'), join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
    write(root, 'scripts/gen-cordis-api.ts', 'export const api = 1\n')
    write(root, 'scripts/no-unknown-casts.baseline.json', '{}\n')
    write(root, 'scripts/verify-no-unknown-casts.ts', [
      "import { existsSync, writeFileSync } from 'node:fs'",
      "if (process.argv.includes('--prune')) { writeFileSync('.pruned', 'yes'); process.exit(0) }",
      "if (!existsSync('.pruned')) { console.error('verify-no-unknown-casts: remove retired baseline entries with pnpm run verify-no-unknown-casts --prune.'); process.exit(1) }",
    ].join('\n') + '\n')
    write(root, 'scripts/gen-cordis-catalog.ts', [
      "import { existsSync, writeFileSync } from 'node:fs'",
      "if (!process.argv.includes('--check')) { writeFileSync('.cordis-rebuilt', 'yes'); process.exit(0) }",
      "if (!existsSync('.cordis-rebuilt')) { console.error('stale cordis catalog'); process.exit(1) }",
    ].join('\n') + '\n')
    const base = commit(root)
    write(root, 'scripts/gen-cordis-api.ts', 'export const api = 2\n')
    write(root, 'scripts/no-unknown-casts.baseline.json', '{"retired":true}\n')

    const checked = runPrPreflight(['--base', base, '--check'], root)
    expect(checked.exitCode).toBe(1)
    expect(checked.report.generated.map(item => item.id)).toEqual(['cordis-catalog'])

    const fixed = runPrPreflight(['--base', base, '--fix-generated'], root)
    expect(fixed.exitCode).toBe(0)
    expect(fixed.report.repairedGenerators.map(item => item.id)).toContain('cordis-catalog')
    expect(fixed.report.repairedGenerators.map(item => item.id)).toContain('no-unknown-casts')
    expect(fixed.report.validation.mechanical).toBe('passed')
  })

  it('marks gateway/test:postgres as local when HGW_TEST_DATABASE_URL is configured and ci otherwise', () => {
    const { root, base } = fixture()
    write(root, 'gateway/src/runtime-api.ts', '// changed gateway\n')
    const withoutDb = planPrPreflight(base, root, {})
    expect(withoutDb.requiredCommands.find(command => command.id === 'gateway/test:postgres')).toMatchObject({ owner: 'ci' })
    const withDb = planPrPreflight(base, root, { HGW_TEST_DATABASE_URL: 'postgres://localhost/test' })
    expect(withDb.requiredCommands.find(command => command.id === 'gateway/test:postgres')).toMatchObject({ owner: 'local' })
  })
})
