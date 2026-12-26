import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { projectConfigs } from './ts-project.ts'
import { affectsTestHonesty } from './test-suite-inputs.ts'
import { inspectRepositoryTestHonesty, inspectTestHonesty } from './verify-test-honesty.ts'

const families = [
  'scripts/control.spec.ts',
  'scripts/session-snapshot-corpus.corpus.ts',
  'snapshots/acp/acp.snapshot.ts',
  'snapshots/sdk/sdk.snapshot.ts',
  'snapshots/session/nested/probe.snapshot.ts',
  'website/tests/view.spec.ts',
  'apps/desktop-shell/tests/servers.spec.ts',
]

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text + '\r\n')
}

function seed(root: string): void {
  for (const path of families) write(root, path, 'it("runs", () => {})')
  write(root, 'tsconfig.host.json', JSON.stringify({
    include: ['scripts/**/*.ts', 'snapshots/**/*.snapshot.ts', 'website/tests/**/*.ts'],
    references: [{ path: './packages/demo/leaf' }],
  }))
  write(root, 'packages/demo/leaf/tsconfig.json', '{"include":["tests/**/*.ts"]}')
  write(root, 'packages/demo/leaf/tests/suite.spec.ts', 'it("leaf", fn)')
  write(root, 'tsconfig.client.json', '{"files":["client.ts"]}')
  write(root, 'client.ts', 'export {}')
  write(root, 'apps/desktop-shell/tsconfig.tests.json', '{"include":["tests/**/*.spec.ts","tests/**/*.spec.tsx"]}')
}

