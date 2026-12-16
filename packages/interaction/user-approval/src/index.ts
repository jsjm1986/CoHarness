/**
 * Service Definition for the approval capability seam, covering requests, cancellation, audit, and per-session policy. Missing
 * answerers fail closed; grants apply only to the requested action.
 * @module @deepseek-ai/dsh-user-approval
 */

import { randomUUID } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'user-approval': { kind: 'user-approval' } & ContextFormed
  }
}

import { scopeTarget } from '@deepseek-ai/dsh-scope'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-system-prompt'

declare module '@deepseek-ai/cordis' {
  interface Context {
    approval: ApprovalService
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    /** Projected approval-policy override and turn enclosure for one session. */
    approvalState: ApprovalState
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * The session's approval policy was switched — log-only, durable,
     * replayable, never in the model transcript (the model learns the policy
     * from the runtime-context snapshot and live switch notices). The LAST
     * such event is the session's override.
     * `source: 'delegation'` marks an override seeded into a child; an absent
     * source is a runtime switch.
     */
    'approval/policy': {
      policy: ApprovalPolicy
      /** Marks an override seeded into a child at delegation. */
      source?: 'delegation'
    }
  }
}

import { ApprovalRequestId } from './types.ts'
import type { ApprovalOutcome, ApprovalRequestEvent } from './types.ts'

export { TargetApprovals, type TargetConfirmation } from './targets.ts'
export { ApprovalRequestId } from './types.ts'
export type { ApprovalOutcome } from './types.ts'

/** Every {@link ApprovalOutcome}, for runtime normalization of answerer returns. */
const OUTCOMES: readonly ApprovalOutcome[] = ['allowed-once', 'rejected', 'cancelled', 'unavailable']

/**
 * A session's approval policy — what happens to an {@link ApprovalService}
 * ask BEFORE any interactive answerer sees it:
 *
 * - `'ask'` (the default) — delegate to the composed answerers; with none
 *   composed the chain falls through to the fail-closed `'unavailable'`.
 * - `'never'` — never prompt anyone: every ask resolves `'rejected'`
 *   deterministically. The strict headless stance (CI, unattended runs) and
 *   the policy whose outcome is knowable without asking.
 */
export type ApprovalPolicy = 'ask' | 'never'

/** Every {@link ApprovalPolicy}, for option advertisement and runtime validation of untrusted policy strings. */
export const APPROVAL_POLICIES: readonly ApprovalPolicy[] = ['ask', 'never']

/** Model-facing statement for the deterministic `'never'` policy. */
const NEVER_SENTENCE = 'Approval prompts are disabled in this session: actions that require approval are rejected automatically — do not request sandbox escalation (do not set `sandbox_permissions`).'
/** Model-facing statement for an interactive policy that may still fail closed. */
const ASK_SENTENCE = 'Approval policy: ask. Operations that require approval may ask through the configured answerers; without an available answerer, the request fails closed.'
/** Model-facing policy names in switch notices; a bare `never` reads as "approval is never granted". */
const POLICY_NOTICE_NAMES: Readonly<Record<ApprovalPolicy, string>> = {
  ask: 'ask the user for approval',
  never: 'never ask the user for approval',
}

/**
 * The projection unit's session state: the last `approval/policy` value plus
 * the open-turn flag {@link ApprovalService.request} gates on. Turn enclosure
 * is folded here because the audit pair must be enclosed by the durable
 * log's commit/replay boundary — a bare event appended between turns is
 * indistinguishable from a crash tail and silently dropped on reload.
 */
interface ApprovalState {
  policy: ApprovalPolicy | null
  // Mirrors the turn enclosure without requiring an agent registry.
  turnOpen: boolean
}

