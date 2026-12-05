/** Git working-tree snapshots, tree diffs, and ignore checks through the subprocess capability. */
import { constants, createWriteStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import nativePath, { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { parseNumstat, type NumstatEntry } from './numstat.ts'
import { canonicalPath, isInside, toPosix, type PathDialect } from './paths.ts'

/** Milliseconds a git child gets to exit after termination starts; a fixed lifecycle constant. */
const TERMINATE_GRACE_MS = 2_000
/** Retained stderr tail for diagnostics. */
const STDERR_TAIL_BYTES = 16 * 1024

/** Settled git command facts; a nonzero exit is a result, not an exception. */
export interface GitRunResult {
  exitCode: number | null
  stdout: string
  stderr: string
  /** True when stdout exceeded the output cap and lost its head. */
  truncated: boolean
}

/** Per-command spawn facts. */
export interface GitRunOptions {
  cwd: string
  env?: Readonly<NodeJS.ProcessEnv> | undefined
  config?: readonly string[] | undefined
  stdin?: string | undefined
  /** In-memory stdout cap for this command, replacing the runner's `outputMaxBytes`. */
  maxBytes?: number | undefined
  signal: AbortSignal
}

/** Bounds every git command runs under. */
export interface GitLimits {
  /** Milliseconds before a command is terminated. */
  timeoutMs: number
  /** In-memory stdout cap in bytes. */
  outputMaxBytes: number
}

/** Snapshot storage in the same execution world as git. */
export interface GitStorage {
  readonly path: PathDialect
  userConfigRoot(signal: AbortSignal): Promise<string>
  canonical(path: string, signal?: AbortSignal): Promise<string>
  mkdir(path: string, signal?: AbortSignal): Promise<void>
  temporary(prefix: string, signal?: AbortSignal): Promise<string>
  copyIndex(source: string, destination: string, signal?: AbortSignal): Promise<void>
  copySharedIndexes(sourceDir: string, destinationDir: string, signal: AbortSignal): Promise<void>
  remove(path: string): Promise<void>
}

const localStorage: GitStorage = {
  path: nativePath,
  userConfigRoot: () => Promise.resolve(process.env.XDG_CONFIG_HOME || join(homedir(), '.config')),
  canonical: canonicalPath,
  mkdir: async (path) => { await mkdir(path, { recursive: true }) },
  temporary: prefix => mkdtemp(prefix),
  copyIndex: async (source, destination, signal) => {
    const entry = await lstat(source).catch((error: unknown) => { if (!isMissing(error)) throw error })
    if (entry === undefined) {
      await rm(destination, { force: true })
      return
    }
    if (!entry.isFile()) throw new Error('Git snapshot metadata must be a regular file')
    const input = await open(source, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    try {
      const opened = await input.stat()
      if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) throw new Error('Git snapshot metadata changed during open')
      await pipeline(input.createReadStream({ autoClose: false }), createWriteStream(destination), { signal })
    } finally { await input.close() }
  },
  async copySharedIndexes(sourceDir, destinationDir, signal) {
    for (const name of await readdir(sourceDir)) {
      if (/^sharedindex\.(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(name)) {
        await this.copyIndex(join(sourceDir, name), join(destinationDir, name), signal)
      }
    }
  },
  remove: path => rm(path, { recursive: true, force: true }),
}

/** Runs one resolved git executable with scrubbed environment, timeout, and bounded output. */
export class GitRunner {
  constructor(
    private readonly subprocess: SubprocessRuntime,
    private readonly executable: string,
    private readonly limits: GitLimits,
    readonly storage: GitStorage = localStorage,
  ) {}

  /**
   * Run `git <args>` to completion.
   * @param args - git arguments; never shell-interpreted.
   * @param options - working directory, extra environment, stdin data, and cancellation.
   * @returns exit facts and collected output.
   * @throws when the command times out, is aborted, or cannot spawn.
   */
  async run(args: readonly string[], options: GitRunOptions): Promise<GitRunResult> {
    const timeout = AbortSignal.timeout(this.limits.timeoutMs)
    const signal = AbortSignal.any([options.signal, timeout])
    const handle = await this.subprocess.spawn({
      argv: [this.executable, ...(options.config ?? []).flatMap(value => ['-c', value]), ...args], resourceOrigin: 'infrastructure',
      cwd: options.cwd,
      stdio: {
        stdin: options.stdin === undefined ? 'ignore' : { data: options.stdin },
        stdout: { maxBytes: options.maxBytes ?? this.limits.outputMaxBytes },
        stderr: { maxBytes: STDERR_TAIL_BYTES },
      },
      graceMs: TERMINATE_GRACE_MS,
      signal,
      // The subprocess credential scrub removes ambient GIT_CONFIG_KEY_n entries.
      env: { GIT_CONFIG_COUNT: '0', GIT_CONFIG_PARAMETERS: undefined, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', ...options.env },
    })
    const outcome = await handle.done
    if (signal.aborted) {
      throw new Error(`git ${args.join(' ')} ${timeout.aborted ? `timed out after ${this.limits.timeoutMs}ms` : 'was aborted'}`)
    }
    /* v8 ignore start -- collect-mode stdio always yields both readers. */
    const stdout = handle.collected.stdout?.readFrom(0) ?? { text: '', lossy: false }
    const stderr = handle.collected.stderr?.readFrom(0).text ?? ''
    /* v8 ignore stop */
    return { exitCode: outcome.exitCode, stdout: stdout.text, stderr, truncated: stdout.lossy }
  }
}

/**
 * Reject a failed command with its stderr.
 * @param result - settled command facts.
 * @param what - command description for the error message.
 * @returns the same result when it exited zero.
 */
function ok(result: GitRunResult, what: string): GitRunResult {
  if (result.exitCode !== 0) throw new Error(`${what} failed: ${result.stderr.trim()}`)
  return result
}

/** The repository enclosing a Session working directory and the private directory its snapshots write to. */
export interface GitWorkspace {
  /** Repository top-level directory, the root every diff path is relative to. */
  root: string
  /** Absolute git directory holding the repository's index. */
  gitDir: string
  infoDir?: string
  /** Private directory holding the snapshot object store and each snapshot's scratch index. */
  scratch: string
  /** Environment that routes object writes to the private store and object reads through the repository's store. */
  env: Readonly<NodeJS.ProcessEnv>
  config?: readonly string[]
  /** Work-tree paths a snapshot must skip: the private directory when a temporary root lies inside the work tree. */
  excludes: readonly string[]
}

/** Whether a filesystem error names a missing path. */
function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

/**
 * Verify that local Git discovery can be omitted for this turn.
 * @param cwd - absolute directory in the Host filesystem.
 * @param signal - cancellation owned by the turn recorder.
 * @returns true when the canonical ancestry contains no worktree or bare repository marker and the environment
 *   supplies no Git overrides. An inaccessible or ambiguous path leaves discovery to Git.
 */
export async function canSkipLocalGitDiscovery(cwd: string, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted()
  if (Object.keys(process.env).some(key => (process.platform === 'win32' ? key.toUpperCase() : key).startsWith('GIT_'))) return false
  try {
    let directory = await realpath(cwd)
    for (;;) {
      signal.throwIfAborted()
      const entry = await lstat(directory)
      signal.throwIfAborted()
      if (!entry.isDirectory()) return false
      for (const marker of ['.git', 'HEAD']) {
        const missing = await lstat(join(directory, marker)).then(() => false, isMissing)
        signal.throwIfAborted()
        if (!missing) return false
      }
      const parent = dirname(directory)
      if (parent === directory) return true
      directory = parent
    }
  } catch {
    // Failed filesystem observations leave Git responsible for discovery and its diagnostics.
    signal.throwIfAborted()
    return false
  }
}

/**
 * Locate the repository enclosing a working directory and prepare the private
 * directory its snapshots write to. The repository's own object store is
 * attached read-only as an alternate, so snapshots read committed content from
 * it and write nothing into it. A private directory that lies inside the work
 * tree, as a temporary root under the workspace does, is excluded from every
 * snapshot. A directory outside any repository yields null; any other git
 * failure throws.
 * @param git - command runner.
 * @param cwd - absolute Session working directory.
 * @param scratch - yields the private directory for snapshot objects and scratch indexes; called only for a located repository.
 * @param signal - cancellation.
 * @returns the repository, or null when the directory is not inside one.
 */
export async function locateGitWorkspace(
  git: GitRunner, cwd: string, scratch: () => Promise<string>, signal: AbortSignal,
): Promise<GitWorkspace | null> {
  const path = git.storage.path
  const found = await git.run(['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-path', 'objects', '--git-path', 'info', '--show-object-format'], { cwd, signal })
  if (found.exitCode === 128 && /not a git repository/i.test(found.stderr)) return null
  const lines = complete(found, 'git rev-parse').stdout.replace(/\r?\n$/, '').split(/\r?\n/)
  const [top, metadata, objectStore, info, format] = lines
  if (lines.length !== 5 || !top || !metadata || !objectStore || !info
    || (format !== 'sha1' && format !== 'sha256' && format !== '--show-object-format')) {
    throw new Error('Git reported unsupported workspace metadata')
  }
  const root = path.resolve(cwd, top)
  const gitDir = path.resolve(cwd, metadata)
  // git reports the canonical root; compare the private directory in the same spelling.
  const directory = await git.storage.canonical(await scratch(), signal)
  const isolatedDir = path.join(directory, 'repository')
  const disabledConfig = path.join(directory, 'disabled-config')
  const isolatedEnv = {
    GIT_CONFIG: undefined, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: disabledConfig, GIT_CONFIG_GLOBAL: disabledConfig,
    HOME: directory, USERPROFILE: directory, XDG_CONFIG_HOME: directory,
    GIT_DIR: isolatedDir, GIT_COMMON_DIR: isolatedDir, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined,
    GIT_OBJECT_DIRECTORY: undefined, GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined, GIT_NAMESPACE: undefined,
    GIT_ATTR_NOSYSTEM: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_DEFAULT_HASH: undefined, GIT_DEFAULT_REF_FORMAT: undefined,
  }
  await git.storage.mkdir(directory, signal)
  ok(await git.run(['init', '--bare', '--template=', ...format === 'sha256' ? ['--object-format=sha256'] : []], { cwd: directory, env: isolatedEnv, signal }), 'private git init')
  const userConfig = await git.storage.userConfigRoot(signal)
  const config = [
    'core.bare=false', 'core.fsmonitor=false', `core.hooksPath=${path.join(isolatedDir, 'hooks')}`, 'core.splitIndex=false',
    `core.excludesfile=${path.join(userConfig, 'git', 'ignore')}`, `core.attributesfile=${path.join(userConfig, 'git', 'attributes')}`,
  ]
  const filters = '^core\\.(excludesfile|attributesfile|filemode|ignorecase|autocrlf|eol|symlinks|precomposeunicode|sparsecheckout|sparsecheckoutcone)$'
  const settings = await git.run(['config', '--null', '--path', '--get-regexp', filters], { cwd: root, signal })
  const entries = settings.exitCode === 1 ? [] : complete(settings, 'git config').stdout.split('\0').filter(Boolean)
  for (const entry of entries) {
    const separator = entry.indexOf('\n')
    config.push(separator < 0 ? `${entry}=true` : `${entry.slice(0, separator)}=${entry.slice(separator + 1)}`)
  }
  const env = {
    ...isolatedEnv, GIT_WORK_TREE: root, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(path.resolve(cwd, objectStore)),
    GIT_OBJECT_DIRECTORY: path.join(isolatedDir, 'objects'),
  }
  const infoDir = path.resolve(cwd, info)
  await git.storage.mkdir(path.join(isolatedDir, 'info'), signal)
  const excludes = isInside(root, directory, path) ? [toPosix(path.relative(root, directory), path)] : []
  return { root, gitDir, infoDir, scratch: directory, env, config, excludes }
}

function complete(result: GitRunResult, what: string): GitRunResult {
  if (result.truncated) throw new Error(`${what} output exceeded the configured cap`)
  return ok(result, what)
}

async function withWorkspaceIndex<T>(
  git: GitRunner, workspace: GitWorkspace, signal: AbortSignal, use: (env: Readonly<NodeJS.ProcessEnv>) => Promise<T>,
): Promise<T> {
  const path = git.storage.path
  const scratch = await git.storage.temporary(path.join(workspace.scratch, 'index-'), signal)
  try {
    const index = path.join(scratch, 'index')
    await git.storage.copyIndex(path.join(workspace.gitDir, 'index'), index, signal)
    const isolatedDir = workspace.env.GIT_DIR
    if (isolatedDir !== undefined) {
      if (workspace.infoDir !== undefined) {
        for (const name of ['exclude', 'attributes', 'sparse-checkout']) {
          await git.storage.copyIndex(path.join(workspace.infoDir, name), path.join(isolatedDir, 'info', name), signal)
        }
      }
      // Git refreshes shared-index mtimes when it opens a split index. Let it see only private copies.
      await git.storage.copySharedIndexes(workspace.gitDir, isolatedDir, signal)
    }
    return await use({ ...workspace.env, GIT_INDEX_FILE: index })
  } finally {
    await git.storage.remove(scratch)
  }
}

/**
 * Write the complete work tree, including untracked and modified files but
 * not ignored ones, as a tree object through a private index seeded from the
 * repository's index. New blobs and the tree land in the private object store;
 * the repository's index, object store, work tree, and refs stay unchanged,
 * and an in-progress merge keeps its unmerged entries.
 * @param git - command runner.
 * @param workspace - addressed repository.
 * @param signal - cancellation.
 * @returns the tree object id.
 */
export async function snapshotTree(git: GitRunner, workspace: GitWorkspace, signal: AbortSignal): Promise<string> {
  return withWorkspaceIndex(git, workspace, signal, async (env) => {
    // `--ignore-errors` skips unreadable files and reports them through exit code 1; the index is still complete.
    const pathspec = workspace.excludes.length === 0 ? [] : ['--', '.', ...workspace.excludes.map(path => `:(exclude,literal)${path}`)]
    const options = { cwd: workspace.root, env, config: workspace.config, signal }
    const added = await git.run(['add', '--all', '--ignore-errors', ...pathspec], options)
    /* v8 ignore next -- git reports a skipped unreadable file only on hosts whose permissions the tests can revoke. */
    if (added.exitCode !== 1) ok(added, `git add in ${workspace.root}`)
    return complete(await git.run(['write-tree'], options), 'git write-tree').stdout.trim()
  })
}

/** A blob one snapshot tree holds at a path. */
export interface TreeBlob {
  oid: string
  /** Object size in bytes. */
  size: number
}

/**
 * The blob a snapshot tree holds at one path.
 * @param git - command runner.
 * @param workspace - addressed repository.
 * @param tree - snapshot tree id.
 * @param path - slash-separated path relative to the repository root.
 * @param signal - cancellation.
 * @returns the blob, or null when the tree holds nothing at the path or holds a gitlink or tree there.
 */
export async function treeBlob(
  git: GitRunner, workspace: GitWorkspace, tree: string, path: string, signal: AbortSignal,
): Promise<TreeBlob | null> {
  // The path is a pathspec; literal matching keeps `*`, `?`, and `[` in a file name from selecting another entry.
  const result = complete(await git.run(['ls-tree', '-z', '-l', tree, '--', path], {
    cwd: workspace.root, env: { ...workspace.env, GIT_LITERAL_PATHSPECS: '1' }, config: workspace.config, signal,
  }), 'git ls-tree')
  const entry = result.stdout.split('\0')[0] as string
  const match = /^\d+ (\S+) ([0-9a-f]+) +(\d+)\t/.exec(entry)
  if (match === null || match[1] !== 'blob') return null
  return { oid: match[2] as string, size: Number(match[3]) }
}

/**
 * The text of one blob whose size {@link treeBlob} reported within the cap.
 * @param git - command runner.
 * @param workspace - addressed repository.
 * @param oid - blob id.
 * @param maxBytes - inclusive byte cap the caller checked the blob's size against.
 * @param signal - cancellation.
 * @returns the blob decoded as UTF-8.
 */
export async function blobText(
  git: GitRunner, workspace: GitWorkspace, oid: string, maxBytes: number, signal: AbortSignal,
): Promise<string> {
  const result = ok(await git.run(['cat-file', 'blob', oid], { cwd: workspace.root, env: workspace.env, maxBytes, signal }), 'git cat-file')
  /* v8 ignore next -- callers size the blob with treeBlob first; a blob is immutable, so the cap cannot be exceeded here. */
  if (result.truncated) throw new Error(`blob ${oid} exceeds ${maxBytes} bytes`)
  return result.stdout
}

/**
 * Per-file line counts between two snapshot trees, with renames detected.
 * @param git - command runner.
 * @param workspace - addressed repository.
 * @param before - turn-start tree id.
 * @param after - turn-end tree id.
 * @param signal - cancellation.
 * @returns changed files relative to the repository root.
 * @throws when git fails or the output exceeded the cap.
 */
export async function diffTrees(
  git: GitRunner, workspace: GitWorkspace, before: string, after: string, signal: AbortSignal,
): Promise<NumstatEntry[]> {
  if (before === after) return []
  const result = complete(await git.run(['diff-tree', '--no-ext-diff', '--no-textconv', '-r', '-M', '-z', '--numstat', before, after], {
    cwd: workspace.root, env: workspace.env, config: workspace.config, signal,
  }), 'git diff-tree')
  return parseNumstat(result.stdout)
}

/**
 * Work-tree directories the index records as gitlinks: nested repositories and
 * submodules, whose contents snapshots never descend into and `check-ignore`
 * refuses to classify.
 * @param git - command runner.
 * @param workspace - addressed repository.
 * @param signal - cancellation.
 * @returns slash-separated gitlink paths relative to the repository root.
 */
export async function gitlinkPaths(git: GitRunner, workspace: GitWorkspace, signal: AbortSignal): Promise<Set<string>> {
  const result = await withWorkspaceIndex(git, workspace, signal, async env =>
    complete(await git.run(['ls-files', '-z', '--stage'], { cwd: workspace.root, env, config: workspace.config, signal }), 'git ls-files'))
  const links = new Set<string>()
  for (const entry of result.stdout.split('\0')) {
    if (entry.startsWith('160000 ')) links.add(entry.slice(entry.indexOf('\t') + 1))
  }
  return links
}

/**
 * The subset of work-tree paths that the repository ignores. Tracked files
 * are never reported, so a tracked file matching an ignore pattern still
 * counts as covered by snapshots.
 * @param git - command runner.
 * @param workspace - addressed repository.
 * @param paths - slash-separated paths relative to the repository root.
 * @param signal - cancellation.
 * @returns the ignored members of `paths`.
 */
export async function ignoredPaths(
  git: GitRunner, workspace: GitWorkspace, paths: readonly string[], signal: AbortSignal,
): Promise<Set<string>> {
  if (paths.length === 0) return new Set()
  const result = await withWorkspaceIndex(git, workspace, signal, env => git.run(['check-ignore', '-z', '--stdin'], {
    cwd: workspace.root, env, config: workspace.config, stdin: `${paths.join('\0')}\0`, signal,
  }))
  if (result.exitCode === 1) return new Set()
  return new Set(complete(result, 'git check-ignore').stdout.split('\0').filter(path => path !== ''))
}
