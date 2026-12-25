/**
 * Summarizes the files each top-level turn changed from git working-tree
 * snapshots taken at turn start and turn end, plus whole-file captures taken
 * around each file-tool edit for paths git does not cover, and serves each
 * listed file's before-and-after comparison on demand. Each summary is
 * announced by a `workspace/changes` Session event that carries the turn
 * number and immutable review identity; summaries and comparisons are served through the `workspaceChanges`
 * service across Session release and Host restart. Outside a git repository, or without
 * git, the summary lists file-tool edits only.
 */
import { registerManagedDataPath } from '@deepseek-ai/dsh-managed-data'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { z as validator } from 'zod'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-agent'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-fs'
import { PosixRecorderExecution } from './execution.ts'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import { SessionPersistenceReadError, type SessionPersistencePage } from '@deepseek-ai/dsh-session-persistence'
import type { ProjectionDefinition, SessionProjectionStateMap } from '@deepseek-ai/dsh-session-projection'
import { GitRunner } from './git.ts'
import { TurnRecorder } from './recorder.ts'
import { ReviewStore, type ReviewProbeTiming, type StoredReview } from './review-store.ts'
import type { WorkspaceChanges } from './types.ts'

export type {
  WorkspaceChangedFile, WorkspaceChanges, WorkspaceChangesSummary, WorkspaceDiffHunk, WorkspaceFileDiff,
} from './types.ts'

/** Stable Loader identity. */
export const name = 'workspace-changes'

/** Filesystem and subprocess providers in the same execution world. */
export const inject = ['subprocess', 'fs', 'sessionProjections']

/** Snapshot, capture, and comparison bounds. Invalid values fail plugin load. */
export interface Config {
  /** Private historical review root; omitted uses `DSH_HOME/workspace-reviews`. */
  storageRoot?: string
  /** Maximum serialized bytes per immutable review, enforced on publication and reads. */
  maxReviewBytes: number
  /** Milliseconds one git command may run before recording fails and the turn is stopped. */
  timeoutMs: number
  /** Bytes of git output retained per command; a larger diff listing fails the recording and stops the turn. */
  outputMaxBytes: number
  /** Maximum files carried by one summary; `total` still reports the complete count. */
  maxFiles: number
  /**
   * Bytes a file may hold to be captured around a file-tool edit or read from a snapshot for its comparison.
   * A larger file gets no comparison; one captured around a file-tool edit is also listed without counts.
   */
  maxFileBytes: number
  /** Milliseconds a line comparison may run before it degrades to whole-file replacement. */
  diffTimeoutMs: number
}

/** Schemastery validation for {@link Config}. */
export const Config: z<Config> = z.object({
  storageRoot: z.string().min(1),
  maxReviewBytes: z.number().default(64 * 1024 * 1024),
  timeoutMs: z.number().default(3_000),
  outputMaxBytes: z.number().default(8 * 1024 * 1024),
  maxFiles: z.number().default(500),
  maxFileBytes: z.number().default(2 * 1024 * 1024),
  diffTimeoutMs: z.number().default(100),
})

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    'workspace-review-storage': { readonly failedTurn: number; readonly requiredBytes: number }
  }
}

const REVIEW_STORAGE: ProjectionDefinition<'workspace-review-storage'> = {
  key: 'workspace-review-storage', stateVersion: 1,
  stateSchema: validator.object({
    failedTurn: validator.number().int().nonnegative(), requiredBytes: validator.number().int().nonnegative(),
  }),
  init: () => ({ failedTurn: 0, requiredBytes: 0 }),
  apply: (state, event) => event.type !== 'workspace/changes' ? state
    : event.data.incomplete === true ? { failedTurn: event.data.turn, requiredBytes: event.data.requiredReviewBytes ?? 0 }
      : event.data.reviewId !== undefined && event.data.turn >= state.failedTurn ? { failedTurn: 0, requiredBytes: 0 } : state,
}

function eligible(session: Session): string | undefined {
  const { cwd, origin, delegationDepth } = session.header
  return origin === 'subagent' || (delegationDepth ?? 0) > 0 ? undefined : cwd
}

