import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, cp, mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { flattenDiagnosticMessageText, parseConfigFileTextToJson } from 'typescript'
import { describe, expect, it } from 'vitest'
import { removeFixtureSafely } from './test-fixture-cleanup.ts'

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url))
const oxlintCli = fileURLToPath(new URL('../node_modules/oxlint/bin/oxlint', import.meta.url))
const tsxCli = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url))

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

function runRepositoryOxlint(args: readonly string[], env: NodeJS.ProcessEnv = {}, cwd = repositoryRoot) {
  return spawnSync(process.execPath, [tsxCli, join(repositoryRoot, 'scripts/run-oxlint.ts'), ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', ...env },
  })
}

function runOxlint(args: readonly string[], env: NodeJS.ProcessEnv = {}, cwd = repositoryRoot) {
  return spawnSync(process.execPath, [oxlintCli, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', ...env },
  })
}

function normalizedOutput(result: ReturnType<typeof runOxlint>): string {
  return `${result.stdout}${result.stderr}`.replaceAll('\\', '/')
}

/** Apply the repository lint profiles to deliberately invalid files in an isolated project. */
async function withLintFixture(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-oxlint-suite-'))
  try {
    for (const config of ['.oxlintrc.json', '.oxlintrc.staged.json']) {
      await copyFile(join(repositoryRoot, config), join(root, config))
    }
    await symlink(join(repositoryRoot, 'node_modules'), join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
    await writeFile(join(root, 'tsconfig.json'), JSON.stringify({
      extends: join(repositoryRoot, 'tsconfig.base.json'),
      compilerOptions: { paths: { '@deepseek-ai/dsh-session': ['./packages/core/session/src/index.ts'] } },
      include: ['**/*.ts'],
    }))
    await run(root)
  } finally {
    removeFixtureSafely(root)
  }
}

async function writeProbe(root: string, path: string, source: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true })
  await writeFile(join(root, path), source)
}

