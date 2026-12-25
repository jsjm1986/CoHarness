/**
 * Durable state of the startup resumption and the host-only Session
 * projection that tells whether a Session's latest Turn was interrupted.
 */

import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { brandString } from '@deepseek-ai/dsh-brand'
import { defineDomain, type DomainTableSpec } from '@deepseek-ai/dsh-storage-domain'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-title'
import { z } from 'zod'
import type { SessionAutoResumeReportItem, SessionAutoResumeRunId } from './types.ts'

/** Model-visible continuation request delivered to every resumed Session. */
export const CONTINUATION_TEXT = 'The Harness was restarted while you were working in this session. The user wants you to continue the previous work. Review the conversation, check the outcome of any interrupted tool calls before repeating them, and continue from where you stopped. Subagents that were running were interrupted too and will not reply on their own; continue them or delegate again if you still need their results.'

/**
 * Code a resumed item carries when Session persistence did not acknowledge its continuation message. The
 * message was queued and its Turn runs, but the stored log may lack it after a crash.
 */
export const UNFLUSHED_CODE = 'SESSION_AUTO_RESUME_UNFLUSHED'

/**
 * A marked Session. `title` is the Session's latest title when the marker was
 * written or the title last changed; `awaitingDecision` keeps a Session an
 * `ask` policy listed undecided across restarts.
 */
export interface RunningMarker {
  readonly title?: string
  readonly awaitingDecision?: true
  /** First human input witnessed at orderly disposal before any request admission. */
  readonly readyInput?: string
}

/** One Host run's settled outcomes, kept until the user closes the report. */
export interface RunReport {
  readonly startedAt: number
  readonly items: readonly SessionAutoResumeReportItem[]
}

const running: DomainTableSpec<SessionId, RunningMarker> = {
  valueSchema: z.object({
    title: z.string().exactOptional(), awaitingDecision: z.literal(true).exactOptional(), readyInput: z.string().min(1).exactOptional(),
  }).strict(),
}

const runs: DomainTableSpec<SessionAutoResumeRunId, RunReport> = {
  valueSchema: z.object({
    startedAt: z.number(),
    items: z.array(z.object({
      sessionId: z.string().transform(brandString<SessionId>),
      title: z.string().exactOptional(),
      status: z.enum(['resumed', 'failed']),
      error: z.string().exactOptional(),
      errorCode: z.string().exactOptional(),
    }).strict()),
  }).strict(),
}

/**
 * Markers, run reports, and the settle flag. A marker exists while a Session's
 * latest Turn is open or was cancelled by Agent disposal. `settled` is false
 * from startup and from each restoration start until `settleMs` passes.
 */
export const autoResumeDomain = defineDomain({
  name: 'session_auto_resume',
  version: 1,
  global: { schema: z.object({ settled: z.boolean() }).strict(), initial: { settled: true } },
  tables: { running, runs },
})

/**
 * Host-only projected state of one Session: where its latest Turn stands and
 * its latest logged title. The title is projected here because the title
 * service reads it only by folding the whole in-memory log, which a marker
 * write at every Turn start must not do. `interrupted` covers a `turn/end` with reason
 * `interrupted`, which a reader appends to a Turn the previous process never
 * ended, and one with reason `aborted` by Agent disposal; `ended` covers every
 * other reason.
 */
export interface TurnState {
  readonly latestTurn: 'none' | 'open' | 'interrupted' | 'ended'
  readonly title: string | null
}

const turnStateSchema: z.ZodType<TurnState> = z.object({
  latestTurn: z.enum(['none', 'open', 'interrupted', 'ended']),
  title: z.string().nullable(),
}).strict()

const NO_TURN: TurnState = { latestTurn: 'none', title: null }

