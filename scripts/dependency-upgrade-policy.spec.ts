/** Contract checks on the authored Dependabot upgrade policy. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { load as parseYaml } from 'js-yaml'
import { describe, expect, it } from 'vitest'
import { unconditionalExactWorkspaceOverrides } from './verify-dependency-cohorts.ts'

interface DependabotIgnoreRule {
  'dependency-name'?: string
  'update-types'?: readonly string[]
  versions?: readonly string[]
}

interface DependabotUpdate {
  'package-ecosystem': string
  directory: string
  'open-pull-requests-limit'?: number
  schedule: { interval: string; day?: string; time?: string; timezone?: string }
  groups?: Record<string, { patterns?: readonly string[] }>
  ignore?: DependabotIgnoreRule[]
}

const ALL_SEMVER_TIERS = [
  'version-update:semver-major',
  'version-update:semver-minor',
  'version-update:semver-patch',
] as const

const root = resolve(import.meta.dirname, '..')
const updates = (parseYaml(readFileSync(resolve(root, '.github/dependabot.yml'), 'utf8')) as {
  updates: DependabotUpdate[]
}).updates

function ecosystem(name: string): DependabotUpdate {
  const update = updates.find(entry => entry['package-ecosystem'] === name)
  if (update === undefined) throw new Error(`dependabot.yml: missing ${name} ecosystem`)
  return update
}

function directlyDeclaredPackages(): ReadonlySet<string> {
  const lock = parseYaml(readFileSync(resolve(root, 'pnpm-lock.yaml'), 'utf8')) as {
    importers?: Record<string, Record<string, Record<string, unknown> | undefined>>
  }
  const declared = new Set<string>()
  for (const importer of Object.values(lock.importers ?? {})) {
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies'] as const) {
      for (const name of Object.keys(importer[section] ?? {})) declared.add(name)
    }
  }
  return declared
}

describe('dependency upgrade cadence and grouping', () => {
  it('gates every ecosystem to one scheduled weekly window', () => {
    for (const name of ['npm', 'uv', 'github-actions']) {
      expect(ecosystem(name).schedule, name).toEqual({
        interval: 'weekly', day: 'monday', time: '04:00', timezone: 'Asia/Shanghai',
      })
    }
    expect(ecosystem('npm')['open-pull-requests-limit']).toBe(2)
    expect(ecosystem('uv')['open-pull-requests-limit']).toBe(1)
    expect(ecosystem('github-actions')['open-pull-requests-limit']).toBe(1)
  })

  it('groups the Vitest family explicitly for npm and omits bundled-pnpm', () => {
    const npm = ecosystem('npm')
    expect(npm.groups).toEqual({
      vitest: { patterns: ['vitest', '@vitest/*'] },
    })
  })

  it('holds pnpm, every directly declared exact workspace override, and named major families, never a wildcard', () => {
    const npm = ecosystem('npm')
    const ignored = new Map((npm.ignore ?? []).map(rule => [rule['dependency-name'], rule]))
    const exactOverrides = unconditionalExactWorkspaceOverrides(root)
    const declared = directlyDeclaredPackages()
    const directExactOverrides = [...exactOverrides.keys()].filter(name => declared.has(name)).sort()
    expect(directExactOverrides).toEqual(expect.arrayContaining(['js-yaml', 'micromark-util-types', 'zod']))
    for (const name of ['pnpm', ...directExactOverrides]) {
      expect(ignored.get(name), name).toMatchObject({ 'update-types': [...ALL_SEMVER_TIERS] })
    }
    for (const name of ['@vitejs/plugin-react', 'vitest', '@vitest/*']) {
      expect(ignored.get(name), name).toMatchObject({ 'update-types': ['version-update:semver-major'] })
    }
    expect(npm.ignore?.some(rule => rule['dependency-name'] === '*')).toBe(false)
    expect(npm.ignore?.every(rule =>
      rule['update-types'] !== undefined || rule.versions !== undefined)).toBe(true)
  })

  it('holds exactly pnpm/action-setup 6.1.0 pending installer verification', () => {
    const actions = ecosystem('github-actions')
    expect(actions.ignore).toEqual([{ 'dependency-name': 'pnpm/action-setup', versions: ['6.1.0'] }])
    expect(actions.ignore?.[0]?.['update-types']).toBeUndefined()
  })
})
