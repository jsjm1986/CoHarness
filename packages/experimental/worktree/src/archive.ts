/**
 * Archive-triggered reclamation of checkouts this service created. Installed by
 * the service constructor, as the job and Agent registries install their own
 * archive-admission families, so it holds for every Session the Workspace archives.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { FsTarget } from '@deepseek-ai/dsh-fs'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { Session, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import type { WorktreeProjectionState } from './projection.ts'
import type { CreatedWorktree, WorktreeCleanup, WorktreeCreation } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * A cleanup attempt changed state. Fires once at admission with
     * `scheduled` and once at settlement with the final status.
     * @param info - the archived Session, the checkout, and the attempt state.
     * @mode emit
     */
    'worktree/cleanup'(info: { sessionId: SessionId; path: string; cleanup: WorktreeCleanup }): void
  }
}

/** The service operations reclamation needs; kept narrow so the archive module never reaches Git directly. */
export interface ReclamationHost {
  /** Whether the deployment keeps every checkout on archive; read at each admission. */
  retainOnArchive(): boolean
  /** Run `body` after every operation on `path` that was requested earlier, and before any requested later. */
  exclusiveCheckout<T>(path: string, sshTarget: number | undefined, body: () => Promise<T>): Promise<T>
  /** Inspect and, when eligible and admitted, remove the checkout without force. Rejects on Git failure. */
  removeCheckout(session: Session, request: CreatedWorktree, signal: AbortSignal, admit: () => boolean): Promise<boolean>
  /** Read the `worktree` unit's live host state for a Session, or `undefined` before it is computed. */
  projectionState(session: Session): WorktreeProjectionState | undefined
}

interface Attempt {
  readonly revision: number
  status: WorktreeCleanup['status']
  cancelled: boolean
  readonly done: Promise<void>
}

/** Owns pending cleanup, gates directory entry into a checkout being removed, and drains before the service is released. */
export class WorktreeReclamation {
  private readonly attempts = new Map<SessionId, Attempt>()
  private readonly completed = new Set<SessionId>()
  private readonly entering = new Map<SessionId, { path: string; cwd: string }>()
  private readonly removing = new Map<Attempt, { path: string; target: FsTarget; sshTarget: number | undefined }>()
  private readonly pending = new Set<Promise<unknown>>()
  private readonly lifetime = new AbortController()
  private revision = 0

  /**
   * @param ctx - scope injecting the Workspace registry, Session query, store, working-directory, and
   *   sandbox-policy providers; the projection cache is read when mounted.
   * @param host - the service operations the module runs through.
   * @param maxResults - maximum number of completed results available for later lookup.
   */
  constructor(
    private readonly ctx: Context,
    private readonly host: ReclamationHost,
    private readonly maxResults: number,
  ) {
    // Listeners withdraw before the drain so a disposing service never fails
    // unrelated directory access or an unarchive with its own abort.
    ctx.on('working-directory/access', async ({ agent, path, signal }, next) => {
      const sshTarget = agent.session.header.sshTarget
      const sameRealm = () => [...this.removing.values()].filter(entry => entry.sshTarget === sshTarget)
      const cwd = ctx.workingDirectory.get(agent.session)
      const publish = async (): Promise<string> => {
        signal.throwIfAborted()
        const id = agent.session.id
        // ensure may recover to the Session's original directory; set may be validating a new, relative directory.
        this.entering.set(id, { path: path ?? agent.session.header.cwd ?? cwd, cwd })
        try { return await next() } finally { this.entering.delete(id) }
      }
      if (sameRealm().length === 0) return publish()
      let target: FsTarget | undefined
      try {
        target = await ctx.fs.resolve(path ?? cwd, { cwd, signal })
      } catch {
        signal.throwIfAborted()
        // The working-directory service owns provider failure handling. Wait for any possibly conflicting removal first.
      }
      const blocked = sameRealm().filter(entry => target === undefined || ctx.fs.contains(entry.target, target))
      const paths = [...new Set(blocked.map(entry => entry.path))].sort()
      const enter = paths.reduceRight<() => Promise<string>>((later, checkout) => () =>
        this.host.exclusiveCheckout(checkout, sshTarget, later), publish)
      return enter()
    })
    ctx.on('workspace/session-archived', ({ sessionId }) => { this.schedule(sessionId) })
    ctx.on('workspace/session-unarchiving', async ({ sessionId }) => {
      const attempt = this.attempts.get(sessionId)
      if (attempt === undefined) return
      attempt.cancelled = true
      await attempt.done
      if (this.attempts.get(sessionId) === attempt) {
        this.attempts.delete(sessionId)
        this.completed.delete(sessionId)
      }
    })
    ctx.effect(() => async () => {
      this.lifetime.abort(new Error('worktree reclamation stopped'))
      for (const attempt of this.attempts.values()) attempt.cancelled = true
      await Promise.allSettled(this.pending)
      this.attempts.clear()
      this.completed.clear()
    }, 'worktree: drain archive cleanup')
  }

