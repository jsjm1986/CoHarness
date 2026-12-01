/** Descriptor-relative filesystem operations for privileged Linux Runtime preparation. */
import {
  closeSync, constants, fchownSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'

const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code
}

/** A directory held open while Gateway acts inside a Runtime-owned filesystem tree. */
export class LinuxRuntimeDirectory {
  /** Linux procfs reference to the retained directory, including its trailing slash. */
  readonly path: string

  private constructor(private readonly fd: number) {
    this.path = `/proc/self/fd/${String(fd)}/`
  }

  /** Open each component without following aliases.
   * @param path - canonical absolute path from the Runtime's storage layout.
   * @param create - allow creation of missing components in that layout.
   * @returns the open directory, which the caller must close after its work settles.
   */
  static open(path: string, create = false): LinuxRuntimeDirectory {
    if (!isAbsolute(path) || resolve(path) !== path) throw new Error('Linux Runtime directory must be a canonical absolute path')
    let current = new LinuxRuntimeDirectory(openSync('/', DIRECTORY_FLAGS))
    try {
      for (const part of path.split('/').filter(Boolean)) {
        const parent = current
        current = parent.child(part, create)
        parent.close()
      }
      current.assertCurrent(path)
      return current
    } catch (error) {
      current.close()
      throw error
    }
  }

  /** Open one child of this directory without following a symlink.
   * @param name - a single directory entry name.
   * @param create - create an absent child before opening it.
   * @param owner - owner and group for a newly created child, if applicable.
   * @returns the open child directory.
   */
  child(name: string, create = false, owner?: { uid: number; gid: number }): LinuxRuntimeDirectory {
    const path = this.entry(name)
    let created = false
    if (create) {
      try {
        mkdirSync(path, { mode: 0o700 })
        created = true
      } catch (error) {
        if (!hasCode(error, 'EEXIST')) throw error
      }
    }
    const child = new LinuxRuntimeDirectory(openSync(path, DIRECTORY_FLAGS))
    try {
      if (created && owner !== undefined) {
        const entry = child.stat()
        if (entry.uid !== process.getuid!() && entry.uid !== owner.uid) throw new Error('Runtime directory belongs to another account')
        if (entry.uid !== owner.uid || entry.gid !== owner.gid) fchownSync(child.fd, owner.uid, owner.gid)
      }
      return child
    } catch (error) {
      child.close()
      throw error
    }
  }

  /** Open a nested directory below this retained one.
   * @param parts - single-component directory names.
   * @param owner - create absent directories for this owner when provided.
   * @returns the open descendant, independent of this descriptor.
   */
  descendant(parts: readonly [string, ...string[]], owner?: { uid: number; gid: number }): LinuxRuntimeDirectory {
    const [name, ...rest] = parts
    let current = this.child(name, owner !== undefined, owner)
    try {
      for (const part of rest) {
        const parent = current
        current = parent.child(part, owner !== undefined, owner)
        parent.close()
      }
      return current
    } catch (error) {
      current.close()
      throw error
    }
  }

  /** Return the anchored path of one child.
   * @param name - a single directory entry name.
   * @returns a path whose parent remains this directory even after a rename.
   */
  entry(name: string): string {
    if (name === '' || name === '.' || name === '..' || name.includes('/')) throw new Error('Expected one Runtime directory entry')
    return join(this.path, name)
  }

  /** Return the held directory's metadata. @returns metadata of this directory. */
  stat() {
    return fstatSync(this.fd)
  }

  /** Check that a published path still names the held directory.
   * @param path - original directory name in the Runtime layout.
   */
  assertCurrent(path: string): void {
    const held = fstatSync(this.fd, { bigint: true })
    const named = lstatSync(path, { bigint: true })
    if (!named.isDirectory() || named.dev !== held.dev || named.ino !== held.ino) throw new Error('Linux Runtime directory changed during preparation')
  }

  /** Close the retained directory descriptor. */
  close(): void {
    closeSync(this.fd)
  }
}

/** Remove one directory entry, traversing existing subdirectories through retained descriptors.
 * @param parent - held directory containing the entry.
 * @param name - entry owned by the caller's managed operation.
 */
export function removeLinuxRuntimeEntry(parent: LinuxRuntimeDirectory, name: string): void {
  const path = parent.entry(name)
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (entry === undefined) return
  if (!entry.isDirectory()) {
    unlinkSync(path)
    return
  }
  const child = parent.child(name)
  try {
    child.assertCurrent(path)
    for (const nested of readdirSync(child.path)) removeLinuxRuntimeEntry(child, nested)
    child.assertCurrent(path)
    rmdirSync(path)
  } finally {
    child.close()
  }
}

/** Publish a new managed file without opening or changing the existing target inode.
 * @param directory - directory held for the entire replacement.
 * @param name - managed filename.
 * @param content - replacement bytes.
 * @param mode - the new inode's access permissions.
 * @param owner - optional owner and group for the new inode.
 */
export function replaceLinuxRuntimeFile(
  directory: LinuxRuntimeDirectory,
  name: string,
  content: string | Buffer,
  mode: number,
  owner?: { uid: number; gid: number },
): void {
  const path = directory.entry(name)
  const temp = directory.entry(`.${name}-${randomBytes(12).toString('hex')}.tmp`)
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode)
  let published = false
  try {
    writeFileSync(fd, content)
    if (owner !== undefined) fchownSync(fd, owner.uid, owner.gid)
    fchmodSync(fd, mode)
    renameSync(temp, path)
    published = true
  } finally {
    try { closeSync(fd) } finally {
      if (!published) {
        try { unlinkSync(temp) } catch (error) {
          if (!hasCode(error, 'ENOENT')) throw error
        }
      }
    }
  }
}

/** Read a regular projection file with one filesystem link from a retained directory.
 * @param directory - directory held for the entire read.
 * @param name - managed filename.
 * @returns UTF-8 contents, or undefined when the file is absent.
 */
export function readLinuxRuntimeFile(directory: LinuxRuntimeDirectory, name: string): string | undefined {
  let fd: number
  try {
    fd = openSync(directory.entry(name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined
    throw error
  }
  try {
    const entry = fstatSync(fd)
    if (!entry.isFile() || entry.nlink !== 1) throw new Error('Linux Runtime projection must be a regular file with one link')
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}
