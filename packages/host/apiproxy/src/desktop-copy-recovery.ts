/** Receipts for desktop copies left by an earlier Host in the same local profile. */
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, open, readFile, readdir, realpath, rm, rmdir, unlink } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { z } from 'zod'

const receipt = z.strictObject({
  version: z.literal(1),
  pid: z.number().int().positive(),
  directory: z.string(),
  revision: z.string(),
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
  protectedUntil: z.number().int().nonnegative(),
})

function identity(stat: BigIntStats): string {
  return [stat.dev, stat.ino].join(':')
}

function revision(stat: BigIntStats): string {
  return [identity(stat), stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

function exited(pid: number): boolean {
  if (pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

/**
 * Check the handoff root and each recovered copy directory before access.
 * @param stat - directory entry from lstat without following links.
 * @param host - operating system and local user identity.
 * @returns whether a direct directory passes the host's handoff checks. POSIX also requires owner-only access.
 */
export function privateDesktopDirectory(
  stat: Pick<BigIntStats, 'isDirectory' | 'uid' | 'mode'>,
  host: Pick<NodeJS.Process, 'platform' | 'getuid'>,
): boolean {
  return stat.isDirectory() && (host.platform === 'win32' ||
    (host.getuid !== undefined && stat.uid === BigInt(host.getuid()) && (stat.mode & 0o077n) === 0n))
}

/**
 * Create or verify the directory shared by desktop launches under one local profile.
 * @returns the current local profile's private handoff directory within the OS temporary directory.
 */
export async function desktopCopyRoot(): Promise<string> {
  const profile = createHash('sha256').update(JSON.stringify([hostname(), process.getuid?.(), resolveDshHome()])).digest('hex')
  const root = join(await realpath(tmpdir()), 'coharness-handoffs-' + profile)
  await mkdir(root, { recursive: true, mode: 0o700 })
  if (!privateDesktopDirectory(await lstat(root, { bigint: true }), process)) throw new Error('Desktop copy storage is not private')
  return root
}

/**
 * Publish the identity and protection period without storing the original document path.
 * @param directory - new private handoff directory.
 * @param file - file metadata before the desktop launch.
 * @param digest - SHA-256 of the bytes supplied to the desktop.
 * @param retentionMs - minimum time before an exited Host's copy may be retired.
 * @returns after the receipt has been published beside the directory.
 */
export async function recordDesktopCopy(directory: string, file: BigIntStats, digest: string, retentionMs: number): Promise<void> {
  const record: z.infer<typeof receipt> = {
    version: 1, pid: process.pid, directory: identity(await lstat(directory, { bigint: true })),
    revision: revision(file), digest, protectedUntil: Math.min(Number.MAX_SAFE_INTEGER, Date.now() + retentionMs),
  }
  await writeFileAtomic(directory + '.json', JSON.stringify(record), { mode: 0o600, createParent: false })
}

async function unchanged(path: string, record: z.infer<typeof receipt>, signal: AbortSignal): Promise<boolean> {
  await using file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  const metadata = await file.stat({ bigint: true })
  if (!metadata.isFile() || metadata.nlink !== 1n || revision(metadata) !== record.revision) return false
  const digest = createHash('sha256')
  for await (const chunk of file.createReadStream({ autoClose: false, signal })) digest.update(chunk as Buffer)
  const current = await lstat(path, { bigint: true })
  return digest.digest('hex') === record.digest && current.nlink === 1n && revision(current) === record.revision
}

/**
 * Retire only unmodified single-file handoffs whose process has exited and protection has elapsed.
 * @param root - verified local profile directory.
 * @param signal - current handoff cancellation.
 * @returns quota still occupied by recent or changed handoffs from exited owners.
 */
export async function recoverDesktopCopies(root: string, signal: AbortSignal): Promise<{ files: number; bytes: bigint }> {
  return withFileLock(join(root, 'recovery'), async () => {
    let files = 0, bytes = 0n
    for (const name of await readdir(root)) {
      signal.throwIfAborted()
      if (!/^coharness-document-[a-zA-Z0-9]{6}\.json$/u.test(name)) continue
      const marker = join(root, name)
      const directory = marker.slice(0, -5)
      try {
        const info = await lstat(marker, { bigint: true })
        if (!info.isFile() || info.nlink !== 1n || info.size > 4096n) continue
        const record = receipt.parse(JSON.parse(await readFile(marker, 'utf8')))
        if (!exited(record.pid)) continue
        const owner = await lstat(directory, { bigint: true })
        if (!privateDesktopDirectory(owner, process) || identity(owner) !== record.directory) continue
        const entries = await readdir(directory)
        if (entries.length === 1 && entries[0] !== undefined) {
          const path = join(directory, entries[0])
          const file = await lstat(path, { bigint: true })
          if (Date.now() >= record.protectedUntil && file.isFile() && revision(file) === record.revision &&
            await unchanged(path, record, signal)) {
            signal.throwIfAborted()
            await unlink(path)
          } else {
            files++
            bytes += file.size
            continue
          }
        } else if (entries.length) {
          for (const leaf of entries) bytes += (await lstat(join(directory, leaf), { bigint: true })).size
          files += entries.length
          continue
        }
        await rmdir(directory)
        await rm(marker, { force: true })
      } catch (error) {
        // A live owner can retire the handoff while the index is being read.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    return { files, bytes }
  }, { signal })
}
