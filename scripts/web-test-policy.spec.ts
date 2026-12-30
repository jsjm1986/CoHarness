import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix, resolve } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { parseSessionFixtureName, sessionFixtureFiles } from '../packages/test-support/session-snapshot/src/session-files.ts'
import { clientSurfacePackages, loadWebRecordingPolicy } from './ci-pr-scope.ts'
import { inspectWebFixtures } from './verify-web-fixtures.ts'
import {
  expandPackageGroups,
  exactScenarioFiles,
  focusedScenarioFiles,
  listWebScenarioFiles,
  loadWebTestPolicy,
  scanGoldenOwners,
  validateWebTestPolicy,
  WEB_TESTS_ROOT,
} from './web-test-policy.ts'

const root = process.cwd()
const policy = loadWebTestPolicy(root)
const goldenOwners = scanGoldenOwners(root)

function scenarioNames(): ReadonlySet<string> {
  return new Set(listWebScenarioFiles(root))
}

describe('web test policy document', () => {
  it('loads the checked-in policy at version 1 with the full fallback', () => {
    expect(policy.version).toBe(1)
    expect(policy.unknown).toBe('full')
    expect(policy.groups.length).toBeGreaterThan(0)
    expect(new Set(policy.groups).size).toBe(policy.groups.length)
    expect(policy.smokeScenarios.length).toBeGreaterThan(0)
  })

  it('maps every browser scenario on disk to exactly one group', () => {
    const onDisk = scenarioNames()
    const mapped = new Set(Object.keys(policy.scenarios))
    expect(mapped.size).toBe(onDisk.size)
    expect([...onDisk].filter(name => !mapped.has(name))).toEqual([])
    expect([...mapped].filter(name => !onDisk.has(name))).toEqual([])
  })

  it('maps every scenario file to an existing regular file', () => {
    for (const scenario of Object.keys(policy.scenarios)) {
      const path = resolve(root, WEB_TESTS_ROOT, scenario)
      expect(statSync(path).isFile(), scenario).toBe(true)
    }
  })

  it.each([
    'bash-abort-row.e2e.ts', 'diff-context.e2e.ts', 'skill-tool-row.e2e.ts', 'tool-details.e2e.ts',
    'workflow-run.e2e.ts', 'managed-prompt-reload.e2e.ts', 'steward-rescue-directory.e2e.ts',
  ])('registers the external example paths used by %s even when older recordings still exist', (scenario) => {
    const file = resolve(root, WEB_TESTS_ROOT, scenario)
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest)
    const recordings = 'examples/acp-agent/tests/snapshots/'
    const inputs = new Set<string>()
    const cases = new Set<string>()
    let role: number | undefined
    const visit = (node: ts.Node): void => {
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL') {
        const [literal] = node.arguments ?? []
        if (literal && ts.isStringLiteralLike(literal)) {
          const path = posix.join(WEB_TESTS_ROOT, literal.text)
          if (path.startsWith(recordings) || path.startsWith('apps/cli/config/examples/steward-rescue/')) inputs.add(path)
        }
      } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'join') {
        const [base, literal, parameter, name] = node.arguments
        if (base && ts.isIdentifier(base) && base.text === 'REPO_ROOT' && literal && ts.isStringLiteralLike(literal)) {
          if (literal.text.startsWith(recordings)) inputs.add(literal.text)
          if (literal.text + '/' === recordings && parameter && ts.isIdentifier(parameter) && parameter.text === 'fixture'
            && name && ts.isStringLiteralLike(name)) role = parseSessionFixtureName(name.text)?.index
        }
      } else if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'fixture'
        && ts.isStringLiteralLike(node.initializer)) cases.add(node.initializer.text)
      ts.forEachChild(node, visit)
    }
    visit(source)
    if (scenario === 'tool-details.e2e.ts') {
      // The detail cases use selectedSessionFixture, so their parent can advance without a source edit.
      expect(role).toBe(0)
      expect(cases.size).toBeGreaterThanOrEqual(3)
      for (const fixture of cases) {
        const directory = posix.join(recordings, fixture)
        const [parent] = sessionFixtureFiles(readdirSync(resolve(root, directory)))
        inputs.add(posix.join(directory, parent!.name))
      }
    }
    expect(inputs.size).toBeGreaterThanOrEqual(scenario === 'workflow-run.e2e.ts' ? 2 : 1)
    for (const input of inputs) expect(policy.sharedInputs[input] ?? [], input).toContain(scenario)
    const preflight = inspectWebFixtures(root, [scenario])
    expect(preflight.problems).toEqual([])
    expect(preflight.files.filter(file => file.startsWith(recordings))).toEqual(
      [...inputs].filter(file => file.startsWith(recordings)).sort(),
    )
  })

  it('uses the directory actually read by the scenario when recording roles change', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'web-role-selection-'))
    try {
      const scenario = 'tool-details.e2e.ts'
      const dir = 'examples/acp-agent/tests/snapshots/workflow-run/'
      const first = dir + 'session.v6.jsonl'
      const next = dir + 'session.v7.jsonl'
      const child = dir + 'session.1.v7.jsonl'
      const gap = dir + 'session.3.v7.jsonl'
      mkdirSync(resolve(tmp, dir), { recursive: true })
      mkdirSync(resolve(tmp, WEB_TESTS_ROOT), { recursive: true })
      mkdirSync(resolve(tmp, 'scripts'))
      writeFileSync(resolve(tmp, 'scripts/web-test-policy.json'), JSON.stringify({
        ...policy, sharedInputs: { [first]: [scenario] },
        scenarios: { [scenario]: 'conversation' }, smokeScenarios: [scenario],
      }))
      writeFileSync(resolve(tmp, WEB_TESTS_ROOT, scenario), `
        import { selectedSessionFixture } from './scaffold.ts'
        await selectedSessionFixture(join(REPO_ROOT, '${first}'))
      `)
      const readers = (path: string) => loadWebRecordingPolicy(tmp, [path]).sharedInputs[path]
      for (const name of [first, next, child]) writeFileSync(resolve(tmp, name), readFileSync(resolve(root, name)))
      expect(readers(first)).toEqual([scenario])
      expect(readers(next)).toEqual([scenario])
      expect(inspectWebFixtures(tmp, [scenario])).toEqual({ files: [next], problems: [] })
      expect(readers(child)).toBeUndefined()
      writeFileSync(resolve(tmp, gap), '{}')
      expect(readers(gap)).toEqual([scenario])
      expect(inspectWebFixtures(tmp, [scenario]).problems[0]?.message).toContain('roles must be contiguous')
      rmSync(resolve(tmp, gap))
      rmSync(resolve(tmp, next))
      expect(readers(next)).toEqual([scenario])
      expect(inspectWebFixtures(tmp, [scenario])).toEqual({ files: [first], problems: [] })
      rmSync(resolve(tmp, first))
      expect(() => readers(first)).toThrow(/existing regular file/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('tracks the personal computer seed through local calls without matching names or type imports alone', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'web-seed-owners-'))
    try {
      const tests = join(tmp, WEB_TESTS_ROOT)
      mkdirSync(join(tests, 'nested'), { recursive: true })
      writeFileSync(join(tests, 'personal-computers-fixture.ts'), `
        export function launchPersonalComputersFixture() {
          return readFile(new URL('./snapshots/renamed/seed.jsonl', import.meta.url), 'utf8')
        }
        export function unrelated() { return new URL('./snapshots/other/seed.jsonl', import.meta.url) }
      `)
      const imported = "import { launchPersonalComputersFixture as start } from './personal-computers-fixture.ts'"
      writeFileSync(join(tests, 'alias.e2e.ts'), `${imported}\nstart()\nstart()`)
      writeFileSync(join(tests, 'nested/owner.e2e.ts'), `
        import * as fixtures from '../personal-computers-fixture.ts'
        fixtures.launchPersonalComputersFixture()
      `)
      writeFileSync(join(tests, 'direct.snapshot.ts'), "const seed = './snapshots/renamed/seed.jsonl'")
      writeFileSync(join(tests, 'unused.e2e.ts'), `${imported}\n// start()\nconst s = 'start()'`)
      writeFileSync(join(tests, 'types.e2e.ts'), `
        import { type launchPersonalComputersFixture as run } from './personal-computers-fixture.ts'
        import type * as fixture from './personal-computers-fixture.ts'
        function run() {}
        run()
      `)
      writeFileSync(join(tests, 'near.e2e.ts'), `${imported.replace('./', './nested/')}\nstart()`)
      writeFileSync(join(tests, 'other.e2e.ts'), `
        import * as tools from './personal-computers-fixture.ts'
        tools.unrelated()
      `)
      expect([...scanGoldenOwners(tmp)]).toEqual([['renamed', ['alias.e2e.ts', 'direct.snapshot.ts', 'nested/owner.e2e.ts']]])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('separates Web expectations from snapshots with the same directory name', () => {
    const root = mkdtempSync(join(tmpdir(), 'web-expected-'))
    try {
      const tests = join(root, WEB_TESTS_ROOT)
      mkdirSync(tests, { recursive: true })
      writeFileSync(join(tests, 'aria.e2e.ts'), "new URL('./expected/chat/ui.aria.md', import.meta.url)")
      writeFileSync(join(tests, 'joined.e2e.ts'), "join(import.meta.dirname, 'expected',\r\n 'chat', 'ui.expected.md')")
      writeFileSync(join(tests, 'snap.snapshot.ts'), "join(base, 'snapshots/chat/ui.expected.md')")
      writeFileSync(join(tests, 'other.e2e.ts'), "join(base, 'unexpected/chat/ui.expected.md')")
      expect([...scanGoldenOwners(root)]).toEqual([
        ['chat', ['snap.snapshot.ts']],
        ['expected/chat', ['aria.e2e.ts', 'joined.e2e.ts']],
      ])
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })

  it('keeps shared expectation readers across comments and ignores commented paths', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'web-expected-readers-'))
    try {
      const tests = join(tmp, WEB_TESTS_ROOT)
      mkdirSync(tests, { recursive: true })
      writeFileSync(join(tests, 'one.e2e.ts'), "new URL('./expected/chat/ui.aria.md', import.meta.url)")
      writeFileSync(join(tests, 'two.e2e.ts'), "join(import.meta.dirname, 'expected', /* suite */ 'chat', 'ui.expected.md')")
      writeFileSync(join(tests, 'unused.e2e.ts'), "// join(import.meta.dirname, 'expected/chat')")
      expect(scanGoldenOwners(tmp).get('expected/chat')).toEqual(['one.e2e.ts', 'two.e2e.ts'])
    } finally {
      rmSync(tmp, { force: true, recursive: true })
    }
  })

  it('keeps literal expectation directories up to an interpolated filename in either path form', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'web-expected-templates-'))
    try {
      const tests = join(tmp, WEB_TESTS_ROOT)
      mkdirSync(tests, { recursive: true })
      writeFileSync(join(tests, 'url.e2e.ts'), 'new URL(`./expected/chat/${name}.aria.md`, import.meta.url)')
      writeFileSync(join(tests, 'joined.e2e.ts'), "join(import.meta.dirname, 'expected', `chat/${name}.aria.md`)")
      writeFileSync(join(tests, 'prefix.e2e.ts'), 'new URL(`./expected/chat${suffix}/ui.aria.md`, import.meta.url)')
      writeFileSync(join(tests, 'snapshot.e2e.ts'), "readFile('snapshots/history/seed.jsonl')")
      const full = scanGoldenOwners(tmp)
      expect(full.get('expected/chat')).toEqual(['joined.e2e.ts', 'url.e2e.ts'])
      expect(scanGoldenOwners(tmp, ['apps/web/tests/expected/chat/old.aria.md', 'docs/testing.md'])).toEqual(full)
      expect([...scanGoldenOwners(tmp, ['apps/web/tests/snapshots/history/seed.jsonl'])])
        .toEqual([['history', ['snapshot.e2e.ts']]])
    } finally {
      rmSync(tmp, { force: true, recursive: true })
    }
  })

  it('normalizes separators between adjacent expectation path arguments', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'web-expected-parts-'))
    try {
      const tests = join(tmp, WEB_TESTS_ROOT)
      mkdirSync(tests, { recursive: true })
      writeFileSync(join(tests, 'a.e2e.ts'), "join(import.meta.dirname, 'expected', `chat/${file}`)")
      writeFileSync(join(tests, 'b.e2e.ts'), "join(import.meta.dirname, 'expected/', `chat/${file}`)")
      writeFileSync(join(tests, 'c.e2e.ts'), "join(import.meta.dirname, './expected//', './chat', 'ui.aria.md')")
      expect(scanGoldenOwners(tmp).get('expected/chat')).toEqual(['a.e2e.ts', 'b.e2e.ts', 'c.e2e.ts'])
    } finally {
      rmSync(tmp, { force: true, recursive: true })
    }
  })

  it('attributes every golden directory to scenario files that reference it', () => {
    const goldenDirs = readdirSync(resolve(root, WEB_TESTS_ROOT, 'snapshots'), { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
    expect(goldenDirs.length).toBeGreaterThan(0)
    for (const dir of goldenDirs) {
      const owners = goldenOwners.get(dir)
      expect(owners, dir).toBeDefined()
      expect(owners?.length, dir).toBeGreaterThan(0)
      for (const owner of owners ?? []) {
        expect(policy.scenarios[owner], `${dir} -> ${owner}`).toBeDefined()
      }
    }
    for (const owner of [...goldenOwners.values()].flat()) {
      expect(statSync(resolve(root, WEB_TESTS_ROOT, owner)).isFile(), owner).toBe(true)
    }
  })

  it('attributes shared goldens to every scenario that reads them', () => {
    expect(goldenOwners.get('seeded-history')).toEqual(expect.arrayContaining([
      'message-actions.e2e.ts',
      'sidebar-scrollbar.e2e.ts',
      'workspace-management.e2e.ts',
    ]))
    expect(goldenOwners.get('search-card')).toEqual(['search-card.snapshot.ts'])
  })

  it('gives every business group at least one scenario', () => {
    for (const group of policy.groups) {
      const owned = Object.values(policy.scenarios).filter(scenarioGroup => scenarioGroup === group)
      expect(owned.length, group).toBeGreaterThan(0)
    }
  })

  it('maps every browser-rendered package outside a full prefix to a group', () => {
    const unmapped = [...clientSurfacePackages(root)]
      .filter(pkg => !policy.fullPrefixes.some(prefix => `packages/${pkg}/`.startsWith(prefix)))
      .filter(pkg => !(pkg in policy.packages))
    expect(unmapped).toEqual([])
  })
})