const approvalStateDefinition = {
  key: 'approvalState',
  stateVersion: 1,
  stateSchema: zod.object({
    policy: zod.enum(['ask', 'never']).nullable(),
    turnOpen: zod.boolean(),
  }),
  init: (): ApprovalState => ({ policy: null, turnOpen: false }),
  apply(state: ApprovalState, event: SessionEvent): ApprovalState {
    switch (event.type) {
      case 'approval/policy':
        return state.policy === event.data.policy ? state : { ...state, policy: event.data.policy }
      case 'turn/start':
        return state.turnOpen ? state : { ...state, turnOpen: true }
      case 'turn/end':
        return state.turnOpen ? { ...state, turnOpen: false } : state
      default:
        return state
    }
  },
} satisfies ProjectionDefinition<'approvalState', ApprovalState>

/**
 * Backward log fold for compositions without the projection registry: the
 * last `approval/policy` wins and the log is inside a turn only when its
 * latest turn boundary is `turn/start`. Mirrors {@link approvalStateDefinition}
 * so the two read paths agree; kept because `dsh-user-approval` predates the
 * registry in still-supported cordis.yml assemblies.
 */
function legacyApprovalState(session: Session): ApprovalState {
  let policy: ApprovalPolicy | null = null
  let turnOpen: boolean | undefined
  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    const event = session.eventAt(SessionSeq(seq))
    if (event === undefined) continue
    if (policy === null && event.type === 'approval/policy') policy = event.data.policy
    if (turnOpen === undefined && event.type === 'turn/start') turnOpen = true
    if (turnOpen === undefined && event.type === 'turn/end') turnOpen = false
    if (policy !== null && turnOpen !== undefined) break
  }
  return { policy, turnOpen: turnOpen ?? false }
}

/**
 * Append the sole durable representation of a session policy override. Invalid
 * values throw before the log changes; projected state follows the committed record.
 * @param session - the session the override belongs to.
 * @param policy - the policy in effect until the next switch.
 */
export function setApprovalPolicy(session: Session, policy: ApprovalPolicy): void {
  if (!APPROVAL_POLICIES.includes(policy)) {
    throw new TypeError('approval policy must be one of "ask" or "never"')
  }
  session.append('approval/policy', { policy })
}

/**
 * Readonly same-process permission question. `callId` links to an already
 * presented tool call, so arguments are not duplicated here.
 */
export interface ApprovalRequest extends ApprovalRequestEvent {
  /**
   * The agent on whose behalf the question is asked. Routes the question (a
   * UI answerer only answers for agents it owns) and receives the audit
   * events on its session log.
   */
  readonly agent: Agent
  /** The tool the question is about (presentation and audit). */
  readonly toolName: string
  /**
   * The exact tool call being decided, when the asker has one — lets a UI
   * attach the prompt to the tool call it already streamed.
   */
  readonly callId?: ToolCallId
  /** The asker's human-readable explanation of WHY it is asking. */
  readonly reason?: string
  /**
   * Aborting withdraws the question: the request settles `'cancelled'`
   * immediately and a late answer from a still-pending answerer is discarded.
   */
  readonly signal?: AbortSignal
}

/** Plugin config. All optional — `static Config` supplies the defaults. */
export interface Config {
  /**
   * The deployment's default {@link ApprovalPolicy} for sessions without an
   * `approval/policy` override — `'ask'` delegates to the composed answerers
   * (fail-closed with none); `'never'` auto-rejects every ask without
   * prompting (the deterministic CI/unattended stance).
   */
  readonly policy?: ApprovalPolicy
}

/**
 * Approval service that applies session policy before answerers and logs every
 * ask/outcome pair to the requesting session. It exposes deterministic policy
 * changes to the model through the runtime-context snapshot and switch notices.
 */
export class ApprovalService extends Service {
  static Config: z<Config> = z.object({
    policy: z.union(['ask', 'never'] as const).default('ask'),
  })

  private readonly lifetime = new AbortController()
  private readonly pending = new Set<Promise<void>>()

  constructor(ctx: Context, public config: Config) {
    super(ctx, 'approval')

    ctx.effect(() => async () => {
      this.lifetime.abort(new Error('approval service was withdrawn'))
      await Promise.all(this.pending)
    }, 'approval: accepted requests')
  }

