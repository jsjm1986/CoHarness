import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execa } from 'execa'
import { expect, it, onTestFinished } from 'vitest'
import { readPublishOrder } from './tarball.ts'

const script = fileURLToPath(new URL('./pack.ts', import.meta.url))
const pnpm = fileURLToPath(new URL('../../node_modules/pnpm/bin/pnpm.cjs', import.meta.url))
const tsx = import.meta.resolve('tsx/esm')

function prepareRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-release-pack-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const pkg = join(root, 'vendor/probe')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/probe',
    version: '1.2.3',
    files: ['index.js'],
  }))
  writeFileSync(join(pkg, 'index.js'), 'export {}\n')
  return root
}

async function pack(root: string, destination: string, signal: AbortSignal) {
  const result = await execa(process.execPath, ['--import', tsx, script, '--family', 'vendor', '--out', destination], {
    cwd: root,
    env: { npm_execpath: pnpm },
    cancelSignal: signal,
    reject: false,
  })
  expect(result.signal, result.stderr).toBeUndefined()
  expect(result.isCanceled, result.stderr).toBe(false)
  return result
}

it.for([
  { manifests: 'private only', reason: 'no publishable members' },
  { manifests: 'absent', reason: 'matched no manifests' },
])('refuses an empty vendor pack before creating output ($manifests)', async ({ manifests, reason }, { signal }) => {
  const root = prepareRoot()
  const manifest = join(root, 'vendor/probe/package.json')
  if (manifests === 'absent') rmSync(manifest)
  else writeFileSync(manifest, JSON.stringify({ private: true }))
  const destination = join(root, 'dist/attempt')
  const result = await pack(root, destination, signal)
  expect(result.exitCode, result.stderr).toBe(1)
  expect(result.stderr).toContain(reason)
  expect(readdirSync(root)).not.toContain('dist')
})

it('preserves pre-existing files at an output path or a directory link', async ({ signal }) => {
  const root = prepareRoot()
  const existing = join(root, 'owned-elsewhere')
  const link = join(root, 'alias')
  const sentinel = join(existing, 'sentinel.txt')
  mkdirSync(existing)
  writeFileSync(sentinel, 'keep this output')
  symlinkSync(existing, link, 'junction')
  for (const destination of [existing, link]) {
    const result = await pack(root, destination, signal)
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('Choose a new --out directory')
    expect(readFileSync(sentinel, 'utf8')).toBe('keep this output')
    expect(readdirSync(existing)).toEqual(['sentinel.txt'])
  }
})

it.each(['', 'a.tgz', 'a.tgz\na.tgz', 'b.tgz\na.tgz', 'a.tgz\nb.tgz\nc.tgz'])(
  'refuses a publish order that does not match the release family (%j)',
  (order) => {
    const root = prepareRoot()
    writeFileSync(join(root, 'publish-order.txt'), order)
    expect(() => readPublishOrder(root, ['a.tgz', 'b.tgz'])).toThrow(/publish order/)
  },
)

it('records upload order after producing tarballs in a new directory', async ({ signal }) => {
  const root = prepareRoot()
  const destination = join(root, 'dist/attempt')
  const result = await pack(root, destination, signal)
  expect(result.exitCode, result.stderr).toBe(0)
  expect(readdirSync(destination).sort()).toEqual(['deepseek-ai-probe-1.2.3.tgz', 'publish-order.txt'])
  expect(readFileSync(join(destination, 'publish-order.txt'), 'utf8')).toBe('deepseek-ai-probe-1.2.3.tgz\n')
  expect(readPublishOrder(destination, ['deepseek-ai-probe-1.2.3.tgz'])).toEqual(['deepseek-ai-probe-1.2.3.tgz'])
})