describe('focusedScenarioFiles', () => {
  it('unions the selected groups with the always-on smoke scenarios', () => {
    const conversation = focusedScenarioFiles(policy, ['conversation'])
    for (const [scenario, group] of Object.entries(policy.scenarios)) {
      expect(conversation.includes(scenario), scenario).toBe(group === 'conversation' || policy.smokeScenarios.includes(scenario))
    }
    expect(conversation).toEqual([...conversation].sort())
  })

  it('keeps the smoke set in every focused selection', () => {
    for (const group of policy.groups) {
      const selection = focusedScenarioFiles(policy, [group])
      for (const smoke of policy.smokeScenarios) {
        expect(selection).toContain(smoke)
      }
    }
  })

  it('selects every scenario of a multi-group package mapping', () => {
    const workbench = focusedScenarioFiles(policy, ['workbench', 'settings'])
    expect(workbench).toContain('workbench.e2e.ts')
    expect(workbench).toContain('settings-chrome.e2e.ts')
    expect(workbench).not.toContain('subagent-conversation.e2e.ts')
  })

  it('fails loud on an unknown group', () => {
    expect(() => focusedScenarioFiles(policy, ['nonexistent'])).toThrow(/unknown group/)
  })
})

describe('exactScenarioFiles', () => {
  it('keeps only exact owners and every smoke scenario', () => {
    const selected = exactScenarioFiles(policy, ['goal-bar.e2e.ts', 'goal-bar.e2e.ts', 'workbench.e2e.ts'])
    expect(selected).toEqual([...new Set([...policy.smokeScenarios, 'goal-bar.e2e.ts', 'workbench.e2e.ts'])].sort())
    expect(selected).not.toContain('queue-actions.e2e.ts')
  })

  it('rejects empty and unknown selections instead of silently running only smokes', () => {
    expect(() => exactScenarioFiles(policy, [])).toThrow(/must not be empty/)
    expect(() => exactScenarioFiles(policy, ['missing.e2e.ts'])).toThrow(/unknown scenario/)
  })
})

