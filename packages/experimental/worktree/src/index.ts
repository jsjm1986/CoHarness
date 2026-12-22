/**
 * Creates a new Git branch and checkout, then changes the calling Session's working directory; moves the
 * Session into an existing checkout of the pool; returns the Session to the source checkout; restores a
 * removed checkout.
 */

import { Context, Service, type Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { FsTarget } from '@deepseek-ai/dsh-fs'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-working-directory'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings'
import { WorktreeError } from './error.ts'
import { WorktreeReclamation } from './archive.ts'
import { CHECK_DIRECTORY, PREPARE_DIRECTORY } from './directory.ts'
import { admittedRepository, checkoutRepository } from './metadata.ts'
import { generatedWorktreeName } from './name.ts'
import { runCommand, scanCommand } from './process.ts'
import type { ProcessConfig } from './process.ts'
import { CREATED_RECORD, ENTERED_RECORD, worktreeProjection } from './projection.ts'
import { checkoutIdentity, checkoutPool, registration, removeCheckout } from './removal.ts'
import type { GitScan } from './removal.ts'
import type {
  CreatedWorktree, CreateWorktreePhase, CreateWorktreeRequest, EnteredWorktree, EnterWorktreeRequest, RestoredWorktree,
  RestoreWorktreeRequest, WorktreeCleanup,
} from './types.ts'

export type {
  CreatedWorktree, CreateWorktreePhase, CreateWorktreeRequest, EnteredWorktree, EnterWorktreeRequest, RestoredWorktree,
  RestoreWorktreeRequest, WorktreeCleanup, WorktreeCreation,
} from './types.ts'
export { generatedWorktreeName } from './name.ts'
export { CREATED_RECORD, createdWorktreeSchema, worktreeProjection } from './projection.ts'
export type { WorktreeProjectionState } from './projection.ts'
export { WorktreeError, type WorktreeErrorCode } from './error.ts'

/** Worktree location, generated names, executables, subprocess resource limits, and the archive cleanup switch. */
export interface Config {
  /** Keep every checkout when its Session is archived; editable live from the Plugins page. */
  retainOnArchive: Volatile<boolean>
  /** Number of completed archive results available to late observers. Pending attempts always remain available. */
  maxCleanupResults?: number
  /** Relative checkout pool inside the source repository. */
  directory?: string
  /** Prefix for automatically generated branch and checkout names. */
  namePrefix?: string
  /** Executable name or absolute execution-world path of a Git release that honors `GIT_NO_LAZY_FETCH`. */
  gitCommand?: string
  /** Node executable used for sandboxed directory allocation. */
  nodeCommand?: string
  /** Deadline in milliseconds for one command. */
  timeoutMs?: number
  /** Subprocess termination grace in milliseconds. */
  graceMs?: number
  /**
   * Maximum captured bytes per subprocess output stream; archive inspection
   * streams `git status`, and inspection and restoration stream the worktree
   * listing, so it bounds only their stderr.
   */
  maxOutputBytes?: number
}

type ResolvedConfig = Required<Config> & ProcessConfig

interface WorktreeSpec {
  branch: string
  revision: string
  /** Whether the remote-tracking branch `revision` is fetched before it is resolved. */
  fetch: boolean
}

/** Prefix of the full names of remote-tracking branches. */
const REMOTE_REFS = 'refs/remotes/'

/** Runs one confined Git command; output with an exit code outside `allowedExitCodes` throws. */
type GitRun = (directory: string, args: string[], allowedExitCodes?: number[], env?: NodeJS.ProcessEnv) => ReturnType<typeof runCommand>

declare module '@deepseek-ai/cordis' {
  interface Context {
    worktrees: WorktreeService
  }
}

/** Reject path traversal independently of Git's branch-name grammar. */
function relativePath(value: string): boolean {
  return value.length > 0 && !value.includes('\\') && !value.includes(':')
    && value.split('/').every(part => part.length > 0 && part !== '.' && part !== '..')
}

/**
 * Creates retained Git worktrees under the mounted filesystem and sandbox
 * providers, moves Sessions into and out of them, records each creation and
 * entry in the Session log, and reclaims a clean, unreferenced checkout when
 * the Session that created it is archived.
 */
export class WorktreeService extends Service {
  static inject = ['workingDirectory', 'fs', 'subprocess', 'sandbox', 'sandboxPolicy', 'sessionProjections']

  static Config = z.object({
    retainOnArchive: z.boolean().default(false).volatile(),
    maxCleanupResults: z.number().min(1).step(1).default(256),
    directory: z.string().default('.agents/worktrees'),
    namePrefix: z.string().default('dsh-'),
    gitCommand: z.string().default('git'),
    nodeCommand: z.string().default('node'),
    timeoutMs: z.number().default(300_000),
    graceMs: z.number().default(3_000),
    maxOutputBytes: z.number().default(65_536),
  })

  private readonly config: ResolvedConfig
  private retainOnArchive: () => boolean
  private readonly lifetime = new AbortController()
  private readonly pending = new Set<Promise<unknown>>()
  private readonly checkouts = new Map<string, Promise<void>>()
  private reclamation: WorktreeReclamation | undefined

  constructor(ctx: Context, config: Config) {
    super(ctx, 'worktrees')
    this.config = config as ResolvedConfig
    const entry = { get retainOnArchive() { return config.retainOnArchive.get() } }
    this.retainOnArchive = () => entry.retainOnArchive
    installSettingsSection(ctx, settingsNamespace('worktree'), z.object({ retainOnArchive: z.boolean().default(false) }), entry, {
      label: { en: 'Worktree cleanup', zh: '工作树清理' },
      setSource: (source) => { this.retainOnArchive = () => source().retainOnArchive },
      onChange: () => { /* Each archive reads the accepted preference before scheduling cleanup. */ },
    })
    if (!relativePath(this.config.directory)) throw new Error('worktree: directory must be a relative directory without dot segments')
    if (!relativePath(`${this.config.namePrefix}name`) || this.config.namePrefix.startsWith('-')) {
      throw new Error('worktree: namePrefix must produce a relative branch name')
    }
    for (const key of ['gitCommand', 'nodeCommand'] as const) {
      if (this.config[key].trim().length === 0) throw new Error(`worktree: ${key} must not be empty`)
    }
    for (const key of ['timeoutMs', 'graceMs', 'maxOutputBytes'] as const) {
      const value = this.config[key]
      if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_TIMER_DELAY_MS) {
        throw new Error(`worktree: ${key} must be a positive integer no greater than ${MAX_TIMER_DELAY_MS}`)
      }
    }
    ctx.effect(() => async () => {
      this.lifetime.abort(new WorktreeError('worktree service disposed', 'WORKTREE_UNAVAILABLE'))
      await Promise.allSettled(this.pending)
    })
  }

  protected [Service.init](): void {
    const unregister = this.ctx.sessionProjections.register(worktreeProjection)
    this.ctx.effect(() => unregister)
    // Reclamation needs the Workspace archive events and the Session corpus; without
    // them the service only creates and restores, as a headless profile composes it.
    this.ctx.inject(['workspaceRegistry', 'sessionQuery', 'sessions', 'workingDirectory', 'sandboxPolicy'], (scope) => {
      const reclamation = new WorktreeReclamation(scope, {
        retainOnArchive: () => this.retainOnArchive(),
        exclusiveCheckout: (path, sshTarget, body) => this.exclusiveCheckout(path, sshTarget, body),
        removeCheckout: (session, request, signal, admit) => this.removeCheckout(session, request, signal, admit),
        projectionState: session => this.ctx.sessionProjections.stateOf(session, 'worktree'),
      }, this.config.maxCleanupResults)
      this.reclamation = reclamation
      scope.effect(() => () => { this.reclamation = undefined })
    })
  }

  /**
   * Create a fresh branch and checkout at a pinned local revision, then enter it. A request that asks to fetch
   * first fetches its remote-tracking branch, only that branch and without tags, then pins the fetched commit.
   * Existing branches or checkout paths fail. Uncommitted files stay in the source checkout.
   * Checkout disables configured clean, smudge, and process filters without changing Git config.
   * Repository-local replacement refs still apply; baseCommit reports the resolved object name.
   * The new checkout becomes current only after Git setup succeeds. Failures may retain newly
   * allocated Git/filesystem artifacts; no branch or checkout is removed automatically.
   * @param agent - caller whose current directory selects the source repository and file policy.
   * @param request - optional new name, local revision, and fetch switch; defaults are generated name, HEAD, and no fetch.
   * @param signal - cancellation of lookup, creation, and working-directory publication.
   * @param onPhase - receives each stage before it begins; it must not throw.
   * @returns canonical checkout path, branch name, pinned commit, and source repository root.
   * @throws {WorktreeError} for an invalid request, a fetch request whose `from` is not a remote-tracking branch of a
   *   configured remote, an existing branch or path, or a failed, oversized, or timed-out command, including the
   *   fetch; a failure after allocation keeps its `name` and `code` and adds retained-artifact context.
   */
  async create(
    agent: Agent,
    request: CreateWorktreeRequest = {},
    signal?: AbortSignal,
    onPhase?: (phase: CreateWorktreePhase) => void,
  ): Promise<CreatedWorktree> {
    const operationSignal = signal === undefined ? this.lifetime.signal : AbortSignal.any([this.lifetime.signal, signal])
    operationSignal.throwIfAborted()
    const operation = this.createCheckout(agent, this.resolve(agent, request), operationSignal, onPhase)
    this.pending.add(operation)
    try {
      return await operation
    } finally {
      this.pending.delete(operation)
    }
  }

  /**
   * Check out a removed worktree again at its recorded directory: its branch
   * when the branch still exists, otherwise a new branch of the same name at
   * `baseCommit`. Only the missing target's unlocked registration is removed, and an
   * existing directory fails. Changes that were never committed are not
   * recovered. Checkout disables configured clean, smudge, and process filters,
   * as creation does. The calling Session's working directory does not change.
   * Failures may retain newly allocated Git/filesystem artifacts.
   * @param agent - caller whose sandbox policy confines the commands.
   * @param request - recorded directory, branch, base commit, and source repository root.
   * @param signal - cancellation of the restoration.
   * @param onPhase - receives each stage before it begins, never `fetch`; it must not throw.
   * @returns the directory and whether the branch was created again.
   * @throws {WorktreeError} for an invalid request, an existing path, a locked registration, or a failed, oversized,
   *   or timed-out command; a failure after allocation keeps its `name` and `code` and adds retained-artifact context.
   */
  async restore(
    agent: Agent,
    request: RestoreWorktreeRequest,
    signal?: AbortSignal,
    onPhase?: (phase: Exclude<CreateWorktreePhase, 'fetch'>) => void,
  ): Promise<RestoredWorktree> {
    const operationSignal = signal === undefined ? this.lifetime.signal : AbortSignal.any([this.lifetime.signal, signal])
    operationSignal.throwIfAborted()
    const operation = this.exclusiveCheckout(request.path, agent.session.header.sshTarget,
      () => this.restoreCheckout(agent, request, operationSignal, onPhase))
    this.pending.add(operation)
    try {
      return await operation
    } finally {
      this.pending.delete(operation)
    }
  }

  /**
   * Move the calling Session into an existing worktree in the pool of the checkout it works in. The
   * directory `name` selects must lie inside that pool and be a registered worktree of the repository;
   * neither Git state nor files change. The Session's log records the entry, so {@link exit} returns it to
   * the checkout it entered from. Archiving the Session never removes a checkout it only entered.
   * @param agent - caller whose current directory selects the checkout and its pool.
   * @param request - name of the worktree inside the pool.
   * @param signal - cancellation of lookup and of the working-directory change.
   * @returns the entered checkout, its branch, and the checkout the Session entered from.
   * @throws {WorktreeError} `WORKTREE_INVALID_ARGUMENT` for a name that is not a relative path inside the pool,
   *   `WORKTREE_NOT_FOUND` when the pool holds no registered worktree of that name, a command failure, and
   *   `WORKTREE_UNAVAILABLE` after service disposal; or the working-directory service's error when the
   *   registered directory no longer exists.
   */
  async enter(agent: Agent, request: EnterWorktreeRequest, signal?: AbortSignal): Promise<EnteredWorktree> {
    const operationSignal = signal === undefined ? this.lifetime.signal : AbortSignal.any([this.lifetime.signal, signal])
    operationSignal.throwIfAborted()
    const operation = this.enterCheckout(agent, request, operationSignal)
    this.pending.add(operation)
    try {
      return await operation
    } finally {
      this.pending.delete(operation)
    }
  }

  /**
   * Return the calling Session from the worktree it works in to the checkout it entered that worktree
   * from: the source checkout of a creation, or the checkout whose pool holds an entered worktree. The
   * worktree is the recorded creation or entry, the Session's own or fork-inherited, with the longest
   * directory containing the Session's current directory. Its checkout and branch remain.
   * @param agent - caller whose current directory lies in a recorded worktree.
   * @param signal - cancellation of directory validation and of the working-directory change.
   * @returns the worktree the Session left; the Session now works in its `repositoryRoot`.
   * @throws {WorktreeError} `WORKTREE_NOT_ENTERED` when no recorded worktree contains the current directory and
   *   `WORKTREE_UNAVAILABLE` after service disposal, or the working-directory service's error when the source
   *   checkout no longer exists.
   */
  async exit(agent: Agent, signal?: AbortSignal): Promise<CreatedWorktree | EnteredWorktree> {
    const operationSignal = signal === undefined ? this.lifetime.signal : AbortSignal.any([this.lifetime.signal, signal])
    operationSignal.throwIfAborted()
    const cwd = await this.ctx.workingDirectory.ensure(agent, operationSignal)
    const state = this.ctx.get('sessionProjections')?.stateOf(agent.session, 'worktree')
    if (state === undefined) throw new WorktreeError('worktree service disposed', 'WORKTREE_UNAVAILABLE')
    const current = await this.ctx.fs.resolve(cwd, { signal: operationSignal })
    let left: CreatedWorktree | EnteredWorktree | undefined
    // Among records of one directory the last wins: a creation, which carries the base commit, over an entry.
    for (const worktree of [...state.entered, ...state.created.map(creation => creation.worktree)]) {
      if (left !== undefined && worktree.path.length < left.path.length) continue
      const root = await this.ctx.fs.resolve(worktree.path, { signal: operationSignal })
      if (this.ctx.fs.contains(root, current)) left = worktree
    }
    if (left === undefined) {
      throw new WorktreeError(`cannot exit a worktree: no recorded worktree contains the working directory ${JSON.stringify(cwd)}`, 'WORKTREE_NOT_ENTERED')
    }
    await this.ctx.workingDirectory.set(agent, left.repositoryRoot, operationSignal)
    return left
  }

  /**
   * Read the archive cleanup of a Session's created checkout; waiting never
   * starts one. Absent without the Workspace and query providers.
   * @param session - archived Session whose cleanup is read.
   * @param revision - null reads at once; a matching revision waits for that attempt to settle.
   * @returns the attempt state, or null when no result is retained, the revision was superseded, or the service is stopping.
   */
  async cleanupOf(session: Session, revision: number | null): Promise<WorktreeCleanup | null> {
    return await this.reclamation?.cleanupOf(session, revision) ?? null
  }

  /**
   * Inspect a recorded checkout under the Session's policy and, when eligible
   * and admitted, remove it and its registration without force or branch
   * deletion. A rejection can leave a partial directory; the branch stays.
   */
  private async removeCheckout(
    session: Session, request: RestoreWorktreeRequest, signal: AbortSignal, admit: () => boolean,
  ): Promise<boolean> {
    const control = AbortSignal.any([this.lifetime.signal, signal])
    control.throwIfAborted()
    const policy = this.ctx.sandboxPolicy.resolve({ session })
    const git = { policy, read: this.gitRunner(policy, control), scan: this.gitScanner(policy, control) }
    const operation = removeCheckout(this.ctx, this.config.directory, request, git, control, admit)
    this.pending.add(operation)
    try { return await operation } finally { this.pending.delete(operation) }
  }

  private exclusiveCheckout<T>(path: string, sshTarget: number | undefined, body: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([sshTarget, path])
    const operation = (this.checkouts.get(key) ?? Promise.resolve()).then(body)
    const tail = operation.then(() => {}, () => {})
    this.checkouts.set(key, tail)
    void tail.then(() => { if (this.checkouts.get(key) === tail) this.checkouts.delete(key) })
    return operation
  }

  private resolve(agent: Agent, request: CreateWorktreeRequest): WorktreeSpec {
    const branch = request.name ?? generatedWorktreeName(this.config.namePrefix, agent.session.id)
    if (!relativePath(branch) || branch.startsWith('-')) throw new WorktreeError('worktree name must be a relative Git branch name', 'WORKTREE_INVALID_ARGUMENT')
    const revision = request.from ?? 'HEAD'
    if (revision.length === 0) throw new WorktreeError('worktree from must name a local commit, branch, or tag', 'WORKTREE_INVALID_ARGUMENT')
    const fetch = request.fetch === true
    if (fetch && !revision.startsWith(REMOTE_REFS)) {
      throw new WorktreeError('worktree fetch needs from to name a remote-tracking branch under refs/remotes/', 'WORKTREE_INVALID_ARGUMENT')
    }
    return { branch, revision, fetch }
  }

  private async createCheckout(
    agent: Agent,
    { branch, revision, fetch }: WorktreeSpec,
    signal: AbortSignal,
    onPhase: ((phase: CreateWorktreePhase) => void) | undefined,
  ): Promise<CreatedWorktree> {
    onPhase?.(fetch ? 'fetch' : 'prepare')
    const cwd = await this.ctx.workingDirectory.ensure(agent, signal)
    const policy = this.ctx.sandboxPolicy.resolve({ session: agent.session })
    const run = this.gitRunner(policy, signal)
    await assertBranchName(run, cwd, branch, 'worktree name')
    const rootOutput = await run(cwd, ['rev-parse', '--show-toplevel'])
    const rootTarget = await this.ctx.fs.resolve(rootOutput.stdout.replace(/\r?\n$/, ''), { cwd, signal })
    const repositoryRoot = this.ctx.fs.processPath(rootTarget)
    const validate = async (): Promise<FsTarget> => {
      const common = await admittedRepository(this.ctx.fs, policy, rootTarget, signal)
      if (common === undefined) throw new WorktreeError('worktree source has inconsistent Git metadata', 'WORKTREE_INVALID_ARGUMENT')
      return common
    }
    if (fetch) {
      await validate()
      await fetchRemoteBranch(run, repositoryRoot, revision)
      onPhase?.('prepare')
    }
    const base = await run(repositoryRoot, ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`])
    const baseCommit = base.stdout.trim()
    const common = await validate()
    const existing = await run(repositoryRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], [0, 1])
    if (existing.exitCode === 0) throw new WorktreeError(`worktree branch already exists: ${branch}`, 'WORKTREE_ALREADY_EXISTS')
    const pool = await checkoutPool(this.ctx, this.config.directory, rootTarget, signal)
    if (pool === null) throw new Error('worktree pool must be a directory inside the source repository without symbolic links')
    const poolPath = this.ctx.fs.processPath(pool)
    const destination = await this.ctx.fs.resolve(branch, { cwd: poolPath, signal })
    if (pool.targetKey === destination.targetKey || !this.ctx.fs.contains(pool, destination)) throw new Error('worktree path must be inside the configured pool')
    const path = this.ctx.fs.processPath(destination)
    if (await this.ctx.fs.lstat(path, undefined, signal) !== undefined) throw new WorktreeError(`worktree path already exists: ${path}`, 'WORKTREE_ALREADY_EXISTS')
    try {
      const allocated = await this.prepareDirectory(policy, repositoryRoot, path, branch, signal)
      await this.verifyAllocatedDirectory(policy, path, allocated, signal)
      await run(repositoryRoot, ['--work-tree', repositoryRoot, 'worktree', 'add', '--no-checkout', '-b', branch, '--', path, baseCommit])
      const overrides = await filterOverrides(run, path)
      onPhase?.('checkout')
      await this.verifyAllocatedDirectory(policy, path, allocated, signal, common)
      await run(path, ['--work-tree', '.', 'reset', '--hard', '--no-recurse-submodules', baseCommit], undefined, overrides)
      await this.verifyAllocatedDirectory(policy, path, allocated, signal, common)
      const canonicalPath = await this.ctx.workingDirectory.set(agent, path, signal)
      const created: CreatedWorktree = { path: canonicalPath, branch, baseCommit, repositoryRoot }
      appendPluginRecord(agent.session, CREATED_RECORD, created)
      return created
    } catch (error) {
      throw retainedFailure(`Could not finish worktree ${branch} at ${path}. Any created checkout and branch are retained.`, error, signal)
    }
  }

  private async enterCheckout(agent: Agent, { name }: EnterWorktreeRequest, signal: AbortSignal): Promise<EnteredWorktree> {
    if (!relativePath(name)) throw new WorktreeError('worktree name must be a relative path inside the worktree pool', 'WORKTREE_INVALID_ARGUMENT')
    const cwd = await this.ctx.workingDirectory.ensure(agent, signal)
    const policy = this.ctx.sandboxPolicy.resolve({ session: agent.session })
    const rootOutput = await this.gitRunner(policy, signal)(cwd, ['rev-parse', '--show-toplevel'])
    const rootTarget = await this.ctx.fs.resolve(rootOutput.stdout.replace(/\r?\n$/, ''), { cwd, signal })
    const repositoryRoot = this.ctx.fs.processPath(rootTarget)
    const common = await admittedRepository(this.ctx.fs, policy, rootTarget, signal)
    const pool = await checkoutPool(this.ctx, this.config.directory, rootTarget, signal)
    if (pool === null || common === undefined) throw new WorktreeError('worktree pool or Git registration is invalid', 'WORKTREE_INVALID_ARGUMENT')
    const poolPath = this.ctx.fs.processPath(pool)
    const target = await this.ctx.fs.resolve(name, { cwd: poolPath, signal })
    // A link that leaves the pool resolves outside it; only a directory inside the pool may become the workspace.
    const fields = this.ctx.fs.contains(pool, target) && await checkoutRepository(this.ctx.fs, target, signal, common) !== undefined
      ? await registration(this.ctx, repositoryRoot, target, this.gitScanner(policy, signal), signal)
      : undefined
    if (fields === undefined) {
      throw new WorktreeError(`cannot enter worktree ${JSON.stringify(name)}: ${poolPath} holds no registered worktree of that name`, 'WORKTREE_NOT_FOUND')
    }
    const branch = fields.find(field => field.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length)
    const path = await this.ctx.workingDirectory.set(agent, this.ctx.fs.processPath(target), signal)
    const entered: EnteredWorktree = { path, ...branch === undefined ? {} : { branch }, repositoryRoot }
    appendPluginRecord(agent.session, ENTERED_RECORD, entered)
    return entered
  }

  private async restoreCheckout(
    agent: Agent,
    { path, branch, baseCommit, repositoryRoot }: RestoreWorktreeRequest,
    signal: AbortSignal,
    onPhase: ((phase: Exclude<CreateWorktreePhase, 'fetch'>) => void) | undefined,
  ): Promise<RestoredWorktree> {
    signal.throwIfAborted()
    onPhase?.('prepare')
    const policy = this.ctx.sandboxPolicy.resolve({ session: agent.session })
    const run = this.gitRunner(policy, signal)
    if (await this.ctx.fs.lstat(path, undefined, signal) !== undefined) throw new WorktreeError(`worktree path already exists: ${path}`, 'WORKTREE_ALREADY_EXISTS')
    if (!relativePath(branch) || branch.startsWith('-')) throw new WorktreeError('worktree branch must be a relative Git branch name', 'WORKTREE_INVALID_ARGUMENT')
    if (!/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(baseCommit)) throw new WorktreeError('worktree baseCommit must be a full commit object name', 'WORKTREE_INVALID_ARGUMENT')
    const identity = await checkoutIdentity(this.ctx, this.config.directory,
      { path, branch, baseCommit, repositoryRoot }, run, policy, signal)
    if (identity === null) {
      throw new WorktreeError('worktree restoration must use a canonical directory inside the configured pool of the source checkout root', 'WORKTREE_INVALID_ARGUMENT')
    }
    await assertBranchName(run, repositoryRoot, branch, 'worktree branch')
    await run(repositoryRoot, ['rev-parse', '--verify', '--end-of-options', `${baseCommit}^{commit}`])
    const scan = this.gitScanner(policy, signal)
    const fields = await registration(this.ctx, repositoryRoot, identity.target, scan, signal)
    if (fields !== undefined) {
      if (fields.some(field => field === 'locked' || field.startsWith('locked '))) throw new WorktreeError(`worktree is locked: ${path}`, 'WORKTREE_LOCKED')
      if (await this.ctx.fs.lstat(path, undefined, signal) !== undefined) throw new WorktreeError(`worktree path already exists: ${path}`, 'WORKTREE_ALREADY_EXISTS')
      await run(repositoryRoot, ['worktree', 'remove', '--', path])
    }
    const existing = await run(repositoryRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], [0, 1])
    const branchRecreated = existing.exitCode !== 0
    try {
      const allocated = await this.prepareDirectory(policy, repositoryRoot, path, undefined, signal)
      await this.verifyAllocatedDirectory(policy, path, allocated, signal)
      await run(repositoryRoot, [
        '--work-tree', repositoryRoot, 'worktree', 'add', '--no-checkout',
        ...branchRecreated ? ['-b', branch, '--', path, baseCommit] : ['--', path, branch],
      ])
      const overrides = await filterOverrides(run, path)
      onPhase?.('checkout')
      await this.verifyAllocatedDirectory(policy, path, allocated, signal, identity.common)
      await run(path, ['--work-tree', '.', 'reset', '--hard', '--no-recurse-submodules', 'HEAD'], undefined, overrides)
      await this.verifyAllocatedDirectory(policy, path, allocated, signal, identity.common)
      return { path, branchRecreated }
    } catch (error) {
      throw retainedFailure(`Could not restore worktree ${branch} at ${path}. Any created checkout and branch are retained.`, error, signal)
    }
  }

  /** Confine Git commands to the caller's sandbox policy, collecting bounded stdout. */
  private gitRunner(policy: SandboxExecutionPolicy, signal: AbortSignal): GitRun {
    return (directory, args, allowedExitCodes, env) => runCommand(
      this.ctx, this.config, policy, directory, this.gitArgv(args), signal, allowedExitCodes, env,
    )
  }

  /** Confine Git commands to the caller's sandbox policy, streaming stdout instead of collecting it. */
  private gitScanner(policy: SandboxExecutionPolicy, signal: AbortSignal): GitScan {
    return (directory, args, onField) => scanCommand(this.ctx, this.config, policy, directory, this.gitArgv(args), signal, onField)
  }

  /** The configured Git executable with hooks and the filesystem monitor disabled, followed by `args`. */
  private gitArgv(args: string[]): [string, ...string[]] {
    return [this.config.gitCommand, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args]
  }

  private async verifyAllocatedDirectory(
    policy: SandboxExecutionPolicy, path: string, allocated: string, signal: AbortSignal, common?: FsTarget,
  ): Promise<void> {
    const actual = await this.ctx.fs.resolve(path, { signal })
    const info = await this.ctx.fs.stat(actual, signal, { directoryIdentity: true })
    if (this.ctx.fs.processPath(actual) !== path || info?.type !== 'directory'
      || (info.directoryIdentity !== undefined && info.directoryIdentity.join(':') !== allocated)) {
      throw new Error('worktree directory changed after allocation')
    }
    if (info.directoryIdentity === undefined) {
      await runCommand(this.ctx, this.config, policy, path,
        [this.config.nodeCommand, '--input-type=module', '-e', CHECK_DIRECTORY, allocated], signal)
    }
    if (common !== undefined && await checkoutRepository(this.ctx.fs, actual, signal, common) === undefined) {
      throw new Error('worktree registration changed after allocation')
    }
  }

  /** Allocate the checkout directory exclusively inside the pool, creating a self-ignoring pool when it is new. */
  private async prepareDirectory(
    policy: SandboxExecutionPolicy,
    repositoryRoot: string,
    path: string,
    branch: string | undefined,
    signal: AbortSignal,
  ): Promise<string> {
    const { stdout } = await runCommand(this.ctx, this.config, policy, repositoryRoot,
      [this.config.nodeCommand, '--input-type=module', '-e', PREPARE_DIRECTORY, this.config.directory, path, ...branch === undefined ? [] : [branch]], signal)
    return stdout
  }
}

/**
 * Reject a name Git does not accept as a branch.
 * @param run - confined Git runner.
 * @param directory - repository directory for the check.
 * @param branch - candidate branch name.
 * @param field - request field named in the failure.
 */
async function assertBranchName(run: GitRun, directory: string, branch: string, field: string): Promise<void> {
  const checked = await run(directory, ['check-ref-format', `refs/heads/${branch}`], [0, 1])
  if (checked.exitCode !== 0) throw new WorktreeError(`${field} must be a valid Git branch name`, 'WORKTREE_INVALID_ARGUMENT')
}

/**
 * Fetch one remote branch into its remote-tracking branch, without tags, submodules, `FETCH_HEAD`, or automatic
 * maintenance.
 * @param run - confined Git runner.
 * @param repositoryRoot - root of the source checkout.
 * @param ref - remote-tracking branch `refs/remotes/<remote>/<branch>`.
 * @throws {WorktreeError} `WORKTREE_INVALID_ARGUMENT` when no configured remote owns `ref`; the command's failure when
 *   listing the remotes or fetching fails.
 */
async function fetchRemoteBranch(run: GitRun, repositoryRoot: string, ref: string): Promise<void> {
  const rest = ref.slice(REMOTE_REFS.length)
  const listed = await run(repositoryRoot, ['remote'])
  // A remote name may contain slashes, so the longest configured name that owns the ref wins.
  const [remote] = listed.stdout.split(/\r?\n/)
    .filter(name => name.length > 0 && rest.startsWith(`${name}/`))
    .sort((left, right) => right.length - left.length)
  const branch = remote === undefined ? '' : rest.slice(remote.length + 1)
  if (remote === undefined || !relativePath(branch)) {
    throw new WorktreeError(`worktree from is not a remote-tracking branch of a configured remote: ${ref}`, 'WORKTREE_INVALID_ARGUMENT')
  }
  await run(repositoryRoot, [
    'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--no-auto-maintenance',
    '--end-of-options', remote, `+refs/heads/${branch}:${ref}`,
  ])
}

/**
 * Add retained-artifact context to a failure without changing its routable identity:
 * a `HarnessError` keeps its `name` and `code`, and caller cancellation stays an `AbortError`.
 * A `HarnessError` subclass other than `WorktreeError` is rebuilt as a plain `HarnessError`, so
 * callers route on `name` and `code` rather than on `instanceof` the original subclass.
 * @param context - operation summary placed before the original message.
 * @param error - failure thrown after allocation began.
 * @param signal - operation cancellation.
 * @returns the error to throw, with `error` as its cause.
 */
function retainedFailure(context: string, error: unknown, signal: AbortSignal): Error {
  const message = `${context} ${error instanceof Error ? error.message : String(error)}`
  if (error instanceof WorktreeError) return new WorktreeError(message, error.code, { cause: error })
  if (error instanceof HarnessError) {
    const wrapped = new HarnessError(message, error.code, { cause: error })
    wrapped.name = error.name
    return wrapped
  }
  const wrapped = new Error(message, { cause: error })
  if (signal.aborted && (error === signal.reason || (error instanceof Error && error.name === 'AbortError'))) wrapped.name = 'AbortError'
  return wrapped
}

/**
 * Build the environment that disables every configured clean, smudge, and
 * process filter of the checkout for one command, without changing Git config.
 * @param run - confined Git runner.
 * @param path - checkout directory.
 * @returns `GIT_CONFIG_*` overrides.
 */
async function filterOverrides(run: GitRun, path: string): Promise<NodeJS.ProcessEnv> {
  const configured = await run(path, ['config', '--null', '--name-only', '--get-regexp', '^filter\\.'], [0, 1])
  const drivers = new Set<string>()
  for (const key of configured.stdout.split('\0')) {
    const separator = key.lastIndexOf('.')
    if (separator > 'filter.'.length && ['clean', 'smudge', 'process', 'required'].includes(key.slice(separator + 1))) {
      drivers.add(key.slice('filter.'.length, separator))
    }
  }
  const overrides: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: String(drivers.size * 4) }
  let index = 0
  for (const driver of drivers) {
    for (const attribute of ['clean', 'smudge', 'process', 'required']) {
      overrides[`GIT_CONFIG_KEY_${index}`] = `filter.${driver}.${attribute}`
      overrides[`GIT_CONFIG_VALUE_${index}`] = attribute === 'required' ? 'false' : ''
      index++
    }
  }
  return overrides
}

export default WorktreeService
