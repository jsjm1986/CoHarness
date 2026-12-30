import { copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { deriveReplayScript, parseSessionLog } from '@deepseek-ai/dsh-llm-replay'
import { loadWebRecordingPolicy } from './ci-pr-scope.ts'
import { inspectWebFixtures } from './verify-web-fixtures.ts'
import { loadWebTestPolicy } from './web-test-policy.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture(): string {
  const root = mkdtempSync(resolve(tmpdir(), 'web-fixture-preflight-'))
  roots.push(root)
  for (const directory of ['scripts', 'apps/web/tests/snapshots/one', 'apps/web/tests/snapshots/two']) {
    mkdirSync(resolve(root, directory), { recursive: true })
  }
  writeFileSync(resolve(root, 'apps/web/tests/one.e2e.ts'), "const fixture = 'snapshots/one/session.jsonl'\n")
  writeFileSync(resolve(root, 'apps/web/tests/two.e2e.ts'), "const fixture = 'snapshots/two/session.jsonl'\n")
  const existing = Object.keys(loadWebTestPolicy(resolve(import.meta.dirname, '..')).scenarios)
  for (const scenario of existing) {
    const target = resolve(root, 'apps/web/tests', scenario)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, '')
  }
  writeFileSync(resolve(root, 'scripts/web-test-policy.json'), JSON.stringify({
    version: 1, groups: ['shell'], scenarios: {
      ...Object.fromEntries(existing.map(scenario => [scenario, 'shell'])),
      'one.e2e.ts': 'shell', 'two.e2e.ts': 'shell',
    },
    packages: {}, sharedInputs: {}, fullPrefixes: [], webInfraPrefixes: [], smokeScenarios: ['one.e2e.ts'], unknown: 'full',
  }))
  return root
}

const header = JSON.stringify({
  type: 'session', version: 4, id: 'fixture', createdAt: 0,
  cwd: '/fixture', isSeeded: false, delegationDepth: 0,
}) + '\n'

const acp = 'examples/acp-agent/tests/snapshots'

function cli(root: string, ...args: string[]) {
  return spawnSync(process.execPath, [
    '--import', 'tsx/esm', resolve(import.meta.dirname, 'verify-web-fixtures.ts'), '--root', root, ...args,
  ], { cwd: resolve(import.meta.dirname, '..'), encoding: 'utf8' })
}