describe('Oxlint executable contract', () => {
  it('discovers the owning TypeScript project for every file class', async () => {
    const cases = [
      ['packages/fs/fs-observation-policy/src/index.ts', 'packages/fs/fs-observation-policy/tsconfig.json'],
      ['packages/fs/fs-observation-policy/tests/policy.spec.ts', 'tsconfig.host.json'],
      ['packages/client/ui-primitives/src/index.ts', 'packages/client/ui-primitives/tsconfig.json'],
      ['packages/client/ui-trajectory/tests/locale.client.ts', 'tsconfig.client.json'],
      ['apps/cli/tests/profiles/headless/tests/harness.ts', 'tsconfig.host.json'],
      ['website/docs.ts', 'tsconfig.host.json'],
    ] as const
    const projects = [...cases, ['scripts/client-bundle-purity.spec.ts', 'tsconfig.client.json'] as const]
    const actual = runOxlint(['--config', '.oxlintrc.json', '--format', 'unix', ...projects.map(([path]) => path)], { OXC_LOG: 'debug' })
    const log = normalizedOutput(actual)
    expect(actual.error).toBeUndefined()
    expect(actual.signal).toBeNull()
    expect(actual.status, log).toBe(0)
    for (const [path, tsconfig] of projects) {
      expect(log).toContain(`Got tsconfig for file ${join(repositoryRoot, path).replaceAll('\\', '/')}: ${join(repositoryRoot, tsconfig).replaceAll('\\', '/')}`)
    }
    expect(log).not.toContain('Unmatched file:')

    await withLintFixture(async (root) => {
      const source = 'export function probePromise(): Promise<void> {\n  return Promise.resolve()\n}\n\nprobePromise()\n'
      const paths = cases.map(([path]) => join(dirname(path), path.includes('.client.') ? 'promise.client.ts' : 'promise.ts').replaceAll('\\', '/'))
      await Promise.all(paths.map(path => writeProbe(root, path, source)))
      const result = runOxlint(['--config', '.oxlintrc.json', '--format', 'unix', ...paths], {}, root)
      const output = normalizedOutput(result)
      expect(result.error).toBeUndefined()
      expect(result.signal).toBeNull()
      expect(result.status, output).toBe(1)
      for (const path of paths) expect(output).toContain(`${path}:5:1: Promises must be awaited`)
      expect(output.match(/typescript\(no-floating-promises\)/g)).toHaveLength(paths.length)
    })
  }, 90_000)

  it('runs JavaScript compatibility and nursery rules', async () => {
    const source = `export function firstProbe(): number {
  const first = 1
  const second = 2
  return first + second
}

export function secondProbe(): number {
  const first = 1
  const second = 2
  return first + second
}

export function hasValue(value: string): boolean {
  return value !== undefined
}

export const longProbe = 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1
`

    await withLintFixture(async (root) => {
      const path = 'scripts/sample.ts'
      await writeProbe(root, path, source)
      const result = runOxlint([
        '--config',
        '.oxlintrc.json',
        '--format',
        'unix',
        path,
      ], {}, root)
      const output = normalizedOutput(result)

      expect(result.error).toBeUndefined()
      expect(result.status, output).toBe(1)
      expect(output).toContain('@stylistic(max-len)')
      expect(output).toContain('sonarjs(no-identical-functions)')
      expect(output).toContain('typescript(no-unnecessary-condition)')
    })
  }, 90_000)

  it('keeps the complete stylistic contract in Oxlint', async () => {
    const oxlintPath = join(repositoryRoot, '.oxlintrc.json')
    const result = parseConfigFileTextToJson(oxlintPath, await readFile(oxlintPath, 'utf8'))
    if (result.error !== undefined) {
      throw new Error(flattenDiagnosticMessageText(result.error.messageText, '\n'))
    }
    const parsed = result.config as unknown
    if (!isRecord(parsed) || !isUnknownArray(parsed.overrides)) {
      throw new Error('.oxlintrc.json must contain an overrides array')
    }
    expect(parsed.ignorePatterns).toEqual(expect.arrayContaining([
      'packages/typert/generator/tests/fixtures/type-model/**',
    ]))
    const stylisticOverride = parsed.overrides.find((value: unknown) =>
      isRecord(value) && isRecord(value.rules) && '@stylistic/max-len' in value.rules)
    if (!isRecord(stylisticOverride) || !isRecord(stylisticOverride.rules)) {
      throw new Error('.oxlintrc.json must contain the @stylistic validator override')
    }
    expect(stylisticOverride.rules).toMatchObject({
      '@stylistic/indent': ['error', 2],
      '@stylistic/semi': ['error', 'never'],
      '@stylistic/quotes': ['error', 'single', { avoidEscape: true }],
      '@stylistic/comma-dangle': ['error', 'always-multiline'],
      '@stylistic/eol-last': ['error', 'always'],
      '@stylistic/no-trailing-spaces': 'error',
      '@stylistic/object-curly-spacing': ['error', 'always'],
      '@stylistic/arrow-parens': ['error', 'as-needed', { requireForBlockBody: true }],
      '@stylistic/member-delimiter-style': ['error', {
        multiline: { delimiter: 'none' },
        singleline: { delimiter: 'semi', requireLast: false },
      }],
      '@stylistic/max-len': ['error', { code: 140, ignoreUrls: true, ignoreStrings: true, ignoreTemplateLiterals: true }],
    })
    const typeGraphOverride = parsed.overrides.find((value: unknown) =>
      isRecord(value)
      && isUnknownArray(value.files)
      && value.files.includes('packages/typert/generator/tests/fixtures/type-model/packages/host/src/models.ts'))
    expect(typeGraphOverride).toMatchObject({
      rules: { '@stylistic/quotes': 'off' },
    })
  })

  it('checks preserved TypeGraph syntax without type-aware analysis', { timeout: 90_000 }, () => {
    const result = runOxlint([
      '--config',
      '.oxlintrc.staged.json',
      'packages/typert/generator/tests/fixtures/type-model',
    ])

    expect(result.error).toBeUndefined()
    expect(result.status, normalizedOutput(result)).toBe(0)
  })

  it('keeps repository lint workflows Oxlint-only', async () => {
    const packageJson = JSON.parse(await readFile(join(repositoryRoot, 'package.json'), 'utf8')) as unknown
    if (!isRecord(packageJson) || !isRecord(packageJson.scripts) || !isRecord(packageJson.devDependencies)) {
      throw new Error('package.json must contain scripts and devDependencies objects')
    }

    expect(packageJson.scripts['lint:contracts-ready']).toBe('tsx scripts/run-oxlint.ts .')
    expect(packageJson.scripts['lint:fix:contracts-ready']).toBe(
      'tsx scripts/run-oxlint.ts --config .oxlintrc.staged.json packages/typert/generator/tests/fixtures/type-model --fix && tsx scripts/run-oxlint.ts . --fix',
    )
    expect(packageJson.devDependencies).not.toHaveProperty('eslint')
    expect(packageJson.devDependencies).not.toHaveProperty('@typescript-eslint/parser')
    expect(existsSync(join(repositoryRoot, 'eslint.format.config.mjs'))).toBe(false)

    const lefthook = await readFile(join(repositoryRoot, 'lefthook.yml'), 'utf8')
    expect(lefthook).toContain('scripts/run-oxlint.ts --config .oxlintrc.staged.json --fix')
    expect(lefthook).not.toContain('node_modules/.bin/eslint')
    expect(lefthook).not.toContain('eslint.format.config.mjs')
  })

  it('reports an unused suppression', async () => {
    await withLintFixture(async (root) => {
      const path = 'scripts/sample.ts'
      await writeProbe(root, path, '// oxlint-disable-next-line no-console\nexport const value = 1\n')
      const result = runOxlint([
        '--config',
        '.oxlintrc.json',
        '--format',
        'unix',
        path,
      ], {}, root)
      const output = normalizedOutput(result)

      expect(result.error).toBeUndefined()
      expect(result.status, output).toBe(0)
      expect(output).toContain('Unused oxlint-disable directive')
    })
  }, 90_000)

  it('allows Session history reads only in tests or with existing-call waivers', async () => {
    const testPaths = [
      'packages/core/session/tests/reads.ts',
      'apps/cli/tests/reads.ts',
      'examples/sample/tests/reads.ts',
      'scripts/reads.spec.ts',
    ]
    const productionPaths = [
      'packages/core/session/src/reads.ts',
      'scripts/reads.ts',
    ]
    const paths = [...testPaths, ...productionPaths]
    const reads = `import { Session, SessionSeq } from '@deepseek-ai/dsh-session'

export function reads(session: Session): void {
  session.snapshotEvents()
  session.eventAt(SessionSeq(0))
  session.ownEvents()
}
`
    const existing = `import { Session, SessionSeq } from '@deepseek-ai/dsh-session'

export function reads(session: Session): void {
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  session.snapshotEvents()
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  session.eventAt(SessionSeq(0))
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  session.ownEvents()
}
`
    const unrelated = `
/** @deprecated Use the replacement API. */
function oldApi(): void {}

export function unrelatedRead(): void {
  oldApi()
}
`

    await withLintFixture(async (root) => {
      const sessionSource = 'packages/core/session/src'
      await cp(join(repositoryRoot, sessionSource), join(root, sessionSource), { recursive: true })
      await Promise.all([
        ...testPaths.map(path => writeProbe(root, path, reads)),
        ...productionPaths.map(path => writeProbe(root, path, existing)),
      ])
      const args = ['--config', '.oxlintrc.json', '--format', 'unix', ...paths]
      const allowed = runRepositoryOxlint(args, {}, root)
      expect(allowed.error).toBeUndefined()
      expect(allowed.signal).toBeNull()
      expect(allowed.status, normalizedOutput(allowed)).toBe(0)

      await Promise.all([
        ...testPaths.map(path => writeFile(join(root, path), reads + unrelated)),
        ...productionPaths.map(path => writeFile(join(root, path), reads)),
      ])
      const rejected = runRepositoryOxlint(args, {}, root)
      const output = normalizedOutput(rejected)
      expect(rejected.error).toBeUndefined()
      expect(rejected.signal).toBeNull()
      expect(rejected.status, output).toBe(1)
      const diagnostics = output.split('\n').filter(line => /:\d+:\d+: `\w+` is deprecated\./.test(line))
      for (const path of testPaths) {
        const reported = diagnostics.filter(line => line.startsWith(`${path}:`))
        expect(reported, output).toHaveLength(1)
        expect(reported[0]).toContain('`oldApi` is deprecated')
      }
      for (const path of productionPaths) {
        expect(diagnostics.filter(line => line.startsWith(`${path}:`)), output).toHaveLength(3)
      }
      for (const method of ['snapshotEvents', 'eventAt', 'ownEvents', 'oldApi']) {
        expect(output).toContain(`\`${method}\` is deprecated`)
      }
      expect(output).toContain(
        'See the [Agent Note](../../../../.agents/notes/implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md).',
      )
    })
  }, 90_000)

  it('accepts an ignored-only staged selection', { timeout: 90_000 }, async () => {
    await withLintFixture(async (root) => {
      const ignored = 'scripts/install-lefthook.mjs'
      await writeProbe(root, ignored, await readFile(join(repositoryRoot, ignored), 'utf8'))
      const result = runOxlint(['--fix', '--no-error-on-unmatched-pattern', ignored], {}, root)
      expect(result.error).toBeUndefined()
      expect(result.status, normalizedOutput(result)).toBe(0)
    })
  })

  it('keeps staged validation project-free while preserving source rules', { timeout: 90_000 }, async () => {
    const configPath = join(repositoryRoot, '.oxlintrc.staged.json')
    const result = parseConfigFileTextToJson(configPath, await readFile(configPath, 'utf8'))
    if (result.error !== undefined) {
      throw new Error(flattenDiagnosticMessageText(result.error.messageText, '\n'))
    }
    const stagedConfig = result.config as unknown
    if (!isRecord(stagedConfig)) throw new Error('.oxlintrc.staged.json must contain a config object')
    expect(stagedConfig).toMatchObject({
      extends: ['./.oxlintrc.json'],
      options: { typeAware: false },
    })
    expect(stagedConfig.ignorePatterns).not.toContain('packages/typert/generator/tests/fixtures/type-model/**')

    await withLintFixture(async (root) => {
      const path = 'scripts/sample.ts'
      await writeProbe(root, path, 'export const value={answer:1};\n')
      const lint = runOxlint([
        '--config',
        '.oxlintrc.staged.json',
        '--format',
        'unix',
        path,
      ], {}, root)
      const output = normalizedOutput(lint)

      expect(lint.error).toBeUndefined()
      expect(lint.status, output).toBe(1)
      expect(output).toContain('@stylistic')
      expect(output).not.toContain('typescript(')
    })
  })

  it('preserves successful fix output channels', { timeout: 90_000 }, async () => {
    await withLintFixture(async (root) => {
      const path = 'scripts/sample.ts'
      await writeProbe(root, path, '// oxlint-disable-next-line no-console\nexport const value = 1\n')
      const result = runRepositoryOxlint([
        '--config',
        '.oxlintrc.staged.json',
        '--format',
        'unix',
        '--fix',
        path,
      ], {}, root)

      expect(result.error).toBeUndefined()
      expect(result.status, normalizedOutput(result)).toBe(0)
      expect(result.stdout).toContain('Unused oxlint-disable directive')
      expect(result.stderr).toBe('')
    })
  })

  it('rejects a stale suppression in CI verification while preserving local fix diagnostics', { timeout: 90_000 }, async () => {
    await withLintFixture(async (root) => {
      const path = 'scripts/sample.ts'
      await writeProbe(root, path, '// oxlint-disable-next-line no-console\nexport const value = 1\n')
      const result = runRepositoryOxlint(['--config', '.oxlintrc.staged.json', '--format', 'unix', path], { CI: 'true' }, root)
      expect(result.error).toBeUndefined()
      expect(result.status, normalizedOutput(result)).toBe(1)
      expect(normalizedOutput(result)).toContain('Unused oxlint-disable directive')
    })
  })

  it('prints only the final diagnostics when a fix retry still fails', { timeout: 90_000 }, async () => {
    await withLintFixture(async (root) => {
      const path = 'scripts/sample.ts'
      await writeProbe(root, path, `export const longProbe = ${'1 + '.repeat(80)}1\n`)
      const result = runRepositoryOxlint([
        '--config',
        '.oxlintrc.staged.json',
        '--format',
        'unix',
        '--fix',
        path,
      ], {}, root)
      const output = normalizedOutput(result)

      expect(result.error).toBeUndefined()
      expect(result.status, output).toBe(1)
      expect(output.match(/@stylistic\(max-len\)/g)).toHaveLength(1)
    })
  })

  it.each(['--fix', '--fix-suggestions', '--fix-dangerously'])(
    'converges overlapping staged stylistic fixes through Oxlint under %s',
    async (fixFlag) => {
      await withLintFixture(async (root) => {
        const path = 'scripts/format.ts'
        await writeProbe(root, path, 'const value={answer:1};  \nconsole.log(value)\n')
        const result = runRepositoryOxlint(['--config', '.oxlintrc.staged.json', fixFlag, path], {}, root)
        expect(result.error).toBeUndefined()
        expect(result.status, normalizedOutput(result)).toBe(0)
        expect(normalizedOutput(result)).not.toContain('@stylistic')
        await expect(readFile(join(root, path), 'utf8')).resolves.toBe('const value={ answer:1 }\nconsole.log(value)\n')
      })
    },
    90_000,
  )
})
