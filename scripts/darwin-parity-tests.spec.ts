import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { discoverDarwinParityTests } from './darwin-parity-tests.ts'

const repoRoot = resolve(import.meta.dirname, '..')
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('discoverDarwinParityTests', () => {
  it('selects core OS/confinement suites and darwin-branched specs while skipping unrelated cross-platform UI tests', () => {
    const files = discoverDarwinParityTests(repoRoot)
    expect(files).toContain('packages/sandbox/sandbox-local/tests/local.spec.ts')
    expect(files).toContain('packages/subprocess/subprocess-local/tests/spawn.spec.ts')
    expect(files).toContain('packages/host/open-in-app/tests/resolver.spec.ts')
    expect(files).toContain('packages/client/shortcuts/tests/service.client.spec.ts')
    expect(files).toContain('packages/host/apiproxy/tests/native-path-opener.spec.ts')

    expect(files).not.toContain('packages/client/ui-primitives/tests/markdown-math.client.spec.ts')
    expect(files).not.toContain('packages/experimental/client-ui-voice-input/tests/voice-input.client.spec.tsx')
  })

  it('automatically picks up new darwin-branched tests outside core package prefixes and fails loud on empty roots', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-darwin-parity-'))
    tempDirs.push(dir)

    expect(() => discoverDarwinParityTests(dir)).toThrow(/discovered 0 test files/)

    const crossPlatformDir = join(dir, 'packages/client/demo/tests')
    mkdirSync(crossPlatformDir, { recursive: true })
    writeFileSync(join(crossPlatformDir, 'plain.spec.ts'), 'export const ok = true\n')
    writeFileSync(join(crossPlatformDir, 'mac.spec.ts'), "if (process.platform === 'darwin') { /* check /private/tmp */ }\n")

    expect(discoverDarwinParityTests(dir)).toEqual(['packages/client/demo/tests/mac.spec.ts'])
  })
})
