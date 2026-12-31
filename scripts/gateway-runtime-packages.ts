/** Portable workspace links and runtime payload checks for a standalone Gateway release. */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

/**
 * Workspace packages the standalone Gateway's compiled ESM graph imports at
 * runtime, each paired with a built entry file proving the package built.
 */
export const GATEWAY_RUNTIME_PACKAGES: readonly { readonly directory: string; readonly entry: string }[] = [
  { directory: 'native/system/packages/entry', entry: 'lib/flock.js' },
  { directory: 'packages/util/managed-data', entry: 'lib/index.js' },
  { directory: 'packages/util/atomic-write', entry: 'lib/index.js' },
  { directory: 'packages/util/native-command', entry: 'lib/index.js' },
  { directory: 'packages/subprocess/subprocess', entry: 'lib/index.js' },
  { directory: 'packages/subprocess/subprocess-local', entry: 'lib/index.js' },
  { directory: 'packages/llm/llm', entry: 'lib/types/discovery.js' },
  { directory: 'packages/session/session-format', entry: 'lib/index.js' },
  { directory: 'packages/session/session-persistence', entry: 'lib/index.js' },
  { directory: 'packages/session/session-persistence-jsonl', entry: 'lib/index.js' },
  { directory: 'packages/core/session', entry: 'lib/index.js' },
  { directory: 'packages/session/session-format-catalog', entry: 'lib/index.js' },
  { directory: 'packages/util/home-paths', entry: 'lib/index.js' },
  { directory: 'packages/credentials/credentials', entry: 'lib/index.js' },
  { directory: 'packages/credentials/credentials-local', entry: 'lib/index.js' },
  { directory: 'packages/remote-desktop/remote-desktop-vnc', entry: 'lib/index.js' },
  { directory: 'packages/util/values', entry: 'lib/index.js' },
  { directory: 'packages/context/resource-budget', entry: 'lib/wire.js' },
  { directory: 'packages/context/gateway-runtime', entry: 'lib/steward-statement.js' },
  { directory: 'packages/schedule/schedule', entry: 'lib/index.js' },
  { directory: 'packages/attachment/userdoc', entry: 'lib/index.js' },
  { directory: 'packages/attachment/userdoc-local', entry: 'lib/index.js' },
  { directory: 'packages/attachment/userdoc-gateway', entry: 'lib/protocol.js' },
  { directory: 'packages/host/userdoc-http', entry: 'lib/index.js' },
  { directory: 'vendor/cordis', entry: 'lib/index.js' },
  { directory: 'vendor/schemastery', entry: 'lib/index.mjs' },
]

function runtimeLink(root: string, directory: string) {
  const name = (JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { name?: unknown }).name
  if (typeof name !== 'string' || name === '') throw new Error(`build-production: Gateway runtime package has no name: ${directory}`)
  if (!/^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/u.test(name)) {
    throw new Error(`build-production: invalid Gateway runtime package name at ${directory}`)
  }
  const link = join(root, 'gateway/node_modules', name)
  const scope = dirname(link)
  const modules = dirname(scope)
  for (const path of [dirname(modules), modules, scope]) {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat && !stat.isDirectory()) throw new Error(`build-production: expected a direct runtime directory: ${path}`)
  }
  return link
}

/**
 * Make the standalone Gateway's compiled ESM graph resolve the workspace
 * packages it imports at runtime. The Gateway is intentionally outside the
 * pnpm workspace, so a clean git-archive release does not get pnpm's usual
 * workspace link automatically. POSIX relative links survive copying the
 * release. Create Windows junctions in the final release directory, where
 * their absolute targets stay valid.
 * @param root - absolute release root containing the Gateway and workspace packages.
 */
export function ensureGatewayRuntimePackages(root: string): void {
  for (const pkg of GATEWAY_RUNTIME_PACKAGES) {
    const packageRoot = resolve(root, pkg.directory)
    const packageManifest = join(packageRoot, 'package.json')
    const packageEntry = join(packageRoot, pkg.entry)
    if (!existsSync(packageManifest) || !existsSync(packageEntry)) {
      throw new Error(`build-production: Gateway runtime package is incomplete: ${packageRoot}`)
    }
    const link = runtimeLink(root, packageRoot)
    mkdirSync(dirname(link), { recursive: true })
    const expected = realpathSync(packageRoot)
    const existing = lstatSync(link, { throwIfNoEntry: false })
    if (existing !== undefined) {
      const actual = realpathSync(link)
      if (actual !== expected) {
        throw new Error(`build-production: Gateway runtime package link points to ${actual}, expected ${expected}`)
      }
      continue
    }
    if (process.platform === 'win32') symlinkSync(expected, link, 'junction')
    else symlinkSync(relative(dirname(link), packageRoot), link, 'dir')
  }
}
/**
 * Verify release-local Gateway links and non-empty runtime entries without mutation.
 * @param root - absolute release root containing the Gateway and workspace packages.
 * @returns whether every required package link and built entry is complete.
 */
export function gatewayRuntimePackageLinksValid(root: string): boolean {
  return GATEWAY_RUNTIME_PACKAGES.every((pkg) => {
    const packageRoot = resolve(root, pkg.directory)
    try {
      const link = runtimeLink(root, packageRoot)
      const entry = statSync(join(packageRoot, pkg.entry))
      return entry.isFile() && entry.size > 0 && realpathSync(link) === realpathSync(packageRoot)
    } catch {
      return false
    }
  })
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, '..')
  ensureGatewayRuntimePackages(root)
  console.log(`gateway-runtime-packages: linked ${GATEWAY_RUNTIME_PACKAGES.length} runtime package(s) into gateway/node_modules.`)
}
