/** Client-safe question, answer, and event types. @module @deepseek-ai/dsh-user-questions/types */

import type { Scoped } from '@deepseek-ai/dsh-scope'
import type { Agent } from '@deepseek-ai/dsh-agent/types'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import type { CollaborationParticipant } from '@deepseek-ai/dsh-collaboration/types'
import type { SessionSeq as AdoptedEventSeq } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-session-projection/types'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { ExecutionScopeId } from '@deepseek-ai/dsh-execution-authority/types'

/** Project-owned business decision identity, scoped to the original root conversation. */
export type ProjectDecisionId = Branded<'ProjectDecisionId'>

/** Catalog choices offered for one question. The original label is still the exact Gateway answer. */
export interface ProjectQuestionChoices {
  kind: string
  questionId: string
  options: readonly {
    label: string
    name: string
    id: Branded<string>
    scope: string
    description: { en: string; zh: string }
  }[]
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** A managed root registered these questions and its original execution scope in its content database. */
    'project-question/opened': {
      decisionId: ProjectDecisionId
      callId: ToolCallId
      questions: readonly AskUserQuestionItem[]
      choices?: ProjectQuestionChoices
      scopeId: ExecutionScopeId
    }
    /** Turn dedicated to continuing work from a previously adopted, uniquely identified answer. */
    'project-question/continuation': {
      decisionId: ProjectDecisionId
      version: number
      adoptedEventSeq: AdoptedEventSeq
      turn: number
    }
  }
}

/** One selectable answer offered to the user. */
export interface AskUserQuestionOption {
  /** User-facing label. */
  label: string
  /** Optional extra context rendered by capable UIs. */
  description?: string
  /** Localized supporting text for a literal choice. It never forms part of the submitted label. */
  displayDescription?: { en: string; [locale: string]: string }
}

/**
 * A caller-declared presentation intent: the question IS this kind of
 * decision, so a UI that recognises the tag may present it as such instead of as a
 * generic option list. Tagged so further intents can be added; a UI that does
 * not know a tag renders the generic flow, and the answer encoding is identical
 * either way — an intent changes presentation only, never the protocol.
 */
export type AskUserQuestionIntent = {
  /** A plan submitted for review: `detail` is the plan markdown `ask()` requires, and the decision approves or declines it. */
  kind: 'plan-review'
  /**
   * The option label that approves the plan; every other option declines it.
   * Named rather than positional so no UI infers the verdict from option order.
   * An `approve` naming no option of its own question is rejected at `ask()`.
   */
  approve: string
  /** Logged tool invocation whose arguments contain the reviewed plan. */
  callId?: ToolCallId
} | {
  /** A blocking permission decision with fixed actions and no free-text answer. */
  kind: 'approval'
  /** Option label granting the scope described by the caller. */
  approve: string
  /** Option label refusing the requested access. */
  reject: string
  /** Optional persistent grant offered only when the caller supports it. */
  always?: string
  /** Metadata for human recognition; the caller admits icon sources, which the UI may load as URLs. Never an authorization identity. */
  subject?: { name: string; icon?: string }
  /** Localized question and limited-grant label; fixed cards own reject/always wording. Option labels remain answer values. */
  display?: {
    question: { en: string; [locale: string]: string }
    detail?: { en: string; [locale: string]: string }
    approve?: { en: string; [locale: string]: string }
  }
}

/** One question in a user-questions request. */
export interface AskUserQuestionItem {
  /** Stable caller-provided question id, echoed in the answer. */
  id: string
  /** The question to display. */
  question: string
  /** Localized heading for a blocking choice with a verbatim preview. Answer labels stay unchanged. */
  displayQuestion?: { en: string; [locale: string]: string }
  /** Optional supporting detail rendered with the question but kept out of option labels. */
  detail?: string
  /** Optional short heading/group label. */
  header?: string
  /** Optional choices the UI can render as a menu. */
  options?: AskUserQuestionOption[]
  /** Whether more than one option may be selected. Defaults to single-select. */
  multiSelect?: boolean
  /** Optional presentation intent for capable UIs; absent asks for the generic option list. */
  intent?: AskUserQuestionIntent
}

/** Answer to one question. */
export interface AskUserQuestionAnswerItem {
  /** The answered question id. */
  id: string
  /** Selected option labels. May accompany custom text for a multi-select question. */
  selected: string[]
  /** Optional free-text "Other" answer. */
  custom?: string
}

/** The human's answer. */
export interface AskUserQuestionAnswer {
  /** Structured answers keyed by question id. */
  answers: AskUserQuestionAnswerItem[]
}