/**
 * Resolve the git executable and its availability. On macOS the Xcode stub at `/usr/bin/git`
 * opens an installer dialog instead of running, so it counts as absent until
 * developer tools are selected.
 * @param ctx - subprocess capability.
 * @param signal - plugin lifetime.
 * @returns the executable path, or null when git is unavailable.
 */
async function resolveGit(ctx: Context, signal: AbortSignal, execution?: PosixRecorderExecution): Promise<string | null> {
  let executable: string
  try {
    executable = await ctx.subprocess.resolveExecutable('git', undefined, signal)
  } catch {
    return null
  }
  /* v8 ignore next -- the POSIX execution world is exercised only by POSIX-gated suites. */
  if (execution !== undefined) return await execution.gitAvailable(executable, signal) ? executable : null
  if (process.platform !== 'darwin' || executable !== '/usr/bin/git') return executable
  const probe = await ctx.subprocess.spawn({
    argv: ['/usr/bin/xcode-select', '-p'], cwd: homedir(), resourceOrigin: 'infrastructure',
    stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } }, graceMs: 1_000, signal,
  })
  const outcome = await probe.done.catch(() => ({ exitCode: null }))
  return outcome.exitCode === 0 ? executable : null
}

/**
 * Observe top-level turns of every Session with a working directory, capture
 * file-tool edits, announce change summaries, and serve them with their
 * comparisons as `workspaceChanges`.
 * @param ctx - host context with `subprocess`.
 * @param config - validated bounds.
 */