  protected [Service.init](): void {
    // Optional like `dsh-user-questions`: registry-less compositions keep the
    // direct log fold in `approvalStateOf`.
    this.ctx.inject(['sessionProjections'], (scope: Context) => {
      scope.sessionProjections.register(approvalStateDefinition)
    })

    const effective = (agent: Agent): ApprovalPolicy => this.effectivePolicy(agent.session)

    // The complete current value travels after retained history, so switching
    // policy does not rewrite the stable system-prompt cache prefix.
    this.ctx.inject(['systemPrompt'], (scope: Context) => {
      scope.systemPrompt.context({
        name: 'approval:policy',
        order: scope.systemPrompt.getContextOrder('APPROVAL_POLICY'),
        text: (context) => {
          const agent = context.agent
          // A bare assemble() (tests, diagnostics) has no session to state.
          if (agent === undefined) return ''
          const policy = effective(agent)
          return policy === 'never' ? NEVER_SENTENCE : ASK_SENTENCE
        },
      })
    })
  }

  /**
   * Switch one live agent's policy and queue the transition for its next model
   * step. Session initialization uses {@link setApprovalPolicy} directly
   * because there is no previously visible policy to change.
   * @param agent - the live agent whose policy is changing.
   * @param policy - the new effective policy.
   */
  setPolicy(agent: Agent, policy: ApprovalPolicy): void {
    this.lifetime.signal.throwIfAborted()
    const previous = this.effectivePolicy(agent.session)
    if (previous === policy) return
    setApprovalPolicy(agent.session, policy)
    agent.inject(createUserMessage({
      content: [{
        type: 'text',
        text: `The user changed the approval policy from "${POLICY_NOTICE_NAMES[previous]}" to "${POLICY_NOTICE_NAMES[policy]}".`,
      }],
      source: { kind: 'user-approval' },
    }))
  }

  /**
   * Ask the composed answerers to decide one readonly same-process request.
   * The service borrows the request, agent, session, and live signal directly.
   * The request requires an open turn because the audit pair must be enclosed
   * by the durable log's commit/replay boundary; an idle ask rejects before
   * appending anything. The answerer phase always produces an outcome: an
   * aborted signal yields `'cancelled'`, a missing or throwing answerer yields
   * `'unavailable'` (fail closed), and a rogue non-vocabulary return value is
   * normalized to `'unavailable'`. A failure that prevents either audit append
   * from committing still rejects because returning an unlogged decision would
   * violate the pair. Session contains post-commit observer failures, so an
   * authoritative append cannot reject the request or suppress its matching
   * audit event.
   * @param req - the pending decision (agent, tool identity, reason, signal).
   * @returns the closed outcome; `'allowed-once'` is the only grant.
   * Withdrawal cancels accepted decisions and joins their audit completion;
   * a retired service cannot accept requests or policy writes.
   * @throws when the service was withdrawn, no turn is open, or either audit
   *   event fails before the session append commit point.
   */
  async request(req: ApprovalRequest): Promise<ApprovalOutcome> {
    this.lifetime.signal.throwIfAborted()
    const completion = Promise.withResolvers<void>()
    this.pending.add(completion.promise)
    try {
      const session = req.agent.session
      if (!this.approvalStateOf(session).turnOpen) {
        throw new Error(
          'approval.request() outside an open turn: the approval/asked + approval/decided audit pair '
          + 'must be turn-enclosed (a bare event between turns is crash-tail garbage on reload). '
          + 'Ask from inside the turn that needs the decision.',
        )
      }
      const id = ApprovalRequestId(randomUUID())
      session.append('approval/asked', {
        id,
        toolName: req.toolName,
        ...req.callId !== undefined ? { callId: req.callId } : {},
        ...req.reason !== undefined ? { reason: req.reason } : {},
      })
      const decided = await this.decide(req, session)
      const outcome = this.lifetime.signal.aborted || req.signal?.aborted === true ? 'cancelled' : decided
      session.append('approval/decided', { id, outcome })
      return outcome
    } finally {
      this.pending.delete(completion.promise)
      completion.resolve()
    }
  }

