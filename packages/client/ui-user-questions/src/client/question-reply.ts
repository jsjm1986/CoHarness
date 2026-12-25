/** Late-reply conversation node: the steered `user-question-reply` message projected as question and answer pairs. */
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-runtime/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { isAppendSurfaceEvent } from '@deepseek-ai/dsh-session/surface'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-user-questions/types'

/** One asked question as echoed in the reply payload. */
export interface QuestionReplyQuestion {
  readonly id: string
  readonly question: string
  readonly detail?: string
  readonly header?: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: boolean
}

/** One structured answer as echoed in the reply payload. */
export interface QuestionReplyAnswer {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

/** Presentation data of one late reply. */
export interface QuestionReplyData {
  readonly callId: string
  /** Whether the user answered the pending questions or dismissed them. */
  readonly outcome: 'answered' | 'dismissed'
  readonly questions: readonly QuestionReplyQuestion[]
  readonly answers: readonly QuestionReplyAnswer[]
  /** Model-facing text, shown when the payload is unreadable. */
  readonly text: string
  readonly time: number
}

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ChatNodeDataMap {
    /** Late answer to a continued question. */
    'question-reply': QuestionReplyData
  }
}

interface QuestionReplyState extends QuestionReplyData {
  readonly seq: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read the question and answer pairs out of the reply text at the conversation boundary.
 * @param text - Model-facing JSON payload of the steered message.
 * @returns The pairs, or empty lists when the payload is unreadable.
 */
export function replyPairsOf(text: string): Pick<QuestionReplyData, 'questions' | 'answers'> {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    // A reply whose text is not JSON renders as its raw text.
    void error
    return { questions: [], answers: [] }
  }
  if (!isRecord(value) || !Array.isArray(value.questions)) {
    return { questions: [], answers: [] }
  }
  const questions: QuestionReplyQuestion[] = []
  for (const question of value.questions) {
    if (!isRecord(question) || typeof question.id !== 'string' || typeof question.question !== 'string') continue
    questions.push({
      id: question.id,
      question: question.question,
      ...(typeof question.detail === 'string' ? { detail: question.detail } : {}),
      ...(typeof question.header === 'string' ? { header: question.header } : {}),
      ...(Array.isArray(question.options)
        ? { options: question.options.flatMap((option) => {
          if (!isRecord(option) || typeof option.label !== 'string') return []
          return [{ label: option.label, ...(typeof option.description === 'string' ? { description: option.description } : {}) }]
        }) }
        : {}),
      ...(typeof question.multiSelect === 'boolean' ? { multiSelect: question.multiSelect } : {}),
    })
  }
  const answers: QuestionReplyAnswer[] = []
  for (const answer of Array.isArray(value.answers) ? value.answers : []) {
    if (!isRecord(answer) || typeof answer.id !== 'string' || !Array.isArray(answer.selected)) continue
    answers.push({
      id: answer.id,
      selected: answer.selected.filter((item): item is string => typeof item === 'string'),
      ...(typeof answer.custom === 'string' ? { custom: answer.custom } : {}),
    })
  }
  return { questions, answers }
}

/**
 * Answer values of one question in display order: the selected option labels
 * followed by a non-blank custom answer.
 * @param data - Projected reply holding the recorded answers.
 * @param id - Question id to read.
 * @returns The values, empty when the user skipped that question.
 */
export function replyAnswerValues(data: QuestionReplyData, id: string): string[] {
  const answer = data.answers.find(item => item.id === id)
  const custom = answer?.custom?.trim() ?? ''
  return [...(answer?.selected ?? []), ...(custom === '' ? [] : [custom])]
}

/**
 * Format one answer for clipboard copies and unfinished composer drafts.
 * @param question - Question whose heading introduces the answer.
 * @param values - Submitted labels and free text, empty for a skipped question.
 * @param t - Translator for the answer and skipped labels.
 * @returns Heading and answer on separate lines.
 */
export function answerBlockText(
  question: QuestionReplyQuestion,
  values: readonly string[],
  t: PropsLocale<'question'>['t'],
): string {
  const heading = question.header && question.header !== question.question
    ? `${question.header} — ${question.question}`
    : question.question
  const answer = values.length === 0
    ? t('reply.skipped')
    : `${t('reply.answerLabel')}${values.join(', ')}`
  return `${heading}\n${answer}`
}

/**
 * Clipboard text of one late reply: every question with the answer the user
 * gave, in the layout the open bubble shows, without the options nobody chose.
 * The text does not depend on whether the bubble is open.
 * @param data - Projected reply to copy.
 * @param t - Bound `question` namespace translator owning the answer labels.
 * @returns One block per question, or the model-facing text when the payload was unreadable.
 */
export function replyClipboardText(data: QuestionReplyData, t: PropsLocale<'question'>['t']): string {
  if (data.questions.length === 0) return data.text
  const dismissed = data.outcome === 'dismissed'
  return data.questions.map(question =>
    answerBlockText(question, dismissed ? [] : replyAnswerValues(data, question.id), t)).join('\n\n')
}

/** The durable source of a late reply, read without depending on the merged source union. */
function replySource(
  message: UserMessage,
): { callId: string; outcome: QuestionReplyData['outcome'] } | null {
  const source = message.source as { kind?: unknown; callId?: unknown; outcome?: unknown }
  return source.kind === 'user-question-reply' && typeof source.callId === 'string'
    ? { callId: source.callId, outcome: source.outcome === 'dismissed' ? 'dismissed' : 'answered' }
    : null
}

/** Late-reply projection owned by the questions UI. */
export const questionReplyDefinition: ConversationNodeDefinition<QuestionReplyState> = {
  kind: 'user-question-reply',
  target: 'chat',
  match: (event) => {
    if (event.type !== 'user/message') return null
    // The append guard re-widens to the full SurfaceEvent union, so the
    // member-narrowed data is captured first.
    const message = event.data
    return isAppendSurfaceEvent(event) && replySource(message) !== null
      ? { id: String(message.id), role: 'start' }
      : null
  },
  start: (_context, match) => {
    if (match.event.type !== 'user/message') throw new Error('user-question-reply start requires user/message')
    const event = match.event
    const block = event.data.content.find(item => item.type === 'text')
    const text = block?.text ?? ''
    const source = replySource(event.data)
    return {
      seq: event.seq,
      time: event.time,
      callId: source?.callId ?? '',
      outcome: source?.outcome ?? 'answered',
      text,
      ...replyPairsOf(text),
    }
  },
  update: context => context.state,
  buildViewNode: (context) => {
    if (context.state === undefined) return null
    const { seq, ...data } = context.state
    return {
      key: context.key,
      kind: 'question-reply',
      id: context.id,
      target: 'chat',
      anchorSeq: seq,
      location: context.start?.location ?? { kind: 'unresolved' },
      visibility: 'visible',
      data,
    }
  },
}