export function apply(ctx: Context, config: Config): void {
  for (const [field, value] of [
    ['timeoutMs', config.timeoutMs], ['outputMaxBytes', config.outputMaxBytes], ['maxFiles', config.maxFiles],
    ['maxFileBytes', config.maxFileBytes], ['diffTimeoutMs', config.diffTimeoutMs],
    ['maxReviewBytes', config.maxReviewBytes],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`workspace-changes requires a positive integer ${field}`)
  }
  const lifetime = new AbortController()
  const storageRoot = config.storageRoot ?? join(resolveDshHome(), 'workspace-reviews')
  registerManagedDataPath({ owner: '@deepseek-ai/dsh-workspace-changes', kind: 'directory', path: storageRoot }, process.env.DSH_MANAGED_DATA_MANIFEST)
  const store = new ReviewStore(storageRoot, config.maxReviewBytes)
  ctx.sessionProjections.register(REVIEW_STORAGE)
  const storageRechecked = new WeakSet<Session>()
  const recorders = new Map<Session, TurnRecorder>()
  const byId = new Map<SessionId, TurnRecorder>()
  const retiring = new Set<Promise<void>>()
  const probing = new Set<Promise<void>>()
  const forget = (session: Session): Promise<void> => {
    const recorder = recorders.get(session)
    recorders.delete(session)
    byId.delete(session.id)
    if (recorder === undefined) return Promise.resolve()
    const cleanup = recorder.dispose()
    retiring.add(cleanup)
    const settled = () => retiring.delete(cleanup)
    void cleanup.then(settled, settled)
    return cleanup
  }
  ctx.effect(() => async () => {
    lifetime.abort()
    for (const session of [...recorders.keys()]) void forget(session)
    const [results] = await Promise.all([Promise.allSettled([...retiring]), Promise.allSettled([...probing])])
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    /* v8 ignore next -- retiring disposal rejects only under the POSIX-gated cleanup-failure suite. */
    if (failures.length > 0) throw new AggregateError(failures.map(result => result.reason as unknown), 'Workspace snapshot cleanup failed')
  })
  const historical = async (sessionId: SessionId, seq: number, signal = lifetime.signal): Promise<StoredReview | undefined> => {
    const persistence = ctx.get('sessionPersistence')
    if (persistence === undefined) return undefined
    const request = { fromSeq: seq, maxEvents: 1, maxBytes: 64 * 1024 }
    let page: SessionPersistencePage
    try { page = await persistence.readPage(sessionId, request, signal) } catch (error) {
      if (signal.aborted || !(error instanceof SessionPersistenceReadError) || error.code !== 'dependency') throw error
      // A concurrent resume may append its marker while the immutable earlier event is read.
      page = await persistence.readPage(sessionId, request, signal)
    }
    const event = page.events.find(event => event.seq === seq)
    if (event?.type !== 'workspace/changes') return undefined
    if (event.data.incomplete === true && page.meta.cwd !== undefined) {
      return { version: 1, sessionId, diffs: [], summary: {
        turn: event.data.turn, cwd: page.meta.cwd, incomplete: true, files: [], total: 0, added: 0, deleted: 0,
      } }
    }
    return event.data.reviewId === undefined ? undefined : store.read(sessionId, event.data.reviewId, signal)
  }
  const verificationOwners = new Set<symbol>()
  const service: WorkspaceChanges = {
    enableVerification: () => {
      const owner = Symbol('verification')
      verificationOwners.add(owner)
      return () => { verificationOwners.delete(owner) }
    },
    verification: async (sessionId, reviewId, position, signal) => {
      const review = await store.read(sessionId, reviewId, signal)
      if (review === undefined) return undefined
      const fingerprints = await store.verification(review, reviewId, position, signal)
      return {
        cwd: review.summary.cwd,
        files: review.summary.files.map(({ path }, index) => ({ path, ...fingerprints?.[index] })),
      }
    },
    removeStored: async (sessionId, signal) => {
      if (ctx.get('sessions')?.get(sessionId) !== undefined) throw new Error('Release the Session before purging its historical reviews')
      await store.remove(sessionId, signal)
    },
    summary: (sessionId, seq, signal) => byId.get(sessionId)?.summary(seq)
      ?? (ctx.get('sessionPersistence') === undefined ? undefined : historical(sessionId, seq, signal).then(record => record?.summary)),
    diff: async (sessionId, seq, index, signal) => await byId.get(sessionId)?.diff(seq, index, signal)
      ?? (await historical(sessionId, seq, signal))?.diffs[index],
  }
  ctx.provide('workspaceChanges', service)
  const gitResolver = (execution?: PosixRecorderExecution): (() => Promise<GitRunner | null>) => {
    let runner: Promise<GitRunner | null> | undefined
    return () => {
      if (runner !== undefined) return runner
      const pending: Promise<GitRunner | null> = resolveGit(ctx, lifetime.signal, execution).then((executable) => {
        if (executable === null) {
          ctx.logger.info('workspace-changes: git is unavailable; only file-tool edits are summarized')
          return null
        }
        return new GitRunner(ctx.subprocess, executable, { timeoutMs: config.timeoutMs, outputMaxBytes: config.outputMaxBytes }, execution)
      }).catch((error: unknown) => {
        runner = undefined
        throw error
      })
      runner = pending
      return pending
    }
  }
  const localGit = gitResolver()
  const recorderFor = (session: Session, cwd: string): TurnRecorder => {
    let recorder = recorders.get(session)
    if (recorder === undefined) {
      const fs = ctx.fs
      /* v8 ignore next -- the POSIX execution world arm is exercised only by POSIX-gated suites. */
      const execution = fs.processPathFromHostPath(cwd) === undefined
        ? new PosixRecorderExecution(fs, ctx.subprocess, cwd, config.timeoutMs) : undefined
      recorder = new TurnRecorder(session, cwd, {
        reviewStore: store, verificationEnabled: () => verificationOwners.size > 0,
        /* v8 ignore start -- the POSIX execution world is exercised only by POSIX-gated suites. */
        ...execution === undefined ? {} : { execution },
        git: execution === undefined ? localGit : gitResolver(execution),
        /* v8 ignore stop */
        tempRoot: tmpdir(), maxFiles: config.maxFiles,
        maxFileBytes: config.maxFileBytes, diffTimeoutMs: config.diffTimeoutMs,
        warn: (message) => { ctx.logger.warn(message) },
      })
      recorders.set(session, recorder)
      byId.set(session.id, recorder)
    }
    return recorder
  }
  ctx.on('session/event', (session, event) => {
    if (event.type === 'workspace/changes' && event.data.incomplete === true) storageRechecked.delete(session)
    if (event.type === 'turn/start') {
      const cwd = eligible(session)
      if (cwd !== undefined) recorderFor(session, cwd).start(event.data.turn)
      return
    }
    if (event.type === 'tool/result') recorders.get(session)?.observe(event)
    else if (event.type === 'turn/end') recorders.get(session)?.end(event.data.turn)
  })
  ctx.on('session/disposed', (session) => {
    /* v8 ignore next -- forget() rejects only under the POSIX-gated cleanup-failure suite. */
    void forget(session).catch((error: unknown) => { ctx.logger.warn(`workspace-changes: cleanup failed: ${String(error)}`) })
  })
  ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    await recorders.get(agent.session)?.stopping(turn)
  })
  ctx.on('agent/pre-step', async ({ agent, turn }, next) => {
    const cwd = eligible(agent.session)
    if (cwd === undefined) return next()
    const recorder = recorders.get(agent.session)
    if (recorder === undefined) {
      agent.session.append('workspace/changes', { turn, incomplete: true })
      throw new Error('Historical review recording was interrupted. Start a new request after restoring the recorder.')
    }
    lifetime.signal.throwIfAborted()
    const timing = ctx.get('agentPreStepTiming') === undefined
      ? undefined
      : { startedAt: Date.now(), started: performance.now(), baselineWaitMs: 0, storageProbeMs: 0, storage: {} as ReviewProbeTiming }
    const reviewState = () => ctx.sessionProjections.stateOf(agent.session, 'workspace-review-storage') as
      SessionProjectionStateMap['workspace-review-storage']
    const initial = turn === 1 && !storageRechecked.has(agent.session) ? reviewState() : undefined
    const probeStorage = async (requiredBytes: number): Promise<void> => {
      lifetime.signal.throwIfAborted()
      const started = performance.now()
      const pending = timing === undefined ? store.probe(agent.id, requiredBytes) : store.probe(agent.id, requiredBytes, timing.storage)
      probing.add(pending)
      try { await pending }
      finally {
        probing.delete(pending)
        if (timing !== undefined) timing.storageProbeMs += performance.now() - started
      }
    }
    const ready = recorder.settled()
    const baseline = timing === undefined ? ready : ready.finally(() => {
      timing.baselineWaitMs = performance.now() - timing.started
    })
    let firstProbe: PromiseSettledResult<void> | undefined
    // The first healthy turn has no prior review publication whose capacity must be resolved.
    if (initial?.failedTurn === 0 && initial.requiredBytes === 0) {
      const [recording, storage] = await Promise.allSettled([baseline, probeStorage(0)])
      if (recording.status === 'rejected') throw recording.reason
      firstProbe = storage
    } else {
      await baseline
    }
    lifetime.signal.throwIfAborted()
    if (!storageRechecked.has(agent.session)) {
      const current = reviewState()
      try {
        if (firstProbe === undefined || current.failedTurn !== 0 || current.requiredBytes !== 0) {
          await probeStorage(current.requiredBytes)
        } else if (firstProbe.status === 'rejected') {
          throw firstProbe.reason
        }
      } catch (error) {
        recorder.failStorage(turn, error)
        throw new Error('Historical review storage is not ready. Resolve its capacity or access problem before continuing.', { cause: error })
      }
      lifetime.signal.throwIfAborted()
      storageRechecked.add(agent.session)
    }
    if (timing !== undefined) {
      try {
        console.info(`[workspace-review-ready-timing] ${JSON.stringify({
          startedAt: timing.startedAt,
          baselineWaitMs: timing.baselineWaitMs,
          storageProbeMs: timing.storageProbeMs,
          storage: timing.storage,
          preflightMs: performance.now() - timing.started,
        })}`)
      } catch { /* Diagnostic output cannot change edit and review admission. */ }
    }
    return next()
  })
  ctx.on('tools/pre-execute', async (exec, next) => {
    const session = exec.agent?.session
    const recorder = session === undefined ? undefined : recorders.get(session)
    if (recorder !== undefined && session !== undefined) {
      await recorder.settled()
      const cwd = exec.name === 'write' || exec.name === 'edit' ? ctx.get('workingDirectory')?.get(session) : undefined
      recorder.capture(exec.name, exec.arguments, cwd)
      await recorder.settled()
    }
    return next()
  })
}
