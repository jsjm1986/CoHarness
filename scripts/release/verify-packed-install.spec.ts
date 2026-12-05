import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execa } from 'execa'
import { expect, it, onTestFinished } from 'vitest'
import { capture } from './process.ts'

const script = fileURLToPath(new URL('./verify-packed-install.ts', import.meta.url))
const tsx = import.meta.resolve('tsx/esm')

function prepare() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-vendor-proof-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const packed = join(root, 'packed')
  const cache = join(root, 'npm-cache')
  mkdirSync(packed)
  return { root, packed, cache }
}

function verify(fixture: ReturnType<typeof prepare>, signal: AbortSignal, from = fixture.packed, family = 'vendor') {
  return execa(process.execPath, ['--import', tsx, script, '--family', family, '--from', from], {
    cwd: fixture.root,
    env: { npm_config_offline: 'true', npm_config_cache: fixture.cache, TSX_TSCONFIG_PATH: fileURLToPath(new URL('../../tsconfig.base.json', import.meta.url)) },
    cancelSignal: signal,
    reject: false,
  })
}

function declareLibrary(fixture: ReturnType<typeof prepare>, directory: string, dependencies: Record<string, string> = {}) {
  const path = join(fixture.root, 'vendor', directory)
  const manifest = {
    name: `@deepseek-ai/${directory}`,
    version: '1.2.3',
    type: 'module',
    exports: './lib/index.js',
    dependencies,
  }
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, 'package.json'), JSON.stringify(manifest))
  return manifest
}

