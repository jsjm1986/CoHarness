/** Lockfile and manifest cohort checks for directly declared Vitest members and synchronized pnpm pins. */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { dump as dumpYaml } from 'js-yaml'
import { describe, expect, it, onTestFinished } from 'vitest'
import { collectDependencyCohortViolations } from './verify-dependency-cohorts.ts'

const script = resolve(import.meta.dirname, 'verify-dependency-cohorts.ts')
const DEFAULT_PNPM = '11.28.10'

interface PnpmFixtureOverrides {
  rootPackageManager?: unknown
  rootDevPnpm?: unknown
  nativePackageManager?: unknown
  pluginManagerDevPnpm?: unknown
  rootLockPnpm?: unknown
  pluginManagerLockPnpm?: unknown
}

function writeJson(root: string, relativePath: string, value: unknown): void {
  const fullPath = join(root, relativePath)
  mkdirSync(dirname(fullPath), { recursive: true })
  writeFileSync(fullPath, `${JSON.stringify(value, null, 2)}\n`)
}

function fixture(
  rootVitest: string | Record<string, unknown>,
  importers: Record<string, unknown> = {},
  pnpmOverrides: PnpmFixtureOverrides = {},
): string {
  const dir = mkdtempSync(join(tmpdir(), 'dependency-cohorts-'))
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  const rootPnpmLock = pnpmOverrides.rootLockPnpm ?? { specifier: DEFAULT_PNPM, version: DEFAULT_PNPM }
  const pluginPnpmLock = pnpmOverrides.pluginManagerLockPnpm ?? { specifier: DEFAULT_PNPM, version: DEFAULT_PNPM }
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
  writeJson(dir, 'package.json', {
    packageManager: pnpmOverrides.rootPackageManager ?? `pnpm@${DEFAULT_PNPM}`,
    devDependencies: { pnpm: pnpmOverrides.rootDevPnpm ?? DEFAULT_PNPM },
  })
  writeJson(dir, 'native/system/package.json', {
    packageManager: pnpmOverrides.nativePackageManager ?? `pnpm@${DEFAULT_PNPM}`,
  })
  writeJson(dir, 'packages/boot/plugin-manager/package.json', {
    devDependencies: { pnpm: pnpmOverrides.pluginManagerDevPnpm ?? DEFAULT_PNPM },
  })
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
      rootDevPnpm: '11.28.11',
      pluginManagerDevPnpm: '11.28.11',
      rootLockPnpm: { specifier: '11.28.11', version: '11.28.11' },
      pluginManagerLockPnpm: { specifier: '11.28.11', version: '11.28.11' },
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

  it('fails loudly on missing or uninterpretable lockfile and pnpm manifest records', () => {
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

  it('admits a coherent fixture and rejects Vitest or pnpm mismatches through the CLI', () => {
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
      rootDevPnpm: '11.28.11',
      pluginManagerDevPnpm: '11.28.11',
      rootLockPnpm: { specifier: '11.28.11', version: '11.28.11' },
      pluginManagerLockPnpm: { specifier: '11.28.11', version: '11.28.11' },
    })
    const rejectedPnpm = spawnSync(process.execPath, ['--import', 'tsx/esm', script, driftedPnpm], { encoding: 'utf8' })
    expect(rejectedPnpm.error).toBeUndefined()
    expect(rejectedPnpm.signal).toBeNull()
    expect(rejectedPnpm.status).toBe(1)
    expect(rejectedPnpm.stderr).toContain('package.json devDependencies.pnpm')
  })
})