function latestTurnOf(event: SessionEvent): TurnState['latestTurn'] | undefined {
  if (event.type === 'turn/start') return 'open'
  if (event.type !== 'turn/end') return undefined
  const reason = event.data.reason
  return reason.kind === 'interrupted' || (reason.kind === 'aborted' && reason.reason.kind === 'disposed') ? 'interrupted' : 'ended'
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    /** Host-only view. A visible recovery card also requires the private Host's grant. */
    sessionAutoResumeTurn: TurnState
    /** Monotonic record of first-turn input eligibility. Unknown work closes eligibility. */
    sessionAutoResumeProof: Proof
  }
}

const proofSchema = z.object({
  stage: z.enum(['initial', 'started', 'claimed', 'step', 'text', 'closed', 'ready', 'blocked']),
  input: z.string().optional(),
}).strict()
type Proof = z.infer<typeof proofSchema>
const BLOCKED: Proof = { stage: 'blocked' }

/**
 * Accept only a claimed, plain-text first input closed by disposal before any
 * model or tool work. Once a log diverges from this sequence, a later event
 * cannot make it eligible again. The separate durable marker additionally
 * records that the previous Host did not reach request admission.
 */
export const proofProjection = {
  key: 'sessionAutoResumeProof',
  stateVersion: 1,
  stateSchema: proofSchema,
  init: (header): Proof => header.isSeeded || header.parentSession !== undefined
    || header.sshTarget !== undefined || header.origin !== undefined ? BLOCKED : { stage: 'initial' },
  apply(state: Proof, event: SessionEvent): Proof {
    if (state.stage === 'blocked' || event.type === 'session/title') return state
    if (state.stage === 'initial') {
      if (event.type === 'agent/inbox/spliced' || event.type === 'agent-preset/selected') return state
      return event.type === 'turn/start' && event.data.turn === 1 ? { stage: 'started' } : BLOCKED
    }
    if (state.stage === 'started' && event.type === 'agent/inbox/spliced' && event.data.start === 0
      && event.data.outcome === undefined && event.data.inserted.length === 0 && event.data.removedCount === 1) {
      return { stage: 'claimed' }
    }
    if (state.stage === 'claimed' && event.type === 'step/start') return { stage: 'step' }
    if (state.stage === 'step') {
      if (event.type === 'system/message') return state
      if (event.type === 'user/message' && event.data.source.kind === 'user'
        && event.data.content.length > 0 && event.data.content.every(block => block.type === 'text')) {
        return { stage: 'text', input: event.data.id }
      }
    }
    if (state.stage === 'text' && event.type === 'step/end') return { ...state, stage: 'closed' }
    if (state.stage === 'closed' && event.type === 'turn/end' && event.data.reason.kind === 'aborted'
      && event.data.reason.reason.kind === 'disposed') return { ...state, stage: 'ready' }
    if (state.stage === 'ready' && event.type === 'session/end-seed') return state
    return BLOCKED
  },
} satisfies ProjectionDefinition<'sessionAutoResumeProof', Proof>

/** Projection of {@link TurnState}; fixed size per Session. */
export const turnProjection = {
  key: 'sessionAutoResumeTurn',
  stateVersion: 1,
  stateSchema: turnStateSchema,
  init: (): TurnState => NO_TURN,
  apply: (state: TurnState, event: SessionEvent): TurnState => {
    if (event.type === 'session/title') return state.title === event.data.title ? state : { ...state, title: event.data.title }
    const latestTurn = latestTurnOf(event)
    return latestTurn === undefined || latestTurn === state.latestTurn ? state : { ...state, latestTurn }
  },
} satisfies ProjectionDefinition<'sessionAutoResumeTurn', TurnState>

/**
 * Decide whether the previous Host process stopped a Session's latest Turn.
 * @param state - the Session's projected {@link TurnState}.
 * @returns true when the latest Turn never ended, ended `interrupted`, or was cancelled by Agent disposal.
 */
export function wasInterrupted(state: TurnState): boolean {
  return state.latestTurn === 'open' || state.latestTurn === 'interrupted'
}
