import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import type { WorkspaceManifest } from './check-workspace-constraints.ts'
import { collectLockOwnershipViolations } from './dependency-locks.ts'

const manifests = [
  { dir: '.', manifest: { name: 'app', dependencies: { lib: 'workspace:~' } } },
  { dir: 'vendor/lib', manifest: { name: 'lib' } },
]

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'lock-owners-'))
  onTestFinished(() => { rmSync(root, { force: true, recursive: true }) })
  function write(path: string, value: unknown) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), JSON.stringify(value))
  }
  const link = 'link:vendor/lib'
  const dependency = { specifier: link, version: link }
  const importers = { '.': { dependencies: { lib: dependency } }, 'vendor/lib': {} }
  write('pnpm-workspace.yaml', { overrides: { lib: link } })
  write('pnpm-lock.yaml', { importers })
  for (const dir of ['apps/desktop-shell', 'gateway', 'gateway/admin-ui', 'plugins/dsh-directory-guard', 'plugins/dsh-steward-tools']) {
    write(`${dir}/package.json`, {})
    write(`${dir}/package-lock.json`, { packages: { '': {} } })
  }
  for (const dir of ['gateway', 'gateway/admin-ui']) write(`${dir}/pnpm-lock.yaml`, { importers: { '.': {} } })
  return { write, importers, check: (members: WorkspaceManifest[] = manifests) => collectLockOwnershipViolations(root, members) }
}

it('requires the complete workspace and the owner selected by a local override', () => {
  const { write, importers, check } = fixture()
  expect(check()).toEqual([])
  importers['.'].dependencies.lib.specifier = 'workspace:~'
  write('pnpm-lock.yaml', { importers })
  expect(check().join()).toContain('dependencies.lib')
  write('pnpm-lock.yaml', { importers: { '.': {} } })
  expect(check().join()).toContain('vendor/lib')
  expect(check().join()).toContain('dependencies.lib')
})

it('rejects a matching local specifier that points to another workspace member', () => {
  const { write, importers, check } = fixture()
  importers['.'].dependencies.lib.version = 'link:elsewhere'
  write('pnpm-lock.yaml', { importers })
  expect(check().join()).toContain('dependencies.lib')
})

it('checks both standalone lock formats and requires the resolved npm entry', () => {
  const { write, check } = fixture()
  const dir = 'gateway/admin-ui'
  const pkg = { dependencies: { viewer: '~1.5.0' } }
  write(`${dir}/package.json`, pkg)
  expect(check().join()).toContain('gateway/admin-ui/package-lock.json')
  expect(check().join()).toContain('gateway/admin-ui/pnpm-lock.yaml')
  write(`${dir}/package-lock.json`, { packages: { '': pkg } })
  expect(check().join()).toContain('node_modules/viewer')
})

it('checks optional peer metadata and plugin link ownership independently', () => {
  const { write, check } = fixture()
  const pkg = { peerDependenciesMeta: { runtime: { optional: true } }, devDependencies: { lib: 'file:../../vendor/lib' } }
  write('plugins/dsh-directory-guard/package.json', pkg)
  write('plugins/dsh-directory-guard/package-lock.json', {
    packages: { '': { devDependencies: pkg.devDependencies }, 'node_modules/lib': { link: true, resolved: '../../elsewhere' } },
  })
  const errors = check().join()
  expect(errors).toContain('peerDependenciesMeta')
  expect(errors).toContain('node_modules/lib')
})

it('locks overlapping dev and runtime declarations once, including a peer promoted by a link override', () => {
  const { check, write, importers } = fixture()
  const declaration = { lib: 'workspace:~' }
  const both = { dependencies: declaration, devDependencies: declaration }
  const peer = { peerDependencies: declaration, devDependencies: declaration }
  for (const manifest of [both, peer]) {
    const members = [{ dir: '.', manifest: { name: 'app', ...manifest } }, { dir: 'vendor/lib', manifest: { name: 'lib' } }]
    expect(check(members)).toEqual([])
    write('pnpm-lock.yaml', { importers: { ...importers, '.': {} } })
    expect(check(members).join()).toContain('dependencies.lib')
    write('pnpm-lock.yaml', { importers })
  }
})