  /**
   * The session's effective policy: its own `approval/policy` fold, else the
   * configured default (the schema already defaulted an omitted policy to
   * `'ask'`; the `??` only narrows the optional-input TYPE).
   * @param session - the exact accepted session whose policy applies.
   * @returns the policy every ask for this session resolves under right now.
   */
  effectivePolicy(session: Session): ApprovalPolicy {
    return this.overrideOf(session) ?? this.config.policy ?? 'ask'
  }

  /**
   * Read the session override without applying the configured default.
   * @param session - session whose log supplies the override.
   * @returns the last logged policy, or `undefined` without one.
   */
  overrideOf(session: Session): ApprovalPolicy | undefined {
    return this.approvalStateOf(session).policy ?? undefined
  }

  /**
   * The session's approval state: the registered unit's projected value, else
   * the direct log fold for registry-less assemblies.
   * @param session - session whose state is read.
   * @returns the projected `{ policy, turnOpen }` pair.
   */
  private approvalStateOf(session: Session): ApprovalState {
    return this.ctx.get('sessionProjections')?.stateOf(session, 'approvalState') ?? legacyApprovalState(session)
  }

  /**
   * Dispatch the waterfall, contained and raced against the request signal.
   * @param req - the borrowed public request.
   * @param session - the request agent's session used for policy lookup.
   * @returns the normalized closed outcome.
   */
  private async decide(req: ApprovalRequest, session: Session): Promise<ApprovalOutcome> {
    const signal = req.signal === undefined ? this.lifetime.signal : AbortSignal.any([req.signal, this.lifetime.signal])
    if (signal.aborted) return 'cancelled'
    const request = { ...req, signal }
    // The 'never' policy is decided HERE, before any dispatch: a listener
    // registered with `prepend: true` after this service mounts would sit
    // ahead of any gate LISTENER, so a listener-shaped gate cannot keep the
    // documented promise that 'never' rejects deterministically regardless
    // of registration order — only the service's own request path can.
    if (this.effectivePolicy(session) === 'never') return 'rejected'
    // Enter the promise chain BEFORE dispatching: a listener that throws
    // SYNCHRONOUSLY (before its first await) must land in the same rejection
    // path as an async one — `Promise.resolve(call())` would let it escape
    // the containment into the caller.
    const answer: Promise<ApprovalOutcome> = Promise.resolve().then(() => {
      if (signal.aborted) return 'cancelled' as const
      const listeners = this.ctx.events.dispatch('waterfall', [
        scopeTarget(req.agent, req.agent),
        req.interactiveOnly === true || req.userId !== undefined ? 'approval/interactive-request' : 'approval/request',
        request,
      ]) as Array<(
        request: ApprovalRequestEvent,
        next: () => Promise<ApprovalOutcome>,
      ) => Promise<ApprovalOutcome>>
      const next = (): Promise<ApprovalOutcome> => {
        if (signal.aborted) return Promise.resolve('cancelled')
        const listener = listeners.shift()
        return listener === undefined ? Promise.resolve('unavailable') : listener(request, next)
      }
      return next()
    }).then(
      // Normalize a rogue (non-vocabulary) answerer return to the fail-closed
      // outcome instead of leaking it into callers' closed-union switches.
      outcome => OUTCOMES.includes(outcome) ? outcome : 'unavailable',
      // A throwing answerer must fail the QUESTION closed, not the caller's
      // tool call open — the seam contains its callbacks.
      () => 'unavailable',
    )
    return await new Promise<ApprovalOutcome>((resolve) => {
      const onAbort = () => {
        signal.removeEventListener('abort', onAbort)
        resolve('cancelled')
      }
      signal.addEventListener('abort', onAbort, { once: true })
      void answer.then((outcome) => {
        signal.removeEventListener('abort', onAbort)
        // After an abort won the race this resolve is a settled-promise no-op:
        // the late answer is discarded by construction.
        resolve(outcome)
      })
    })
  }
}

export default ApprovalService