function archive(
  fixture: ReturnType<typeof prepare>,
  manifest: ReturnType<typeof declareLibrary>,
  entry?: string,
  additionalFiles: Record<string, string> = {},
) {
  const root = mkdtempSync(join(fixture.root, 'payload-'))
  const packageDir = join(root, 'package')
  mkdirSync(packageDir)
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify(manifest))
  const files = entry === undefined ? additionalFiles : { ...additionalFiles, [manifest.exports]: entry }
  for (const [name, content] of Object.entries(files)) {
    const path = join(packageDir, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  const filename = `${manifest.name.split('/').at(-1)}-${manifest.version}.tgz`
  capture('tar', ['-czf', filename, '-C', root, 'package'], { cwd: fixture.packed })
  return join(fixture.packed, filename)
}

it('rejects a family without a packed-install proof', async ({ signal }) => {
  const fixture = prepare()
  const result = await verify(fixture, signal, fixture.packed, 'python')
  expect(result.exitCode, result.stderr).toBe(1)
  expect(result.stderr).toContain('unsupported packed-install family python')
})

it('rejects a missing packed directory before reporting vendor proof', async ({ signal }) => {
  const fixture = prepare()
  const missing = join(fixture.root, 'missing')
  const result = await verify(fixture, signal, missing)
  expect(result.exitCode, result.stderr).toBe(1)
  expect(result.stderr).toContain(missing)
})

it('rejects empty and unreadable packed archives', async ({ signal }) => {
  const fixture = prepare()
  const empty = await verify(fixture, signal)
  expect(empty.exitCode, empty.stderr).toBe(1)
  expect(empty.stderr).toContain('holds no packed tarball')
  writeFileSync(join(fixture.packed, 'invalid.tgz'), 'invalid archive')
  const invalid = await verify(fixture, signal)
  expect(invalid.exitCode, invalid.stderr).toBe(1)
  expect(invalid.stderr).toContain('tar -xOzf invalid.tgz package/package.json exited')
})

it('rejects a missing library, the wrong version, and duplicate package identities', async ({ signal }) => {
  const fixture = prepare()
  const first = declareLibrary(fixture, 'first')
  const second = declareLibrary(fixture, 'second')
  const firstArchive = archive(fixture, first)
  const missing = await verify(fixture, signal)
  expect(missing.exitCode, missing.stderr).toBe(1)
  expect(missing.stderr).toContain('@deepseek-ai/second is not among the packed tarballs')
  archive(fixture, { ...second, version: '1.2.2' })
  const wrongVersion = await verify(fixture, signal)
  expect(wrongVersion.exitCode, wrongVersion.stderr).toBe(1)
  expect(wrongVersion.stderr).toContain('@deepseek-ai/second archive has version 1.2.2, expected 1.2.3')
  copyFileSync(firstArchive, join(fixture.packed, 'duplicate.tgz'))
  const duplicate = await verify(fixture, signal)
  expect(duplicate.exitCode, duplicate.stderr).toBe(1)
  expect(duplicate.stderr).toContain('multiple tarballs provide @deepseek-ai/first')
})

it('rejects archives outside the vendor release family or a family with no publishable libraries', async ({ signal }) => {
  const fixture = prepare()
  const library = declareLibrary(fixture, 'library')
  const privateMember = declareLibrary(fixture, 'private')
  writeFileSync(join(fixture.root, 'vendor/private/package.json'), JSON.stringify({ ...privateMember, private: true }))
  archive(fixture, library)
  archive(fixture, privateMember)
  const extra = await verify(fixture, signal)
  expect(extra.exitCode, extra.stderr).toBe(1)
  expect(extra.stderr).toContain('contains packages outside the release family')
  writeFileSync(join(fixture.root, 'vendor/library/package.json'), JSON.stringify({ ...library, private: true }))
  const empty = await verify(fixture, signal)
  expect(empty.exitCode, empty.stderr).toBe(1)
  expect(empty.stderr).toContain('no publishable library to verify')
})

// The owning release workflow drives npm via its POSIX executable.
const installTest = it.skipIf(process.platform === 'win32')

installTest('imports packaged libraries and resolves their dependencies from the candidate archives', async ({ signal }) => {
  const fixture = prepare()
  const dependency = declareLibrary(fixture, 'dependency')
  const dependent = declareLibrary(fixture, 'dependent', { [dependency.name]: dependency.version })
  archive(fixture, dependency, 'export const evidence = "from candidate archive"\n')
  archive(fixture, dependent, `import { evidence } from ${JSON.stringify(dependency.name)}
    if (evidence !== 'from candidate archive') throw new Error('wrong dependency selected')\n`)

  const result = await verify(fixture, signal)
  expect(result.exitCode, result.stderr).toBe(0)
  expect(result.stdout).toContain('imported installed @deepseek-ai/dependency@1.2.3')
  expect(result.stdout).toContain('imported installed @deepseek-ai/dependent@1.2.3')
})

installTest('refuses a second installed copy of a vendor library', async ({ signal }) => {
  const fixture = prepare()
  const dependency = declareLibrary(fixture, 'dependency')
  const nested = { ...dependency, version: '2.0.0' }
  const dependent = declareLibrary(fixture, 'dependent', { [dependency.name]: nested.version })
  const bundled = { ...dependent, bundledDependencies: [dependency.name] }
  const nestedPath = `node_modules/${nested.name}`
  archive(fixture, dependency, 'export {}\n')
  archive(fixture, bundled, 'export {}\n', {
    [`${nestedPath}/package.json`]: JSON.stringify(nested),
    [`${nestedPath}/lib/index.js`]: 'export {}\n',
  })
  const result = await verify(fixture, signal)
  expect(result.exitCode, result.stderr).toBe(1)
  expect(result.stderr).toContain('installed vendor library @deepseek-ai/dependency has a second copy')
})

installTest('does not let an install lifecycle script create a missing packed entry', async ({ signal }) => {
  const fixture = prepare()
  const manifest = declareLibrary(fixture, 'generated')
  const buildsOnInstall = { ...manifest, scripts: { install: 'node generate.mjs' } }
  archive(fixture, buildsOnInstall, undefined, {
    'generate.mjs': "import { mkdirSync, writeFileSync } from 'node:fs'\nmkdirSync('lib')\nwriteFileSync('lib/index.js', 'export {}')\n",
  })
  const result = await verify(fixture, signal)
  expect(result.exitCode, result.stderr).toBe(1)
  expect(result.stderr).toContain('ENOENT')
})

installTest.for([
  { name: 'missing entry', entry: undefined, exports: './lib/index.js', expected: 'ENOENT' },
  { name: 'source entry', entry: 'export {}', exports: './src/index.js', expected: 'did not resolve inside installed lib' },
  { name: 'broken import', entry: 'throw new Error("import failed")', exports: './lib/index.js', expected: 'Error: import failed' },
])('rejects a packaged library with a $name', async ({ entry, exports, expected }, { signal }) => {
  const fixture = prepare()
  const manifest = declareLibrary(fixture, 'broken')
  archive(fixture, { ...manifest, exports }, entry)
  const result = await verify(fixture, signal)
  expect(result.exitCode, result.stderr).toBe(1)
  expect(result.stderr).toContain(expected)
})
