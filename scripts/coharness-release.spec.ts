/** CoHarness manifests admit intact platform archives from one tagged build. */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { extract } from 'tar'
import { expect, it } from 'vitest'
import { coharnessPackageSchema } from '../gateway/src/coharness-release.ts'
import { archiveReleasePayload } from './coharness-release.ts'
import { masterReleaseJobs, verifyCoHarnessCi } from './verify-coharness-ci.ts'

const script = resolve(import.meta.dirname, 'coharness-release.ts')
const tsx = import.meta.resolve('tsx/esm')
const commit = 'a'.repeat(40)
const tag = 'coharness-v0.3.0-rc.1'

it('round-trips Unicode paths with the built release files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'coharness-archive-'))
  try {
    const source = join(root, 'source')
    const installed = join(root, 'installed')
    const document = '说明.txt'
    mkdirSync(source)
    mkdirSync(installed)
    const git = (args: string[]) => execFileSync('git', args, { cwd: source, stdio: 'pipe' })
    git(['init', '--quiet'])
    writeFileSync(join(source, 'package.json'), '{"type":"module"}\n')
    writeFileSync(join(source, document), 'CoHarness release notes\n')
    git(['add', 'package.json', document])
    mkdirSync(join(source, 'lib'))
    writeFileSync(join(source, 'lib', 'index.js'), 'export const loaded = true\n', { mode: 0o755 })
    writeFileSync(join(source, '.env'), 'LOCAL_ONLY=value\n')

    const archive = join(root, 'release.tar.gz')
    await archiveReleasePayload(source, archive)
    await extract({ cwd: installed, file: archive, strict: true })
    expect(readFileSync(join(installed, document), 'utf8')).toBe('CoHarness release notes\n')
    expect(readFileSync(join(installed, 'lib', 'index.js'), 'utf8')).toBe('export const loaded = true\n')
    if (process.platform !== 'win32') {
      const executable = statSync(join(source, 'lib', 'index.js')).mode & 0o111
      expect(executable & 0o100).toBe(0o100)
      expect(statSync(join(installed, 'lib', 'index.js')).mode & 0o111).toBe(executable)
    }
    expect(existsSync(join(installed, '.env'))).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
})

it('binds all platform archives to their immutable bytes and rejects an altered archive', () => {
  const root = mkdtempSync(join(tmpdir(), 'coharness-manifest-'))
  try {
    const targets = [['darwin', 'arm64'], ['linux', 'x64'], ['win32', 'x64']] as const
    const packages = targets.map(([platform, arch]) => {
      const releaseId = `${tag}-${platform}-${arch}-${commit.slice(0, 12)}`
      const file = `${releaseId}.tar.gz`
      const bytes = Buffer.from(releaseId)
      writeFileSync(join(root, file), bytes)
      const pkg = coharnessPackageSchema.parse({
        build: {
          version: '0.3.0-rc.1', tag, commit, releaseId, platform, arch, repository: 'example/coharness',
          workflowRun: '101', runtimeSha256: 'b'.repeat(64),
          migrations: { governance: { latest: 156, sha256: 'c'.repeat(64) }, nodeContent: { latest: 16, sha256: 'd'.repeat(64) } },
        },
        archive: { file, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
      })
      writeFileSync(join(root, `${releaseId}.json`), JSON.stringify(pkg))
      return pkg
    })
    const manifest = join(root, 'manifest.json')
    const assemble = () => spawnSync(process.execPath, ['--import', tsx, script, 'assemble', root, manifest], {
      encoding: 'utf8', timeout: 10_000, env: { ...process.env, NODE_OPTIONS: undefined, NODE_PATH: undefined },
    })
    const success = assemble()
    expect(success.stderr).toBe('')
    expect(success.status).toBe(0)
    expect(JSON.parse(readFileSync(manifest, 'utf8'))).toEqual({ packages })
    rmSync(manifest)
    const [first] = packages
    writeFileSync(join(root, first!.archive.file), Buffer.alloc(first!.archive.bytes))
    const rejected = assemble()
    expect(rejected.status).toBe(1)
    expect(rejected.stderr).toContain('CoHarness archive does not match the published manifest')
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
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
