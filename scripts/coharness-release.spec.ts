/** CoHarness manifests admit intact platform archives from one tagged build. */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { create, extract } from 'tar'
import { expect, it } from 'vitest'
import { coharnessBuildSchema, coharnessPackageSchema } from '../gateway/src/coharness-release.ts'
import { archiveReleasePayload } from './coharness-release.ts'
import { archiveCompilerEvidence, readVerifiedTar } from './release-compiler.ts'
import { readMigrationSources, verifiedSourceProof } from './verify-release-migrations.ts'
import { masterReleaseJobs, verifyCoHarnessCi } from './verify-coharness-ci.ts'

const script = resolve(import.meta.dirname, 'coharness-release.ts')
const tsx = import.meta.resolve('tsx/esm')
const commit = 'a'.repeat(40)
const tag = 'coharness-v0.3.0-rc.1'

const sources = readMigrationSources(resolve(import.meta.dirname, '..'))
const proof = verifiedSourceProof(sources)
const files = 'gateway/deploy/required-release-files.txt'
const document = '说明.txt'
const repository = 'example/coharness'
const workflowRun = '101'
const bytesDigest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'coharness-source-'))
  const source = join(root, 'source')
  mkdirSync(source)
  function write(name: string, value: string | Buffer) {
    mkdirSync(dirname(join(source, name)), { recursive: true })
    writeFileSync(join(source, name), value)
  }
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: source, stdio: 'pipe',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_GLOBAL: join(root, 'global.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' },
  })
  git('init', '--quiet')
  write('package.json', '{"type":"module"}\n')
  write(document, 'CoHarness release notes\n')
  for (const [name, data] of sources) write(name, data)
  for (const name of sources.get(files)!.toString().trim().split(/\r?\n/u)) {
    if (!sources.has(name)) write(name, 'fixture\n')
  }
  write('tsconfig.json', '{"files":[],"references":[{"path":"apps/probe"}]}')
  write('apps/probe/package.json', '{"type":"module"}')
  write('apps/probe/tsconfig.json', '{"files":["index.ts"],"compilerOptions":{"outDir":"lib","types":[]}}')
  write('apps/probe/index.ts', 'export {}\n')
  git('add', '.')
  write('apps/probe/lib/index.js', 'export {}\n')
  mkdirSync(join(source, 'lib'))
  writeFileSync(join(source, 'lib/index.js'), 'export const loaded = true\n', { mode: 0o755 })
  write('.env', 'LOCAL_ONLY=value\n')
  const createPackage = async (target: string) => {
    const [platform, arch] = target.split('-')
    const build = coharnessBuildSchema.parse({
      version: '0.3.0-rc.1', tag, commit, releaseId: `${tag}-${target}-${commit.slice(0, 12)}`,
      platform, arch, repository, workflowRun, runtimeSha256: 'b'.repeat(64), migrations: proof.migrations,
    })
    const dir = join(root, 'packages', 'coharness-' + target)
    mkdirSync(dir, { recursive: true })
    const file = build.releaseId + '.tar.gz'
    const path = join(dir, file)
    await archiveReleasePayload(source, path, build)
    const pkg = coharnessPackageSchema.parse({ build, archive: { file, bytes: statSync(path).size, sha256: bytesDigest(path) } })
    const record = join(dir, build.releaseId + '.json')
    writeFileSync(record, JSON.stringify(pkg))
    return { path, pkg, record }
  }
  return { root, source, createPackage }
}

it('round-trips Unicode, compiled output and migration evidence without requiring Git after extraction', async ({ onTestFinished }) => {
  const { root, source, createPackage } = fixture()
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const { path, pkg } = await createPackage('darwin-arm64')
  const installed = join(root, 'installed')
  mkdirSync(installed)
  await readVerifiedTar(path, pkg.archive.sha256, extract({ cwd: installed, strict: true }))
  expect(readFileSync(join(installed, document), 'utf8')).toBe('CoHarness release notes\n')
  expect(readFileSync(join(installed, 'lib', 'index.js'), 'utf8')).toBe('export const loaded = true\n')
  if (process.platform !== 'win32') {
    const executable = statSync(join(source, 'lib', 'index.js')).mode & 0o111
    expect(executable & 0o100).toBe(0o100)
    expect(statSync(join(installed, 'lib', 'index.js')).mode & 0o111).toBe(executable)
  }
  expect(existsSync(join(installed, '.env'))).toBe(false)
  const trailing = join(root, 'trailing.tar.gz')
  writeFileSync(trailing, Buffer.concat([readFileSync(path), gzipSync(Buffer.alloc(1024))]))
  await expect(archiveCompilerEvidence(trailing, bytesDigest(trailing), pkg.build)).rejects.toThrow(/trailing/u)
  const evidence = await archiveCompilerEvidence(path, pkg.archive.sha256, pkg.build)
  const forged = join(root, 'forged')
  mkdirSync(forged)
  await expect(readVerifiedTar(path, '0'.repeat(64), extract({ cwd: forged, strict: true }))).rejects.toThrow(/changed/u)
  evidence.verifyOutputs(installed, pkg.build)
  const manifest = join(installed, 'apps/probe/package.json')
  const original = readFileSync(manifest)
  writeFileSync(manifest, '{"name":"@fixture/other"}')
  expect(() => { evidence.verifyInputs(installed, pkg.build) }).toThrow(/configuration/u)
  writeFileSync(manifest, original)
  evidence.verifyInputs(installed, pkg.build)
  const changed = 'gateway/deploy/postgres/migrations/175_download_controls.sql'
  writeFileSync(join(installed, changed), readFileSync(join(installed, changed)).subarray(0, -1))
  expect(() => { evidence.verifyInputs(installed, pkg.build) }).toThrow(/175_download_controls|differ/u)
  const repack = async (names: string[]) => {
    const file = join(root, 'altered.tar.gz')
    await create({ cwd: installed, file, gzip: true }, names)
    return archiveCompilerEvidence(file, bytesDigest(file), pkg.build)
  }
  const names = ['gateway', 'apps', 'tsconfig.json', 'coharness-release.json', 'coharness-compiler.json']
  await expect(repack(names)).rejects.toThrow(/175_download_controls/u)
  writeFileSync(join(installed, changed), sources.get(changed)!)
  await expect(repack([...names, changed])).rejects.toThrow(/duplicate/iu)
  rmSync(join(installed, changed))
  await expect(repack(names)).rejects.toThrow(/175|176|migration/iu)
})