describe('expandPackageGroups', () => {
  it('expands the reserved all-group token to every business group', () => {
    expect(expandPackageGroups('all', policy)).toEqual(policy.groups)
  })

  it('passes concrete groups and group lists through', () => {
    expect(expandPackageGroups('conversation', policy)).toEqual(['conversation'])
    expect(expandPackageGroups(['settings', 'mobile'], policy)).toEqual(['settings', 'mobile'])
  })
})

describe('validateWebTestPolicy', () => {
  const valid = JSON.parse(JSON.stringify(policy)) as Record<string, unknown>

  function rejected(field: string, value: unknown, message: RegExp): void {
    const broken = { ...valid, [field]: value }
    expect(() => validateWebTestPolicy(broken, 'test-policy.json')).toThrow(message)
  }

  it('rejects an unknown version and a non-full unknown fallback', () => {
    rejected('version', 2, /version must be 1/)
    rejected('unknown', 'skip', /unknown must be "full"/)
  })

  it('rejects empty, duplicated, and non-string groups', () => {
    rejected('groups', [], /groups must not be empty/)
    rejected('groups', ['a', 'a'], /duplicates/)
    rejected('groups', ['a', 3], /only strings/)
  })

  it('rejects scenarios naming unknown groups', () => {
    rejected('scenarios', { 'workbench.e2e.ts': 'nonexistent' }, /unknown group/)
    rejected('scenarios', { 'helper.ts': 'conversation' }, /relative browser scenario path/)
  })

  it('rejects smoke scenarios outside the scenario table', () => {
    rejected('smokeScenarios', ['missing.e2e.ts'], /not in scenarios/)
  })

  it('rejects an empty inventory, unsafe scenario paths and a missing smoke corpus', () => {
    rejected('scenarios', {}, /scenarios must not be empty/)
    rejected('scenarios', { '../outside.e2e.ts': 'conversation' }, /normalized repository-relative file path/)
    rejected('smokeScenarios', [], /non-empty/)
    rejected('smokeScenarios', [policy.smokeScenarios[0], policy.smokeScenarios[0]], /duplicates/)
  })

  it('rejects packages naming unknown groups', () => {
    rejected('packages', { 'client/ui-workbench': 'nonexistent' }, /unknown group/)
  })

  it('rejects empty, duplicate, unknown, or non-list shared-input owners', () => {
    rejected('sharedInputs', { 'fixture.jsonl': [] }, /non-empty/)
    rejected('sharedInputs', { 'fixture.jsonl': ['diff-context.e2e.ts', 'diff-context.e2e.ts'] }, /duplicate-free/)
    rejected('sharedInputs', { 'fixture.jsonl': ['removed.e2e.ts'] }, /unknown scenario/)
    rejected('sharedInputs', { 'fixture.jsonl': 'diff-context.e2e.ts' }, /string array/)
  })

  it.each(['../fixture.jsonl', '/fixture.jsonl', 'a//fixture.jsonl', 'a/./fixture.jsonl', 'C:/fixture.jsonl', 'a\\fixture.jsonl'])(
    'rejects non-relative shared input %s', (input) => {
      rejected('sharedInputs', { [input]: ['diff-context.e2e.ts'] }, /normalized repository-relative/)
    },
  )

  it('rejects the all-group token inside a package group list', () => {
    rejected('packages', { 'client/ui-workbench': ['all'] }, /bare string "all"/)
  })
})

