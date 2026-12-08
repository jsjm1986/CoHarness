/** Lockfile and manifest cohort checks for directly declared Vitest members, pnpm pins, and exact workspace overrides. */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { dump as dumpYaml } from 'js-yaml'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  collectDependencyCohortViolations,
  unconditionalExactWorkspaceOverrides,
} from './verify-dependency-cohorts.ts'

const script = resolve(import.meta.dirname, 'verify-dependency-cohorts.ts')
const DEFAULT_PNPM = '11.28.11'

interface FixtureOverrides {
  rootPackageManager?: unknown
  rootDevPnpm?: unknown
  nativePackageManager?: unknown
  pluginManagerDevPnpm?: unknown
  rootLockPnpm?: unknown
  pluginManagerLockPnpm?: unknown
  workspaceOverrides?: Record<string, unknown>
  rootExtraDeps?: Record<string, unknown>
  manifests?: Record<string, Record<string, unknown>>
}

function writeJson(root: string, relativePath: string, value: unknown): void {
  const fullPath = join(root, relativePath)
  mkdirSync(dirname(fullPath), { recursive: true })
  writeFileSync(fullPath, `${JSON.stringify(value, null, 2)}\n`)
}

function fixture(
  rootVitest: string | Record<string, unknown>,
  importers: Record<string, unknown> = {},
  overrides: FixtureOverrides = {},
): string {
  const dir = mkdtempSync(join(tmpdir(), 'dependency-cohorts-'))
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  const rootPnpmLock = overrides.rootLockPnpm ?? { specifier: DEFAULT_PNPM, version: DEFAULT_PNPM }
  const pluginPnpmLock = overrides.pluginManagerLockPnpm ?? { specifier: DEFAULT_PNPM, version: DEFAULT_PNPM }
  const devDependencies = typeof rootVitest === 'string'
    ? { vitest: { specifier: `^${rootVitest}`, version: rootVitest }, pnpm: rootPnpmLock }
    : rootVitest
  const lock = {
    lockfileVersion: '9.0',
    importers: {
      '.': { devDependencies },
      'packages/boot/plugin-manager': { devDependencies: { pnpm: pluginPnpmLock } },
      ...importers,
    },
  }
  writeFileSync(join(dir, 'pnpm-lock.yaml'), dumpYaml(lock))
  writeFileSync(join(dir, 'pnpm-workspace.yaml'), dumpYaml({
    packages: ['packages/*/*'],
    overrides: overrides.workspaceOverrides ?? {},
  }))
  writeJson(dir, 'package.json', {
    packageManager: overrides.rootPackageManager ?? `pnpm@${DEFAULT_PNPM}`,
    devDependencies: {
      pnpm: overrides.rootDevPnpm ?? DEFAULT_PNPM,
      ...(overrides.rootExtraDeps ?? {}),
    },
  })
  writeJson(dir, 'native/system/package.json', {
    packageManager: overrides.nativePackageManager ?? `pnpm@${DEFAULT_PNPM}`,
  })
  writeJson(dir, 'packages/boot/plugin-manager/package.json', {
    devDependencies: { pnpm: overrides.pluginManagerDevPnpm ?? DEFAULT_PNPM },
  })
  for (const [relativePath, content] of Object.entries(overrides.manifests ?? {})) {
    writeJson(dir, relativePath, content)
  }
  return dir
}

function bare(lock: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'dependency-cohorts-shape-'))
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  writeFileSync(join(dir, 'pnpm-lock.yaml'), dumpYaml(lock))
  return dir
}

