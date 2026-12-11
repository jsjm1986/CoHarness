/** Filesystem preflight and exclusive service-file publication for independent rescue deployments. */
import { access, lstat, mkdir, opendir, realpath, stat, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { privateDirectoryState, privateFileState } from './node-private-file.ts'
import { renderStewardRescueDeployment, type StewardRescueDeployment } from './steward-rescue-deployment.ts'

async function canonical(value: string): Promise<string> {
  try { return await realpath(value) } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
    const parent = dirname(value)
    if (parent === value) throw error
    return join(await canonical(parent), basename(value))
  }
}

async function assertClosedInstallation(root: string): Promise<void> {
  const pending = [root]
  while (pending.length > 0) {
    const directory = await opendir(pending.pop()!)
    for await (const entry of directory) {
      const path = join(directory.path, entry.name)
      if (entry.isSymbolicLink()) {
        const target = await realpath(path), child = relative(root, target)
        if (isAbsolute(child) || child === '..' || child.startsWith(`..${sep}`)) throw new Error(`Rescue installation contains an external symlink: ${path}`)
      } else if (entry.isDirectory()) pending.push(path)
    }
  }
}

/**
 * Resolve target-node filesystem identities and reject code links back into ordinary installations.
 * @param input - operator deployment document, checked against this host rather than another platform.
 * @returns canonical launch and service files after all required Web artifacts are readable.
 * @throws before writing or starting anything when independence or artifact checks fail.
 */
export async function validateStewardRescueDeployment(input: unknown): Promise<StewardRescueDeployment> {
  const { config } = renderStewardRescueDeployment(input)
  if (config.platform !== process.platform) throw new Error('Rescue filesystem validation must run on the target platform')
  for (const key of ['installationRoot', 'stateRoot', 'nodeBinary', 'operatorHome'] as const) config[key] = await canonical(config[key])
  config.managedRoots = await Promise.all(config.managedRoots.map(canonical))
  if (config.tls !== undefined) {
    config.tls.certFile = await canonical(config.tls.certFile)
    config.tls.keyFile = await canonical(config.tls.keyFile)
  }
  const plan = renderStewardRescueDeployment(config)
  if (!(await stat(config.installationRoot)).isDirectory() || !(await stat(config.nodeBinary)).isFile()) throw new Error('Rescue installation must be a directory and Node must be a file')
  await access(config.nodeBinary, process.platform === 'win32' ? constants.R_OK : constants.X_OK)
  for (const file of [plan.command.args[0]!, plan.command.args[4]!, join(config.installationRoot, 'apps', 'web', 'dist', 'index.html')]) {
    if (!(await stat(file)).isFile()) throw new Error(`Required rescue Web artifact is not a file: ${file}`)
    await access(file, constants.R_OK)
  }
  if (config.tls !== undefined) {
    for (const file of [config.tls.certFile, config.tls.keyFile]) {
      if (!(await stat(file)).isFile()) throw new Error('Rescue TLS paths must be readable files')
      await access(file, constants.R_OK)
    }
    if (await privateFileState(config.tls.keyFile, await lstat(config.tls.keyFile), 64 * 1024) !== 'private') throw new Error('Rescue TLS key must be owner-private and at most 64 KiB')
  }
  await assertClosedInstallation(config.installationRoot)
  return plan
}

/**
 * Publish fresh private service files without installing services or touching an existing deployment.
 * @param input - explicit operator document for this node.
 * @returns the validated deployment after exclusive service-directory and file creation.
 * @throws on public state permissions, existing service files or partial publication; existing files remain untouched.
 */
export async function writeStewardRescueDeployment(input: unknown): Promise<StewardRescueDeployment> {
  const plan = await validateStewardRescueDeployment(input)
  const { stateRoot } = plan.config
  const operator = userInfo().username
  if (process.platform === 'win32' ? plan.config.serviceUser.toLowerCase() !== operator.toLowerCase() : plan.config.serviceUser !== operator) throw new Error('Write rescue files as the selected maintenance service account')
  await mkdir(stateRoot, { recursive: true, mode: 0o700 })
  if (await privateDirectoryState(stateRoot, await lstat(stateRoot)) !== 'private') throw new Error('Rescue stateRoot must be private to the maintenance service account; configure its permissions before writing service files')
  const service = join(stateRoot, 'service')
  await mkdir(service, { mode: 0o700 })
  for (const directory of plan.directories) {
    if (resolve(directory) === service) continue
    await mkdir(directory, { recursive: true, mode: 0o700 })
    if (await privateDirectoryState(directory, await lstat(directory)) !== 'private') throw new Error(`Rescue directory is not private: ${directory}`)
  }
  for (const file of plan.files) await writeFile(join(service, file.name), file.content, { flag: 'wx', mode: 0o600 })
  return plan
}
