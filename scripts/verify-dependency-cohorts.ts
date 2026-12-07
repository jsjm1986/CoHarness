/** Verify resolved Vitest versions and synchronized pnpm pins across workspace manifests and lockfile. */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { load as parseYaml } from 'js-yaml'

const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const PNPM_PACKAGE_MANAGER_PATTERN = /^pnpm@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`dependency-cohorts: ${label} must be an object`)
  }
  return value as Record<string, unknown>
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`dependency-cohorts: ${label} must be a non-empty string`)
  }
  return value
}

function readJsonManifest(root: string, relativePath: string): Record<string, unknown> {
  return record(JSON.parse(readFileSync(resolve(root, relativePath), 'utf8')), relativePath)
}

function resolvedVersion(value: unknown, label: string): string {
  const entry = record(value, label)
  const raw = entry['version']
  if (typeof raw !== 'string') {
    throw new Error(`dependency-cohorts: ${label}.version must name a resolved registry package`)
  }
  const version = raw.split('(')[0] ?? ''
  if (!SEMVER_PATTERN.test(version)) {
    throw new Error(`dependency-cohorts: ${label}.version must name a resolved registry package, got ${raw}`)
  }
  return version
}

function collectPnpmPinViolations(root: string, importers: Record<string, unknown>): string[] {
  const rootManifest = readJsonManifest(root, 'package.json')
  const rootPackageManager = requiredString(rootManifest['packageManager'], 'package.json packageManager')
  const pinMatch = PNPM_PACKAGE_MANAGER_PATTERN.exec(rootPackageManager)
  if (pinMatch?.[1] === undefined) {
    throw new Error(`dependency-cohorts: package.json packageManager must pin pnpm@<semver>, got ${rootPackageManager}`)
  }
  const expectedPnpm = pinMatch[1]
  const errors: string[] = []

  const rootDevDeps = record(rootManifest['devDependencies'], 'package.json devDependencies')
  const rootDeclaredPnpm = requiredString(rootDevDeps['pnpm'], 'package.json devDependencies.pnpm')
  if (rootDeclaredPnpm !== expectedPnpm) {
    errors.push(`dependency-cohorts: package.json devDependencies.pnpm declares ${rootDeclaredPnpm}, expected ${expectedPnpm} from package.json packageManager; update all pinned pnpm manifests and pnpm-lock.yaml together`)
  }

  const nativeManifest = readJsonManifest(root, 'native/system/package.json')
  const nativePackageManager = requiredString(nativeManifest['packageManager'], 'native/system/package.json packageManager')
  if (nativePackageManager !== `pnpm@${expectedPnpm}`) {
    errors.push(`dependency-cohorts: native/system/package.json packageManager declares ${nativePackageManager}, expected pnpm@${expectedPnpm}; update all pinned pnpm manifests and pnpm-lock.yaml together`)
  }

  const pluginManagerManifest = readJsonManifest(root, 'packages/boot/plugin-manager/package.json')
  const pluginManagerDevDeps = record(pluginManagerManifest['devDependencies'], 'packages/boot/plugin-manager/package.json devDependencies')
  const pluginManagerPnpm = requiredString(pluginManagerDevDeps['pnpm'], 'packages/boot/plugin-manager/package.json devDependencies.pnpm')
  if (pluginManagerPnpm !== expectedPnpm) {
    errors.push(`dependency-cohorts: packages/boot/plugin-manager/package.json devDependencies.pnpm declares ${pluginManagerPnpm}, expected ${expectedPnpm} from package.json packageManager; update all pinned pnpm manifests and pnpm-lock.yaml together`)
  }

  for (const dir of ['.', 'packages/boot/plugin-manager'] as const) {
    const importer = record(importers[dir], `pnpm-lock.yaml importer ${dir}`)
    const devDeps = record(importer['devDependencies'], `pnpm-lock.yaml importer ${dir} devDependencies`)
    const resolved = resolvedVersion(devDeps['pnpm'], `pnpm-lock.yaml importer ${dir} devDependencies.pnpm`)
    if (resolved !== expectedPnpm) {
      errors.push(`dependency-cohorts: pnpm-lock.yaml importer ${dir} devDependencies.pnpm resolves ${resolved}, expected ${expectedPnpm} from package.json packageManager; update all pinned pnpm manifests and pnpm-lock.yaml together`)
    }
  }

  return errors
}

/**
 * Check directly declared Vitest family members and synchronized pnpm pins across workspace manifests and lockfile.
 * @param root - Workspace root containing pnpm-lock.yaml and workspace manifests.
 * @returns Importer- and manifest-specific mismatches; missing or uninterpretable records throw.
 */
export function collectDependencyCohortViolations(root: string): string[] {
  const lock = record(parseYaml(readFileSync(resolve(root, 'pnpm-lock.yaml'), 'utf8')), 'pnpm-lock.yaml')
  const importers = record(lock['importers'], 'pnpm-lock.yaml importers')
  const rootImporter = record(importers['.'], 'pnpm-lock.yaml importer .')
  const rootDev = record(rootImporter['devDependencies'], 'pnpm-lock.yaml importer . devDependencies')
  const expected = resolvedVersion(rootDev['vitest'], 'pnpm-lock.yaml importer . devDependencies.vitest')
  const errors: string[] = []
  for (const [dir, value] of Object.entries(importers)) {
    const importer = record(value, `pnpm-lock.yaml importer ${dir}`)
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies'] as const) {
      if (importer[section] === undefined) continue
      const dependencies = record(importer[section], `pnpm-lock.yaml importer ${dir} ${section}`)
      for (const [name, entry] of Object.entries(dependencies)) {
        if (name !== 'vitest' && !name.startsWith('@vitest/')) continue
        const label = `pnpm-lock.yaml importer ${dir} ${section}.${name}`
        const version = resolvedVersion(entry, label)
        if (version !== expected) {
          errors.push(`dependency-cohorts: ${label} resolves ${version}, but root Vitest resolves ${expected}; update the Vitest family together`)
        }
      }
    }
  }
  errors.push(...collectPnpmPinViolations(root, importers))
  return errors
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = process.argv[2] === undefined ? resolve(import.meta.dirname, '..') : resolve(process.argv[2])
  const errors = collectDependencyCohortViolations(root)
  if (errors.length > 0) {
    console.error(errors.join('\n'))
    process.exitCode = 1
  }
}