  /**
   * Read the most recent cleanup attempt of a Session; waiting never starts one.
   * @param session - archived Session whose attempt is read.
   * @param revision - null reads at once; a matching revision waits for that attempt to settle.
   * @returns the attempt state, or null when none exists, the revision was superseded, or the service is stopping.
   */
  async cleanupOf(session: Session, revision: number | null): Promise<WorktreeCleanup | null> {
    const attempt = this.attempts.get(session.id)
    if (attempt === undefined || (revision !== null && revision !== attempt.revision)) return null
    if (revision !== null) await attempt.done
    // A cold Session without creations withdraws its placeholder while it settles.
    if (this.lifetime.signal.aborted || attempt.cancelled) return null
    return { revision: attempt.revision, status: attempt.status }
  }

  /** Register attempts for the Session's own creations and return; every inspection runs in the background. */
  private schedule(sessionId: SessionId): void {
    if (this.host.retainOnArchive()) return
    const live = this.ctx.sessions.get(sessionId)
    // A cold Session's creations come from the persisted cache or its log, below.
    const owned = live === undefined ? undefined : this.host.projectionState(live)?.created.filter(creation => creation.owned)
    if (owned !== undefined && owned.length === 0) return
    // A synchronous scheduled listener can wait on this revision before run() returns.
    const completion = Promise.withResolvers<void>()
    const attempt: Attempt = {
      revision: ++this.revision, status: 'scheduled', cancelled: false, done: completion.promise,
    }
    const previous = this.attempts.get(sessionId)
    if (previous !== undefined) previous.cancelled = true
    this.completed.delete(sessionId)
    this.attempts.set(sessionId, attempt)
    // run() settles every outcome into the attempt, so the task never rejects.
    this.pending.add(attempt.done)
    completion.resolve(this.run(sessionId, attempt, owned).finally(() => {
      this.pending.delete(attempt.done)
      if (attempt.cancelled || this.attempts.get(sessionId) !== attempt) return
      this.completed.add(sessionId)
      if (this.completed.size > this.maxResults) {
        const oldest = this.completed.values().next()
        if (!oldest.done) {
          this.completed.delete(oldest.value)
          this.attempts.delete(oldest.value)
        }
      }
    }))
  }

  private notify(sessionId: SessionId, path: string, revision: number, status: WorktreeCleanup['status']): void {
    const args: unknown[] = ['worktree/cleanup', { sessionId, path, cleanup: { revision, status } }]
    for (const listener of this.ctx.events.dispatch('emit', args)) {
      try {
        void Promise.resolve(listener(...args)).catch((error: unknown) => {
          this.ctx.logger.warn('worktree/cleanup listener rejected', error)
        })
      } catch (error: unknown) {
        this.ctx.logger.warn('worktree/cleanup listener threw', error)
      }
    }
  }

  private async run(sessionId: SessionId, attempt: Attempt, owned: readonly WorktreeCreation[] | undefined): Promise<void> {
    const ctx = this.ctx
    let creations: readonly WorktreeCreation[]
    try {
      creations = owned ?? (await this.creationsOf(sessionId, undefined)).filter(creation => creation.owned)
    } catch (error: unknown) {
      attempt.status = 'failed'
      ctx.logger.warn(
        'Session %s archived; cleanup of its worktree %s failed and its branch was retained: %s', sessionId, '', error,
      )
      this.notify(sessionId, '', attempt.revision, attempt.status)
      return
    }
    if (creations.length === 0) {
      attempt.cancelled = true
      if (this.attempts.get(sessionId) === attempt) this.attempts.delete(sessionId)
      return
    }
    let aggregate: WorktreeCleanup['status'] = 'removed'
    // Reclaim newest-first so nested checkouts created from an earlier worktree
    // are removed before their enclosing parent checkout.
    for (const { worktree: candidate } of [...creations].reverse()) {
      this.notify(sessionId, candidate.path, attempt.revision, 'scheduled')
      let outcome: WorktreeCleanup['status']
      try {
        const session = await this.creatorSession(sessionId)
        if (session === undefined || attempt.cancelled || ctx.sandboxPolicy.resolve({ session }).mode === 'read-only') {
          outcome = 'retained'
        } else {
          const target = await ctx.fs.resolve(candidate.path, { signal: this.lifetime.signal })
          outcome = await this.unused(candidate, target, session.header.sshTarget, sessionId)
            && await this.remove(session, candidate, target, attempt) ? 'removed' : 'retained'
        }
      } catch (error: unknown) {
        outcome = 'failed'
        ctx.logger.warn(
          'Session %s archived; cleanup of its worktree %s failed and its branch was retained: %s', sessionId, candidate.path, error,
        )
      }
      if (outcome === 'failed' || (outcome === 'retained' && aggregate !== 'failed')) aggregate = outcome
      this.notify(sessionId, candidate.path, attempt.revision, outcome)
    }
    attempt.status = aggregate
  }