describe('browser fixture admission preflight', { timeout: 30_000 }, () => {
  it.each([
    ['forge-review-responsive.e2e.ts', 'seeded-history/seed.jsonl'],
    ['lab-sidechat.e2e.ts', 'seeded-history/seed.jsonl'],
    ['mods-band-responsive.e2e.ts', 'seeded-history/seed.jsonl'],
    ['composer-status-layout.e2e.ts', 'live-interactions/session.jsonl'],
  ])('requires the repository-relative recording opened by %s even with the directory present', (scenario, recording) => {
    const root = fixture()
    const tests = 'apps/web/tests/'
    const input = tests + 'snapshots/' + recording
    const original = resolve(import.meta.dirname, '..')
    copyFileSync(resolve(original, tests, scenario), resolve(root, tests, scenario))
    mkdirSync(dirname(resolve(root, input)), { recursive: true })
    expect(inspectWebFixtures(root, [scenario])).toEqual({
      files: [], problems: [{ path: input, message: `missing recorded input referenced by ${scenario}` }],
    })
    copyFileSync(resolve(original, input), resolve(root, input))
    expect(inspectWebFixtures(root, [scenario])).toEqual({ files: [input], problems: [] })
    writeFileSync(resolve(root, input), '{broken\n')
    expect(inspectWebFixtures(root, [scenario]).problems).toEqual([
      { path: input, message: expect.stringContaining('invalid JSONL header') },
    ])
  })

  it.each([
    ['approval-composer.e2e.ts', 'approval-composer/session.jsonl'],
    ['goal-multi-turn-actions.e2e.ts', 'goal-multi-turn-actions/session.jsonl'],
    ['lifecycle-chrome.e2e.ts', 'lifecycle-chrome/session.jsonl'],
    ['live-interactions.e2e.ts', 'live-interactions/session.jsonl'],
    ['minimal-preset.snapshot.ts', 'minimal-preset/session.jsonl'],
    ['navigation-panes.e2e.ts', 'navigation-panes/seed.jsonl'],
    ['plan-control-row.e2e.ts', 'plan-narrow-viewport/session.jsonl'],
    ['plan-review.e2e.ts', 'plan-review/session.jsonl'],
    ['pwsh-terminal.e2e.ts', 'pwsh-terminal/seed.jsonl'],
    ['question-composer.e2e.ts', 'question-composer/session.jsonl'],
    ['steering.e2e.ts', 'steering/session.jsonl'],
    ['turn-tail-actions.e2e.ts', 'turn-tail-actions/session.jsonl'],
  ])('requires the split recording path used by %s independently of other readers', (scenario, recording) => {
    const original = resolve(import.meta.dirname, '..')
    const root = fixture()
    const tests = 'apps/web/tests/'
    const input = tests + 'snapshots/' + recording
    const admitted = inspectWebFixtures(original, [scenario])
    expect(admitted.problems).toEqual([])
    expect(admitted.files).toContain(input)
    copyFileSync(resolve(original, tests, scenario), resolve(root, tests, scenario))
    const sidecar = scenario === 'steering.e2e.ts' ? 'steer-all'
      : scenario === 'goal-multi-turn-actions.e2e.ts' ? 'goal-multi-turn-actions' : undefined
    if (sidecar) {
      const script = tests + 'snapshots/' + sidecar + '/replay.override.json'
      mkdirSync(dirname(resolve(root, script)), { recursive: true })
      copyFileSync(resolve(original, script), resolve(root, script))
    }
    for (const file of admitted.files) {
      mkdirSync(dirname(resolve(root, file)), { recursive: true })
      if (file !== input) copyFileSync(resolve(original, file), resolve(root, file))
    }
    expect(inspectWebFixtures(root, [scenario]).problems).toEqual([
      { path: input, message: `missing recorded input referenced by ${scenario}` },
    ])
    copyFileSync(resolve(original, input), resolve(root, input))
    expect(inspectWebFixtures(root, [scenario])).toEqual(admitted)
  })

  it.each([
    ['schedule-after', 'snapshots/web/schedule-catalog/session.v3.jsonl'],
    ['verify-on-host', 'snapshots/web/verify-on-host/session.v7.jsonl'],
    ['diff-context', 'apps/web/tests/snapshots/diff-bounded/session.v3.jsonl'],
  ])('requires the versioned recording read by %s even with the directory present', (name, path) => {
    const root = fixture()
    const base = resolve(import.meta.dirname, '..')
    const scenario = name + '.e2e.ts'
    const entry = 'apps/web/tests/' + scenario
    copyFileSync(resolve(base, entry), resolve(root, entry))
    const fixturePath = resolve(root, path)
    mkdirSync(dirname(fixturePath), { recursive: true })
    const inspect = () => inspectWebFixtures(root, [scenario])
    const selected = inspectWebFixtures(base, [scenario])
    expect(selected.problems).toEqual([])
    expect(selected.files).toContain(path)
    for (const other of [...selected.files, 'apps/web/tests/fixtures/diff-context/replay.override.json']) {
      if (other === path) continue
      mkdirSync(dirname(resolve(root, other)), { recursive: true })
      copyFileSync(resolve(base, other), resolve(root, other))
    }
    if (name === 'schedule-after') writeFileSync(resolve(dirname(fixturePath), 'session.v7.jsonl'), '{unused')
    expect(inspect().problems.map(problem => problem.path)).toEqual([path])
    writeFileSync(fixturePath, header)
    expect(inspect().problems).toEqual([{ path, message: expect.stringContaining('filename declares Session format') }])
    copyFileSync(resolve(base, path), fixturePath)
    expect(inspect()).toEqual(selected)
    if (name === 'diff-context') {
      const override = 'apps/web/tests/fixtures/diff-context/replay.override.json'
      writeFileSync(resolve(root, override), '{"patches":[{"at":500,"entry":{"kind":"hang"}}]}')
      expect(inspect().problems).toEqual([{ path: override, message: expect.stringContaining('out of range') }])
    }
  })

  it('distinguishes a pinned read from role selection through the same module URL', () => {
    const root = fixture()
    const tests = resolve(root, 'apps/web/tests')
    const folder = 'snapshots/web/owned/'
    const target = folder + 'session.v4.jsonl'
    const next = folder + 'session.v5.jsonl'
    mkdirSync(resolve(root, folder), { recursive: true })
    const source = `
      import { fileURLToPath } from 'node:url'
      import { readFile as load } from 'node:fs/promises'
      import { selectedSessionFixture as latest } from './scaffold.ts'
      const input = fileURLToPath(new URL('../../../${target}', import.meta.url))
    `.replaceAll('\n', '\r\n')
    const one = 'one.e2e.ts'
    const two = 'two.e2e.ts'
    writeFileSync(resolve(tests, one), source + 'await load(input)')
    writeFileSync(resolve(tests, two), source + 'await load(await latest(input))')
    writeFileSync(resolve(root, next), header.replace('"version":4', '"version":5'))
    writeFileSync(resolve(root, folder, 'session.1.v5.jsonl'), '{unused')
    expect(inspectWebFixtures(root, [two])).toEqual({ files: [next], problems: [] })
    expect(inspectWebFixtures(root, [one]).problems.map(p => p.path)).toEqual([target])
    writeFileSync(resolve(root, target), header)
    expect(inspectWebFixtures(root, [one])).toEqual({ files: [target], problems: [] })
    writeFileSync(resolve(tests, one), source + 'await load(input); await load(await latest(input))')
    expect(inspectWebFixtures(root, [two, one])).toEqual({ files: [target, next], problems: [] })
    writeFileSync(resolve(root, next), '{broken')
    expect(inspectWebFixtures(root, [two]).problems.map(p => p.path)).toEqual([next])
  })

  it('validates explicit replay overrides against their own recording and accepts a whole script alone', () => {
    const root = fixture()
    const tests = resolve(root, 'apps/web/tests')
    const path = 'apps/web/tests/snapshots/one/replay.override.json'
    const entry = resolve(tests, 'one.e2e.ts')
    writeFileSync(entry, `
      import { fileURLToPath } from 'node:url'
      import { join } from 'node:path'
      import { launchWebScaffold } from './scaffold.ts'
      const dir = fileURLToPath(new URL('./snapshots/one', import.meta.url))
      const file = join(dir, 'session.jsonl')
      const script = join(dir, 'replay.override.json')
      await launchWebScaffold(mode === 'record' ? {} : { replayFixture: file, replayOverride: script })
    `)
    const inspect = () => inspectWebFixtures(root, ['one.e2e.ts'])
    expect(inspect().problems).toEqual([{ path, message: expect.stringContaining('override file not found') }])
    writeFileSync(resolve(root, path), '[{"kind":"hang"}]')
    expect(inspect()).toEqual({ files: [], problems: [] })
    writeFileSync(resolve(root, path), '[{"kind":"unknown"}]')
    expect(inspect().problems).toEqual([{ path, message: expect.stringContaining('unknown kind') }])
    writeFileSync(resolve(root, path), '{"patches":[]}')
    expect(inspect().problems[0]?.message).toContain('fixture not found')
    writeFileSync(resolve(root, path), '[{"kind":"hang"}]')
    writeFileSync(resolve(tests, 'snapshots/one/session.jsonl'), '{broken')
    expect(inspect().problems.map(p => p.path)).toEqual(['apps/web/tests/snapshots/one/session.jsonl'])
  })

  it('resolves a repository role request through the table constant and import alias', () => {
    const root = fixture()
    const folder = acp + '/run/'
    mkdirSync(resolve(root, folder), { recursive: true })
    writeFileSync(resolve(root, 'apps/web/tests/one.e2e.ts'), `
      import { selectedSessionFixture as latest } from './scaffold.ts'
      it.each([{ fixture: 'run' }])('reads', async ({ fixture }) => {
        const input = join(REPO_ROOT, '${acp}', fixture, 'session.v3.jsonl')
        await latest(input)
      })
    `)
    writeFileSync(resolve(root, folder, 'session.v4.jsonl'), header)
    expect(inspectWebFixtures(root, ['one.e2e.ts'])).toEqual({ files: [folder + 'session.v4.jsonl'], problems: [] })
  })

  it('checks a local role against generation zero while preserving unversioned direct reads', () => {
    const root = fixture()
    const file = 'apps/web/tests/snapshots/one/session.jsonl'
    const entry = resolve(root, 'apps/web/tests/one.e2e.ts')
    writeFileSync(resolve(root, file), header)
    expect(inspectWebFixtures(root, ['one.e2e.ts'])).toEqual({ files: [file], problems: [] })
    writeFileSync(entry, `
      import { selectedSessionFixture } from './scaffold.ts'
      import { fileURLToPath } from 'node:url'
      await selectedSessionFixture(fileURLToPath(new URL('./snapshots/one/session.jsonl', import.meta.url)))
    `)
    expect(inspectWebFixtures(root, ['one.e2e.ts']).problems).toEqual([
      { path: file, message: expect.stringContaining('filename declares Session format v0') },
    ])
  })

  it('checks each script sharing a primary and reports a malformed primary only once', () => {
    const root = fixture()
    const base = 'apps/web/tests/snapshots/one/session.jsonl'
    const script = (name: string) => `apps/web/tests/snapshots/${name}/replay.override.json`
    for (const name of ['one', 'two']) {
      writeFileSync(resolve(root, `apps/web/tests/${name}.e2e.ts`), `
        import { launchWebScaffold } from './scaffold.ts'
        await launchWebScaffold({
          replayFixture: new URL('./snapshots/one/session.jsonl', import.meta.url),
          replayOverride: new URL('./snapshots/${name}/replay.override.json', import.meta.url),
        })
      `)
      writeFileSync(resolve(root, script(name)), '{"patches":[{"at":1,"entry":{"kind":"hang"}}]}')
    }
    const inspect = () => inspectWebFixtures(root, ['one.e2e.ts', 'two.e2e.ts'])
    writeFileSync(resolve(root, base), header)
    expect(inspect().problems).toEqual(['one', 'two'].map(name => ({
      path: script(name), message: expect.stringContaining('out of range'),
    })))
    writeFileSync(resolve(root, base), '{broken')
    expect(inspect().problems.map(problem => problem.path)).toEqual([base])
  })

  it('checks a recording’s own script even when another scenario misuses that recording as a script', () => {
    const root = fixture()
    const base = 'apps/web/tests/snapshots/'
    const wrong = base + 'two/session.jsonl'
    const missing = base + 'two/replay.override.json'
    for (const [name, script] of [['one', 'session.jsonl'], ['two', 'replay.override.json']] as const) {
      writeFileSync(resolve(root, base, name, 'session.jsonl'), header)
      writeFileSync(resolve(root, `apps/web/tests/${name}.e2e.ts`), `
        import { launchWebScaffold } from './scaffold.ts'
        await launchWebScaffold({
          replayFixture: new URL('./snapshots/${name}/session.jsonl', import.meta.url),
          replayOverride: new URL('./snapshots/two/${script}', import.meta.url),
        })
      `)
    }
    const failures = (first: string, second: string) =>
      inspectWebFixtures(root, [first, second]).problems.map(problem => problem.path)
    expect(failures('two.e2e.ts', 'one.e2e.ts')).toEqual([missing, wrong])
    expect(failures('one.e2e.ts', 'two.e2e.ts')).toEqual([wrong, missing])
  })

  it('reports primary diagnostics first, followed by script failures in declaration order', () => {
    const root = fixture()
    const base = 'apps/web/tests/snapshots/'
    const declarations = ['two', 'one'].map((name) => {
      writeFileSync(resolve(root, base, name, 'session.jsonl'), header)
      return `await launchWebScaffold({
        replayFixture: new URL('./snapshots/${name}/session.jsonl', import.meta.url),
        replayOverride: new URL('./snapshots/${name}/replay.override.json', import.meta.url),
      })`
    })
    writeFileSync(resolve(root, 'apps/web/tests/one.e2e.ts'), [
      "import { launchWebScaffold } from './scaffold.ts'",
      ...declarations,
      "const extra = 'snapshots/two/session.1.jsonl'",
    ].join('\n'))
    writeFileSync(resolve(root, base, 'two/session.1.jsonl'), '{broken')
    expect(inspectWebFixtures(root, ['one.e2e.ts']).problems.map(p => p.path)).toEqual([
      base + 'two/session.1.jsonl', base + 'two/replay.override.json', base + 'one/replay.override.json',
    ])
  })

  it.each(['repository', 'module'])('retains a %s script for a repository recording', (kind) => {
    const root = fixture()
    const base = 'apps/web/tests/snapshots/one/session.jsonl'
    const script = 'apps/web/tests/snapshots/two/replay.override.json'
    const ref = kind === 'repository' ? `join(REPO_ROOT, '${script}')` : "new URL('./snapshots/two/replay.override.json', import.meta.url)"
    writeFileSync(resolve(root, 'apps/web/tests/one.e2e.ts'), `
      import { launchWebScaffold } from './scaffold.ts'
      import { join } from 'node:path'
      const file = join(REPO_ROOT, '${base}')
      const script = ${ref}
      await launchWebScaffold({ replayFixture: file, replayOverride: script })
    `)
    const inspect = () => inspectWebFixtures(root, ['one.e2e.ts'])
    writeFileSync(resolve(root, base), header)
    writeFileSync(resolve(root, script), '{"patches":[{"at":1,"entry":{"kind":"hang"}}]}')
    expect(inspect().problems).toEqual([{ path: script, message: expect.stringContaining('out of range') }])
    rmSync(resolve(root, base))
    expect(inspect().problems).toEqual([{ path: script, message: expect.any(String) }])
    writeFileSync(resolve(root, script), '[]')
    expect(inspect()).toEqual({ files: [], problems: [] })
  })

  it.each(['plan-control-row', 'refused-response-retirement', 'workbench'])('checks the provider catalog in %s', (name) => {
    const root = fixture()
    const scenario = name + '.e2e.ts'
    const tests = 'apps/web/tests'
    const recording = tests + '/snapshots/plan-narrow-viewport/session.jsonl'
    const actual = resolve(import.meta.dirname, '..', tests)
    copyFileSync(resolve(actual, scenario), resolve(root, tests, scenario))
    mkdirSync(dirname(resolve(root, recording)), { recursive: true })
    const problems = () => inspectWebFixtures(root, [scenario]).problems.filter(p => p.path === recording)
    copyFileSync(resolve(actual, 'snapshots/live-interactions/session.jsonl'), resolve(root, recording))
    expect(problems()).toEqual([{ path: recording, message: 'replayProvidersOnly fixture must record no model calls' }])
    writeFileSync(resolve(root, recording), header)
    expect(problems()).toEqual([])
  })

  it('keeps the provider restriction when a regular reader selected the same log first', () => {
    const root = fixture()
    const file = 'apps/web/tests/snapshots/one/session.jsonl'
    const entry = resolve(root, 'apps/web/tests/two.e2e.ts')
    copyFileSync(resolve(import.meta.dirname, '../apps/web/tests/snapshots/live-interactions/session.jsonl'), resolve(root, file))
    const source = `
      import { launchWebScaffold as launch } from './scaffold.ts'
      import { join } from 'node:path'
      const replay = { replayFixture: join(REPO_ROOT, '${file}'), replayProvidersOnly: true }
    `
    const inspect = () => inspectWebFixtures(root, ['one.e2e.ts', 'two.e2e.ts'])
    writeFileSync(entry, source + 'await launch({ ...replay, replayProvidersOnly: false })')
    expect(inspect()).toEqual({ files: [file], problems: [] })
    writeFileSync(entry, source + 'await launch(replay)')
    expect(inspect()).toEqual({
      files: [file], problems: [{ path: file, message: 'replayProvidersOnly fixture must record no model calls' }],
    })
  })

  it.each(['replayOverride', 'replayChildFixtures', 'replayChildOverrideFiles'])('rejects %s alongside the provider catalog', (option) => {
    const root = fixture()
    const path = 'apps/web/tests/one.e2e.ts'
    writeFileSync(resolve(root, path), `
      import { launchWebScaffold } from './scaffold.ts'
      await launchWebScaffold({
        replayFixture: new URL('./snapshots/one/session.jsonl', import.meta.url),
        replayProvidersOnly: true, ${option}: value,
      })
    `)
    writeFileSync(resolve(root, 'apps/web/tests/snapshots/one/session.jsonl'), header)
    expect(inspectWebFixtures(root, ['one.e2e.ts']).problems).toEqual([
      { path, message: expect.stringContaining('replayProvidersOnly cannot combine') },
    ])
  })

  it('uses the declared provider fixture and flag from shorthand options', () => {
    const root = fixture()
    const file = 'apps/web/tests/snapshots/one/session.jsonl'
    const path = 'apps/web/tests/one.e2e.ts'
    const entry = resolve(root, path)
    copyFileSync(resolve(import.meta.dirname, '../apps/web/tests/snapshots/live-interactions/session.jsonl'), resolve(root, file))
    const init = `
      import { launchWebScaffold } from './scaffold.ts'
      const replayFixture = new URL('./snapshots/one/session.jsonl', import.meta.url)
      const replayProvidersOnly = true
    `
    writeFileSync(entry, init + 'await launchWebScaffold({ replayFixture, replayProvidersOnly })')
    const inspect = () => inspectWebFixtures(root, ['one.e2e.ts']).problems
    expect(inspect()).toEqual([{ path: file, message: 'replayProvidersOnly fixture must record no model calls' }])
    writeFileSync(resolve(root, file), header)
    writeFileSync(entry, init + `
      const overrides = { replayOverride: script, replayChildFixtures: [] }
      const defaults = { replayOverride: undefined, replayChildFixtures: undefined }
      await launchWebScaffold({ replayFixture, replayProvidersOnly, ...overrides, ...defaults })
    `)
    expect(inspect()).toEqual([])
    writeFileSync(entry, init + 'await launchWebScaffold({ replayProvidersOnly })')
    expect(inspect()).toEqual([{ path, message: expect.stringContaining('requires replayFixture') }])
  })

  it('reports an incompatible provider log and an independent broken script on that log', () => {
    const root = fixture()
    const file = 'apps/web/tests/snapshots/one/session.jsonl'
    const script = 'apps/web/tests/snapshots/two/replay.override.json'
    copyFileSync(resolve(import.meta.dirname, '../apps/web/tests/snapshots/live-interactions/session.jsonl'), resolve(root, file))
    writeFileSync(resolve(root, 'apps/web/tests/one.e2e.ts'), `
      import { launchWebScaffold } from './scaffold.ts'
      const replayFixture = new URL('./snapshots/one/session.jsonl', import.meta.url)
      await launchWebScaffold({ replayFixture, replayProvidersOnly: true })
      const replayOverride = new URL('./snapshots/two/replay.override.json', import.meta.url)
      await launchWebScaffold({ replayFixture, replayOverride })
    `)
    expect(inspectWebFixtures(root, ['one.e2e.ts']).problems.map(problem => problem.path)).toEqual([file, script])
  })

  it.each(['compaction/summary', 'compaction/end'])('matches replay consumption for a provider-only %s', (type) => {
    const root = fixture()
    const file = 'apps/web/tests/snapshots/one/session.jsonl'
    writeFileSync(resolve(root, 'apps/web/tests/one.e2e.ts'), `
      import { launchWebScaffold } from './scaffold.ts'
      await launchWebScaffold({ replayFixture: new URL('./snapshots/one/session.jsonl', import.meta.url), replayProvidersOnly: true })
    `)
    const rawOutput = [{ type: 'text', text: 'summary' }]
    for (const streamed of [false, true]) {
      const compactionId = 'local-summary'
      const summary = {
        compactionId, summary: rawOutput, rawOutput, ...(streamed ? { llmStreamCall: true } : {}),
        shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [0], shadowedTokenCount: 20, provider: 'local', model: 'summarizer',
      }
      const data = type === 'compaction/summary' ? summary : { compactionId, turn: null, error: 'superseded', unappliedSummary: summary }
      const source = header + [
        { type: 'user/message', surfaceOp: 'append', data: {
          id: 'm1', role: 'user', content: [{ type: 'text', text: 'first' }], source: { kind: 'user', rpcId: 'r1' },
        } },
        { type: 'compaction/start', data: { compactionId, turn: null } },
        { type, data },
        ...type === 'compaction/summary' ? [{ type: 'compaction/end', data: { compactionId, turn: null } }] : [],
      ].map(row => JSON.stringify(row)).join('\n') + '\n'
      expect(deriveReplayScript(parseSessionLog(source))).toHaveLength(streamed ? 1 : 0)
      writeFileSync(resolve(root, file), source)
      expect(inspectWebFixtures(root, ['one.e2e.ts']).problems).toEqual(streamed
        ? [{ path: file, message: 'replayProvidersOnly fixture must record no model calls' }] : [])
    }
  })

  it('distinguishes mutually exclusive provider options from a conflicting spread', () => {
    const root = fixture()
    const file = 'apps/web/tests/snapshots/one/session.jsonl'
    const script = 'apps/web/tests/snapshots/two/replay.override.json'
    const path = 'apps/web/tests/one.e2e.ts'
    const input = (test: string) => writeFileSync(resolve(root, path), `
      import { launchWebScaffold } from './scaffold.ts'
      const file = new URL('./snapshots/one/session.jsonl', import.meta.url)
      const script = new URL('./snapshots/two/replay.override.json', import.meta.url)
      function open(mode: string) {
        const p = mode === 'catalog'
        return launchWebScaffold({
          replayFixture: file, ...(p ? { replayProvidersOnly: true } : {}), ...(${test} ? {} : { replayOverride: script }),
        })
      }
    `)
    const inspect = () => inspectWebFixtures(root, ['one.e2e.ts']).problems
    input('p')
    writeFileSync(resolve(root, file), header)
    expect(inspect()).toEqual([{ path: script, message: expect.stringContaining('override file not found') }])
    writeFileSync(resolve(root, script), '[]')
    expect(inspect()).toEqual([])
    input('!p')
    expect(inspect()).toEqual([{ path, message: expect.stringContaining('replayProvidersOnly cannot combine') }])
  })

  it.each(['(true)', 'true as const', 'true satisfies boolean'])('reads the provider flag through %s', (flag) => {
    const root = fixture()
    const file = 'apps/web/tests/snapshots/one/session.jsonl'
    copyFileSync(resolve(import.meta.dirname, '../apps/web/tests/snapshots/live-interactions/session.jsonl'), resolve(root, file))
    writeFileSync(resolve(root, 'apps/web/tests/one.e2e.ts'), `
      import { launchWebScaffold } from './scaffold.ts'
      const replayFixture = new URL('./snapshots/one/session.jsonl', import.meta.url)
      const options = { replayFixture, replayProvidersOnly: ${flag} } as const
      await launchWebScaffold(options)
    `)
    expect(inspectWebFixtures(root, ['one.e2e.ts']).problems).toEqual([
      { path: file, message: 'replayProvidersOnly fixture must record no model calls' },
    ])
  })

  it('retains the provider branch of a fixture table with an alternate script', () => {
    const root = fixture()
    const file = 'apps/web/tests/snapshots/one/session.jsonl'
    copyFileSync(resolve(import.meta.dirname, '../apps/web/tests/snapshots/live-interactions/session.jsonl'), resolve(root, file))
    writeFileSync(resolve(root, 'apps/web/tests/snapshots/two/replay.override.json'), '[]')
    writeFileSync(resolve(root, 'apps/web/tests/one.e2e.ts'), `
      import { launchWebScaffold } from './scaffold.ts'
      const file = new URL('./snapshots/one/session.jsonl', import.meta.url)
      const script = new URL('./snapshots/two/replay.override.json', import.meta.url)
      it.each([{ fixture: file, replayOverride: script }])('switch', async row => {
        await launchWebScaffold({
          replayFixture: row.fixture, ...(p ? { replayProvidersOnly: true } : { replayOverride: row.replayOverride }),
        })
      })
    `)
    expect(inspectWebFixtures(root, ['one.e2e.ts']).problems).toEqual([
      { path: file, message: 'replayProvidersOnly fixture must record no model calls' },
    ])
  })

  it('anchors a repository recording argument only at the repository root', () => {
    const root = fixture()
    const file = 'snapshots/web/owned/session.v4.jsonl'
    mkdirSync(dirname(resolve(root, file)), { recursive: true })
    writeFileSync(resolve(root, file), header)
    writeFileSync(resolve(root, 'apps/web/tests/one.e2e.ts'), `
      import { join } from 'node:path'
      import { launchWebScaffold } from './scaffold.ts'
      await launchWebScaffold({ replayFixture: join(REPO_ROOT, '${file}') })
    `)
    expect(inspectWebFixtures(root, ['one.e2e.ts'])).toEqual({ files: [file], problems: [] })
  })

  it.each(['replay', '(replay)', '(replay satisfies object)'])('follows a local options alias through %s', (alias) => {
    const root = fixture()
    const file = 'apps/web/tests/snapshots/one/session.jsonl'
    copyFileSync(resolve(import.meta.dirname, '../apps/web/tests/snapshots/live-interactions/session.jsonl'), resolve(root, file))
    writeFileSync(resolve(root, 'apps/web/tests/one.e2e.ts'), `
      import { launchWebScaffold } from './scaffold.ts'
      const file = new URL('./snapshots/one/session.jsonl', import.meta.url)
      const replay = { replayFixture: file, replayProvidersOnly: true }
      const chosen = ${alias}
      await launchWebScaffold(chosen)
    `)
    expect(inspectWebFixtures(root, ['one.e2e.ts']).problems).toEqual([
      { path: file, message: 'replayProvidersOnly fixture must record no model calls' },
    ])
  })

  it('applies the provider requirement only to rows without a script', () => {
    const root = fixture()
    const file = 'apps/web/tests/snapshots/one/session.jsonl'
    const catalog = 'apps/web/tests/snapshots/two/session.jsonl'
    const script = 'apps/web/tests/snapshots/one/replay.override.json'
    const live = resolve(import.meta.dirname, '../apps/web/tests/snapshots/live-interactions/session.jsonl')
    copyFileSync(live, resolve(root, file))
    writeFileSync(resolve(root, catalog), header)
    writeFileSync(resolve(root, script), '[]')
    writeFileSync(resolve(root, 'apps/web/tests/one.e2e.ts'), `
      import { launchWebScaffold } from './scaffold.ts'
      const recording = new URL('./snapshots/one/session.jsonl', import.meta.url)
      const catalog = new URL('./snapshots/two/session.jsonl', import.meta.url)
      const script = new URL('./snapshots/one/replay.override.json', import.meta.url)
      const cases = [{ fixture: recording, replayOverride: script }, { fixture: catalog }]
      it.each(cases)('open', async row => {
        await launchWebScaffold({
          replayFixture: row.fixture,
          ...('replayOverride' in row ? { replayOverride: row.replayOverride } : { replayProvidersOnly: true }),
        })
      })
    `)
    const inspect = () => inspectWebFixtures(root, ['one.e2e.ts'])
    expect(inspect()).toEqual({ files: [file, catalog], problems: [] })
    copyFileSync(live, resolve(root, catalog))
    expect(inspect().problems).toEqual([{ path: catalog, message: 'replayProvidersOnly fixture must record no model calls' }])
    rmSync(resolve(root, script))
    expect(inspect().problems.map(p => p.path)).toEqual([catalog, script])
  })

  it.each([
    ['row', "const scripted = 'replayOverride' in row", 'scripted', ''],
    ['item', 'const item = row', "'replayOverride' in item", ''],
    ['row', '', "'replayOverride' in row", '...more, '],
    ['item', "const item = row, ordinary = !('replayOverride' in item)", '!ordinary', '[name]: 1, '],
  ])('binds the whole script to %s through %s', (param, declaration, condition, spread) => {
    const root = fixture()
    const base = 'apps/web/tests/snapshots/one/session.jsonl'
    const script = 'apps/web/tests/snapshots/one/replay.override.json'
    const other = 'apps/web/tests/snapshots/two/session.jsonl'
    writeFileSync(resolve(root, other), header)
    writeFileSync(resolve(root, script), '[]')
    writeFileSync(resolve(root, 'apps/web/tests/one.e2e.ts'), `
      import { launchWebScaffold } from './scaffold.ts'
      const name = 'label'
      const more = { name: 1 }
      const fixture = new URL('./snapshots/one/session.jsonl', import.meta.url)
      const replayOverride = new URL('./snapshots/one/replay.override.json', import.meta.url)
      const other = new URL('./snapshots/two/session.jsonl', import.meta.url)
      const cases = [{ ${spread}fixture, replayOverride }, { fixture: other }]
      it.each(cases)('open', async row => {
        ${declaration}
        await launchWebScaffold({
          replayFixture: ${param}.fixture,
          ...(${condition} ? { replayOverride: ${param}.replayOverride } : {}),
        })
      })
    `)
    const inspect = () => inspectWebFixtures(root, ['one.e2e.ts'])
    expect(inspect()).toEqual({ files: [other], problems: [] })
    writeFileSync(resolve(root, script), '{"patches":[]}')
    expect(inspect().problems).toEqual([{ path: script, message: expect.stringContaining('fixture not found') }])
    writeFileSync(resolve(root, base), header)
    expect(inspect()).toEqual({ files: [base, other], problems: [] })
    rmSync(resolve(root, other))
    expect(inspect().problems.map(p => p.path)).toEqual([other])
  })

  it.each([
    ['flag = !flag; const before = flag', 'flag', false],
    ['flag = !flag; const before = flag; flag = !flag', 'flag', true],
    ['flag = true; const before = flag; function drop() { flag = false }; drop()', 'flag', true],
    ['flag = false; flag = true; const before = flag', 'flag', false],
    ['const before = flag; flag &&= false', 'flag', true],
    ['const before = flag; ({ next: flag } = { next: false })', 'flag', true],
    ['const before = flag; flag = false', 'flag', true],
    ['const before = flag; ({ flag } = { flag: false })', 'flag', true],
    ['const before = flag; [flag] = [false]', 'flag', true],
    ['const before = flag; for (flag of [false]) {}', 'flag', true],
    ['const before = flag; function other(flag: boolean) { flag = false }', 'flag', false],
    ['const before = flag; const same = before; flag = false', 'same', false],
    ['const before = flag === true; const same = before', 'same', false],
    ['const before = flag === true; const same = before', '!same', true],
  ] as const)('compares a captured condition with a later read in %s, then %s', (setup, test, conflict) => {
    const root = fixture()
    const path = 'apps/web/tests/one.e2e.ts'
    writeFileSync(resolve(root, 'apps/web/tests/snapshots/one/session.jsonl'), header)
    writeFileSync(resolve(root, 'apps/web/tests/snapshots/two/replay.override.json'), '[]')
    writeFileSync(resolve(root, path), `
      import { fileURLToPath } from 'node:url'
      import { launchWebScaffold } from './scaffold.ts'
      const file = fileURLToPath(new URL('./snapshots/one/session.jsonl', import.meta.url))
      const script = fileURLToPath(new URL('./snapshots/two/replay.override.json', import.meta.url))
      function open(flag: boolean) {
        ${setup}
        return launchWebScaffold({
          replayFixture: file, ...(before ? { replayProvidersOnly: true } : {}), ...(${test} ? {} : { replayOverride: script }),
        })
      }
      open(true)
    `)
    expect(inspectWebFixtures(root, ['one.e2e.ts']).problems).toEqual(conflict
      ? [{ path, message: expect.stringContaining('replayProvidersOnly cannot combine') }] : [])
  })

  it.each([
    'row = { fixture, replayOverride: script }',
    '({ row } = { row: { fixture, replayOverride: script } })',
    'row.replayOverride = script',
    "const key = 'replayOverride'; row[key] = script",
    "const key = 'fixture'; row[key] = fixture",
    "const alias = row; alias['replayOverride'] = script",
    'delete row.replayOverride',
    'row.fixture = fixture',
  ])('refuses a recording table whose source can change in %s', (write) => {
    const root = fixture()
    const path = 'apps/web/tests/one.e2e.ts'
    writeFileSync(resolve(root, 'apps/web/tests/snapshots/one/session.jsonl'), header)
    writeFileSync(resolve(root, 'apps/web/tests/snapshots/two/replay.override.json'), '[]')
    writeFileSync(resolve(root, path), `
      import { launchWebScaffold } from './scaffold.ts'
      import { fileURLToPath } from 'node:url'
      const fixture = fileURLToPath(new URL('./snapshots/one/session.jsonl', import.meta.url))
      const script = fileURLToPath(new URL('./snapshots/two/replay.override.json', import.meta.url))
      const cases: { fixture: string, replayOverride?: string }[] = [{ fixture }]
      it.each(cases)('open', async row => {
        const noScript = !('replayOverride' in row);
        ${write}
        await launchWebScaffold({
          replayFixture: row.fixture, ...(noScript ? { replayProvidersOnly: true } : {}),
          ...('replayOverride' in row ? { replayOverride: script } : {}),
        })
      })
    `)
    expect(inspectWebFixtures(root, ['one.e2e.ts']).problems).toEqual([
      { path, message: expect.stringContaining('Web recording table rows must keep their original fixture and override') },
    ])
  })

  it.each([
    'row.label', 'row[key]', "row[('label' as const)]", "row['']", 'row[0]', 'row[index]', "row['0']",
  ])('allows unrelated row metadata writes through %s', (target) => {
    const root = fixture()
    const path = 'apps/web/tests/one.e2e.ts'
    const file = 'apps/web/tests/snapshots/one/session.jsonl'
    writeFileSync(resolve(root, file), header)
    writeFileSync(resolve(root, path), `
      import { launchWebScaffold } from './scaffold.ts'
      import { fileURLToPath } from 'node:url'
      const fixture = fileURLToPath(new URL('./snapshots/one/session.jsonl', import.meta.url))
      it.each([{ fixture, label: 'start', 0: 'start' }])('open', async row => {
        const key = 'label'
        const index = 0
        ${target} = 'open'
        const alias = row
        await launchWebScaffold({ replayFixture: alias.fixture, replayProvidersOnly: true })
      })
    `)
    expect(inspectWebFixtures(root, ['one.e2e.ts'])).toEqual({ files: [file], problems: [] })
  })

  it.each([
    'cases[0] = { fixture, replayOverride: script }',
    'const inputs = cases; inputs[0]!.replayOverride = script',
    'const first = cases[0]!; first.fixture = fixture',
    'const [first] = cases; first!.replayOverride = script',
    'const inputs = cases; const [entry] = inputs; const alias = entry!; alias.fixture = fixture',
    'const { 0: first } = cases; first!.replayOverride = script',
    'for (const entry of cases) entry.fixture = fixture',
    'let entry: (typeof cases)[number]; for (entry of cases) entry.replayOverride = script',
    'let entry: (typeof cases)[number]; [entry] = cases; entry!.fixture = fixture',
    'let entry: (typeof cases)[number]; ({ 0: entry } = cases); entry!.replayOverride = script',
    'let entry: (typeof cases)[number]; [entry = { fixture }] = cases; entry.fixture = fixture',
    'let entry = cases[0]!; entry.fixture = fixture',
    'let entry: (typeof cases)[number]; entry = cases[0]!; entry.fixture = fixture',
    'const [, entry = cases[0]!] = cases; entry.fixture = fixture',
    'const [row] = cases; const [, entry = row!] = cases; entry.fixture = fixture',
    'const [, entry = cases[0] ?? { fixture }] = cases; entry.fixture = fixture',
    'const flag = Boolean(globalThis.flag); const [, entry = flag ? { fixture } : cases[0]!] = cases; entry.fixture = fixture',
    'let entry = cases[0]!; entry.fixture = fixture; entry = { fixture }',
    'let entry = cases[0]!; if (Boolean(globalThis.flag)) entry = { fixture }; entry.fixture = fixture',
    'let entry = cases[0]!; const save = entry; entry = { fixture }; save.fixture = fixture',
    'let inputs = cases; const [entry] = inputs; entry!.fixture = fixture',
    'let inputs = cases; inputs[0] = { fixture }',
    'const [entry] = [cases[0]!]; entry!.fixture = fixture',
    'const index = 0; cases[index] = { fixture, replayOverride: script }',
    'cases.length = 0',
    `const temp = [{ fixture }]
      function round() {
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
        temp.length = count
        temp[0] = { fixture }
      }
      try { round() } catch (error) { if (!(error instanceof ReferenceError)) throw error }
      const count = cases.length
      round()`,
    `const temp = [{ fixture }]
      const scratch: number[] = []
      function round(size: number) {
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
        const item = (scratch.length = size, temp[0] = { fixture })
        return item
      }
      try { round(-1) } catch (error) { if (!(error instanceof RangeError)) throw error }
      round(1)`,
    `const temp = [cases[0]!]
      async function round(size: number) {
        temp[0] = { fixture }
        await Promise.resolve()
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
        temp.length = size
        temp[0] = { fixture }
      }
      await Promise.allSettled([round(-1), round(1)])`,
    `const temp = [{ fixture }]
      const round = (again: boolean): void => {
        const item = (temp[0] = { fixture }, again && round(false), temp[0]!)
        item.fixture = 'other'
        temp[0] = cases[0]!
      }
      round(true)`,
    `const temp = [{ fixture }]
      const round = function again(reenter: boolean): void {
        temp[0] = { fixture }
        if (reenter) round(false)
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
      }
      round(true)`,
    `const temp = [{ fixture }]
      function round(again: boolean): void {
        const item = (temp[0] = { fixture }, again && round(false), temp[0]!)
        item.fixture = 'other'
        temp[0] = cases[0]!
      }
      round(true)`,
    `const temp = [{ fixture }]
      async function round() {
        const item = (temp[0] = { fixture }, temp[await Promise.resolve(0)]!)
        item.fixture = 'other'
        temp[0] = cases[0]!
      }
      await Promise.all([round(), round()])`,
    `const temp = [{ fixture }]
      async function round(barrier: Promise<void>) {
        temp[0] = { fixture }
        for await (const row of (await barrier, temp)) row.fixture = 'other'
        temp[0] = cases[0]!
      }
      const first = round(Promise.resolve())
      await Promise.all([first, round(first)])`,
    `const temp = [{ fixture }]
      function round(again: boolean) {
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
        try {
          if (again) (round)(false)
        } catch {
          void again
        }
        temp[0] = { fixture }
      }
      round(true)`,
    `const temp = [{ fixture }]
      let failed = false
      function round(again: boolean) {
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
        try {
          if (again) round(false)
        } catch {
          failed = true
        }
        temp[0] = { fixture }
      }
      round(true)
      void failed`,
    `const temp = [{ fixture }, { fixture }]
      const ready = Promise.withResolvers<undefined>()
      async function round(save: boolean) {
        temp[1] = { fixture }
        for await (const item of temp) {
          if (save) break
          await ready.promise
          item.fixture = 'other'
        }
        temp[1] = cases[0]!
        ready.resolve(undefined)
      }
      await Promise.all([round(true), round(false)])`,
    `const temp = [{ fixture }]
      const alias = temp
      alias[0] = temp[0] = cases[0]!
      temp[0]!.fixture = 'other'`,
    `const temp = [{ fixture }]
      temp[1] = temp[0] = cases[0]!
      temp[1]!.fixture = 'other'`,
    `const temp = [{ fixture }]
      function round(input: string) {
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
        try {
          JSON.parse(input)
        } catch {
          return false
        }
        temp[0] = { fixture }
        return true
      }
      round('{')
      round('{}')`,
    `const temp = [{ fixture }]
      async function round() {
        await Promise.resolve()
        temp[0]!.fixture = 'other'
        await Promise.resolve(temp[0] = cases[0]!)
        temp[0] = { fixture }
      }
      await Promise.all([round(), round()])`,
    `const temp = [{ fixture }]
      function round(drop: boolean) {
        const [item = cases[0]!] = temp
        item.fixture = 'other'
        if (drop) return delete temp[0]
        temp[0] = { fixture }
        return true
      }
      round(true)
      round(false)`,
    `const temp = [{ fixture }, { fixture }]
      async function round() {
        await Promise.resolve()
        temp[0]!.fixture = 'other'
        temp[1] = (temp[0] = cases[0]!, await Promise.resolve({ fixture }))
        temp[0] = { fixture }
      }
      await Promise.all([round(), round()])`,
    `const temp = [{ fixture }]
      const entered = Promise.withResolvers<undefined>()
      async function round(save: boolean) {
        temp[0]!.fixture = 'other'
        if (!save) return
        for await (const item of cases) {
          temp[0] = item
          entered.resolve(undefined)
        }
        temp[0] = { fixture }
      }
      const first = round(true)
      await entered.promise
      await round(false)
      await first`,
    `const temp = [{ fixture }]
      function round(input: string) {
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
        JSON.parse(input)
        temp[0] = { fixture }
      }
      try {
        round('{')
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
      }
      round('{}')`,
    `const temp: typeof cases = []
      const position = temp.length
      temp[position] = cases[0]!
      const copy = temp[position] ?? { fixture }
      copy.fixture = 'other'`,
    `const temp = [{ fixture }]
      async function round() {
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
        await Promise.resolve()
        temp[0] = { fixture }
      }
      await Promise.all([round(), round()])`,
    `const temp = [{ fixture }]
      function* round() {
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
        yield 'open'
        temp[0] = { fixture }
      }
      const one = round(), two = round()
      one.next()
      two.next()`,
    `const temp = [{ fixture }]
      async function round(save: boolean) {
        temp[0] = { fixture }
        await Promise.resolve()
        temp[0]!.fixture = 'other'
        if (save) temp[0] = cases[0]!
      }
      await Promise.all([round(true), round(false)])`,
    'const temp: typeof cases = []; const last = temp.length - 1; temp[last] = cases[0]!; temp.length = 0; temp[last]!.fixture = "other"',
    `const temp = [{ fixture }]
      const holder = [[{ fixture }]]
      describe.each([1, 2])('round', () => {
        holder[0]![0] = cases[0]!
        temp[0]!.fixture = 'other'
        holder[0] = temp
      })`,
    `const temp: typeof cases = []
      describe.each([1, 2])('round', index => {
        for (const row of temp) row.fixture = 'other'
        temp[0] = cases[0]!
        if (index === 1) return
        temp.length = 0
      })`,
    'const temp = [cases[0]!]; describe.each([1, 2])("round", () => { temp[0]!.fixture = "other"; temp[0] = { fixture } })',
    'const { length: count } = []; const row = count || cases[0]!; if (typeof row === "object") row.fixture = "other"',
    'const temp: typeof cases = []; describe.each([1, 2])("round", () => { for (const entry of temp) entry.fixture = "other"; temp[0] = cases[0]! })',
    'const temp = [{ fixture }]; describe.each([1, 2])("round", () => { temp[0]!.fixture = "other"; temp[0] = cases[0]! })',
    'const temp = [cases[0]!]; if (Boolean(globalThis.flag)) { temp[0] = { fixture } } temp[0]!.fixture = "other"',
    'const temp: typeof cases = []; temp[temp.length] = cases[0]!; if (Boolean(globalThis.flag)) temp.length = 0; for (const row of temp) row.fixture = "other"',
    'const temp: typeof cases = []; describe("x", () => { temp[temp.length] = cases[0]! }); temp.length = 0; for (const row of temp) row.fixture = "other"',
    'const row = cases[0]!["fixture"] && cases[0]!; if (row) row.fixture = "other"',
    'const row = cases["length"] && cases[0]!; if (row) row.fixture = "other"',
    'const temp = [cases[0]!]; const task = Promise.resolve().then(() => { temp[0] = cases[0]! }); '
    + 'temp[0] = { fixture }; await task; temp[0]!.fixture = "other"',
    'const temp: typeof cases = []; temp[temp.length] = cases[0]!; for (const row of temp) row.fixture = "other"',
    'const temp = [{ fixture }]; const task = Promise.resolve().then(() => { temp[0] = cases[0]! }); '
    + 'temp.length = 0; await task; for (const row of temp) row.fixture = "other"',
    'const temp = [{ fixture }]; temp.length -= 1; const [row = cases[0]!] = temp; row.fixture = "other"',
    'const temp = [{ fixture }]; delete temp[0]; for (const item of temp) (item ?? cases[0]!).fixture = "other"',
    'const temp = [{ fixture }]; temp.length = 2; for (const item of temp) (item ?? cases[0]!).fixture = "other"',
    'const temp = [{ fixture }]; temp[2] = { fixture }; for (const item of temp) (item ?? cases[0]!).fixture = "other"',
    'const spare: typeof cases = [{ fixture }]; const [row = cases[0]!] = [spare[spare.length]]; row.replayOverride = script',
    'const spare = [{ fixture }]; const row = spare[spare.length] ?? cases[0]!; row.fixture = fixture',
    'const spare = [{ fixture }]; const row = (Boolean(globalThis.flag) ? spare[0] : spare[1]) || cases[0]!; row.fixture = fixture',
    'const fresh = { fixture }; const temp = [fresh]; temp.length = 0; const [row = cases[0]!] = temp; row.fixture = fixture',
    'const temp = [{ fixture }]; temp[0] = cases[0]!; temp[0]!.fixture = fixture',
    'const temp = [{ fixture }]; const alias = temp; delete alias[0]; const row = temp[0] ?? cases[0]!; row.fixture = fixture',
    'const temp = [{ fixture }]; if (Boolean(globalThis.flag)) temp[0] = cases[0]!; temp[0]!.fixture = fixture',
    'const row = cases[0] && cases[0]; if (row) row.fixture = fixture',
  ])('flags a changed recording array before registration in %s', (write) => {
    const root = fixture()
    const path = 'apps/web/tests/one.e2e.ts'
    writeFileSync(resolve(root, 'apps/web/tests/snapshots/one/session.jsonl'), header)
    writeFileSync(resolve(root, path), `
      import { launchWebScaffold } from './scaffold.ts'
      import { fileURLToPath } from 'node:url'
      const fixture = fileURLToPath(new URL('./snapshots/one/session.jsonl', import.meta.url))
      const script = fileURLToPath(new URL('./snapshots/two/replay.override.json', import.meta.url))
      const cases: { fixture: string, replayOverride?: string }[] = [{ fixture }]
      ${write}
      it.each(cases)('open', async row => {
        await launchWebScaffold({
          replayFixture: row.fixture,
          ...('replayOverride' in row ? { replayOverride: script } : { replayProvidersOnly: true }),
        })
      })
    `)
    expect(inspectWebFixtures(root, ['one.e2e.ts']).problems).toEqual([
      { path, message: expect.stringContaining('Web recording table rows must keep their original fixture and override') },
    ])
  })

  it.each([
    'const [, extra = { fixture }] = cases',
    'const extra = cases[0] && { ...cases[0] }',
    'const extra = (cases[0] && { ...cases[0] }) ?? cases[0]!',
    'const extra = cases[0] ? { fixture } : { fixture }',
    'const temp = [cases[0]!]; temp[0] = { fixture }; const extra = temp[0]',
    'const temp = [cases[0]!]; temp.length = 0; const [extra = { fixture }] = temp',
    'const temp = [{ fixture }]; const [extra = cases[0]!] = temp; temp.length = 0',
    'const temp = [{ fixture }]; temp[1] = cases[0]!; const extra = temp[0]',
    'const temp = [{ fixture }]; temp.length = 1; const [extra = cases[0]!] = temp',
    'const { 1: extra = { fixture } } = cases',
    'let extra: { fixture: string }; [, extra = { fixture }] = cases',
    'let extra: { fixture: string }; ({ 1: extra = { fixture } } = cases)',
    'let extra = cases[0]!; [, extra = { fixture }] = cases',
    'let extra = cases[0]!; extra = { fixture }',
    'let extra = { fixture }; extra.fixture = fixture; extra = cases[0]!; extra = { fixture }',
    'const fresh = { fixture }; const [extra = cases[0]!] = [fresh]',
    'const [extra = cases[0]!] = [({ fixture })]',
    'const [extra = cases[0]!] = [{ fixture } satisfies { fixture: string }]',
    'const [extra] = [{ fixture }]',
    'let extra: { fixture: string }; [extra = cases[0]!] = [{ fixture }]',
    'let extra: { fixture: string }; ({ 0: extra = cases[0]! } = [{ fixture }])',
    'const extra = { fixture }; { const [extra] = cases; void extra }',
  ])('keeps a recording readable after writing an independent object from %s', (binding) => {
    const root = fixture()
    const file = 'apps/web/tests/snapshots/one/session.jsonl'
    writeFileSync(resolve(root, file), header)
    writeFileSync(resolve(root, 'apps/web/tests/one.e2e.ts'), `
      import { launchWebScaffold } from './scaffold.ts'
      import { fileURLToPath } from 'node:url'
      const fixture = fileURLToPath(new URL('./snapshots/one/session.jsonl', import.meta.url))
      const cases = [{ fixture }]
      ${binding}
      extra!.fixture = 'other'
      it.each(cases)('open', async row => {
        await launchWebScaffold({ replayFixture: row.fixture, replayProvidersOnly: true })
      })
    `)
    expect(inspectWebFixtures(root, ['one.e2e.ts'])).toEqual({ files: [file], problems: [] })
  })

  it.each(['for (entry of cases) entry.fixture = "other"', 'entry = cases[0]!; entry.fixture = "other"'])(
    'tracks a recording row assigned to an existing parameter by %s', (write) => {
      const root = fixture()
      const path = 'apps/web/tests/one.e2e.ts'
      writeFileSync(resolve(root, 'apps/web/tests/snapshots/one/session.jsonl'), header)
      writeFileSync(resolve(root, path), `
        import { launchWebScaffold } from './scaffold.ts'
        import { fileURLToPath } from 'node:url'
        const fixture = fileURLToPath(new URL('./snapshots/one/session.jsonl', import.meta.url))
        const cases = [{ fixture }]
        describe.each([{ fixture }])('group', entry => {
          ${write}
          it.each(cases)('open', async row => {
            await launchWebScaffold({ replayFixture: row.fixture, replayProvidersOnly: true })
          })
        })
      `)
      expect(inspectWebFixtures(root, ['one.e2e.ts']).problems).toEqual([
        { path, message: expect.stringContaining('Web recording table rows must keep their original fixture and override') },
      ])
    },
  )

  it.each([
    'let extra = { fixture }; extra.fixture = "other"; extra = cases[0]!',
    `const temp = [{ fixture }]
      const alias = cases
      function round() {
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
        temp.length = alias.length
        temp[0] = { fixture }
      }
      const invoke = round
      invoke()
      invoke()`,
    `const temp = [{ fixture }]
      const scratch: number[] = []
      function round(size: number) {
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
        scratch.length = size
        temp[0] = { fixture }
      }
      round(Math.round(1.2))
      round(1)`,
    `const temp = [{ fixture }]
      function round() {
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
        temp.length = cases.length
        temp[0] = { fixture }
      }
      round()
      round()`,
    `const temp = [{ fixture }]
      const source = cases
      const key = 'length'
      const count = source[key]
      function round() {
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
        temp.length = count
        temp[0] = { fixture }
      }
      round()
      round()`,
    `const temp = [{ fixture }]
      const scratch: number[] = []
      function round(size: number) {
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
        try { scratch.length = size } catch (error) { if (!(error instanceof RangeError)) throw error }
        temp[0] = { fixture }
      }
      round(-1)
      round(1)`,
    `const temp = [{ fixture }]
      const round = (again: boolean): void => {
        temp[0] = cases[0]!
        const item = (temp[0] = { fixture }, again && round(false), temp[0]!)
        item.fixture = 'other'
      }
      round(true)`,
    `const temp = [cases[0]!]
      async function round(size: number) {
        temp[0] = { fixture }
        await Promise.resolve()
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
        try {
          temp.length = size
        } catch {
          void size
        }
        temp.length = 1
        temp[0] = { fixture }
      }
      await Promise.all([round(-1), round(1)])`,
    `const temp = [cases[0]!]
      async function round() {
        temp[0] = { fixture }
        const item = temp[await Promise.resolve(0)]!
        item.fixture = 'other'
      }
      await Promise.all([round(), round()])`,
    `const temp = [cases[0]!]
      function round(again: boolean): void {
        const item = (temp[0] = { fixture }, again && round(false), temp[0]!)
        item.fixture = 'other'
      }
      round(true)`,
    `const temp = [cases[0]!]
      async function round() {
        temp[0] = { fixture }
        for await (const row of temp) row.fixture = 'other'
        temp[0] = cases[0]!
      }
      await Promise.all([round(), round()])`,
    `const temp = [cases[0]!]
      async function round() {
        temp[0] = { fixture }
        for (const row of temp) {
          await Promise.resolve()
          row.fixture = 'other'
        }
        temp[0] = cases[0]!
      }
      await Promise.all([round(), round()])`,
    `const temp = [cases[0]!]
      const detached = (temp[0] = { fixture }, temp[0]!)
      detached.fixture = 'other'`,
    `const temp = [{ fixture }]
      function round(input: string) {
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
        let valid = true
        try {
          JSON.parse(input)
        } catch {
          valid = false
        }
        temp[0] = { fixture }
        return valid
      }
      round('{')
      round('{}')`,
    `const temp = [cases[0]!]
      const alias = temp
      alias[0] = temp[0] = { fixture }
      temp[0]!.fixture = 'other'`,
    `const temp = [cases[0]!]
      async function round() {
        temp[0] = { fixture }
        for await (const row of temp) row.fixture = 'other'
      }
      await Promise.all([round(), round()])`,
    `const temp = [cases[0]!]
      function round() {
        temp[0] = { fixture }
        for (const row of temp) row.fixture = 'other'
        temp[0] = cases[0]!
      }
      round()
      round()`,
    `const temp = [cases[0]!]
      function round(skip: boolean) {
        temp[0] = { fixture }
        if (skip) return
        temp[0]!.fixture = 'other'
      }
      round(true)
      round(false)`,
    `const temp: typeof cases = []
      temp[temp.length] = cases[0]!
      temp.length = 0
      const copy = temp[temp.length] ?? { fixture }
      copy.fixture = 'other'`,
    `const temp = [cases[0]!]
      function round() {
        temp[0] = { fixture }
        JSON.parse('{}')
        temp[0]!.fixture = 'other'
      }
      round()`,
    `const temp = [{ fixture }]
      async function round() {
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
        temp[0] = { fixture }
        await Promise.resolve()
      }
      await Promise.all([round(), round()])`,
    `const temp = [{ fixture }]
      async function round() {
        await Promise.resolve()
        temp[0] = { fixture }
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
      }
      await Promise.all([round(), round()])`,
    `const temp: typeof cases = []
      describe.each([1, 2])('round', () => {
        for (const row of temp) row.fixture = 'other'
        temp[0] = cases[0]!
        temp.length = 0
      })`,
    `const temp = [{ fixture }]
      describe.each([1, 2])('round', () => {
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
        temp[0] = { fixture }
      })`,
    `async function round() {
        const temp = [cases[0]!]
        temp[0] = { fixture }
        await Promise.resolve()
        temp[0]!.fixture = 'other'
      }
      await Promise.all([round(), round()])`,
    'const temp: typeof cases = []; temp[temp.length] = cases[0]!; temp.length = 0; for (const row of temp) row.fixture = "other"',
    'const temp = [{ fixture }]; if (cases.length) temp[0] = cases[0]!; temp[0] = { fixture }; temp[0]!.fixture = "other"',
    'const temp = [{ fixture }]; if (cases.length) { temp[0] = cases[0]! } temp[0] = { fixture }; temp[0]!.fixture = "other"',
    'const { length } = [cases[0]!]; if (typeof length === "object" && length) length.fixture = "other"',
    'describe.each([1, 2])("round", () => { const temp = [{ fixture }]; temp[0]!.fixture = "other"; temp[0] = cases[0]! })',
    'const temp = [{ fixture }]; describe.each([1, 2])("round", () => { temp[0] = { fixture }; temp[0]!.fixture = "other"; temp[0] = cases[0]! })',
    'const temp: ({ fixture: string } | undefined)[] = [{ fixture }]; for (const item of temp) (item ?? cases[0]!).fixture = "other"',
    'describe.each([{ fixture }])("group", entry => { entry.fixture = "other"; entry = cases[0]! })',
    'describe.each([{ fixture }])("group", entry => { entry = cases[0]!; entry = { fixture }; entry.fixture = "other" })',
    'const temp = [{ fixture }]; const row = temp[1] && cases[0]!; if (row) row.fixture = "other"',
    'const temp = [cases[0]!]; temp.length = 0; for (const extra of temp) extra.fixture = "other"',
    'const temp = [{ fixture }]; for (const item of temp) (item ?? cases[0]!).fixture = "other"; temp.length = 0',
  ])('keeps earlier writes independent of a later row assignment or unused default in %s', (write) => {
    const root = fixture()
    const file = 'apps/web/tests/snapshots/one/session.jsonl'
    writeFileSync(resolve(root, file), header)
    writeFileSync(resolve(root, 'apps/web/tests/one.e2e.ts'), `
      import { launchWebScaffold } from './scaffold.ts'
      import { fileURLToPath } from 'node:url'
      const fixture = fileURLToPath(new URL('./snapshots/one/session.jsonl', import.meta.url))
      const cases = [{ fixture }]
      ${write}
      it.each(cases)('open', async row => {
        await launchWebScaffold({ replayFixture: row.fixture, replayProvidersOnly: true })
      })
    `)
    expect(inspectWebFixtures(root, ['one.e2e.ts'])).toEqual({ files: [file], problems: [] })
  })

  const resize = (target: string, value = 'count') => `{
    temp[0]!.fixture = 'other'
    temp[0] = cases[0]!
    ${target} = ${value}
    temp[0] = { fixture }
  }`
  const early = 'try { round() } catch (error) { if (!(error instanceof ReferenceError)) throw error }'
  it.each([
    ['arrow', `const count = cases.length
      const round = () => ${resize('temp.length')}
      round()
      round()`, false],
    ['function expression', `const count = cases.length
      const round = function () ${resize('temp.length')}
      round()
      round()`, false],
    ['deferred arrow', `const round = () => ${resize('temp.length')}
      const count = cases.length
      round()
      round()`, false],
    ['early arrow', `const round = () => ${resize('temp.length')}
      ${early}
      const count = cases.length
      round()`, true],
    ['uninitialized key', `function round() ${resize('temp[key]')}
      const count = cases.length
      ${early}
      const key = 'length'
      round()`, true],
    ['uninitialized array', `function round() ${resize('late.length')}
      const count = cases.length
      ${early}
      const late = scratch
      round()`, true],
    ['initialized key and array', `function round() ${resize('late[key]')}
      const count = cases.length
      const key = 'length'
      const late = scratch
      const invoke = round
      invoke()
      invoke()`, false],
    ['uninitialized spread companion', `const key = 'length'
      const round = () => ${resize('temp.length', '[...cases, late][key]')}
      ${early}
      const late = { fixture }
      round()`, true],
    ['uninitialized object property', `const round = () => ${resize('temp.length', '[...cases, { fixture: late }].length')}
      ${early}
      const late = fixture
      round()`, true],
    ['initialized spread companion', `const ready = { fixture }
      const round = () => ${resize('temp.length', '[...cases, ready].length')}
      round()
      round()`, false],
    ['uninitialized target element', `const round = () => ${resize(';[late].length', '1')}
      ${early}
      const late = { fixture }
      round()`, true],
    ['local array before closure', `function prepare() {
        const local: number[] = []
        const round = () => ${resize('local.length', '1')}
        round()
        round()
      }
      prepare()`, false],
    ['local array after early call', `function prepare() {
        const round = () => ${resize('local.length', '1')}
        ${early}
        const local: number[] = []
        round()
      }
      prepare()`, true],
    ['array in a known slot', `const holder = [scratch]
      const round = () => ${resize('holder[0]!.length', '1')}
      round()
      round()`, false],
    ['object alias clears the slot', `const holder = [scratch]
      const storage = { holder }
      const round = () => ${resize('holder[0]!.length', '1')}
      storage.holder.length = 0
      try { round() } catch (error) { if (!(error instanceof TypeError)) throw error }
      storage.holder[0] = scratch
      round()`, true],
    ['saved constructed length', `const count = [cases[0]!].length
      const round = () => ${resize('temp.length')}
      round()
      round()`, false],
    ['ordinary length field', `const holder = [{ length: 0 }]
      const round = () => ${resize('holder[0]!.length', '1')}
      round()
      round()`, false],
    ['late holder', `const round = () => ${resize('holder[0]!.length', '1')}
      ${early}
      const holder = [scratch]
      round()`, true],
    ['early slot index', `const holder = [scratch]
      const round = () => ${resize('holder[pos]!.length', '1')}
      ${early}
      const pos = 0
      round()`, true],
    ['initialized slot index', `const holder = [scratch]
      const pos = 0
      const round = () => ${resize('holder[pos]!.length', '1')}
      round()
      round()`, false],
    ['destructured default', `
      function round(count: number) {
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
        scratch.length = count
        temp[0] = { fixture }
      }
      let invoke: (count: number) => void
      ;({ invoke = round } = {})
      try { invoke(-1) } catch (error) { if (!(error instanceof RangeError)) throw error }
      invoke(1)`, true],
    ['hoisted call', `
      try { round() } catch (error) { if (!(error instanceof ReferenceError)) throw error }
      const count = cases.length
      function round() {
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
        temp.length = count
        temp[0] = { fixture }
      }
      round()`, true],
    ['alias called after initialization', `
      function round() {
        temp[0]!.fixture = 'other'
        temp[0] = cases[0]!
        temp.length = count
        temp[0] = { fixture }
      }
      const count = cases.length
      const invoke = round
      invoke()
      invoke()`, false],
  ] as const)('checks the first possible call in both recording readers for %s', (_name, calls, changed) => {
    const root = fixture()
    const file = acp + '/run/session.v4.jsonl'
    const path = 'apps/web/tests/one.e2e.ts'
    mkdirSync(dirname(resolve(root, file)), { recursive: true })
    writeFileSync(resolve(root, file), header)
    writeFileSync(resolve(root, path), `
      import { launchWebScaffold } from './scaffold.ts'
      import { fileURLToPath } from 'node:url'
      const fixture = fileURLToPath(new URL('../../../${file}', import.meta.url))
      const cases = [{ fixture }]
      const temp = [{ fixture }]
      const scratch: number[] = []
      ${calls}
      it.each(cases)('open', async row => {
        await launchWebScaffold({ replayFixture: row.fixture, replayProvidersOnly: true })
      })
    `)
    const inputs = inspectWebFixtures(root, ['one.e2e.ts'])
    const readers = () => loadWebRecordingPolicy(root, [file]).sharedInputs[file]
    if (changed) {
      const problem = 'Web recording table rows must keep their original fixture and override'
      expect.soft(inputs.problems).toEqual([{ path, message: expect.stringContaining(problem) }])
      expect(readers).toThrow(problem)
    } else {
      expect.soft(inputs).toEqual({ files: [file], problems: [] })
      expect(readers()).toEqual(['one.e2e.ts'])
    }
  })

  it.each(['flag', 'before'])('checks the %s read after concurrent calls update a shared flag', (condition) => {
    const root = fixture()
    const path = 'apps/web/tests/one.e2e.ts'
    writeFileSync(resolve(root, 'apps/web/tests/snapshots/one/session.jsonl'), header)
    writeFileSync(resolve(root, 'apps/web/tests/snapshots/two/replay.override.json'), '[]')
    writeFileSync(resolve(root, path), `
      import { fileURLToPath } from 'node:url'
      import { launchWebScaffold } from './scaffold.ts'
      const file = fileURLToPath(new URL('./snapshots/one/session.jsonl', import.meta.url))
      const script = fileURLToPath(new URL('./snapshots/two/replay.override.json', import.meta.url))
      let flag = false
      async function open(next: boolean) {
        flag = next
        const before = flag
        await Promise.resolve()
        return launchWebScaffold({
          replayFixture: file, ...(before ? { replayProvidersOnly: true } : {}), ...(${condition} ? {} : { replayOverride: script }),
        })
      }
      await Promise.all([open(true), open(false)])
    `)
    expect(inspectWebFixtures(root, ['one.e2e.ts']).problems).toEqual(condition === 'flag'
      ? [{ path, message: expect.stringContaining('replayProvidersOnly cannot combine') }] : [])
  })

  it('reports a circular negation at its scenario', () => {
    const root = fixture()
    const path = 'apps/web/tests/one.e2e.ts'
    writeFileSync(resolve(root, path), `
      import { launchWebScaffold } from './scaffold.ts'
      const a = !b, b = a
      launchWebScaffold({ ...(a ? { replayProvidersOnly: true } : {}) })
    `)
    expect(inspectWebFixtures(root, ['one.e2e.ts']).problems).toEqual([
      { path, message: expect.stringContaining('Circular Web recording condition') },
    ])
  })

  it('keeps distinct table parameters with the same spelling in nested cases', () => {
    const root = fixture()
    writeFileSync(resolve(root, 'apps/web/tests/one.e2e.ts'), `
      import { launchWebScaffold } from './scaffold.ts'
      import { fileURLToPath } from 'node:url'
      const fixture = fileURLToPath(new URL('./snapshots/one/session.jsonl', import.meta.url))
      const script = fileURLToPath(new URL('./snapshots/two/replay.override.json', import.meta.url))
      describe.each([{ fixture }])('outer', row => {
        const noScript = !('replayOverride' in row)
        it.each([{ fixture, replayOverride: script }])('inner', async row => {
          await launchWebScaffold({
            replayFixture: row.fixture, ...(noScript ? { replayProvidersOnly: true } : {}),
            ...('replayOverride' in row ? { replayOverride: row.replayOverride } : {}),
          })
        })
      })
    `)
    expect(inspectWebFixtures(root, ['one.e2e.ts']).problems).toEqual([
      { path: 'apps/web/tests/one.e2e.ts', message: expect.stringContaining('replayProvidersOnly cannot combine') },
    ])
  })

  it('retains explicit replay overrides across unrelated option spreads', () => {
    const root = fixture()
    const entry = resolve(root, 'apps/web/tests/one.e2e.ts')
    const script = 'apps/web/tests/expected/receipt/replay.override.json'
    const opts = `
      import { fileURLToPath } from 'node:url'
      import { join } from 'node:path'
      import { launchWebScaffold } from './scaffold.ts'
      const dir = fileURLToPath(new URL('./expected/receipt', import.meta.url))
      const timing = { paceMs: 0 }
      const file = join(dir, 'session.jsonl')
      const script = join(dir, 'replay.override.json')
    `
    for (const spread of [
      '...timing, replayFixture: file, replayOverride: script',
      'replayFixture: file, ...{ paceMs: 1 }, replayOverride: script',
      'replayFixture: file, ...{ replayOverride: script }',
    ]) {
      writeFileSync(entry, opts + `await launchWebScaffold({ ${spread} })`)
      expect(inspectWebFixtures(root, ['one.e2e.ts']).problems).toEqual([
        { path: script, message: expect.stringContaining('override file not found') },
      ])
    }
  })

  it('binds split recording reads to their own constants and preserves script-only replay', () => {
    const root = fixture()
    const tests = resolve(root, 'apps/web/tests')
    const input = 'apps/web/tests/snapshots/one/session.jsonl'
    const source = `
      import { readFile as load, writeFile } from 'node:fs/promises'
      import { join as append } from 'node:path'
      import { fileURLToPath as local } from 'node:url'
      import { launchWebScaffold as launch } from './scaffold.ts'
      const directory = local(new URL('./snapshots/one', import.meta.url))
      const recording = append(directory, 'session.jsonl')
      const seed = append(directory, 'seed.jsonl')
      const temp = append(sidecarRoot, 'session.jsonl')
      await launch({ replayFixture: recording, replayOverride: script })
      await writeFile(seed, text)
      await load(temp, 'utf8')
      function example(recording) { return load(recording, 'utf8') }
      function other(load) { return load(seed, 'utf8') }
      // await load(seed, 'utf8')
    `.replaceAll('\n', '\r\n')
    const path = resolve(tests, 'one.e2e.ts')
    writeFileSync(path, source)
    const inspect = () => inspectWebFixtures(root, ['one.e2e.ts'])
    expect(inspect()).toEqual({ files: [], problems: [] })
    const expected = [{ path: input, message: 'missing recorded input referenced by one.e2e.ts' }]
    writeFileSync(path, source + 'await launch({ replayFixture: recording, replayProvidersOnly: true })')
    expect(inspect().problems).toEqual(expected)
    writeFileSync(path, source + "await load(recording, 'utf8')\r\nawait load(recording, 'utf8')")
    expect(inspect().problems).toEqual(expected)
    writeFileSync(resolve(tests, 'two.e2e.ts'), `await readFile(join(REPO_ROOT, '${input}'), 'utf8')`)
    expect(inspectWebFixtures(root, ['one.e2e.ts', 'two.e2e.ts']).problems).toEqual(expected)
    writeFileSync(resolve(root, input), header)
    expect(inspectWebFixtures(root, ['two.e2e.ts', 'one.e2e.ts'])).toEqual({ files: [input], problems: [] })
  })

  it('checks the repository join only for selected local inputs and keeps the directory scan', () => {
    const root = fixture()
    const tests = resolve(root, 'apps/web/tests')
    const seed = 'apps/web/tests/snapshots/one/seed.jsonl'
    writeFileSync(resolve(tests, 'one.e2e.ts'), `
      // join(REPO_ROOT, '${seed}')
      const description = "join(REPO_ROOT, '${seed}')"
      const other = join(project, '${seed}')
      const lookalike = combine(REPO_ROOT, '${seed}')
      const sibling = join(REPO_ROOT, 'apps/web/tests/snapshots/one/seed.expected.jsonl')
      const outside = join(REPO_ROOT, 'apps/web/tests/snapshots-archive/one/seed.jsonl')
      const child = join(REPO_ROOT, '${seed}', 'other')
    `)
    writeFileSync(resolve(tests, 'two.e2e.ts'), `await readFile(join(REPO_ROOT, '${seed}'), 'utf8')`)
    expect(inspectWebFixtures(root, ['one.e2e.ts'])).toEqual({ files: [], problems: [] })
    const rejected = cli(root, '--focused', '--scenarios', JSON.stringify(['one.e2e.ts', 'two.e2e.ts']))
    expect(rejected.status, rejected.stderr).toBe(1)
    expect(rejected.stderr).toContain(`${seed}: missing recorded input referenced by two.e2e.ts`)
    writeFileSync(resolve(root, seed), header)
    writeFileSync(resolve(tests, 'snapshots/one/session.jsonl'), '{broken\n')
    expect(inspectWebFixtures(root, ['two.e2e.ts']).problems.map(issue => issue.path)).toEqual([
      'apps/web/tests/snapshots/one/session.jsonl',
    ])
  })

  it('checks the same local recording once across repository, module and helper reads in either order', () => {
    const root = fixture()
    const tests = resolve(root, 'apps/web/tests')
    const seed = 'apps/web/tests/snapshots/one/seed.jsonl'
    writeFileSync(resolve(tests, 'one.e2e.ts'), `await readFile(join(REPO_ROOT, '${seed}'), 'utf8')`)
    writeFileSync(resolve(tests, 'two.e2e.ts'), "await readFile(new URL('./snapshots/one/seed.jsonl', import.meta.url))")
    writeFileSync(resolve(tests, 'personal-computers-fixture.ts'), `
      export function launchPersonalComputersFixture() {
        return readFile(new URL('./snapshots/one/seed.jsonl', import.meta.url))
      }
    `)
    writeFileSync(resolve(tests, 'managed-prompt-reload.e2e.ts'), `
      import { launchPersonalComputersFixture } from './personal-computers-fixture.ts'
      await launchPersonalComputersFixture()
    `)
    const readers = ['one.e2e.ts', 'two.e2e.ts', 'managed-prompt-reload.e2e.ts']
    for (const order of [readers, [...readers].reverse()]) {
      expect(inspectWebFixtures(root, order).problems).toEqual([
        { path: seed, message: `missing recorded input referenced by ${order[0]}` },
      ])
    }
    writeFileSync(resolve(root, seed), header)
    expect(inspectWebFixtures(root, readers)).toEqual({ files: [seed], problems: [] })
  })

  it('checks just the local seed opened by the personal computer helper, including aliased calls', () => {
    const root = fixture()
    const tests = resolve(root, 'apps/web/tests')
    const seed = 'apps/web/tests/snapshots/one/seed.jsonl'
    writeFileSync(resolve(tests, 'personal-computers-fixture.ts'), `
      export async function launchPersonalComputersFixture() {
        return readFile(fileURLToPath(new URL('./snapshots/one/seed.jsonl', import.meta.url)), 'utf8')
      }
      throw new Error('Preflight must not execute helpers')
    `)
    writeFileSync(resolve(tests, 'one.e2e.ts'), `
      import { launchPersonalComputersFixture as launch } from './personal-computers-fixture.ts'
      await launch({ remoteReplay: { file: reply, children: [] } })
      await launch()
    `)
    writeFileSync(resolve(tests, 'two.e2e.ts'), `
      import * as computers from './personal-computers-fixture.ts'
      await computers.launchPersonalComputersFixture()
    `)
    writeFileSync(resolve(tests, 'snapshots/one/session.jsonl'), '{unrelated')
    const inspect = () => inspectWebFixtures(root, ['one.e2e.ts', 'two.e2e.ts'])
    expect(inspect().problems.map(issue => issue.path)).toEqual([seed])
    writeFileSync(resolve(root, seed), header)
    expect(inspect()).toEqual({ files: [seed], problems: [] })
    expect(inspectWebFixtures(root, ['two.e2e.ts']).files).toEqual([seed])
    for (const body of ['', '{bad', '{"type":"other"}', header + '{broken\n']) {
      writeFileSync(resolve(root, seed), body)
      expect(inspect().problems.map(issue => issue.path)).toEqual([seed])
    }
    const result = cli(root, '--focused', '--scenarios', JSON.stringify(['one.e2e.ts']))
    expect(result.status, result.stderr).toBe(1)
    expect(result.stderr).toContain(seed)
    expect(result.stderr).not.toContain('session.jsonl')
  })

  it('reports one missing seed when the same scenario both reads it and launches the fixture', () => {
    const root = fixture()
    const tests = resolve(root, 'apps/web/tests')
    writeFileSync(resolve(tests, 'personal-computers-fixture.ts'), `
      export function launchPersonalComputersFixture() {
        return readFile(fileURLToPath(new URL('./snapshots/one/seed.jsonl', import.meta.url)), 'utf8')
      }
    `)
    writeFileSync(resolve(tests, 'one.e2e.ts'), `
      import { launchPersonalComputersFixture } from './personal-computers-fixture.ts'
      await launchPersonalComputersFixture()
      await readFile(new URL('./snapshots/one/seed.jsonl', import.meta.url))
      await readFile(new URL('./snapshots/one/seed.jsonl', import.meta.url))
    `)
    expect(inspectWebFixtures(root, ['one.e2e.ts']).problems).toEqual([{
      path: 'apps/web/tests/snapshots/one/seed.jsonl', message: 'missing recorded input referenced by one.e2e.ts',
    }])
  })

  it('keeps helper seeds out of unrelated selections and rejects unresolved seed paths for callers', () => {
    const root = fixture()
    const tests = resolve(root, 'apps/web/tests')
    writeFileSync(resolve(tests, 'personal-computers-fixture.ts'), `
      export function launchPersonalComputersFixture() {
        const unused = new URL('./snapshots/one/seed.jsonl', import.meta.url)
        return readFile(fileURLToPath(new URL(dynamicSeed, import.meta.url)), 'utf8')
      }
    `)
    writeFileSync(resolve(tests, 'one.e2e.ts'), `
      import { personalTargets } from './personal-computers-fixture.ts'
      import type { launchPersonalComputersFixture as start } from './personal-computers-fixture.ts'
      // await start()
      use(personalTargets)
    `)
    writeFileSync(resolve(tests, 'two.e2e.ts'), `
      import { launchPersonalComputersFixture } from './personal-computers-fixture.ts'
      await launchPersonalComputersFixture()
    `)
    expect(inspectWebFixtures(root, ['one.e2e.ts'])).toEqual({ files: [], problems: [] })
    expect(() => inspectWebFixtures(root, ['two.e2e.ts'])).toThrow(/personal-computers-fixture\.ts.*seed/)
  })

  it('decodes an ACP recording once when both a fixed reader and a role reader select it', () => {
    const root = fixture()
    const file = acp + '/run/session.v4.jsonl'
    mkdirSync(dirname(resolve(root, file)), { recursive: true })
    writeFileSync(resolve(root, file), header)
    writeFileSync(resolve(root, 'apps/web/tests/one.e2e.ts'), `const file = join(REPO_ROOT, '${file}')`)
    writeFileSync(resolve(root, 'apps/web/tests/two.e2e.ts'), `await selectedSessionFixture(join(REPO_ROOT, '${file}'))`)
    expect(inspectWebFixtures(root, ['one.e2e.ts', 'two.e2e.ts'])).toEqual({ files: [file], problems: [] })
  })

  it('checks the exact ACP files opened through URL and join even with a newer generation on disk', () => {
    const root = fixture()
    const dir = resolve(root, acp, 'run')
    mkdirSync(dir, { recursive: true })
    const parent = acp + '/run/session.v4.jsonl'
    const child = acp + '/run/session.1.v4.jsonl'
    writeFileSync(resolve(root, 'apps/web/tests/one.e2e.ts'), `
      // new URL('../../../${acp}/run/session.v2.jsonl', import.meta.url)
      const parent = new URL('../../../${parent}', import.meta.url)
      const child = join(REPO_ROOT, '${child}')
    `)
    writeFileSync(resolve(dir, 'session.v3.jsonl'), '{broken')
    writeFileSync(resolve(dir, 'session.v5.jsonl'), '{broken')
    writeFileSync(resolve(root, parent), header)
    expect(inspectWebFixtures(root, ['one.e2e.ts']).problems).toEqual([{
      path: child, message: 'missing recorded input referenced by one.e2e.ts',
    }])
    writeFileSync(resolve(root, child), header)
    expect(inspectWebFixtures(root, ['one.e2e.ts'])).toEqual({ files: [child, parent], problems: [] })
    writeFileSync(resolve(root, child), header.replace('"version":4', '"version":5'))
    writeFileSync(resolve(root, parent), header + '{broken\n')
    const errors = inspectWebFixtures(root, ['one.e2e.ts']).problems
    expect(errors.map(item => item.path)).toEqual([child, parent])
    expect(errors[0]?.message).toContain('filename declares Session format v4, header declares v5')
  })

  it('selects only the requested ACP role and generation from the matching parameter table', () => {
    const root = fixture()
    const dir = resolve(root, acp, 'run')
    mkdirSync(dir, { recursive: true })
    const source = `
      const unrelated = { fixture: 'other' }
      it.each([{ fixture: 'run' }])('reads a receipt', async ({ fixture }) => {
        await selectedSessionFixture(join(REPO_ROOT, '${acp}', fixture, 'session.v4.jsonl'))
      })
    `
    const entry = resolve(root, 'apps/web/tests/one.e2e.ts')
    writeFileSync(entry, source)
    writeFileSync(resolve(dir, 'session.v4.jsonl'), '{broken')
    writeFileSync(resolve(dir, 'session.v5.jsonl'), header.replace('"version":4', '"version":5'))
    writeFileSync(resolve(dir, 'session.1.v4.jsonl'), '{broken')
    const inspect = () => inspectWebFixtures(root, ['one.e2e.ts'])
    expect(inspect()).toEqual({ files: [acp + '/run/session.v5.jsonl'], problems: [] })
    writeFileSync(entry, source.replace('session.v4', 'session.1.v4'))
    expect(inspect().problems).toEqual([{ path: acp + '/run/session.1.v4.jsonl', message: expect.stringContaining('invalid JSONL header') }])
    writeFileSync(entry, source.replace('session.v4', 'session.2.v4'))
    expect(inspect().problems[0]?.message).toContain('missing Session fixture role 2')
    writeFileSync(entry, source)
    writeFileSync(resolve(dir, 'session.v6.jsonl'), '{broken')
    expect(inspect().problems[0]?.path).toBe(acp + '/run/session.v6.jsonl')
    writeFileSync(resolve(dir, 'session.3.v5.jsonl'), header)
    expect(inspect().problems[0]?.message).toContain('roles must be contiguous')
  })

  it.each([
    ['const path = join(REPO_ROOT, root, fixture, name)', 'Unsupported ACP fixture path'],
    ["const path = join(REPO_ROOT, root, fixture, 'session.v4.jsonl')", 'Expected an inline ACP fixture table'],
    ["it.each([{ fixture: variable }])('reads', () => join(REPO_ROOT, root, fixture, 'session.v4.jsonl'))",
      'Expected a literal ACP fixture directory in each row'],
  ])('refuses unresolved ACP parameters in %s', (expression, message) => {
    const root = fixture()
    const path = 'apps/web/tests/one.e2e.ts'
    writeFileSync(resolve(root, path), expression.replace('root', `'${acp}'`))
    expect(inspectWebFixtures(root, ['one.e2e.ts']).problems).toEqual([{ path, message }])
  })

  it('blocks a corrupt ACP input through the public command only when its scenario is selected', () => {
    const root = fixture()
    const dir = resolve(root, acp, 'run')
    mkdirSync(dir, { recursive: true })
    const path = acp + '/run/session.v4.jsonl'
    writeFileSync(resolve(root, 'apps/web/tests/one.e2e.ts'), `const file = join(REPO_ROOT, '${path}')`)
    writeFileSync(resolve(root, path), header)
    const other = acp + '/run/session.1.v4.jsonl'
    writeFileSync(resolve(root, 'apps/web/tests/two.e2e.ts'), `const file = join(REPO_ROOT, '${other}')`)
    writeFileSync(resolve(root, other), '{broken')
    writeFileSync(resolve(root, 'apps/web/tests/snapshots/two/session.jsonl'), '{broken')
    const focused = () => cli(root, '--focused', '--scenarios', JSON.stringify(['one.e2e.ts']))
    const accepted = focused()
    expect(accepted.status, accepted.stderr).toBe(0)
    expect(accepted.stdout).toContain('1 Session files, 0 admission failures')
    writeFileSync(resolve(root, path), header + '{"type":"turn/start","seq":0,"data":{"turn":1}}\n')
    const rejected = focused()
    expect(rejected.status, rejected.stderr).toBe(1)
    expect(rejected.stderr).toContain(path)
    expect(rejected.stderr).toContain('both seq and time')
    expect(rejected.stderr).not.toContain('snapshots/two')
    expect(rejected.stderr).not.toContain(other)
    expect(inspectWebFixtures(root, ['two.e2e.ts']).problems.map(issue => issue.path)).toContain(other)
  })

  it('refuses missing literal inputs while ignoring comments and unrelated scenarios', () => {
    const root = fixture()
    writeFileSync(resolve(root, 'apps/web/tests/one.e2e.ts'),
      "// './snapshots/one/comment.jsonl'\nconst fixture = './snapshots/one/session.jsonl'\n")
    expect(inspectWebFixtures(root, ['one.e2e.ts']).problems).toEqual([{
      path: 'apps/web/tests/snapshots/one/session.jsonl',
      message: 'missing recorded input referenced by one.e2e.ts',
    }])
  })

  it.each(['', '{"jsonrpc":"2.0"}\n'])('refuses a Session fixture without its required header: %j', (source) => {
    const root = fixture()
    writeFileSync(resolve(root, 'apps/web/tests/snapshots/one/session.jsonl'), source)
    expect(inspectWebFixtures(root, ['one.e2e.ts']).problems).toHaveLength(1)
  })
  it('validates selected Session files without consuming unrelated wire goldens', () => {
    const root = fixture()
    writeFileSync(resolve(root, 'apps/web/tests/snapshots/one/session.jsonl'), header)
    writeFileSync(resolve(root, 'apps/web/tests/snapshots/one/stdout.expected.jsonl'), '{"jsonrpc":"2.0"}\n')
    writeFileSync(resolve(root, 'apps/web/tests/snapshots/two/session.jsonl'), '{broken\n')
    expect(inspectWebFixtures(root, ['one.e2e.ts'])).toEqual({
      files: ['apps/web/tests/snapshots/one/session.jsonl'], problems: [],
    })
  })

  it('validates referenced corpus inputs outside the local golden tree, including generation names', () => {
    const root = fixture()
    const dir = resolve(root, 'snapshots/web/owned')
    mkdirSync(dir, { recursive: true })
    writeFileSync(resolve(root, 'apps/web/tests/one.e2e.ts'),
      "const fixture = '../../../snapshots/web/owned/session.v4.jsonl'\n")
    const path = resolve(dir, 'session.v4.jsonl')
    writeFileSync(path, header)
    expect(inspectWebFixtures(root, ['one.e2e.ts'])).toEqual({
      files: ['snapshots/web/owned/session.v4.jsonl'], problems: [],
    })
    writeFileSync(path, header.replace('\"version\":4', '\"version\":5'))
    expect(inspectWebFixtures(root, ['one.e2e.ts']).problems).toHaveLength(1)
    writeFileSync(path, header + '{\"type\":\"turn/start\",\"seq\":0,\"data\":{\"turn\":1}}\n')
    expect(inspectWebFixtures(root, ['one.e2e.ts']).problems[0]?.message).toContain('both seq and time')
  })

  it('selects the latest corpus generation and rejects malformed roles through the public command', () => {
    const root = fixture()
    const dir = resolve(root, 'snapshots/web/owned')
    mkdirSync(dir, { recursive: true })
    writeFileSync(resolve(root, 'apps/web/tests/one.e2e.ts'),
      "const fixture = '../../../snapshots/web/owned/session.v4.jsonl'\n")
    writeFileSync(resolve(root, 'apps/web/tests/snapshots/two/session.jsonl'), header)
    writeFileSync(resolve(dir, 'session.v4.jsonl'), header)
    writeFileSync(resolve(dir, 'session.v5.jsonl'), header.replace('"version":4', '"version":5'))
    expect(inspectWebFixtures(root, ['one.e2e.ts'])).toEqual({
      files: ['snapshots/web/owned/session.v5.jsonl'], problems: [],
    })
    expect(cli(root).status).toBe(0)
    writeFileSync(resolve(dir, 'session.2.v5.jsonl'), header.replace('"version":4', '"version":5'))
    writeFileSync(resolve(root, 'apps/web/tests/snapshots/two/session.jsonl'), '{broken\n')
    const rejected = cli(root)
    expect(rejected.status, rejected.stderr).toBe(1)
    expect(rejected.stderr).toContain('roles must be contiguous')
    expect(rejected.stderr).toContain('invalid JSONL header')
  })

  it('reports every invalid selected file instead of stopping at the first one', () => {
    const root = fixture()
    writeFileSync(resolve(root, 'apps/web/tests/snapshots/one/session.jsonl'), header
      + '{"type":"user/message","data":{"content":"invalid"}}\n')
    writeFileSync(resolve(root, 'apps/web/tests/snapshots/two/session.jsonl'), '{broken\n')
    expect(inspectWebFixtures(root, ['one.e2e.ts', 'two.e2e.ts']).problems.map(problem => problem.path)).toEqual([
      'apps/web/tests/snapshots/one/session.jsonl',
      'apps/web/tests/snapshots/two/session.jsonl',
    ])
  })

  it('accepts an admitted corpus and refuses corruption through the public command', () => {
    const root = fixture()
    writeFileSync(resolve(root, 'apps/web/tests/snapshots/one/session.jsonl'), header)
    writeFileSync(resolve(root, 'apps/web/tests/snapshots/two/session.jsonl'), header)
    const accepted = cli(root)
    expect(accepted.status, accepted.stderr).toBe(0)
    expect(accepted.stdout).toContain('2 Session files, 0 admission failures')
    writeFileSync(resolve(root, 'apps/web/tests/snapshots/two/session.jsonl'), header
      + '{"type":"turn/start","seq":0,"data":{"turn":1}}\n')
    const rejected = cli(root)
    expect(rejected.status, rejected.stderr).toBe(1)
    expect(rejected.stderr).toContain('both seq and time')
  })
})
