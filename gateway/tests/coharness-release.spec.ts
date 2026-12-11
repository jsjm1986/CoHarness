/** Release metadata identifies the boot directory and the archive verified on this host. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { COHARNESS_BUILD_FILE, COHARNESS_INSTALLATION_FILE, readCoHarnessRelease } from '../src/coharness-release.ts'

const commit = 'a'.repeat(40)
const build = {
  version: '0.3.0-rc.1',
  tag: 'coharness-v0.3.0-rc.1',
  commit,
  releaseId: `coharness-v0.3.0-rc.1-${process.platform}-${process.arch}-${commit.slice(0, 12)}`,
  platform: process.platform,
  arch: process.arch,
  repository: 'example/coharness',
  workflowRun: '42',
  runtimeSha256: 'b'.repeat(64),
  migrations: {
    governance: { latest: 156, sha256: 'c'.repeat(64) },
    nodeContent: { latest: 16, sha256: 'e'.repeat(64) },
  },
}
const roots: string[] = []

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'hgw-release-'))
  roots.push(root)
  return {
    root,
    write: (file: string, body: unknown) => writeFileSync(join(root, file), JSON.stringify(body)),
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('CoHarness running identity', () => {
  it('reports a legacy directory without claiming package provenance', () => {
    const { root } = fixture()
    expect(readCoHarnessRelease(undefined, undefined)).toBeUndefined()
    expect(readCoHarnessRelease(root, 'Legacy release')).toEqual({
      releaseId: 'Legacy release', build: null, installation: null,
    })
  })

  it('reports embedded metadata and the installation receipt from the running release', () => {
    const { root, write } = fixture()
    write(COHARNESS_BUILD_FILE, build)
    const installation = {
      package: { build, archive: { file: `${build.releaseId}.tar.gz`, sha256: 'd'.repeat(64), bytes: 1024 } },
      verifiedAt: '2026-12-11T10:00:00Z',
      rollback: null,
    }
    expect(readCoHarnessRelease(root, build.releaseId)?.installation).toBeNull()
    write(COHARNESS_INSTALLATION_FILE, installation)
    expect(readCoHarnessRelease(root, build.releaseId)).toEqual({ releaseId: build.releaseId, build, installation })
  })

  it('rejects a copied stamp and a receipt for different Runtime bytes', () => {
    const { root, write } = fixture()
    write(COHARNESS_BUILD_FILE, build)
    expect(() => readCoHarnessRelease(root, 'unrelated-release')).toThrow(/running release directory/)
    write(COHARNESS_INSTALLATION_FILE, {
      package: { build: { ...build, runtimeSha256: 'f'.repeat(64) },
        archive: { file: `${build.releaseId}.tar.gz`, sha256: 'd'.repeat(64), bytes: 1024 } },
      verifiedAt: '2026-12-11T10:00:00Z',
      rollback: null,
    })
    expect(() => readCoHarnessRelease(root, build.releaseId)).toThrow(/receipt does not match/)
  })
})