describe('collectDependencyCohortViolations', () => {
  it('accepts coherent Vitest families on either major with differing peer suffixes', () => {
    expect(collectDependencyCohortViolations(fixture('4.1.8', {
      'packages/test-support/remote-mock': { dependencies: { '@vitest/spy': { version: '4.1.8' } } },
    }))).toEqual([])
    expect(collectDependencyCohortViolations(fixture('5.0.0', {
      'packages/test-support/remote-mock': { dependencies: { '@vitest/spy': { version: '5.0.0(@types/node@25.8.1)' } } },
      'tools/probe': { optionalDependencies: { vitest: { version: '5.0.0' } } },
    }))).toEqual([])
  })

  it('rejects a direct Vitest member resolved on a different version', () => {
    const errors = collectDependencyCohortViolations(fixture('4.1.8', {
      'packages/test-support/remote-mock': { dependencies: { '@vitest/spy': { version: '5.0.0' } } },
    }))
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('packages/test-support/remote-mock')
    expect(errors[0]).toContain('5.0.0')
    expect(errors[0]).toContain('4.1.8')
  })

  it('rejects a vitest runner mismatch, not only family helpers', () => {
    expect(collectDependencyCohortViolations(fixture('4.1.8', {
      'gateway': { devDependencies: { vitest: { version: '5.0.0' } } },
    }))).toHaveLength(1)
  })

  it('rejects a patch mismatch on a Vitest family member', () => {
    expect(collectDependencyCohortViolations(fixture('4.1.8', {
      'gateway': { devDependencies: { '@vitest/coverage-v8': { version: '4.1.9' } } },
    }))).toHaveLength(1)
  })

  it('checks every importer and every declared dependency section', () => {
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies'] as const) {
      const errors = collectDependencyCohortViolations(fixture('4.1.8', {
        'tools/probe': { [section]: { '@vitest/mocker': { version: '5.0.0' } } },
      }))
      expect(errors, section).toHaveLength(1)
      expect(errors[0]).toContain(`tools/probe ${section}`)
    }
  })

  it('ignores packages outside the Vitest family', () => {
    expect(collectDependencyCohortViolations(fixture('4.1.8', {
      'packages/util/timeout': {
        dependencies: { '@vitest-other/x': { version: '9.9.9' }, 'vitest-extra': { version: '9.9.9' } },
      },
    }))).toEqual([])
  })

  it('rejects partial pnpm pin drift across manifests and lockfile importers', () => {
    const dependabotStyle = collectDependencyCohortViolations(fixture('4.1.8', {}, {
      rootDevPnpm: '11.28.12',
      pluginManagerDevPnpm: '11.28.12',
      rootLockPnpm: { specifier: '11.28.12', version: '11.28.12' },
      pluginManagerLockPnpm: { specifier: '11.28.12', version: '11.28.12' },
    }))
    expect(dependabotStyle).toHaveLength(4)
    expect(dependabotStyle.join('\n')).toContain('package.json devDependencies.pnpm')
    expect(dependabotStyle.join('\n')).toContain('packages/boot/plugin-manager/package.json devDependencies.pnpm')
    expect(dependabotStyle.join('\n')).toContain('pnpm-lock.yaml importer . devDependencies.pnpm')
    expect(dependabotStyle.join('\n')).toContain('pnpm-lock.yaml importer packages/boot/plugin-manager devDependencies.pnpm')

    const nativeDrift = collectDependencyCohortViolations(fixture('4.1.8', {}, {
      nativePackageManager: 'pnpm@11.28.9',
    }))
    expect(nativeDrift).toHaveLength(1)
    expect(nativeDrift[0]).toContain('native/system/package.json packageManager')
  })

  it('extracts only unconditional exact semver pins from pnpm-workspace.yaml overrides', () => {
    const dir = fixture('4.1.8', {}, {
      workspaceOverrides: {
        zod: '4.4.3',
        'js-yaml': '5.5.0',
        'esbuild@<0.25.0': '0.25.0',
        '@botiverse/oar>@earendil-works/pi-ai': '1.3.0',
        '@deepseek-ai/cosmokit': 'link:vendor/cosmokit',
      },
    })
    expect([...unconditionalExactWorkspaceOverrides(dir).entries()]).toEqual([
      ['zod', '4.4.3'],
      ['js-yaml', '5.5.0'],
    ])
  })

  it('rejects manifest ranges and lockfile versions incompatible with exact workspace overrides', () => {
    const compatible = fixture('4.1.8', {
      'packages/core/agent-loop': { dependencies: { zod: { specifier: '^4.4.3', version: '4.4.3' } } },
    }, {
      workspaceOverrides: { zod: '4.4.3', 'js-yaml': '5.5.0' },
      rootExtraDeps: { 'js-yaml': '^5.4.1' },
      manifests: {
        'packages/core/agent-loop/package.json': { dependencies: { zod: '^4.4.3' } },
      },
    })
    expect(collectDependencyCohortViolations(compatible)).toEqual([])

    const manifestAheadOfOverride = fixture('4.1.8', {
      'packages/core/agent-loop': { dependencies: { zod: { specifier: '^4.4.3', version: '4.4.3' } } },
    }, {
      workspaceOverrides: { zod: '4.4.3' },
      manifests: {
        'packages/core/agent-loop/package.json': { dependencies: { zod: '^4.6.7' } },
      },
    })
    const errors = collectDependencyCohortViolations(manifestAheadOfOverride)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('packages/core/agent-loop/package.json dependencies.zod declares ^4.6.7')
    expect(errors[0]).toContain('overrides.zod (4.4.3)')

    const lockfileDrift = fixture('4.1.8', {
      'packages/core/agent-loop': { dependencies: { zod: { specifier: '^4.4.3', version: '4.6.7' } } },
    }, {
      workspaceOverrides: { zod: '4.4.3' },
      manifests: {
        'packages/core/agent-loop/package.json': { dependencies: { zod: '^4.4.3' } },
      },
    })
    expect(collectDependencyCohortViolations(lockfileDrift)).toHaveLength(1)
  })

  it('fails loudly on missing or uninterpretable lockfile, workspace, and pnpm manifest records', () => {
    const missing = mkdtempSync(join(tmpdir(), 'dependency-cohorts-empty-'))
    onTestFinished(() => { rmSync(missing, { recursive: true, force: true }) })
    expect(() => collectDependencyCohortViolations(missing)).toThrow()
    expect(() => collectDependencyCohortViolations(bare({ lockfileVersion: '9.0' }))).toThrow('importers')
    expect(() => collectDependencyCohortViolations(bare({ lockfileVersion: '9.0', importers: [] }))).toThrow('importers')
    expect(() => collectDependencyCohortViolations(bare({
      importers: { 'packages/x': {} },
    }))).toThrow('importer .')
    expect(() => collectDependencyCohortViolations(bare({
      importers: { '.': { dependencies: {} } },
    }))).toThrow('devDependencies')
    expect(() => collectDependencyCohortViolations(bare({
      importers: { '.': { devDependencies: { tsx: { version: '4.23.12' } } } },
    }))).toThrow('devDependencies.vitest')
    expect(() => collectDependencyCohortViolations(fixture('4.1.8', {}, {
      rootPackageManager: 'npm@11.0.0',
    }))).toThrow('packageManager must pin pnpm@<semver>')
    expect(() => collectDependencyCohortViolations(fixture('4.1.8', {}, {
      rootDevPnpm: '',
    }))).toThrow('package.json devDependencies.pnpm')
  })

  it('rejects malformed importers, sections, entries and non-registry versions', () => {
    expect(() => collectDependencyCohortViolations(fixture('4.1.8', {
      'tools/probe': 'not-an-object',
    }))).toThrow('importer tools/probe')
    expect(() => collectDependencyCohortViolations(fixture('4.1.8', {
      'tools/probe': { devDependencies: ['vitest'] },
    }))).toThrow('devDependencies')
    expect(() => collectDependencyCohortViolations(fixture('4.1.8', {
      'tools/probe': { devDependencies: { vitest: 'not-an-object' } },
    }))).toThrow('devDependencies.vitest must be an object')
    expect(() => collectDependencyCohortViolations(fixture('4.1.8', {
      'tools/probe': { devDependencies: { vitest: { specifier: '^4.1.8' } } },
    }))).toThrow('version')
    expect(() => collectDependencyCohortViolations(fixture('4.1.8', {
      'tools/probe': { devDependencies: { vitest: { version: 418 } } },
    }))).toThrow('version')
    expect(() => collectDependencyCohortViolations(fixture('4.1.8', {
      'tools/probe': { devDependencies: { vitest: { version: 'link:../vitest' } } },
    }))).toThrow('version')
  })

  it('admits a coherent fixture and rejects Vitest, pnpm, or workspace-override mismatches through the CLI', () => {
    const coherent = fixture('4.1.8', {
      'tools/probe': { devDependencies: { '@vitest/spy': { version: '4.1.8' } } },
    })
    const accepted = spawnSync(process.execPath, ['--import', 'tsx/esm', script, coherent], { encoding: 'utf8' })
    expect(accepted.error).toBeUndefined()
    expect(accepted.signal).toBeNull()
    expect(accepted.status, accepted.stderr).toBe(0)

    const driftedVitest = fixture('4.1.8', {
      'tools/probe': { devDependencies: { '@vitest/spy': { version: '5.0.0' } } },
    })
    const rejectedVitest = spawnSync(process.execPath, ['--import', 'tsx/esm', script, driftedVitest], { encoding: 'utf8' })
    expect(rejectedVitest.error).toBeUndefined()
    expect(rejectedVitest.signal).toBeNull()
    expect(rejectedVitest.status).toBe(1)
    expect(rejectedVitest.stderr).toContain('tools/probe')

    const driftedPnpm = fixture('4.1.8', {}, {
      rootDevPnpm: '11.28.12',
      pluginManagerDevPnpm: '11.28.12',
      rootLockPnpm: { specifier: '11.28.12', version: '11.28.12' },
      pluginManagerLockPnpm: { specifier: '11.28.12', version: '11.28.12' },
    })
    const rejectedPnpm = spawnSync(process.execPath, ['--import', 'tsx/esm', script, driftedPnpm], { encoding: 'utf8' })
    expect(rejectedPnpm.error).toBeUndefined()
    expect(rejectedPnpm.signal).toBeNull()
    expect(rejectedPnpm.status).toBe(1)
    expect(rejectedPnpm.stderr).toContain('package.json devDependencies.pnpm')

    const driftedOverride = fixture('4.1.8', {
      'packages/core/agent-loop': { dependencies: { zod: { specifier: '^4.4.3', version: '4.4.3' } } },
    }, {
      workspaceOverrides: { zod: '4.4.3' },
      manifests: {
        'packages/core/agent-loop/package.json': { dependencies: { zod: '^4.6.7' } },
      },
    })
    const rejectedOverride = spawnSync(process.execPath, ['--import', 'tsx/esm', script, driftedOverride], { encoding: 'utf8' })
    expect(rejectedOverride.error).toBeUndefined()
    expect(rejectedOverride.signal).toBeNull()
    expect(rejectedOverride.status).toBe(1)
    expect(rejectedOverride.stderr).toContain('overrides.zod (4.4.3)')
  })
})
