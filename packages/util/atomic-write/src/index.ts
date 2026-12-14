/**
 * Zero-dependency atomic file replacement and writer coordination.
 * `writeFileAtomic` writes a random-suffix sibling with exclusive create and
 * the caller's permission bits, then renames it over the target, so readers
 * observe either the old or the new complete content and a replaced file ends
 * up with exactly the stated mode. `withFileLock` serializes cross-process
 * writers of one file through a `wx`-created `<file>.lock` sibling, so a
 * read-modify-write cycle can never resurrect a state another writer just
 * replaced; readers stay lock-free because the rename commit is atomic. A lock
 * whose recorded holder process no longer exists is taken over.
 * @module @deepseek-ai/dsh-atomic-write
 */

import { createHash, randomBytes } from 'node:crypto'
import { rmSync } from 'node:fs'
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'

const WINDOWS_TRANSIENT_RENAME_ERRORS: ReadonlySet<string> = new Set(['EACCES', 'EBUSY', 'EPERM'])
const WINDOWS_RENAME_RETRY_INITIAL_MS = 20
const WINDOWS_RENAME_RETRY_MAX_MS = 200
const WINDOWS_RENAME_RETRY_LIMIT = 8

/** Whether Windows reported temporary interference with an atomic replacement. */
function isTransientWindowsRenameError(error: unknown): boolean {
  if (process.platform !== 'win32') return false
  return WINDOWS_TRANSIENT_RENAME_ERRORS.has((error as NodeJS.ErrnoException | null)?.code ?? '')
}

/** Replace the target after bounded retries for transient Windows interference. */
async function renameAtomicTemp(temp: string, filename: string, signal: AbortSignal | undefined): Promise<void> {
  let delay = WINDOWS_RENAME_RETRY_INITIAL_MS
  for (let retries = 0;; retries += 1) {
    signal?.throwIfAborted()
    try {
      await rename(temp, filename)
      return
    } catch (error) {
      if (!isTransientWindowsRenameError(error)) throw error
      if (retries >= WINDOWS_RENAME_RETRY_LIMIT) throw error
    }
    try {
      await pause(delay, undefined, signal === undefined ? {} : { signal })
    } catch (error) {
      signal?.throwIfAborted()
      throw error
    }
    delay = Math.min(delay * 2, WINDOWS_RENAME_RETRY_MAX_MS)
  }
}

/**
 * Filesystem options for {@link writeFileAtomic}; `mode` is required so the
 * permission decision stays visible at every call site.
 */
export interface WriteFileAtomicOptions {
  /** Cancellation checked before preparation and each publication attempt; an issued rename may already commit. */
  signal?: AbortSignal | undefined
  /** Explicit operating-system owner assigned to the replacement before publication. */
  owner?: FileOwner | undefined
  /**
   * Permission bits stamped on the fresh temp inode and carried through the
   * rename (subject to the process umask, like every fresh inode).
   */
  mode: number
  /**
   * Permission bits for parent directories this call creates (subject to the
   * umask; existing directories keep their mode). Omission uses the mkdir
   * default — pass `0o700` when the tree holds user-private data.
   */
  dirMode?: number
  /** False requires the parent directory to exist and never creates it. Omission preserves recursive parent creation. */
  createParent?: boolean
}

/** Operating-system account owning a newly created file. */
export interface FileOwner {
  /** Numeric account identifier. */
  readonly uid: number
  /** Numeric primary group identifier. */
  readonly gid: number
}

/** Exclusively create an inode and assign its owner; failures remove only the inode this call created. */
async function createOwnedFile(filename: string, content: string, mode: number, owner?: FileOwner): Promise<void> {
  const handle = await open(filename, 'wx', mode)
  const failures: unknown[] = []
  try {
    if (owner !== undefined) await handle.chown(owner.uid, owner.gid)
    await handle.writeFile(content)
  } catch (error) { failures.push(error) }
  try { await handle.close() } catch (error) { failures.push(error) }
  if (failures.length === 0) return
  try { await rm(filename, { force: true }) } catch (error) { failures.push(error) }
  if (failures.length === 1) throw failures[0]
  throw new AggregateError(failures, 'File creation and cleanup failed.')
}

/**
 * Replace `filename` with `content` in one atomic step, creating parent
 * directories unless `createParent` is false. The content is first written to a random-suffix sibling opened
 * with exclusive create (`wx`): the open refuses to follow a symlink planted
 * at the temp path, and the fresh inode carries `options.mode` through the
 * rename, so replacing a wider-permission file narrows it without a chmod
 * race. The rename also replaces a symlinked target itself instead of writing
 * through to its referent, and the same-directory sibling keeps the rename on
 * one filesystem. Windows replacement retries transient `EACCES`, `EBUSY`,
 * and `EPERM` failures for a bounded interval while the complete temp file
 * remains the rename source. A failed acquisition preserves the occupying
 * entry. Later failures remove the acquired temp file and retain independent
 * cleanup failures together. Crash durability (fsync) is out of scope.
 * @param filename - final path receiving the content.
 * @param content - complete next file content.
 * @param options - permission bits and optional operating-system owner for the replacement inode.
 */