describe('shared-input references at policy load', () => {
  it('requires both a real input file and a real registered scenario file', () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'dsh-web-policy-'))
    try {
      mkdirSync(join(fixtureRoot, 'scripts'))
      writeFileSync(join(fixtureRoot, 'scripts/web-test-policy.json'), JSON.stringify({
        ...policy, sharedInputs: { 'fixture.jsonl': ['diff-context.e2e.ts'] },
      }))
      expect(() => loadWebTestPolicy(fixtureRoot)).toThrow(/shared input .*existing regular file/)
      mkdirSync(join(fixtureRoot, 'fixture.jsonl'))
      expect(() => loadWebTestPolicy(fixtureRoot)).toThrow(/existing regular file/)
      rmSync(join(fixtureRoot, 'fixture.jsonl'), { recursive: true })
      writeFileSync(join(fixtureRoot, 'fixture.jsonl'), '{}\n')
      expect(() => loadWebTestPolicy(fixtureRoot)).toThrow(/missing scenario/)
      mkdirSync(join(fixtureRoot, WEB_TESTS_ROOT), { recursive: true })
      writeFileSync(join(fixtureRoot, WEB_TESTS_ROOT, 'diff-context.e2e.ts'), 'export {}\n')
      expect(loadWebTestPolicy(fixtureRoot).sharedInputs).toEqual({ 'fixture.jsonl': ['diff-context.e2e.ts'] })
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true })
    }
  })
})