it('binds all three archives to approved history and rejects both fabricated and changed archives', async ({ onTestFinished }) => {
  const { root, createPackage } = fixture()
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const first = await createPackage('darwin-arm64')
  const second = await createPackage('linux-x64')
  const third = await createPackage('win32-x64')
  const manifest = join(root, 'manifest.json')
  const assemble = () => spawnSync(process.execPath, ['--import', tsx, script, 'assemble', join(root, 'packages'), manifest,
    tag, commit, repository, workflowRun], { encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, NODE_OPTIONS: undefined, NODE_PATH: undefined } })
  const success = assemble()
  expect(success.status, success.stderr).toBe(0)
  expect(success.stderr).toBe('')
  expect(JSON.parse(readFileSync(manifest, 'utf8'))).toEqual({ packages: [first.pkg, second.pkg, third.pkg] })
  rmSync(manifest)
  const bad = structuredClone(second.pkg)
  bad.build.migrations.nodeContent.latest--
  writeFileSync(second.record, JSON.stringify(bad))
  expect(assemble().stderr).toMatch(/migration|build/iu)
  expect(existsSync(manifest)).toBe(false)
  writeFileSync(second.record, JSON.stringify(second.pkg))
  writeFileSync(first.path, Buffer.alloc(first.pkg.archive.bytes))
  const rejected = assemble()
  expect(rejected.status).toBe(1)
  expect(rejected.stderr).toContain('CoHarness archive does not match the published manifest')
  writeFileSync(first.path, first.pkg.build.releaseId)
  first.pkg.archive.bytes = statSync(first.path).size
  first.pkg.archive.sha256 = bytesDigest(first.path)
  writeFileSync(first.record, JSON.stringify(first.pkg))
  expect(assemble().status).toBe(1)
  expect(existsSync(manifest)).toBe(false)
}, 45_000)

it('refuses an unapproved or ambiguous package before allocating an installation or invoking pnpm', async ({ onTestFinished }) => {
  const { root, createPackage } = fixture()
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const { path, pkg } = await createPackage(`${process.platform}-${process.arch}`)
  const releases = join(root, 'releases')
  mkdirSync(releases)
  const manifest = join(root, 'manifest.json')
  const stage = (mode: string) => spawnSync(process.execPath, ['--import', tsx, script, mode, manifest, path, releases], {
    encoding: 'utf8', timeout: 15_000, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMPDIR: root },
  })
  writeFileSync(manifest, JSON.stringify({ packages: [pkg, pkg] }))
  const ambiguous = stage('stage')
  expect(ambiguous.status).toBe(1)
  expect(ambiguous.stderr).toContain('exactly one package')
  writeFileSync(manifest, JSON.stringify({ packages: [pkg] }))
  expect(stage('stage').stderr).toContain('three platform packages')
  expect(stage('stage-ci').stderr).toContain('isolated CI stage')
  expect(existsSync(join(releases, pkg.build.releaseId))).toBe(false)
})

it('accepts a completed master push with the PR-only aggregate skipped', () => {
  const jobs = masterReleaseJobs.map(name => ({ name, status: 'completed', conclusion: 'success' }))
  const pr = { name: 'all checks passed', status: 'completed', conclusion: 'skipped' }
  const run = { headSha: commit, event: 'push', headBranch: 'master', status: 'completed', conclusion: 'success', jobs: [...jobs, pr] }
  verifyCoHarnessCi(run, commit)
  function reject(change: Record<string, unknown>, reason: string): void {
    expect(() => { verifyCoHarnessCi({ ...run, ...change }, commit) }).toThrow(reason)
  }

  for (const mismatch of [{ headSha: 'b'.repeat(40) }, { event: 'pull_request' }, { headBranch: 'feature' }]) {
    reject(mismatch, 'master push')
  }
  for (const mismatch of [{ status: 'queued' }, { conclusion: 'failure' }, { jobs: null }]) {
    reject(mismatch, 'finish successfully')
  }
  reject({ jobs: [null] }, 'Invalid')
  reject({ jobs: [{ ...pr, conclusion: 'success' }] }, 'Missing')
  for (const job of jobs) {
    const others = jobs.filter(other => other !== job)
    const invalid = [
      [],
      [job, job],
      [{ ...job, status: 'in_progress' }],
      ...['skipped', 'cancelled', 'failure'].map(conclusion => [{ ...job, conclusion }]),
    ]
    for (const replacements of invalid) {
      reject({ jobs: [...others, ...replacements] }, job.name)
    }
  }
})