  /**
   * Remove under the path lock; a second use check runs inside it, after
   * competing operations settled. A Session has one attempt and unarchiving
   * awaits it, so removals of one path never overlap.
   */
  private async remove(session: Session, worktree: CreatedWorktree, target: FsTarget, attempt: Attempt): Promise<boolean> {
    const operation = this.host.exclusiveCheckout(worktree.path, session.header.sshTarget, async () => {
      if (attempt.cancelled || !await this.unused(worktree, target, session.header.sshTarget, undefined)) return false
      return await this.host.removeCheckout(session, worktree, this.lifetime.signal, () => !attempt.cancelled)
    })
    this.removing.set(attempt, { path: worktree.path, target, sshTarget: session.header.sshTarget })
    try {
      return await operation
    } finally {
      this.removing.delete(attempt)
    }
  }

  /**
   * Whether no unarchived Session still refers to the checkout: by a recorded
   * creation, inherited or own, or by a working directory inside it. A Session
   * beneath an archived subagent ancestor counts as archived, as its own
   * archive admission does. Processes are not consulted: Git refuses a
   * removal that would discard changes, and an idle process in a removed
   * directory fails its next command.
   */
  private async unused(
    worktree: CreatedWorktree, target: FsTarget, sshTarget: number | undefined, archivingId: SessionId | undefined,
  ): Promise<boolean> {
    const ctx = this.ctx
    const signal = this.lifetime.signal
    signal.throwIfAborted()
    const records = await ctx.sessionQuery.listSessions(signal)
    const headers = new Map(records.map(record => [record.header.id, record.header] as const))
    const archived = new Set(ctx.workspaceRegistry.archivedSessionIds)
    const outside = new Set<string>()
    if (archivingId !== undefined) archived.add(archivingId)
    for (const record of records) {
      const id = record.header.id
      if (record.header.sshTarget !== sshTarget || archived.has(id) || ancestorArchived(record.header, headers, archived)) continue
      const entering = this.entering.get(id)
      if (entering !== undefined) {
        const destination = await ctx.fs.resolve(entering.path, { cwd: entering.cwd, signal })
        if (ctx.fs.contains(target, destination)) return false
      }
      const live = ctx.sessions.get(id)
      const cwd = live === undefined ? await this.directoryOf(record.header) : ctx.workingDirectory.get(live)
      if (cwd !== null && !outside.has(cwd)) {
        if (cwd === worktree.path || ctx.fs.contains(target, await ctx.fs.resolve(cwd, { signal }))) return false
        outside.add(cwd)
      }
      const creations = live === undefined ? await this.creationsOf(id, record.header) : (this.host.projectionState(live)?.created ?? [])
      if (creations.some(creation => creation.worktree.path === worktree.path)) return false
      signal.throwIfAborted()
    }
    return true
  }

  /** The archived Session itself, prepared cold when not live, whose sandbox policy confines the Git commands. */
  private async creatorSession(sessionId: SessionId): Promise<Session | undefined> {
    const live = this.ctx.sessions.get(sessionId)
    if (live !== undefined) return live
    return await this.ctx.sessionQuery.inspectSession(sessionId, session => session, this.lifetime.signal)
  }

  /** The recorded directory of a cold Session, null when its log recorded none: the persisted cache when it has one, else its log. */
  private async directoryOf(header: SessionHeader): Promise<string | null> {
    const cached = this.ctx.get('sessionProjectionCache')?.cachedSnapshot(header, this.inheritedCount(header), ['workingDirectory'])?.values.workingDirectory
    if (cached !== undefined) return cached
    return await this.ctx.sessionQuery.inspectSession(header.id, session => this.ctx.workingDirectory.get(session), this.lifetime.signal)
  }

  /** The recorded creations of a cold Session: the persisted cache when it has one, else its log. */
  private async creationsOf(
    sessionId: SessionId, header: SessionHeader | undefined,
  ): Promise<readonly WorktreeCreation[]> {
    const cached = header === undefined
      ? undefined
      : this.ctx.get('sessionProjectionCache')?.cachedSnapshot(header, this.inheritedCount(header), ['worktree'])?.values.worktree
    if (cached !== undefined) return cached
    return await this.ctx.sessionQuery.inspectSession(
      sessionId, session => this.host.projectionState(session)?.created ?? [], this.lifetime.signal,
    )
  }

  /**
   * The fork-inherited prefix length completing a cache checkpoint identity. A
   * seeded Session's count is log state the header does not carry, so its
   * identity cannot match a checkpoint and the read falls through to the log.
   */
  private inheritedCount(header: SessionHeader): SessionLogOffset {
    return header.isSeeded ? SessionLogOffset(Number.MAX_SAFE_INTEGER) : SessionLogOffset(0)
  }
}

/** Whether any subagent ancestor of `header`, followed through the listed headers, is archived. */
function ancestorArchived(
  header: SessionHeader, headers: ReadonlyMap<SessionId, SessionHeader>, archived: ReadonlySet<SessionId>,
): boolean {
  const visited = new Set<SessionId>([header.id])
  let current = header
  while (current.origin === 'subagent' && current.parentSession !== undefined && !visited.has(current.parentSession)) {
    if (archived.has(current.parentSession)) return true
    visited.add(current.parentSession)
    const parent = headers.get(current.parentSession)
    if (parent === undefined) return false
    current = parent
  }
  return false
}
