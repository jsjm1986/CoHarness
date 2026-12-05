/**
 * Internal platform-profile builders for the local sandbox provider.
 *
 * @module @deepseek-ai/dsh-sandbox-local/profiles
 */

import { readdirSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { grantArgs as landlockGrantArgs } from '@deepseek-ai/node-addon-system/landlock-run'
import { canonicalPath, workspaceWritableRoots, writableRoots } from '@deepseek-ai/dsh-sandbox'
import type { SandboxPolicy } from '@deepseek-ai/dsh-sandbox'

/** systemd's system-manager credential root; `LoadCredential=` files live in per-unit directories below it. */
const SYSTEMD_CREDENTIALS_ROOT = '/run/credentials'

/**
 * List the existing service-credential directories that confined commands must not read: the
 * systemd credential root and the process's own `$CREDENTIALS_DIRECTORY`. A Gateway-launched
 * Runtime receives its loopback API token there, and the confined command runs as the same account.
 * @param env - environment naming the process's credential directory.
 * @param systemRoot - system-manager credential root; injectable so tests replay on hosts without one.
 * @returns normalized absolute directories that exist on this host, without nested duplicates.
 */
export function hiddenCredentialRoots(env: NodeJS.ProcessEnv = process.env, systemRoot: string = SYSTEMD_CREDENTIALS_ROOT): string[] {
  const candidates = [systemRoot, env.CREDENTIALS_DIRECTORY]
    .filter((path): path is string =>
      path !== undefined && isAbsolute(path) && statSync(path, { throwIfNoEntry: false })?.isDirectory() === true)
    .map(path => realpathSync.native(path))
  return distinctHiddenRoots(candidates)
}

/** Whether `path` equals `root` or lies below it. */
function within(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

function distinctHiddenRoots(paths: readonly string[]): string[] {
  const roots = [...new Set(paths.map(path => resolve(path)))]
  if (roots.includes('/')) throw new Error('The filesystem root cannot be a service credential directory')
  return roots.filter(path => !roots.some(other => other !== path && within(other, path)))
}

/** Landlock grants are additive. Grant the other branches when an ancestor contains a hidden directory. */
function excludeHiddenRoots(roots: readonly string[], hidden: readonly string[]): string[] {
  const admitted: string[] = []
  function visit(root: string): void {
    if (hidden.some(path => within(path, root))) return
    if (hidden.some(path => within(root, path))) {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        // The launcher grants the resolved inode. A symlink here could regrant an excluded tree.
        if (!entry.isSymbolicLink()) visit(join(root, entry.name))
      }
    } else {
      admitted.push(root)
    }
  }
  for (const root of roots) visit(root)
  return [...new Set(admitted)]
}

/**
 * Build the bwrap profile arguments for one file-effect policy.
 * @param policy - file-effect policy to express as bwrap mounts.
 * @param hidden - directories replaced by empty tmpfs mounts; defaults to {@link hiddenCredentialRoots}.
 * @returns profile arguments before the trailing separator and command argv.
 */
export function bwrapProfileArgs(policy: SandboxPolicy, hidden: readonly string[] = hiddenCredentialRoots()): string[] {
  const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent']
  if (policy.mode === 'workspace-write') {
    args.push('--tmpfs', '/tmp')
    for (const root of workspaceWritableRoots(policy)) args.push('--bind', root, root)
  }
  for (const path of distinctHiddenRoots(hidden)) args.push('--tmpfs', path)
  return args
}

/**
 * Build the Landlock launcher grants for one file-effect policy.
 * @param policy - file-effect policy to express as Landlock allow-list grants.
 * @param hidden - directories excluded from both allow-lists; defaults to {@link hiddenCredentialRoots}
 *   when this process holds a systemd credential directory, otherwise none. Excluding a directory replaces
 *   the `/` grant with grants on its ancestors' other children, so confined commands cannot list `/` or the
 *   other ancestors.
 * @returns launcher grant arguments before the trailing separator and command argv.
 */
export function landlockProfileArgs(
  policy: SandboxPolicy,
  hidden: readonly string[] = process.env.CREDENTIALS_DIRECTORY === undefined ? [] : hiddenCredentialRoots(),
): string[] {
  const readWrite = ['/dev/null']
  const excluded = distinctHiddenRoots(hidden)
  if (policy.mode === 'workspace-write') {
    readWrite.push(excluded.length === 0 ? '/tmp' : canonicalPath('/tmp'), ...workspaceWritableRoots(policy))
  }
  return landlockGrantArgs({
    readOnly: excludeHiddenRoots(['/'], excluded),
    readWrite: excludeHiddenRoots(readWrite, excluded),
  })
}

/** Quote one path as an SBPL string literal. */
function sbplString(path: string): string {
  return `"${path.replaceAll('\\', String.raw`\\`).replaceAll('"', String.raw`\"`)}"`
}

/**
 * Build the sandbox-exec arguments and SBPL profile for one policy. The
 * writable roots come from the shared {@link writableRoots} helper (canonical,
 * deduplicated) so the Seatbelt grant and the in-process fs fence
 * (`@deepseek-ai/dsh-fs-sandbox`) can never drift apart.
 * @param policy - file-effect policy to express as an SBPL profile.
 * @returns sandbox-exec arguments before the trailing separator and command argv.
 */
export function seatbeltProfileArgs(policy: SandboxPolicy): string[] {
  const forms = ['(version 1)', '(allow default)', '(deny file-write*)', `(allow file-write* (literal ${sbplString('/dev/null')}))`]
  const roots = writableRoots(policy)
  if (roots.length > 0) {
    forms.push(`(allow file-write* ${roots.map(root => `(subpath ${sbplString(root)})`).join(' ')})`)
  }
  return ['-p', forms.join(' ')]
}
