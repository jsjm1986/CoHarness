/** Shared production-deploy preparation for the SDK and SSH executable carriers. */
import { constants, existsSync } from 'node:fs'
import { copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { dump, load } from 'js-yaml'
import { verifyInstalledRuntimeClosure } from './verify-runtime-closure.ts'
import { deduplicateStagedWorkspacePackages, materializeStagedLinks } from './build-exe-for-python-sdk-staging.ts'

/**
 * Package a frozen deployment beyond the reach of the checkout's development dependencies.
 * @param staging - Materialized, symlink-free production deployment.
 * @param temporary - Temporary directory whose ancestors contain no installed packages.
 * @param pack - Dependency walker and executable builder for the isolated copy.
 */
export async function withIsolatedPkgInput(
  staging: string, temporary: string, pack: (input: string) => Promise<void>,
): Promise<void> {
  const parent = await realpath(temporary)
  for (let directory = parent; ; directory = dirname(directory)) {
    const modules = join(directory, 'node_modules')
    if (existsSync(modules)) throw new Error(`pkg input would inherit ${modules}. Choose a temporary directory outside installed packages.`)
    if (dirname(directory) === directory) break
  }
  const scratch = await mkdtemp(join(parent, 'dsh-pkg-'))
  try {
    const input = join(scratch, 'node')
    await cp(staging, input, { recursive: true, mode: constants.COPYFILE_FICLONE })
    await pack(input)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

/**
 * Resolve pnpm without invoking a command shell, including Windows shims.
 * @param args - pnpm arguments.
 * @returns the executable and its argument vector.
 */
export function pnpmInvocation(args: string[]): [command: string, args: string[]] {
  const entrypoint = process.env.npm_execpath?.trim()
  if (entrypoint !== undefined && entrypoint !== '') {
    const extension = extname(entrypoint).toLowerCase()
    if (extension === '.js' || extension === '.cjs' || extension === '.mjs') {
      return [process.execPath, [entrypoint, ...args]]
    }
    if (extension !== '.cmd') return [entrypoint, args]
  }
  const home = process.env.PNPM_HOME?.trim()
  if (home !== undefined && home !== '') {
    const packageBin = resolve(home, '..', 'pnpm', 'bin')
    for (const filename of ['pnpm.mjs', 'pnpm.cjs']) {
      const candidate = resolve(packageBin, filename)
      if (existsSync(candidate)) return [process.execPath, [candidate, ...args]]
    }
  }
  if (process.platform === 'win32') {
    throw new Error('executable-packaging: pnpm must expose a JavaScript entrypoint through npm_execpath or PNPM_HOME on Windows.')
  }
  return ['pnpm', args]
}

interface Deployment {
  root: string
  project: string
  staging: string
  dryRun?: boolean
  run: (args: string[]) => Promise<void>
}

/**
 * pnpm projects workspace dependencies as canonical file URLs. Carry forward
 * the same local package's build decision without approving a registry version.
 */
async function projectBuildDecisions(root: string, target: string): Promise<void> {
  const file = join(target, 'pnpm-workspace.yaml')
  const settings = load(await readFile(file, 'utf8')) as { allowBuilds?: Record<string, boolean> }
  const decisions = settings.allowBuilds ?? {}
  for (const [selector, allowed] of Object.entries(decisions)) {
    const separator = selector.indexOf('@file:')
    if (separator < 1) continue
    const path = selector.slice(separator + '@file:'.length)
    if (isAbsolute(path)) continue
    const directory = await realpath(resolve(root, path))
    const local = relative(root, directory)
    if (isAbsolute(local) || local === '..' || local.startsWith(`..${sep}`)) continue
    const projected = `${selector.slice(0, separator)}@${pathToFileURL(directory).href}`
    decisions[projected] = allowed && decisions[projected] !== false
  }
  await writeFile(file, dump(settings))
}

/**
 * Build one hoisted production installation from the repository lock. Only
 * the private destination receives install metadata or native lifecycle hooks.
 * @param deployment - workspace, carrier directory, destination, and pnpm command runner.
 */
export async function deployLockedPackage(deployment: Deployment): Promise<void> {
  const { project, staging, run, dryRun } = deployment
  const root = await realpath(deployment.root)
  if (!existsSync(join(root, 'pnpm-lock.yaml'))) {
    throw new Error('executable-packaging: the workspace pnpm-lock.yaml is required for deployment.')
  }
  const manifestPath = join(project, 'package.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { name: string }
  if (!dryRun) await mkdir(dirname(staging), { recursive: true })
  // pnpm resolves projected patch paths from the installation's physical directory.
  const target = dryRun ? staging : join(await realpath(dirname(staging)), basename(staging))
  await run([
    '--filter', manifest.name, 'deploy', '--prod', '--lockfile-only', '--frozen-lockfile',
    '--config.shared-workspace-lockfile=true', '--config.force-legacy-deploy=false',
    '--config.node-linker=hoisted', target,
  ])
  if (!dryRun) {
    if (!existsSync(join(target, 'pnpm-lock.yaml'))) {
      throw new Error('executable-packaging: pnpm did not produce a deployment lockfile.')
    }
    await projectBuildDecisions(root, target)
  }
  await run(['--dir', target, 'install', '--prod', '--frozen-lockfile', '--config.node-linker=hoisted'])
  if (dryRun) return
  const modules = join(target, 'node_modules')
  await materializeStagedLinks(target)
  await deduplicateStagedWorkspacePackages(target, target)
  await copyFile(manifestPath, join(target, 'package.json'))
  await verifyInstalledRuntimeClosure(target)
  await Promise.all([
    rm(join(target, 'pnpm-lock.yaml')), rm(join(target, 'pnpm-workspace.yaml')),
    rm(join(modules, '.modules.yaml')), rm(join(modules, '.pnpm-workspace-state-v1.json'), { force: true }),
    rm(join(modules, '.pnpm', 'lock.yaml'), { force: true }),
  ])
}
