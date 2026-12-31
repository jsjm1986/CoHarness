/** Process-local Gateway ownership backed by the host kernel. */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'

/** Kernel-held exclusion over a Gateway resource lock: POSIX flock on the descriptor, Windows a machine-unique pipe name derived from the lock path (process death releases either). */
export interface KernelLease { readonly release: () => Promise<void> }

/** Pipe names must be unique per lock path without leaking host layout into the shared namespace. */
function kernelPipeName(lockPath: string): string {
  return `\\\\.\\pipe\\dsh-gw-owner-${createHash('sha256').update(lockPath).digest('hex')}`
}

/**
 * Acquire kernel exclusion over the lock file or throw on contention (EAGAIN/EWOULDBLOCK on POSIX, EADDRINUSE on win32).
 * @param fd - descriptor whose flock carries the lease on POSIX; unused on win32.
 * @param lockPath - durable lock path hashed into the win32 pipe name.
 * @returns a release for the win32 pipe server; the POSIX release is descriptor-close owned by the caller.
 */
export async function kernelLease(fd: number, lockPath: string): Promise<KernelLease> {
  if (process.platform !== 'win32') { await tryLockExclusive(fd); return { release: () => Promise.resolve() } }
  const server = createServer()
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(kernelPipeName(lockPath), resolve) })
  } catch (error) {
    await new Promise(resolve => server.close(resolve))
    throw error
  }
  return { release: () => new Promise(resolve => server.close(() => resolve())) }
}

/**
 * Keep a single control reporter for a node sharing this private state directory.
 * The persistent file stays in place across owners. Operators must exclude writers using other directories or older releases.
 * @param directory - stable node-specific directory outside deployment data snapshots.
 * @returns The lease to retain through writer drain and heartbeat shutdown.
 */
export async function acquireGatewayControl(directory: string): Promise<KernelLease> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const lockPath = join(await realpath(directory), 'control.lock')
  const handle = await open(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
  let lease: KernelLease | undefined
  let closing: Promise<void> | undefined
  const close = async (): Promise<void> => {
    try { await lease?.release() }
    finally { await handle.close() }
  }
  try {
    lease = await kernelLease(handle.fd, lockPath)
    const held = await handle.stat({ bigint: true })
    const named = await lstat(lockPath, { bigint: true })
    if (!named.isFile() || held.dev !== named.dev || held.ino !== named.ino) {
      throw new Error('Gateway control lock was replaced')
    }
    return { release: () => closing ??= close() }
  } catch (error) {
    await close()
    throw error
  }
}
