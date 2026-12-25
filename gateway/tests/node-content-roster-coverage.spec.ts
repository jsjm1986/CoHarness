/** Cross-check: every package a launch-stamp project patch injects must be roster-inventoried, or node content verification refuses project Runtime starts. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { testConfig } from './test-config.ts'
import { policyPatchText, type LaunchVariant } from '../src/launch-stamp.ts'
import { LAUNCH_INJECTED_INVENTORY_EXTRAS } from '../src/node-content-files.ts'

const roots: string[] = []
const dep = (root: string): string => join(root, 'apps', 'cli', 'node_modules', '@fixture', 'runtime')
const fixture = (): { root: string; cfg: ReturnType<typeof testConfig> } => {
  const root = mkdtempSync(join(tmpdir(), 'hgw-roster-coverage-'))
  roots.push(root)
  for (const name of ['dsh-directory-guard', 'dsh-model-governance', 'dsh-steward-tools']) {
    const dir = join(root, 'plugins', name)
    mkdirSync(join(dir, 'lib'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `@deepseek-ai/${name}` }))
    writeFileSync(join(dir, 'lib', 'index.js'), `export const plugin = '${name}'\n`)
    writeFileSync(join(dir, 'cordis.patch.yml'), `- insert: []\n`)
  }
  writeFileSync(join(root, 'plugins', 'dsh-directory-guard', 'cordis.admin.patch.yml'), '- id: permission\n')
  mkdirSync(join(root, 'apps', 'cli', 'lib'), { recursive: true })
  writeFileSync(join(root, 'apps', 'cli', 'lib', 'bin.js'), 'void 0\n')
  writeFileSync(join(root, 'apps', 'cli', 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh', files: ['lib'], dependencies: { '@fixture/runtime': '1.0.0' },
  }))
  mkdirSync(join(dep(root), 'lib'), { recursive: true })
  writeFileSync(join(dep(root), 'package.json'), JSON.stringify({ name: '@fixture/runtime', exports: './lib/index.js', files: ['lib'] }))
  writeFileSync(join(dep(root), 'lib', 'index.js'), 'export const value = 1\n')
  const cfg = testConfig(root, {
    HGW_DSH_REPO_ROOT: root,
    HGW_STEWARD_TOOLS_PACKAGE: join(root, 'plugins', 'dsh-steward-tools'),
  })
  return { root, cfg }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** Every package name a patch stanza inserts, in first-appearance order. */
function insertedPackageNames(patchText: string): string[] {
  const names: string[] = []
  for (const match of patchText.matchAll(/name: '(@deepseek-ai\/[^']+)'/gu)) {
    if (match[1] !== undefined && !names.includes(match[1])) names.push(match[1])
  }
  return names
}

describe('releaseRoster launch-injection coverage', () => {
  it('inventories every package inserted into the maximal non-steward project patch', () => {
    const { cfg } = fixture()
    const variant: LaunchVariant = { kind: 'project', admin: false, steward: false }
    const maximal = { ...cfg, desktopId: 'desk' }
    const names = insertedPackageNames(policyPatchText(maximal, variant))
    expect(names.length).toBeGreaterThan(0)
    const missing = names.filter(name => !LAUNCH_INJECTED_INVENTORY_EXTRAS.includes(name))
    expect(missing).toEqual([])
    expect(names).toContain('@deepseek-ai/dsh-project-questions-gateway')
    expect(names).toContain('@deepseek-ai/dsh-collaboration-gateway')
    expect(names).toContain('@deepseek-ai/dsh-collaboration-context')
    expect(names).toContain('@deepseek-ai/dsh-session-persistence-gateway')
  })

  it('inventories every package inserted into the plain project patch variants', () => {
    const { cfg } = fixture()
    for (const variant of [
      { kind: 'project' as const, admin: false, steward: false },
      { kind: 'project' as const, admin: true, steward: false },
    ]) {
      const missing = insertedPackageNames(policyPatchText(cfg, variant))
        .filter(name => !LAUNCH_INJECTED_INVENTORY_EXTRAS.includes(name))
      expect(missing).toEqual([])
    }
  })
})
