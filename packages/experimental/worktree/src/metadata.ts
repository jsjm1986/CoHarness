/** Git checkout identity in the execution filesystem. Metadata never grants a writable directory. */

import type { FileSystem, FsTarget } from '@deepseek-ai/dsh-fs'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'

/** One Git path line, allowing a full execution-world path and Git's prefix. */
const POINTER_BYTES = 8192

async function pointer(fs: FileSystem, cwd: string, name: string, signal: AbortSignal): Promise<string | undefined> {
  if ((await fs.lstat(name, { cwd }, signal))?.type !== 'file') return undefined
  const bytes = await fs.readBytes(await fs.resolve(name, { cwd, signal }), signal, POINTER_BYTES)
  const value = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r?\n$/, '')
  return value.length === 0 || /[\0\r\n]/.test(value) ? undefined : value
}

/**
 * Resolve Git's shared directory from a main, separate, or linked checkout.
 * Linked checkouts require reciprocal files at <common>/worktrees/<name>.
 * @param fs - execution-world filesystem.
 * @param root - canonical checkout directory.
 * @param signal - cancellation of the filesystem reads.
 * @param expected - require a linked child of this exact Git directory when supplied.
 * @returns the shared directory, or undefined for a missing or inconsistent registration.
 */
export async function checkoutRepository(
  fs: FileSystem, root: FsTarget, signal: AbortSignal, expected?: FsTarget,
): Promise<FsTarget | undefined> {
  const checkout = fs.processPath(root)
  const kind = (await fs.lstat('.git', { cwd: checkout }, signal))?.type
  const dotGit = await fs.resolve('.git', { cwd: checkout, signal })
  if (kind === 'directory' && expected === undefined) return dotGit
  if (kind !== 'file') return undefined
  const path = /^gitdir:[ \t]+(.+)$/.exec(await pointer(fs, checkout, '.git', signal) ?? '')?.[1]
  if (path === undefined) return undefined
  const admin = fs.processPath(await fs.resolve(path, { cwd: checkout, signal }))
  const relative = await pointer(fs, admin, 'commondir', signal)
  const back = await pointer(fs, admin, 'gitdir', signal)
  const common = await fs.resolve(relative ?? '.', { cwd: admin, signal })
  const cwd = fs.processPath(common)
  if (relative === undefined && back === undefined && expected === undefined) {
    // A submodule or separate Git directory owns the repository directly.
    if (await fs.lstat('commondir', { cwd }, signal) !== undefined || await fs.lstat('gitdir', { cwd }, signal) !== undefined) return undefined
  } else {
    if (relative === undefined || back === undefined) return undefined
    if (expected !== undefined && common.targetKey !== expected.targetKey) return undefined
    if (fs.contains(common, root) || fs.contains(root, common)) return undefined
    if ((await fs.resolve(back, { cwd: admin, signal })).targetKey !== dotGit.targetKey) return undefined
    if ((await fs.lstat('worktrees', { cwd }, signal))?.type !== 'directory') return undefined
    const parent = await fs.resolve('..', { cwd: admin, signal })
    if (parent.targetKey !== (await fs.resolve('worktrees', { cwd, signal })).targetKey) return undefined
  }
  if ((await fs.lstat('HEAD', { cwd }, signal))?.type !== 'file'
    || (await fs.lstat('objects', { cwd }, signal))?.type !== 'directory'
    || (await fs.lstat('refs', { cwd }, signal))?.type !== 'directory') return undefined
  return common
}

/**
 * Require both the source checkout and the shared Git directory to lie inside
 * existing grants. The process sandbox still enforces the original policy,
 * including its Windows restriction on extra roots.
 * @param fs - execution-world filesystem.
 * @param policy - calling Session's standing policy.
 * @param root - canonical source checkout, independent of the current directory.
 * @param signal - cancellation of the filesystem reads.
 * @returns the verified shared Git directory, or undefined for an invalid checkout.
 */
export async function admittedRepository(
  fs: FileSystem, policy: SandboxExecutionPolicy, root: FsTarget, signal: AbortSignal,
): Promise<FsTarget | undefined> {
  const common = await checkoutRepository(fs, root, signal)
  if (common !== undefined && policy.mode === 'workspace-write') {
    const roots = [policy.workspaceRoot, ...policy.additionalWritableRoots ?? []]
    const grants = await Promise.all(roots.map(path => fs.resolve(path, { signal })))
    if (![root, common].every(target => grants.some(grant => fs.contains(grant, target)))) {
      throw new Error('worktree permission denied: the source checkout and shared Git directory require existing write grants')
    }
  }
  return common
}
