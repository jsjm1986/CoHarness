import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { readMigrationSources } from './verify-release-migrations.ts'
import { finalizeProductionBuild, productionMigrations, verifyProductionPayload } from './build-production.ts'
import { ensureGatewayRuntimePackages, GATEWAY_RUNTIME_PACKAGES } from './gateway-runtime-packages.ts'
import { runtimeTreeDigest } from '../gateway/src/runtime-dependency-fingerprint.ts'

const root = resolve(import.meta.dirname, '..')
const pg = 'gateway/deploy/postgres/migrations'
const content = 'gateway/deploy/node-content/migrations'
const list = 'gateway/deploy/required-release-files.txt'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'release-checkout-'))
  for (const [name, data] of readMigrationSources(root)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), data)
  }
  return dir
}

it('preserves both shipped tree digests and rejects a substituted file or a shortened list before building', ({ onTestFinished }) => {
  const dir = fixture()
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  const initial = productionMigrations(dir)
  expect(initial.migrations).toEqual({
    governance: { latest: 176, sha256: runtimeTreeDigest(join(dir, pg)) },
    nodeContent: { latest: 20, sha256: runtimeTreeDigest(join(dir, content)) },
  })
  const path = join(dir, list)
  const original = readFileSync(path, 'utf8')
  writeFileSync(path, original.replace(/\r?\n/gu, '\r\n'))
  expect(productionMigrations(dir).migrations).toEqual(initial.migrations)
  expect(productionMigrations(dir).inputsSha256).not.toBe(initial.inputsSha256)
  writeFileSync(path, original.replace(/^.*173_artifact_shares.sql\r?\n/mu, ''))
  expect(() => productionMigrations(dir)).toThrow(/173_artifact_shares/u)
  writeFileSync(path, original)
  const sql = join(dir, pg, '175_download_controls.sql')
  const bytes = readFileSync(sql)
  writeFileSync(sql, bytes.subarray(0, -1))
  expect(() => productionMigrations(dir)).toThrow(/175_download_controls/u)
  writeFileSync(sql, bytes)
  linkSync(sql, join(dir, 'alias'))
  expect(() => productionMigrations(dir)).toThrow(/regular file/u)
})

it('requires a clean, complete Git index for tagged inputs even if disk contents have been restored', ({ onTestFinished }) => {
  const dir = fixture()
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: dir, stdio: 'pipe',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_GLOBAL: join(dir, 'global.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' },
  })
  git('init', '-q')
  git('-c', 'core.autocrlf=false', 'add', 'gateway')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'inputs')
  expect(productionMigrations(dir, 'HEAD')).toEqual(productionMigrations(dir))
  const file = pg + '/176_follow_artifacts.sql'
  git('rm', '--cached', file)
  expect(() => productionMigrations(dir, 'HEAD')).toThrow(/index/iu)
  git('add', file)
  unlinkSync(join(dir, file))
  expect(() => productionMigrations(dir, 'HEAD')).toThrow(/count|176/u)
})

function assembledPayload(dir: string): void {
  function put(path: string, value: string | Buffer = 'fixture\n'): void {
    const file = join(dir, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, value)
  }
  for (const path of readFileSync(join(dir, list), 'utf8').trim().split(/\r?\n/u)) {
    if (path !== fingerprint && !existsSync(join(dir, path))) put(path)
  }
  for (const assets of ['apps/web/dist/assets', 'gateway/public/admin/assets']) {
    put(assets + '/asset.js')
    put(assets + '/asset.css')
  }
  for (const { directory, entry } of GATEWAY_RUNTIME_PACKAGES) {
    put(directory + '/package.json', readFileSync(join(root, directory, 'package.json')))
    put(directory + '/' + entry)
  }
  for (const name of ['cli', 'web']) {
    put('apps/' + name + '/package.json', JSON.stringify({ name, files: ['lib', 'dist'] }))
  }
  if (process.platform === 'linux') {
    for (const path of ['gateway/libexec/hgw-btrfs-witness', 'gateway/libexec/hgw-runtime-supervisor']) {
      put(path)
      chmodSync(join(dir, path), 0o755)
    }
  }
  ensureGatewayRuntimePackages(dir)
}

const fingerprint = 'gateway/lib/runtime-dependencies.json'

it('seals a clean build and rejects missing or changed Runtime bytes during read-only verification', ({ onTestFinished }) => {
  const dir = fixture()
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  assembledPayload(dir)
  const file = join(dir, fingerprint)
  expect(() => { verifyProductionPayload(dir) }).toThrow(/runtime-dependencies\.json/u)
  expect(existsSync(file)).toBe(false)
  finalizeProductionBuild(dir)
  verifyProductionPayload(dir)
  const first = readFileSync(file)
  writeFileSync(join(dir, 'apps/cli/lib/bin.js'), 'changed\n')
  expect(() => { verifyProductionPayload(dir) }).toThrow(/differ from the built fingerprint/u)
  expect(readFileSync(file)).toEqual(first)
  finalizeProductionBuild(dir)
  expect(readFileSync(file)).not.toEqual(first)
  const complete = readFileSync(file)
  writeFileSync(join(dir, 'apps/cli/lib/bin.js'), 'incomplete build\n')
  unlinkSync(join(dir, 'gateway/lib/config.js'))
  expect(() => { verifyProductionPayload(dir) }).toThrow(/config\.js/u)
  expect(() => { finalizeProductionBuild(dir) }).toThrow(/config\.js/u)
  expect(readFileSync(file)).toEqual(complete)
  unlinkSync(file)
  expect(() => { finalizeProductionBuild(dir) }).toThrow(/config\.js/u)
  expect(existsSync(file)).toBe(false)
})