describe('test honesty source rules', () => {
  it('selects suites and owner inputs with either path separator', () => {
    for (const path of [...families, 'tsconfig.host.json', 'apps/desktop-shell/tsconfig.tests.json',
      'gateway/admin-ui/vite.config.ts', 'gateway/admin-ui/tests/view.test.tsx',
      'scripts/test-suite-inputs.ts', 'scripts/ts-project.ts', 'scripts/verify-test-honesty.ts', 'vitest.config.ts', 'vitest.snapshot.config.ts']) {
      expect(affectsTestHonesty(path), path).toBe(true)
      expect(affectsTestHonesty(path.replaceAll('/', '\\')), path).toBe(true)
    }
    expect(affectsTestHonesty('docs/tsconfig.json.md')).toBe(false)
    expect(affectsTestHonesty('scripts/session-snapshot-corpus.ts')).toBe(false)
  })

  it('distinguishes two disabled arms from a runnable arm with bracket and literal skip syntax', () => {
    for (const skip of ['test["skip"]', 'test.skipIf(true)', 'test["sk\\u0069p"]']) {
      const both = `(flag ? ${skip} : ${skip})("case", fn)`
      expect(inspectTestHonesty('scripts/check.spec.ts', both)).toHaveLength(2)
      expect(inspectTestHonesty('scripts/check.spec.ts', `(flag ? test : ${skip})("case", fn)`)).toEqual([])
      const comma = `const run = a ? ${skip} : (log(${skip}), test)`
      expect(inspectTestHonesty('scripts/check.spec.ts', comma)).toEqual([])
      const call = `(${skip}("case", fn), 0)`
      expect(inspectTestHonesty('scripts/check.spec.ts', `flag ? ${call} : ${call}`)).toHaveLength(2)
      const nested = `const run = a ? ${skip} : (b ? ${skip} : test)`
      expect(inspectTestHonesty('scripts/check.spec.ts', nested)).toEqual([])
      expect(inspectTestHonesty('scripts/check.spec.ts', nested.replace(': test)', `: ${skip})`))).toHaveLength(3)
    }
    for (const value of ['test.skip as typeof test', 'test.skip satisfies typeof test', 'test.skip!', '<typeof test>test.skip']) {
      const both = `const run = flag ? (${value}) : (${value})`
      expect(inspectTestHonesty('scripts/check.spec.ts', both)).toHaveLength(2)
      expect(inspectTestHonesty('scripts/check.spec.ts', `const run = flag ? test : (${value})`)).toEqual([])
    }
    for (const skip of ['(test.skip)', 'test.skip.each([1])']) {
      const call = `(${skip}("case", fn), 0)`
      expect(inspectTestHonesty('scripts/check.spec.ts', `flag ? ${call} : ${call}`)).toHaveLength(2)
    }
    const corpus = 'scripts\\session-snapshot-corpus.corpus.ts'
    expect(inspectTestHonesty(corpus, 'it.skip("case", fn)')).toHaveLength(1)
    expect(inspectTestHonesty(corpus, '// test-skip: pending, docs/testing.md\r\nit.skip("case", fn)')).toEqual([])
    expect(inspectTestHonesty(corpus, 'const sample = "it.skip()"')).toEqual([])
    expect(inspectTestHonesty('packages/a/b/examples/mod/tests/mod.test.ts', 'test.skip("case", fn)')).toHaveLength(1)
  })

  it.each([
    "it['skipIf'](true)", 'it[`skip`]', 'it[`skipIf`](true)', 'it["sk\\u0069pIf"](true)',
    "(it['skipIf'])(true)", "it[('skip' as const)]", '(it).skipIf((true as const))',
  ])('recognizes the static skip %s with or without a reason', (skip) => {
    const path = 'gateway/admin-ui/src/page.test.tsx'
    const call = `${skip}("case", fn)`
    expect(inspectTestHonesty(path, call)).toEqual([expect.objectContaining({ rule: 'test-skip', line: 1 })])
    expect(inspectTestHonesty(path, `// test-skip: pending, docs/testing.md\r\n${call}`)).toEqual([])
  })

  it('applies the same skip rules to mixed branches, aliases and namespace members', () => {
    const path = 'scripts/check.spec.ts'
    const mixed = "(flag ? it['skip'] : it['skipIf'](true))('case', fn)"
    expect(inspectTestHonesty(path, mixed).map(issue => issue.rule)).toEqual(['test-skip', 'test-skip'])
    const imports = 'import * as v from "vitest"\r\nimport { it as check } from "vitest"\r\n'
    const disabled = 'flag ? v["test"][`skip`] : check[`skipIf`](true)'
    expect(inspectTestHonesty(path, imports + disabled).map(issue => issue.line)).toEqual([3, 3])
    for (const other of ['it', 'it["skipIf"](false)', 'it[`skipIf`](flag)', 'it[key]', 'it[`skip${part}`]']) {
      expect(inspectTestHonesty(path, `(flag ? it['skipIf'](true) : ${other})("case", fn)`), other).toEqual([])
      expect(inspectTestHonesty(path, `${other}("case", fn)`), other).toEqual([])
    }
    expect(inspectTestHonesty(path, imports + 'v.helper["skipIf"](true)("case", fn)')).toEqual([])
    expect(inspectTestHonesty(path, 'const label = "it[`skip`]()"')).toEqual([])
  })

  it('distinguishes Vitest suite exports from local aliases and unrelated globals', () => {
    const path = 'scripts/check.spec.ts'
    const imports = 'import * as v from "vitest"\nimport { describe as suite, suite as group } from "vitest"\n'
    for (const root of ['suite', 'group', 'v.suite', 'v["suite"]', 'v[`it`]']) {
      expect(inspectTestHonesty(path, imports + `${root}.skip("case", fn)`), root)
        .toEqual([expect.objectContaining({ rule: 'test-skip' })])
    }
    expect(inspectTestHonesty(path, imports + 'v["group"].skip("case", fn)')).toEqual([])
    expect(inspectTestHonesty(path, 'suite.skip("case", fn)')).toEqual([])
    expect(inspectTestHonesty(path, 'import { it as vi, vi as helper } from "vitest"; helper.skip()')).toEqual([])
    expect(inspectTestHonesty(path, 'import { test } from "node:test"; test.skip("case", fn)')).toHaveLength(1)
  })

  it('resolves shadowed test names at the use site without hiding unshadowed skips', () => {
    const path = 'scripts/check.spec.ts'
    const source = [
      'import { it as check, suite as group } from "vitest"',
      'import * as v from "vitest"',
      'function use(check: Custom, group: Custom) { check["skipIf"](true); group.skip() }',
      '{ const v = other; v["test"].skip("unrelated", fn) }',
      'function inner({ it }: Options) { it[`skip`]() }',
      'function register() { check["skipIf"](true)("case", fn) }',
      'v["test"].skip("outer", fn)',
    ].join('\r\n')
    expect(inspectTestHonesty(path, source).map(issue => issue.line)).toEqual([6, 7])
  })

  it('keeps file-level test factories and aliases in scope inside callbacks', () => {
    const path = 'packages/client/view/tests/page.client.spec.ts'
    for (const binding of [
      'const it = createClientTest(plan)', 'const it = base', 'const it = base.extend({})',
      'const it = base.skipIf(!supported)',
    ]) {
      const source = `import { it as base } from "vitest"\n${binding}\ndescribe("scope", () => it.skip("case", fn))`
      expect(inspectTestHonesty(path, source), binding).toEqual([expect.objectContaining({ rule: 'test-skip', line: 3 })])
    }
    expect(inspectTestHonesty(path, 'import * as test from "node:test"; test.it.skip("case", fn)')).toHaveLength(1)
  })

  it('distinguishes a nested Vitest extension from a shadowing object', () => {
    const path = 'scripts/check.spec.ts'
    const inside = (binding: string) => `describe("scope", () => { const it = ${binding}; it.skip("case", fn) })`
    expect(inspectTestHonesty(path, inside('test.extend({})'))).toHaveLength(1)
    expect(inspectTestHonesty(path, inside('other.extend({})'))).toEqual([])
    expect(inspectTestHonesty(path, inside('{ skip: fn }'))).toEqual([])
  })

  it('keeps skip reasons adjacent through grouping but never across unrelated statements', () => {
    const path = 'scripts/check.spec.ts'
    const reason = '// test-skip: pending, docs/testing.md\r\n'
    for (const skip of ['(it["skipIf"](true))', '(it[`skip`] as typeof it)', '((it.skip)!)']) {
      const call = `${skip}("case", fn)`
      expect(inspectTestHonesty(path, reason + call), skip).toEqual([])
      expect(inspectTestHonesty(path, reason + 'setup();\r\n' + call), skip).toHaveLength(1)
    }
  })

  it('requires actual suites, including each replay family, even when source exists', () => {
    const root = mkdtempSync(join(tmpdir(), 'honesty-inputs-'))
    try {
      execFileSync('git', ['init', '--quiet', root])
      expect(() => inspectRepositoryTestHonesty(root)).toThrow(/empty/)
      write(root, 'scripts/source.ts', 'export const ok = true')
      expect(() => inspectRepositoryTestHonesty(root)).toThrow(/empty/)
      seed(root)
      write(root, 'snapshots/session/scenario/workspace.expected/input.ts', '/* v8 ignore next */\r\nit.skip("data", fn)')
      rmSync(join(root, 'packages/demo/leaf/tests/suite.spec.ts'))
      write(root, 'packages/demo/leaf/tests/input.ts', 'export {}')
      for (const path of families) {
        rmSync(join(root, path))
        expect(() => inspectRepositoryTestHonesty(root), path).toThrow(/empty/)
        write(root, path, 'it.skip("unexplained", fn)')
      }
      const { issues } = inspectRepositoryTestHonesty(root)
      expect(issues.map(issue => issue.path).sort()).toEqual([...families].sort())
      expect(issues.every(issue => issue.rule === 'test-skip')).toBe(true)
      rmSync(join(root, 'apps/desktop-shell/tests/servers.spec.ts'))
      write(root, 'apps/desktop-shell/tests/view.spec.tsx', 'it("mounted", fn)')
      expect(inspectRepositoryTestHonesty(root).counts.desktop).toBe(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  it('checks a type-only error in a desktop spec with the actual no-emit project', () => {
    const root = mkdtempSync(join(tmpdir(), 'honesty-desktop-'))
    try {
      for (const name of ['tsconfig.json', 'tsconfig.tests.json']) {
        write(root, name, readFileSync(resolve(import.meta.dirname, '../apps/desktop-shell', name), 'utf8'))
      }
      const spec = 'tests/probe.spec.ts'
      const diagnostics = (expression: string): number[] => {
        write(root, spec, `export const label: string = ${expression}`)
        const config = projectConfigs(join(root, 'tsconfig.tests.json')).root
        expect(config.options.noEmit).toBe(true)
        const program = ts.createProgram(config.fileNames, config.options)
        const source = program.getSourceFile(join(root, spec))
        expect(source).toBeDefined()
        return program.getSemanticDiagnostics(source).map(diagnostic => diagnostic.code)
      }
      expect(diagnostics('123')).toEqual([2322])
      expect(diagnostics('"ok"')).toEqual([])
    } finally { rmSync(root, { recursive: true, force: true }) }
  }, 30_000)

  it('assigns independent suites to their own projects and keeps the replay corpus on Host', () => {
    const root = mkdtempSync(join(tmpdir(), 'honesty-owners-'))
    try {
      execFileSync('git', ['init', '--quiet', root])
      seed(root)
      const independent = [
        ['gateway/tsconfig.json', 'tests/a.spec.ts'],
        ['gateway/admin-ui/tsconfig.json', 'src/page.spec.tsx'],
        ['gateway/admin-ui/tsconfig.http-tests.json', 'tests/http.spec.tsx'],
        ['plugins/demo/tsconfig.json', 'tests/b.spec.ts'],
        ['gateway/tsconfig.browser.json', '../apps/web/tests/b.e2e.ts'],
        ['tsconfig.client.json', 'packages/client/view/tests/c.client.spec.ts'],
      ] as const
      for (const [config, spec] of independent) {
        write(root, config, JSON.stringify({ files: [spec] }))
        write(root, join(dirname(config), spec), 'it("runs", fn)')
      }
      const accepted = inspectRepositoryTestHonesty(root)
      expect(accepted.issues).toEqual([])
      for (const [config] of independent) expect(accepted.owners.get(config), config).toBe(1)

      write(root, 'tsconfig.client.json', '{"include":["**/*"]}')
      write(root, 'tsconfig.host.json', '{"include":["scripts/**/*.spec.ts","gateway/**/*","plugins/**/*"]}')
      write(root, 'gateway/tsconfig.json', '{"files":["other.ts"]}')
      write(root, 'plugins/demo/tsconfig.json', '{"files":["other.ts"]}')
      write(root, 'gateway/other.ts', 'export {}')
      write(root, 'plugins/demo/other.ts', 'export {}')
      const rejected = inspectRepositoryTestHonesty(root)
      expect(rejected.issues.map(issue => issue.path).sort()).toEqual([
        'gateway/tests/a.spec.ts', 'plugins/demo/tests/b.spec.ts', 'scripts/session-snapshot-corpus.corpus.ts',
        'snapshots/acp/acp.snapshot.ts', 'snapshots/sdk/sdk.snapshot.ts',
        'snapshots/session/nested/probe.snapshot.ts', 'website/tests/view.spec.ts',
      ])
    } finally { rmSync(root, { recursive: true, force: true }) }
  }, 30_000)

  it('requires compiler roots for Admin Vitest entries while imported example helpers only need skip checks', () => {
    const root = mkdtempSync(join(tmpdir(), 'honesty-admin-'))
    try {
      execFileSync('git', ['init', '--quiet', root])
      seed(root)
      const admin = 'gateway/admin-ui/'
      for (const name of ['tsconfig.json', 'tsconfig.http-tests.json']) {
        write(root, admin + name, readFileSync(resolve(import.meta.dirname, '..', admin, name), 'utf8'))
      }
      const helper = 'packages/demo/leaf/examples/mod/tests/mod.test.ts'
      write(root, helper, 'it.skip("imported", fn)')
      write(root, admin + 'src/page.test.tsx', 'it("page", fn)')
      write(root, admin + 'tests/DeploymentKeyErrors.spec.tsx', 'it("http", fn)')
      write(root, admin + 'node_modules/dep/foreign.test.ts', 'it.skip("dependency", fn)')
      write(root, admin + 'tests/dist/other.e2e.ts', 'it.skip("output", fn)')
      write(root, admin + 'tests/lib/other.snapshot.ts', 'it.skip("output", fn)')
      write(root, 'packages/demo/leaf/lib/output.spec.ts', 'it.skip("generated", fn)')
      const missing = [
        'tests/a.test.ts', 'tests/view.test.tsx', 'tests/b.test.mts', 'tests/c.test.cts',
        'tests/d.spec.ts', 'tests/dist/e.test.ts', 'tests/lib/f.spec.tsx',
      ]
      for (const path of missing) write(root, admin + path, 'it("unowned", fn)')
      // These directory names often appear in a developer's global Git excludes.
      execFileSync('git', ['add', '--force', '--', admin + 'tests/lib', admin + 'tests/dist',
        admin + 'node_modules', 'packages/demo/leaf/lib'], { cwd: root })
      const { owners, issues } = inspectRepositoryTestHonesty(root)
      expect(owners.get(admin + 'tsconfig.json')).toBe(1)
      expect(owners.get(admin + 'tsconfig.http-tests.json')).toBe(1)
      expect(issues.map(issue => [issue.path, issue.rule]).sort()).toEqual([
        ...missing.map(path => [admin + path, 'test-owner']),
        [helper, 'test-skip'],
      ].sort())
    } finally { rmSync(root, { recursive: true, force: true }) }
  }, 30_000)

  it('requires compiler roots and keeps independent desktop ownership even with a broad Host glob', () => {
    const root = mkdtempSync(join(tmpdir(), 'honesty-projects-'))
    try {
      execFileSync('git', ['init', '--quiet', root])
      seed(root)
      write(root, 'packages/demo/leaf/tests/windows.spec.cts', 'it("windows", fn)')
      write(root, 'scripts/other.spec.mts', 'it("esm", fn)')
      const missing = inspectRepositoryTestHonesty(root).issues
      expect(missing.map(issue => [issue.path, issue.rule]).sort()).toEqual([
        ['packages/demo/leaf/tests/windows.spec.cts', 'test-owner'],
        ['scripts/other.spec.mts', 'test-owner'],
      ])
      write(root, 'tsconfig.host.json', '{"include":["**/*"]}')
      write(root, 'apps/desktop-shell/tests/other.ts', 'export {}')
      write(root, 'apps/desktop-shell/tsconfig.tests.json', '{"files":["tests/other.ts"]}')
      expect(inspectRepositoryTestHonesty(root).issues).toEqual([
        expect.objectContaining({ rule: 'test-owner', path: 'apps/desktop-shell/tests/servers.spec.ts' }),
      ])
      rmSync(join(root, 'apps/desktop-shell/tsconfig.tests.json'))
      expect(() => inspectRepositoryTestHonesty(root)).toThrow(/tsconfig\.tests\.json/)
    } finally { rmSync(root, { recursive: true, force: true }) }
  }, 30_000)

  it('accepts inline, preceding and region explanations without inspecting strings', () => {
    const source = [
      'const sample = "/* v8 ignore next */";',
      '// An operating-system failure cannot be scheduled through this API.',
      '/* v8 ignore next */',
      'const value = 1;',
      '/* v8 ignore start -- native-only error callback */',
      'void value;',
      '/* v8 ignore stop */',
    ].join('\n')
    expect(inspectTestHonesty('packages/a/b/src/index.ts', source)).toEqual([])
  })
  it('rejects missing reasons and a detached explanation', () => {
    expect(inspectTestHonesty('scripts/guard.ts', '// explanation\nconst a = 1;\n/* v8 ignore next */\nvoid a;'))
      .toEqual([expect.objectContaining({ rule: 'coverage-ignore', line: 3 })])
    expect(inspectTestHonesty('scripts/guard.ts', '/* v8 ignore start */\nconst a = 1;\n/* v8 ignore stop */'))
      .toHaveLength(1)
  })
  it('keeps conditional skips and requires a reference for unconditional skips, including aliases', () => {
    const path = 'scripts/guard.spec.ts'
    expect(inspectTestHonesty(path, 'describe.skipIf(process.platform !== "win32")("native", () => {});')).toEqual([])
    expect(inspectTestHonesty(path, 'const native = process.platform === "win32" ? describe : describe.skip; native("host", () => {});')).toEqual([])
    expect(inspectTestHonesty(path, 'it.skip.each([1, 2])("case", () => {});')).toHaveLength(1)
    expect(inspectTestHonesty(path, 'import * as v from "vitest"; v.test["skip"]("case", () => {});')).toHaveLength(1)
    expect(inspectTestHonesty(path, 'import { describe as suite } from "vitest"; suite.skip("legacy", () => {});'))
      .toEqual([expect.objectContaining({ rule: 'test-skip' })])
    expect(inspectTestHonesty(path, '// test-skip: awaiting the external endpoint; docs/testing.md\nit.skip("live", () => {});')).toEqual([])
  })

  it('flags literal-true skipIf and a ternary whose branches both skip, while a real if/else stays conditional', () => {
    const path = 'scripts/guard.spec.ts'
    expect(inspectTestHonesty(path, 'test.skipIf(true)("legacy", () => {});'))
      .toEqual([expect.objectContaining({ rule: 'test-skip' })])
    expect(inspectTestHonesty(path, 'const run = cond ? test.skip : test.skip; run("case", () => {});'))
      .toEqual([expect.objectContaining({ rule: 'test-skip' }), expect.objectContaining({ rule: 'test-skip' })])
    expect(inspectTestHonesty(path, 'if (process.platform === "win32") { test("native", () => {}); } else { test.skip("posix", () => {}); }'))
      .toEqual([])
    expect(inspectTestHonesty(path, 'test.skipIf(process.platform === "win32")("native", () => {});'))
      .toEqual([])
  })
  // Two sequential children each own a 20-second startup deadline.
  it('executes the real checker against a private repository with valid and invalid source', { timeout: 60_000 }, () => {
    const root = mkdtempSync(join(tmpdir(), 'test-honesty-'))
    try {
      execFileSync('git', ['init', '--quiet', root])
      seed(root)
      const path = join(root, 'scripts/probe.spec.ts')
      const run = (): SpawnSyncReturns<string> => spawnSync(process.execPath, [
        '--import', 'tsx/esm', resolve(import.meta.dirname, 'verify-test-honesty.ts'), '--root', root,
      ], { cwd: resolve(import.meta.dirname, '..'), encoding: 'utf8', timeout: 20_000 })
      writeFileSync(path, '// test-skip: external provider requirement; docs/testing.md\nit.skip("live", () => {});\n')
      const accepted = run()
      expect(accepted.error).toBeUndefined()
      expect(accepted.signal).toBeNull()
      expect(accepted.status, accepted.stderr).toBe(0)
      expect(accepted.stdout).toContain('website=1')
      writeFileSync(path, 'it.skip("live", () => {});\n')
      const rejected = run()
      expect(rejected.error).toBeUndefined()
      expect(rejected.signal).toBeNull()
      expect(rejected.status).toBe(1)
      expect(rejected.stderr).toContain('unconditional skip')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
