/** CoHarness manifests admit intact platform archives from one tagged build. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { coharnessPackageSchema } from '../gateway/src/coharness-release.ts'

const script = resolve(import.meta.dirname, 'coharness-release.ts')
const tsx = fileURLToPath(import.meta.resolve('tsx/esm'))
const commit = 'a'.repeat(40)
const tag = 'coharness-v0.3.0-rc.1'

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
