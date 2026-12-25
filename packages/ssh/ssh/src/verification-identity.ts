/** Distinguish a dedicated machine even when the SSH endpoint has several aliases. */
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

/**
 * Read the administrator marker without following symlinks or trusting a writable directory.
 * @param directory - trusted system configuration directory.
 * @param owner - account permitted to provision the marker.
 * @returns Lowercase registered UUID, or undefined on an ordinary host.
 * @throws When a present marker cannot be authenticated.
 */
export async function readVerificationIdentity(directory = '/etc/coharness', owner = 0): Promise<string | undefined> {
  const path = join(directory, 'verification-id')
  const marker = await lstat(path).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  })
  if (marker === undefined) return undefined
  const parent = await lstat(directory)
  if (!parent.isDirectory() || !marker.isFile() || parent.uid !== owner || (parent.mode & 0o022) !== 0
    || marker.uid !== owner || marker.nlink !== 1 || (marker.mode & 0o022) !== 0 || ![36, 37].includes(marker.size)) {
    throw new Error('Untrusted SSH verification marker')
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (stat.ino !== marker.ino || stat.dev !== marker.dev || stat.ctimeMs !== marker.ctimeMs) {
      throw new Error('SSH verification marker changed')
    }
    const id = (await file.readFile('utf8')).replace(/\n$/u, '')
    return z.uuid().parse(id).toLowerCase()
  } finally { await file.close() }
}