/** `open` while the tool call may still return the answer; `continued` once the answer can only arrive as a new turn. */
export type UserQuestionState = 'open' | 'continued'

/** One unanswered timed `ask_user_question` call reconstructed from the Session log. */
export interface PendingUserQuestion {
  readonly callId: ToolCallId
  readonly questions: readonly AskUserQuestionItem[]
  readonly state: UserQuestionState
}

/**
 * One timed `ask_user_question` call and the answers it settled with: the
 * batch its own result carried when the user answered inside the window,
 * otherwise the batch its late reply carried, because that call's own result
 * recorded the timeout. A transcript row reads what the user finally answered
 * from here, and only a call listed here was a timed one.
 */
export interface SettledUserQuestion {
  /** The settled call. */
  readonly callId: ToolCallId
  /** The recorded batch, one entry per question; empty when the late reply carried none. */
  readonly answers: readonly AskUserQuestionAnswerItem[]
}

/**
 * Both halves of one Session's timed `ask_user_question` state, as every
 * Client reads them. A call made while the blocking legacy tool was in
 * effect appears in neither half.
 */
export interface UserQuestionProjectionView {
  /** Calls that can still take an answer, in ask order. */
  readonly active: readonly PendingUserQuestion[]
  /** Calls an answer settled, in settlement order. */
  readonly settled: readonly SettledUserQuestion[]
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Internal inbox notice for one adopted decision; consumed before model input is claimed. */
    'project-question-notice': { kind: 'project-question-notice'; decisionId: ProjectDecisionId; version: number }
    /**
     * Late reply to a continued `ask_user_question` call, steered into the
     * agent by `dsh-user-questions` as the answer batch (`answered`).
     * `dismissed` has no producer: closing a question panel is a Client-local
     * hide that persists nothing, and an unanswered question ends through its
     * timeout instead. Sessions recorded before that change still carry it, so
     * readers keep both outcomes. Readers preserve the message without this
     * producer. The `userQuestions` projection reads the kind to close the
     * question and record its answers; collaboration context attributes project replies.
     * @persistenceAttribution
     */
    'user-question-reply': {
      kind: 'user-question-reply'
      callId: ToolCallId
      outcome: 'answered' | 'dismissed'
      /** Authenticated project answerer snapshot retained with the reply. */
      participant?: CollaborationParticipant
      /** Project-owned decision version adopted with this exact message. */
      projectDecision?: { id: ProjectDecisionId; version: number }
    }
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Timed questions that remain answerable in this Session, and the ones a late reply settled. */
    userQuestions: UserQuestionProjectionView
  }
}

/** Client-safe payload declared for the user-question answerer waterfall. */
export interface AskUserQuestionRequestEvent {
  /** Questions to display. */
  questions: AskUserQuestionItem[]
  /** Agent identity projected to the corresponding Client Context in transit. */
  agent?: Agent
  /** Cancellation of this question; the service combines caller, service and Agent lifetimes for answerers. */
  signal?: AbortSignal
  /**
   * Tool call the Client card is keyed by. Timed answerers attach to the
   * business wait stream before starting their local countdown.
   */
  wait?: {
    /** Tool call the Client card is keyed by. */
    callId: ToolCallId
    /** True for a foreground wait that requires a Client claim; absent for indefinite waits. */
    timed?: boolean
  }
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * The current project's authenticated execution watch connected or reported a changed decision.
     * Consumers reread the durable decisions under the current Runtime credential.
     * @mode emit
     * @dshScopeScan unsupported — Runtime-wide hint with no Session or Agent identity.
     */
    'project-questions/changed'(): void
    /**
     * Bind displayed choices to a catalog already authorized for this instruction.
     * @param request - owning Agent and original logged questions, which remain unchanged.
     * @mode bail
     */
    'project-questions/choices'(
      this: Scoped<Agent>, request: { agent: Agent; questions: readonly AskUserQuestionItem[] },
    ): ProjectQuestionChoices | undefined
    /**
     * Ask composed answerers for structured user input. Return an answer to
     * claim the request or call `next()` to delegate. Scope-filtered dispatch
     * (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only that agent.
     * @param request - pending user-question request.
     * @mode waterfall
     */
    'user-questions/request'(
      this: Scoped<Agent>,
      request: AskUserQuestionRequestEvent,
      next: () => Promise<AskUserQuestionAnswer>,
    ): Promise<AskUserQuestionAnswer>
  }
}
