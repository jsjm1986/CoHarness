import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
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
}

describe('test honesty source rules', () => {
  it('selects suites and owner inputs with either path separator', () => {
    for (const path of [...families, 'tsconfig.host.json', 'apps/desktop-shell/tsconfig.tests.json',
      'scripts/test-suite-inputs.ts', 'scripts/verify-test-honesty.ts', 'vitest.config.ts', 'vitest.snapshot.config.ts']) {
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
      const nested = `const run = a ? ${skip} : (b ? ${skip} : test)`
      expect(inspectTestHonesty('scripts/check.spec.ts', nested)).toEqual([])
      expect(inspectTestHonesty('scripts/check.spec.ts', nested.replace(': test)', `: ${skip})`))).toHaveLength(3)
    }
    for (const value of ['test.skip as typeof test', 'test.skip satisfies typeof test', 'test.skip!', '<typeof test>test.skip']) {
      const both = `const run = flag ? (${value}) : (${value})`
      expect(inspectTestHonesty('scripts/check.spec.ts', both)).toHaveLength(2)
      expect(inspectTestHonesty('scripts/check.spec.ts', `const run = flag ? test : (${value})`)).toEqual([])
    }
    const corpus = 'scripts\\session-snapshot-corpus.corpus.ts'
    expect(inspectTestHonesty(corpus, 'it.skip("case", fn)')).toHaveLength(1)
    expect(inspectTestHonesty(corpus, '// test-skip: pending, docs/testing.md\r\nit.skip("case", fn)')).toEqual([])
    expect(inspectTestHonesty(corpus, 'const sample = "it.skip()"')).toEqual([])
    expect(inspectTestHonesty('packages/a/b/examples/mod/tests/mod.test.ts', 'test.skip("case", fn)')).toHaveLength(1)
  })

  it('requires actual suites, including each replay family, even when source exists', () => {
    const root = mkdtempSync(join(tmpdir(), 'honesty-inputs-'))
    try {
      execFileSync('git', ['init', '--quiet', root])
      expect(() => inspectRepositoryTestHonesty(root)).toThrow(/empty/)
      write(root, 'scripts/source.ts', 'export const ok = true')
      expect(() => inspectRepositoryTestHonesty(root)).toThrow(/empty/)
      seed(root)
      write(root, 'snapshots/session/scenario/workspace.expected/input.ts', 'it.skip("data", fn)')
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
