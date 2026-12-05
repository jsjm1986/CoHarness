/** Check the executable that receives namespace capabilities before it starts a project Runtime. */
import { lstatSync, readFileSync } from 'node:fs'
import { posix } from 'node:path'

/** Stable installation path, visible outside the Gateway's masked release directory. */
export const DEFAULT_SYSTEMD_PROJECT_SUPERVISOR = '/usr/local/libexec/hgw-runtime-supervisor'

/**
 * Read the installed supervisor from a path only the host operator can change.
 * @param path - absolute canonical path to the installed Linux executable.
 * @returns executable bytes for the Runtime generation's launch stamp.
 * @throws if the executable is missing, linked, or writable by a non-root account.
 */
export function readSystemdProjectSupervisor(path: string): Buffer {
  if (path === '/' || !posix.isAbsolute(path) || posix.normalize(path) !== path || path.endsWith('/')) {
    throw new Error('The systemd project supervisor requires a canonical absolute executable path')
  }
  const parts = path.slice(1).split('/')
  let current = ''
  for (const part of parts) {
    current += `/${part}`
    const info = lstatSync(current)
    const executable = current === path
    if (info.uid !== 0 || (info.mode & 0o022) !== 0 || (executable
      ? !info.isFile() || (info.mode & 0o011) !== 0o011 || (info.mode & 0o6000) !== 0
      : !info.isDirectory())) {
      throw new Error(`Untrusted systemd project supervisor path component: ${current}`)
    }
  }
  return readFileSync(path)
}
