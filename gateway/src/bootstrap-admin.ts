import { randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { link, lstat, mkdir, open, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { privateFileState, tightenPrivateFileAcl } from './node-private-file.ts'
import { MAX_PASSWORD_LENGTH, verifyPassword } from './password.ts'

/** Login name used only when the Gateway initializes an empty account store. */
export const BOOTSTRAP_ADMIN_USERNAME = 'admin'

/**
 * Publish the owner-only delivery file with an exclusive hard link after
 * the staged password has been flushed. A failed write leaves the delivery
 * path available for another attempt. Existing files require operator review.
 *
 * @param path - absolute owner-private destination path.
 * @param password - freshly generated password to write once.
 * @returns after the file has been written with the requested mode.
 */
export async function writeBootstrapAdminPassword(path: string, password: string): Promise<void> {
  if (!isAbsolute(path) || path === '/' || password === '') {
    throw new Error('bootstrap administrator password path and value are invalid')
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const parent = await lstat(dirname(path))
  const uid = process.getuid?.()
  if (parent.isSymbolicLink() || !parent.isDirectory()
    || (uid !== undefined && (parent.uid !== uid || (parent.mode & 0o022) !== 0))) {
    throw new Error(`bootstrap administrator password directory is not owner-private: ${dirname(path)}`)
  }
  const staged = join(dirname(path), `.bootstrap-admin-${randomUUID()}.tmp`)
  let phase: 'open' | 'protect' | 'write' | 'publish' = 'open'
  try {
    {
      await using file = await open(staged, 'wx', 0o600)
      phase = 'protect'
      await tightenPrivateFileAcl(staged)
      phase = 'write'
      await writeFile(file, `${password}\n`, 'utf8')
      await file.sync()
    }
    phase = 'publish'
    await link(staged, path)
  } catch (error: unknown) {
    if (phase === 'publish' && (error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(
        `bootstrap administrator password file already exists: ${path}; inspect and remove it before retrying`,
        { cause: error },
      )
    }
    const operation = phase === 'protect' ? 'protect' : 'write'
    throw new Error(`failed to ${operation} bootstrap administrator password file: ${path}`, { cause: error })
  } finally {
    if (phase !== 'open') await removeBootstrapAdminPassword(staged)
  }
}

/**
 * Remove the one-time bootstrap secret after an administrator changes it.
 * @param path - owner-only bootstrap password file.
 * @returns after removal, or when the file was already absent.
 */
export async function removeBootstrapAdminPassword(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (error: unknown) {
    const code = error instanceof Error && 'code' in error
      ? (error as NodeJS.ErrnoException).code
      : undefined
    if (code === 'ENOENT') return
    throw new Error(`failed to remove bootstrap administrator password file: ${path}`, { cause: error })
  }
}

function sameVersion(left: Stats, right: Stats): boolean {
  return left.isFile() && right.isFile() && left.ino !== 0 && left.dev === right.dev && left.ino === right.ino
    && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs
}

/** Remove the bootstrap file only when it delivered the replaced password.
 * @param path - Gateway-owned password delivery file.
 * @param retiredHash - credential of the initial administrator replaced by a committed forced change.
 * @returns after any matching file has been removed or its cleanup failure has been logged.
 */
export async function retireBootstrapAdminPassword(path: string, retiredHash: string): Promise<void> {
  try {
    const entry = await lstat(path)
    if (!entry.isFile()) return
    const file = await open(path, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK))
    try {
      const info = await file.stat()
      const maxBytes = MAX_PASSWORD_LENGTH * 4 + 1
      if (!sameVersion(entry, info) || await privateFileState(path, info, maxBytes) !== 'private') return
      const buffer = Buffer.alloc(maxBytes + 1)
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
      if (bytesRead !== info.size || bytesRead === 0 || buffer[bytesRead - 1] !== 10) return
      if (!await verifyPassword(retiredHash, buffer.toString('utf8', 0, bytesRead - 1))) return
      if (sameVersion(info, await lstat(path))) await removeBootstrapAdminPassword(path)
    } finally {
      await file.close()
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    console.error('[gateway] bootstrap password file cleanup failed:', error)
  }
}
