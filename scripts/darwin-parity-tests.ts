/**
 * Select unit test files that exercise macOS / Darwin behavior so the PR
 * `sandbox-proof / seatbelt` lane verifies real Darwin parity in minutes
 * without rerunning platform-independent suites already covered on Linux and Windows.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Package subtrees whose OS, confinement, process, filesystem, or native host
 * integrations run in full on the Darwin parity lane.
 */
export const DARWIN_PARITY_PACKAGE_PREFIXES: readonly string[] = [
  'packages/attachment/userdoc-local/',
  'packages/fs/',
  'packages/host/directory-picker-auto/',
  'packages/host/directory-picker-browse/',
  'packages/host/directory-picker-native/',
  'packages/host/open-in-app/',
  'packages/sandbox/',
  'packages/shell/',
  'packages/subprocess/',
  'packages/terminal/',
  'packages/util/native-command/',
]

/** Source markers indicating a test file exercises Darwin-specific branches. */
export const DARWIN_SIGNAL_PATTERN = /\bdarwin\b|sandbox-exec|seatbelt|\/private\/tmp/i

const SPEC_FILE_RE = /\.spec\.tsx?$/

function walkSpecFiles(directory: string, out: string[]): void {
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch {
    // Missing optional test directory is skipped cleanly.
    return
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'lib' || entry.name === 'dist') continue
    const fullPath = join(directory, entry.name)
    if (entry.isDirectory()) {
      walkSpecFiles(fullPath, out)
    } else if (entry.isFile() && SPEC_FILE_RE.test(entry.name)) {
      out.push(fullPath)
    }
  }
}

function collectTestRoots(root: string): string[] {
  const roots: string[] = []
  const packagesDir = join(root, 'packages')
  try {
    for (const group of readdirSync(packagesDir, { withFileTypes: true })) {
      if (!group.isDirectory()) continue
      const groupDir = join(packagesDir, group.name)
      for (const pkg of readdirSync(groupDir, { withFileTypes: true })) {
        if (!pkg.isDirectory()) continue
        roots.push(join(groupDir, pkg.name, 'tests'))
      }
    }
  } catch {
    // Absent packages/ directory yields no package test roots.
  }
  const appsDir = join(root, 'apps')
  try {
    for (const app of readdirSync(appsDir, { withFileTypes: true })) {
      if (!app.isDirectory()) continue
      roots.push(join(appsDir, app.name, 'tests'))
    }
  } catch {
    // Absent apps/ directory yields no app test roots.
  }
  return roots
}

/**
 * Discover every unit spec under `packages/` and `apps/` that either belongs to
 * an OS-integrated package subtree or references Darwin-specific behavior.
 * @param root - Repository root directory.
 * @returns Sorted repository-relative POSIX paths to matching test files.
 * @throws If no Darwin parity test files are discovered.
 */
export function discoverDarwinParityTests(root: string): string[] {
  const candidates: string[] = []
  for (const testsDir of collectTestRoots(root)) {
    walkSpecFiles(testsDir, candidates)
  }

  const selected: string[] = []
  for (const filePath of candidates) {
    const rel = relative(root, filePath).split('\\').join('/')
    if (DARWIN_PARITY_PACKAGE_PREFIXES.some(prefix => rel.startsWith(prefix))) {
      selected.push(rel)
      continue
    }
    const content = readFileSync(filePath, 'utf8')
    if (DARWIN_SIGNAL_PATTERN.test(content)) {
      selected.push(rel)
    }
  }

  selected.sort()
  if (selected.length === 0) {
    throw new Error(`darwin-parity-tests: discovered 0 test files under ${root}`)
  }
  return selected
}

const isEntrypoint = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntrypoint) {
  const repoRoot = resolve(import.meta.dirname, '..')
  const files = discoverDarwinParityTests(repoRoot)
  if (process.argv.includes('--list')) {
    console.log(files.join('\n'))
  } else {
    console.log(JSON.stringify({ count: files.length, files }, null, 2))
  }
}
