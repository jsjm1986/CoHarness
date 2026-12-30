/** Local dependencies must resolve to their declared owners even when a standalone lock is outside the root install. */
import { readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { load } from 'js-yaml'
import type { WorkspaceManifest } from './check-workspace-constraints.ts'

const direct = ['dependencies', 'devDependencies', 'optionalDependencies'] as const
const standalone = ['gateway', 'gateway/admin-ui'] as const

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${label} must be a mapping`)
  return value as Record<string, unknown>
}

function read(root: string, file: string) {
  const text = readFileSync(join(root, file), 'utf8')
  return object(file.endsWith('.json') ? JSON.parse(text) : load(text), file)
}

function fields(data: Record<string, unknown>, key: string) {
  return data[key] === undefined ? {} : object(data[key], key)
}

/**
 * Check importer membership, local pnpm links, standalone npm roots and both Gateway pnpm roots.
 * Frozen installs remain responsible for external resolution and transitive dependencies.
 * @param root - source checkout containing the manifests and committed locks.
 * @param manifests - members discovered from the workspace declaration, including the root.
 * @returns Diagnostics identifying the mismatched file and dependency.
 */
export function collectLockOwnershipViolations(root: string, manifests: readonly WorkspaceManifest[]): string[] {
  const errors: string[] = []
  const owners = new Map<string, string>()
  for (const { dir, manifest } of manifests) {
    if (manifest.name) owners.set(manifest.name, dir)
  }
  const overrides = fields(read(root, 'pnpm-workspace.yaml'), 'overrides')
  const importers = object(read(root, 'pnpm-lock.yaml').importers, 'pnpm-lock.yaml importers')
  const dirs = new Set(manifests.map(({ dir }) => dir))
  for (const dir of Object.keys(importers)) {
    if (!dirs.has(dir)) errors.push(`pnpm-lock.yaml unexpected importer ${dir}`)
  }
  for (const { dir, manifest } of manifests) {
    if (!Object.hasOwn(importers, dir)) errors.push(`pnpm-lock.yaml missing importer ${dir}`)
    const importer = fields(importers, dir)
    // pnpm records one entry per name. A link override on a peer promotes it to a runtime dependency.
    const expected = new Map<string, { section: typeof direct[number]; spec: string }>()
    for (const [name, spec] of Object.entries(manifest.peerDependencies ?? {})) {
      if (owners.has(name)) expected.set(name, { section: 'dependencies', spec })
    }
    for (const section of ['devDependencies', 'dependencies', 'optionalDependencies'] as const) {
      for (const [name, spec] of Object.entries(manifest[section] ?? {})) {
        if (section === 'devDependencies' && overrides[name] !== undefined && expected.has(name)) continue
        if (owners.has(name)) expected.set(name, { section, spec })
      }
    }
    for (const section of direct) {
      const locked = fields(importer, section)
      const declared = [...expected].filter(([, value]) => value.section === section).map(([name]) => name)
      for (const name of new Set([...Object.keys(locked), ...declared])) {
        const owner = owners.get(name)
        if (!owner) continue
        const link = `link:${posix.relative('/' + dir, '/' + owner)}`
        const requested = expected.get(name)
        const entry = fields(locked, name)
        const specifier = overrides[name] === undefined ? requested?.spec : link
        if (requested?.section !== section || entry.specifier !== specifier || entry.version !== link
          || (overrides[name] !== undefined && overrides[name] !== `link:${owner}`)) {
          errors.push(`pnpm-lock.yaml ${dir} ${section}.${name} must match its declaration and resolve to ${link}`)
        }
      }
    }
  }

  for (const dir of [...standalone, 'apps/desktop-shell', 'plugins/dsh-directory-guard', 'plugins/dsh-steward-tools']) {
    const pkg = read(root, `${dir}/package.json`)
    const file = `${dir}/package-lock.json`
    const packages = object(read(root, file).packages, file)
    const entry = object(packages[''], file)
    for (const section of [...direct, 'peerDependencies', 'peerDependenciesMeta']) {
      if (!isDeepStrictEqual(fields(pkg, section), fields(entry, section))) errors.push(`${file} stale ${section}`)
    }
    for (const section of direct) {
      for (const [name, spec] of Object.entries(fields(pkg, section))) {
        const key = `node_modules/${name}`
        const owner = owners.get(name)
        const target = fields(packages, key)
        const path = owner && posix.relative('/' + dir, '/' + owner)
        if (path ? spec !== `file:${path}` || target.link !== true || target.resolved !== path
          || !Object.hasOwn(packages, path) : typeof target.version !== 'string') {
          errors.push(`${file} missing or misdirected ${key}`)
        }
      }
    }
  }

  for (const dir of standalone) {
    const pkg = read(root, `${dir}/package.json`)
    const file = `${dir}/pnpm-lock.yaml`
    const lock = read(root, file)
    const importer = object(object(lock.importers, file)['.'], file)
    for (const section of direct) {
      const locked = fields(importer, section)
      const declared = fields(pkg, section)
      for (const name of new Set([...Object.keys(locked), ...Object.keys(declared)])) {
        const entry = fields(locked, name)
        if (!Object.hasOwn(declared, name) || entry.specifier !== declared[name] || typeof entry.version !== 'string'
          || !Object.hasOwn(fields(lock, 'snapshots'), `${name}@${entry.version}`)) {
          errors.push(`${file} stale ${section}.${name}`)
        }
      }
    }
  }
  return errors
}