export async function writeFileAtomic(filename: string, content: string, options: WriteFileAtomicOptions): Promise<void> {
  options.signal?.throwIfAborted()
  if (options.createParent !== false) await mkdir(dirname(filename), {
    recursive: true,
    ...options.dirMode === undefined ? {} : { mode: options.dirMode },
  })
  // TODO(settings-atomic-durability): Use a replacement that fsyncs the file
  // and parent directory and preserves owner-only permissions on Windows.
  const temp = `${filename}.${randomBytes(6).toString('hex')}.tmp`
  let created = false
  try {
    options.signal?.throwIfAborted()
    await createOwnedFile(temp, content, options.mode, options.owner)
    created = true
    await renameAtomicTemp(temp, filename, options.signal)
  } catch (error) {
    if (created) {
      try { await rm(temp, { force: true }) } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Atomic replacement and temporary-file cleanup failed.')
      }
    }
    throw error
  }
}

/** Whether an exclusive create found an existing lock. */
async function isLockContention(error: unknown, lockPath: string): Promise<boolean> {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'EEXIST') return true
  if (code !== 'EPERM') return false
  try {
    await lstat(lockPath)
    return true
  } catch {
    // Keep the original EPERM authoritative when lock existence is unproven.
    return false
  }
}

/** Whether the holder a `<pid>\n` record names is proven gone: a signal probe finds no such process. */
function holderExited(record: string): boolean {
  // Any other content is being written or was cut short, which proves nothing about its holder.
  if (!/^\d+\n$/.test(record)) return false
  const pid = Number(record.trim())
  // PID 0 addresses the caller's process group, and the probe accepts only positive int32 PIDs.
  if (pid === 0 || pid > 0x7fffffff) return false
  // This process is running; a runtime whose probe cannot see itself must not take over its own lock.
  if (pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    // EPERM means the process exists under another user.
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

/** The lock file's content, or undefined when it cannot be read. */
async function readLockRecord(lockPath: string): Promise<string | undefined> {
  try {
    return await readFile(lockPath, 'utf8')
  } catch (error) {
    // A lock that vanished, or that Windows is still deleting, proves nothing about a holder.
    void error
    return undefined
  }
}

/**
 * Remove the lock when its recorded holder exited. Contenders that read the
 * same record serialize on a claim file named after it. Under the claim, the
 * claimant re-reads the lock and probes its PID again, and removes it only
 * when it still holds that record and that PID is still gone: the record's
 * holder can no longer release it, and no other contender can remove it
 * without the claim, so a removal never deletes a lock another contender
 * acquired after the dead holder's, including one whose holder reused the PID.
 * A claim left by an exited claimant is recovered through the same protocol;
 * its record-specific claim serializes recovery before the original claim is
 * retried. Live or incomplete claims remain owned.
 * @returns Whether this call removed the dead holder's lock.
 */
async function takeOverExitedLock(lockPath: string, owner?: FileOwner): Promise<boolean> {
  const record = await readLockRecord(lockPath)
  if (record === undefined || !holderExited(record)) return false
  const claim = `${lockPath}.takeover-${createHash('sha256').update(record).digest('hex').slice(0, 16)}`
  for (;;) {
    try {
      await createOwnedFile(claim, `${process.pid}\n`, 0o600, owner)
      break
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST' && code !== 'EPERM') throw error
      if (!await takeOverExitedLock(claim, owner)) return false
    }
  }
  try {
    if (await readLockRecord(lockPath) !== record || !holderExited(record)) return false
    try {
      await rm(lockPath, { force: true })
    } catch (error) {
      // Windows can refuse the removal while other software briefly holds the file; the next attempt retries.
      void error
      return false
    }
    return true
  } finally {
    await rm(claim, { force: true }).catch((error: unknown) => {
      // A later contender recovers the claim after this process exits if its lock still remains.
      void error
    })
  }
}

/**
 * Retry cadence for a contended lock. These stay robustness invariants of the
 * cross-process write protocol rather than deployment tunables: they govern how
 * often a contender asks, which no caller has a reason to vary.
 */
const LOCK_RETRY_INITIAL_MS = 20
const LOCK_RETRY_MAX_MS = 200

/**
 * How long a contender waits when the caller states no limit — sized for the
 * render-and-rename cycle every call site had when this package was written.
 * Expiry fails the contender rather than guessing whether the existing lock
 * still has an owner. How long is *worth* waiting is a property of the
 * operation the lock holder runs, which is why {@link FileLockOptions.waitMs}
 * exists; the value here is the floor for an operation that does file work
 * alone.
 */
const DEFAULT_LOCK_WAIT_MS = 2_000

/** Options for one {@link withFileLock} acquisition. */
export interface FileLockOptions {
  /** Account owning the lock and any recovery claims, so another process of that account can recover them. */
  owner?: FileOwner | undefined
  /**
   * Maximum time to wait for the lock, in milliseconds. State one when the
   * holder's operation legitimately runs longer than file work — a credential
   * mutation that refreshes a token performs a network round trip while
   * holding the lock, and leaving the default in place would fail every other
   * writer of the same file for the duration. Waiting is productive: a
   * contender that acquires the lock afterwards re-reads the committed state.
   * A positive limit caps each delay and prevents another attempt at or after expiry.
   * Zero allows an immediate attempt and one retry after recovering an exited holder.
   */
  waitMs?: number
  /** Cancels lock acquisition without interrupting an operation that already holds it. */
  signal?: AbortSignal
}

/**
 * Hold the cross-process writer lock for `filename` around one operation. The
 * lock is a `wx`-created sibling (`<filename>.lock`); paired with the
 * rename-based commit of {@link writeFileAtomic}, readers stay lock-free and
 * only writers contend. `EEXIST` is contention directly; an `EPERM` is
 * contention only when a fresh `lstat` confirms the lock path exists, covering
 * Windows exclusive-create behavior. Windows retries one unconfirmed EPERM
 * because the holder can release before the probe; a repeated unconfirmed
 * permission error is rethrown. The lock records its holder's PID. A contender
 * removes the lock and retries at once when no process with that PID exists
 * (`ESRCH`); any other lock, including one whose holder exists under another
 * user (`EPERM`) or whose record is incomplete, is waited for. Contention backs
 * off exponentially and times out after the deadline. A holder whose PID a
 * live process reused keeps its lock until an operator removes it. Takeover
 * proves only that the recorded process exited: an operation that starts other
 * writers must stop them with it or leave its successor a way to find them.
 * PIDs are compared on the contender's host, so writers on other hosts or in
 * other PID namespaces sharing the file are unsupported and could both hold
 * the lock. The parent directory must exist.
 * @param filename - the file whose writers this lock serializes.
 * @param operation - the read-render-commit cycle to run while holding the lock.
 * @param options - acquisition options; omitted waits {@link DEFAULT_LOCK_WAIT_MS}.
 * @returns the operation's result; lock release is attempted on both outcomes.
 * @throws An AggregateError when both the operation and lock release fail.
 */
export async function withFileLock<T>(
  filename: string,
  operation: () => Promise<T>,
  options?: FileLockOptions,
): Promise<T> {
  const lockPath = `${filename}.lock`
  const waitMs = options?.waitMs ?? DEFAULT_LOCK_WAIT_MS
  const deadline = Date.now() + waitMs
  let immediateRecoveryRetry = waitMs === 0
  let delay = LOCK_RETRY_INITIAL_MS
  let retriedUnconfirmedPermissionError = false
  for (;;) {
    options?.signal?.throwIfAborted()
    let recovered = false
    try {
      await createOwnedFile(lockPath, `${process.pid}\n`, 0o600, options?.owner)
      break
    } catch (error) {
      if (!await isLockContention(error, lockPath)) {
        // Windows can release the competing lock between exclusive create and lstat.
        if (process.platform !== 'win32'
          || (error as NodeJS.ErrnoException | null)?.code !== 'EPERM'
          || retriedUnconfirmedPermissionError) throw error
        retriedUnconfirmedPermissionError = true
      } else {
        recovered = await takeOverExitedLock(lockPath, options?.owner)
      }
    }
    if (recovered && immediateRecoveryRetry) {
      immediateRecoveryRetry = false
      continue
    }
    const remaining = deadline - Date.now()
    if (!recovered && remaining > 0) {
      await pause(Math.min(delay, remaining), undefined, options?.signal === undefined ? {} : { signal: options.signal })
      delay = Math.min(delay * 2, LOCK_RETRY_MAX_MS)
    }
    if (Date.now() >= deadline) {
      throw new Error(`atomic-write: timed out waiting for the writer lock at ${lockPath}`)
    }
  }
  // `process.exit` abandons the `finally` release; the exit event still runs
  // synchronous listeners, so an owner leaving by an explicit exit does not
  // orphan its lock for the next contender to quarantine.
  const releaseOnExit = (): void => {
    try {
      rmSync(lockPath)
    } catch {
      // The lock is already gone, or the filesystem is unreachable at exit;
      // either way the holder can do nothing more.
    }
  }
  process.once('exit', releaseOnExit)
  let failure: { error: unknown } | undefined
  try {
    options?.signal?.throwIfAborted()
    return await operation()
  } catch (error) {
    failure = { error }
    throw error
  } finally {
    process.removeListener('exit', releaseOnExit)
    try {
      await rm(lockPath, { force: true })
    } catch (error) {
      if (failure !== undefined) {
        throw new AggregateError([failure.error, error], 'Writer operation and lock release failed.')
      }
      throw error
    }
  }
}
