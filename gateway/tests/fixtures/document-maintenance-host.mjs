/** Host setup for standalone document maintenance replays. */
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Prepare owner-private roots for the same-account Gateway fixture. A Linux
 * root invocation drops privileges in this standalone process before opening
 * the fixture's synthetic personal scopes.
 * @param prefix - temporary directory name prefix.
 * @param tightenPrivateFileAcl - Gateway ACL helper from the selected source or build.
 * @returns the temporary root owned by the caller and its private state directory.
 */
export async function prepareDocumentMaintenanceHost(prefix, tightenPrivateFileAcl) {
  const temporary = await realpath(tmpdir())
  if (process.platform === 'linux' && process.getuid() === 0) {
    const user = 'nobody'
    const gid = Number(execFileSync('id', ['-g', '--', user], { encoding: 'utf8', timeout: 5_000 }).trim())
    if (!Number.isSafeInteger(gid) || gid <= 0) throw new Error('The document maintenance fixture requires an unprivileged Linux group.')
    process.setgroups([])
    process.setgid(gid)
    process.setuid(user)
    if (process.getuid() === 0) throw new Error('The document maintenance fixture requires an unprivileged Linux user.')
  }
  const root = await mkdtemp(join(temporary, prefix))
  try {
    const stateRoot = join(root, 'state')
    await tightenPrivateFileAcl(root)
    await mkdir(stateRoot, { mode: 0o700 })
    await tightenPrivateFileAcl(stateRoot)
    return { root, stateRoot }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}
