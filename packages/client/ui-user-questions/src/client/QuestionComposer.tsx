import {
  useEffect, useMemo, useRef, useState,
  type ChangeEvent, type FocusEvent, type KeyboardEvent,
} from 'react'
import clsx from 'clsx'
import {
  Button, IconCheckOutline16, IconChevronDownOutline14, IconChevronLeftOutline14,
  IconChevronRightOutline14, IconChevronUpOutline14, IconCloseOutline16,
  IconEditOutline16, MarkdownText,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { planReviewOf, type QuestionAnswer, type QuestionCardSnapshot, type QuestionComposerProps } from './contract/slots.ts'
import type { ProjectQuestionChoices } from '@deepseek-ai/dsh-user-questions/types'
import type { PendingQuestion } from './contract/slots.ts'
import type { QuestionDraftAnswer, QuestionDraftProgress } from './draft-store.ts'
import { answerBlockText } from './question-reply.ts'
import { PlanReviewPanel } from './PlanReviewPanel.tsx'
import css from './QuestionComposer.module.css'

/** Feedback follows locale changes; original transport errors belong in diagnostics. */
type Feedback = { key: 'error.incomplete' | 'error.unanswered' | 'error.unavailable' | 'error.resubmit' | 'error.submit' | 'error.dismiss' | 'status.sent' }

/** A removed card can remain mounted until the composer seat updates. */
const REMOVED_CARD: QuestionCardSnapshot = {
  state: 'open', waitState: 'counting', countdown: undefined, channel: 'none', closed: true,
}

/**
 * Split the conventional recommendation suffix without changing the answer value.
 * @param label - Original option label from the question.
 * @returns Display label plus recommendation state.
 */
export function parseRecommendedLabel(label: string): { label: string; recommended: boolean } {
  const suffix = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i
  return suffix.test(label)
    ? { label: label.replace(suffix, ''), recommended: true }
    : { label, recommended: false }
}

/** Only a marked first choice is an implicit draft; the user still submits it. */
function recommendedFirstOption(question: PendingQuestion['questions'][number]): string | undefined {
  if (question.intent?.kind === 'approval' || question.options?.[0]?.displayDescription) return
  const label = question.options?.[0]?.label
  return label !== undefined && parseRecommendedLabel(label).recommended ? label : undefined
}

/** Accept persisted progress only when it still describes this question batch. */
function isQuestionDraftProgress(value: unknown, questionCount: number): value is QuestionDraftProgress {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const progress = value as Record<string, unknown>
  if (typeof progress.index !== 'number' || !Number.isInteger(progress.index)
    || progress.index < 0 || progress.index >= questionCount
    || !Array.isArray(progress.drafts) || progress.drafts.length !== questionCount
    || (progress.wait !== undefined && progress.wait !== 'editing' && progress.wait !== 'waiting')) return false
  return progress.drafts.every((item: unknown) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return false
    const draft = item as Record<string, unknown>
    return Array.isArray(draft.selected) && draft.selected.every((label: unknown) => typeof label === 'string')
      && typeof draft.custom === 'string' && typeof draft.skipped === 'boolean'
  })
}

/** Return whether a text-field key event belongs to an active IME composition. */
function isComposing(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
  // keyCode 229 is the legacy IME-composition signal engines emit without isComposing.
  return event.nativeEvent.isComposing || Reflect.get(event.nativeEvent, 'keyCode') === 229
}

/** The free-text answer field shared by both question variants. */
interface AnswerFieldProps {
  /** Visual variant: the custom row's inline column or the optionless question's framed block. */
  variant: 'inline' | 'block'
  /** Current draft text. */
  value: string
  /** Empty-field prompt. */
  placeholder: string
  /** Whether a submission in flight has frozen the field. */
  disabled: boolean
  /** Whether this field takes focus on mount. */
  autoFocus?: boolean
  /** Called when the field takes focus. */
  onFocus?: () => void
  /** Called with each edit of the draft. */
  onChange: (event: ChangeEvent<HTMLTextAreaElement>) => void
  /** Called with each key press, before the browser's own handling. */
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void
}

/**
 * Auto-growing free-text answer: a textarea, so a long answer soft-wraps and
 * Shift+Enter breaks a line, over a hidden mirror that owns the height.
 *
 * The mirror renders the draft plus a trailing newline in normal flow and so
 * sizes the grid row (counting rows by '\n' cannot see soft wraps); the
 * textarea shares that one cell and stretches to it, and `rows={1}` keeps the
 * control's own intrinsic height out of the row sizing so the mirror alone
 * decides. Past the mirror's cap the textarea scrolls itself — it is the only
 * scrollport in the stack, there being no second glyph layer to keep aligned.
 * Mirror and textarea MUST share font, line-height, padding and wrapping rules
 * or the two heights diverge.
 *
 * @param props - visual variant, draft text, and the field's event handlers.
 * @returns The mirrored auto-growing field.
 */
function AnswerField(props: AnswerFieldProps) {
  return (
    <div className={clsx(css.field, props.variant === 'inline' ? css.customInline : css.customBlock)}>
      <div aria-hidden className={css.fieldMirror}>{`${props.value}\n`}</div>
      <textarea
        autoFocus={props.autoFocus}
        className={css.fieldInput}
        value={props.value}
        disabled={props.disabled}
        rows={1}
        placeholder={props.placeholder}
        onFocus={props.onFocus}
        onChange={props.onChange}
        onKeyDown={props.onKeyDown}
      />
    </div>
  )
}

/**
 * Composer takeover router. Generic-question drafts live in this entry's
 * Session-scoped Slot store, keyed by the pending carrier, so a strict Session
 * entry remount restores the same request without exposing it to another one.
 *
 * One takeover, two presentations: a request that declares a presentation intent this
 * package renders uses that presentation (a plan review is one decision over one
 * plan, not a question set), and every other request takes the generic flow.
 * The routing lives here, at the one entry that owns the composer seat, so
 * neither presentation can claim a request the other is already rendering.
 *
 * @param props - the selector-matched pending question carrier plus the framework standard kit.
 * @returns The question flow, or the intent's own surface, for this request.
 */
export function QuestionComposer(props: QuestionComposerProps) {
  const question = props.matched
  const review = useMemo(() => planReviewOf(question.questions), [question])
  return review === undefined
    ? (
      <QuestionFlow
        key={question.key}
        pending={question}
        active={props.active !== false}
        t={props.t}
        resolveText={props.resolveText}
        useStore={props.useStore}
        useQuestionCard={props.useQuestionCard}
        actions={props.actions}
        appendToDraft={props.appendToDraft}
      />
    )
    : <PlanReviewPanel key={question.key} pending={question} review={review} t={props.t} renderSlot={props.renderSlot} />
}

type QuestionFlowProps =
  { pending: PendingQuestion; active: boolean }
  & Pick<QuestionComposerProps, 't' | 'resolveText' | 'useStore' | 'useQuestionCard' | 'actions' | 'appendToDraft'>

function sameSelection(selected: readonly string[], initial: readonly string[] | undefined): boolean {
  return selected.length === initial?.length && selected.every((label, index) => label === initial[index])
}

// A recommendation belongs to the presentation unless stripping it would merge distinct options.
function submittedLabel(question: PendingQuestion['questions'][number], label: string): string {
  if (question.intent?.kind === 'approval' || question.options?.some(o => o.label === label && o.displayDescription)) return label
  const clean = parseRecommendedLabel(label).label
  return clean.trim() === '' || (question.options ?? []).some(option =>
    option.label !== label && parseRecommendedLabel(option.label).label === clean) ? label : clean
}

function recordedLabel(question: PendingQuestion['questions'][number], value: string): string {
  const options = question.options ?? []
  return options.find(option => option.label === value)?.label
    ?? options.find(option => submittedLabel(question, option.label) === value)?.label
    ?? value
}

/** A custom answer replaces a single choice and supplements a multi-selection. */
function submittedAnswer(
  question: PendingQuestion['questions'][number],
  draft: QuestionDraftAnswer,
  preserveLabels = false,
): QuestionAnswer['answers'][number] {
  if (draft.skipped) return { id: question.id, selected: [] }
  const custom = draft.custom.trim()
  return {
    id: question.id,
    selected: custom === '' || question.multiSelect === true ? draft.selected.map(label => preserveLabels ? label : submittedLabel(question, label)) : [],
    ...(custom === '' ? {} : { custom }),
  }
}

/** Keep completed questions and edited answers, excluding untouched suggestions and skipped questions. */
function keptAnswersText(
  questions: PendingQuestion['questions'],
  progress: Pick<QuestionDraftProgress, 'index' | 'drafts'>,
  initial: readonly QuestionDraftAnswer[],
  t: QuestionFlowProps['t'],
): string {
  return questions.flatMap((question, index) => {
    // An unsubmitted permission choice must never become a message in the chat draft.
    if (question.intent?.kind === 'approval') return []
    const draft = progress.drafts[index] as QuestionDraftAnswer
    const changed = draft.custom.trim() !== '' || !sameSelection(draft.selected, initial[index]?.selected)
    if (index >= progress.index && !changed) return []
    const answer = submittedAnswer(question, draft)
    const values = answer.custom === undefined ? answer.selected : [...answer.selected, answer.custom]
    return values.length === 0 ? [] : [answerBlockText(question, values, t)]
  }).join('\n\n')
}

function QuestionFlow({ pending, active, t, resolveText, useStore, useQuestionCard, actions, appendToDraft }: QuestionFlowProps) {
  const questions = pending.questions
  // A read-only card built from a settled call's transcript: the same panel
  // over the recorded answers, with nothing left to submit.
  const review = pending.review
  const initialDrafts = useMemo<QuestionDraftAnswer[]>(() => {
    // Recorded answers echo the question ids rather than their order.
    const recorded = new Map((review ?? []).map(answer => [answer.id, answer]))
    return questions.map((item) => {
      const answer = recorded.get(item.id)
      const custom = answer?.custom ?? ''
      const recommended = review === undefined ? recommendedFirstOption(item) : undefined
      return {
        selected: answer === undefined && recommended !== undefined ? [recommended]
          : (answer?.selected ?? []).map(label => recordedLabel(item, label)),
        custom,
        // A recorded answer with no selection and no custom text was skipped.
        skipped: answer !== undefined && answer.selected.length === 0 && custom === '',
      }
    })
  }, [questions, review])
  const stored = useStore(state => state.progressByRequest[pending.key])
  const validStored = isQuestionDraftProgress(stored, questions.length) ? stored : undefined
  // A review card renders the record itself, so a draft its live card left
  // behind can never surface as an answer; only the page position is restored.
  const storedProgress = review === undefined ? validStored : undefined
  const index = validStored?.index ?? 0
  const drafts = storedProgress?.drafts ?? initialDrafts
  const restoredWait = storedProgress?.wait
    ?? (storedProgress?.drafts.some((item, itemIndex) =>
      !sameSelection(item.selected, initialDrafts[itemIndex]?.selected) || item.custom !== '' || item.skipped) === true
      ? 'editing' : undefined)
  const [busy, setBusy] = useState<'answer' | 'cancel' | null>(null)
  const [error, setError] = useState<Feedback | null>(null)
  const card = useQuestionCard(pending.key, snapshot => snapshot ?? REMOVED_CARD)
  const canSubmit = card.channel !== 'none'
  // A waterfall submission is only "sent": the gateway drops an outcome that
  // arrives after another Client settled the event, without telling anyone.
  // The draft therefore survives until the projection closes the card, and a
  // card that flips to continued while a submission is in flight re-arms the
  // controls so the same draft can go through the Remote path.
  const sentVia = useRef<'waterfall' | null>(null)
  useEffect(() => {
    if (sentVia.current !== 'waterfall' || card.state !== 'continued') return
    sentVia.current = null
    setBusy(null)
    setError({ key: 'error.resubmit' })
  }, [card.state])
  useEffect(() => {
    if (card.closed && !pending.withdrawn()) actions.clear(pending.key)
  }, [actions, card.closed, pending])
  // A Session remount keeps the question draft. Only an authoritative close
  // ends the request, even if two panels were showing the same question.
  const progressRef = useRef({ index, drafts })
  useEffect(() => { progressRef.current = { index, drafts } }, [index, drafts])
  useEffect(() => () => {
    if (!pending.snapshot().closed || !pending.withdrawn()) return
    const text = keptAnswersText(questions, progressRef.current, initialDrafts, t)
    pending.recoverAnswers(() => { if (text !== '') appendToDraft(text) })
    actions.clear(pending.key)
  }, [actions, appendToDraft, initialDrafts, pending, questions, t])
  useEffect(() => {
    actions.prune(pending.liveKeys())
  }, [actions, pending])
  const waitDisposition = useRef<'editing' | 'waiting' | undefined>(restoredWait)
  useEffect(() => {
    if (waitDisposition.current === 'waiting') pending.takeTime()
    if (waitDisposition.current === 'editing') pending.engage()
  }, [pending])
  const replaceProgress = (nextIndex: number, nextDrafts: QuestionDraftAnswer[]): void => {
    setError(null)
    progressRef.current = { index: nextIndex, drafts: nextDrafts }
    actions.replace(pending.key, {
      index: nextIndex,
      drafts: nextDrafts,
      ...(waitDisposition.current === undefined ? {} : { wait: waitDisposition.current }),
    })
  }

  const takeTime = (): void => {
    waitDisposition.current = 'waiting'
    pending.takeTime()
    replaceProgress(index, drafts)
  }

  const engage = (): void => {
    if (waitDisposition.current !== undefined) return
    waitDisposition.current = 'editing'
    pending.engage()
  }

  const answerSurface = useRef<HTMLDivElement>(null)
  const focusAnswerSurface = (event: FocusEvent<HTMLDivElement>): void => {
    if (!event.currentTarget.contains(event.relatedTarget)) pending.holdFocus()
  }

  const blurAnswerSurface = (event: FocusEvent<HTMLDivElement>): void => {
    if (!event.currentTarget.contains(event.relatedTarget)) pending.releaseFocus()
  }

  useEffect(() => {
    const release = (): void => { pending.releaseFocus() }
    const refocus = (): void => {
      if (waitDisposition.current === 'editing') {
        pending.engage()
        return
      }
      if (answerSurface.current?.contains(document.activeElement) === true) pending.holdFocus()
    }
    const visibilityChanged = (): void => { if (document.hidden) release(); else refocus() }
    window.addEventListener('blur', release)
    window.addEventListener('focus', refocus)
    document.addEventListener('visibilitychange', visibilityChanged)
    return () => {
      release()
      window.removeEventListener('blur', release)
      window.removeEventListener('focus', refocus)
      document.removeEventListener('visibilitychange', visibilityChanged)
    }
  }, [pending])

  const dismissFlow = (): void => {
    // A tool-call-keyed panel only leaves the seat; nothing is sent and nothing
    // is persisted, and the tool call row brings it back.
    if (pending.dismissal === 'hide') {
      void pending.dismiss()
      return
    }
    if (!canSubmit) {
      setError({ key: 'error.unavailable' })
      return
    }
    setBusy('cancel')
    setError(null)
    sentVia.current = 'waterfall'
    void pending.dismiss()
      .catch((cause: unknown) => {
        sentVia.current = null
        setBusy(null)
        console.warn('[ui-user-questions] Question cancellation was not confirmed.', cause)
        setError({ key: 'error.dismiss' })
      })
  }

  const send = (answer: QuestionAnswer): void => {
    setBusy('answer')
    setError(null)
    // The external-store render can lag the carrier as a timed call continues.
    // Read the channel used by answer() in this same event turn.
    const channel = pending.snapshot().channel
    sentVia.current = channel === 'waterfall' ? 'waterfall' : null
    void pending.answer(answer)
      .then(() => {
        if (channel !== 'rpc') return
        sentVia.current = null
        setBusy(null)
        setError(null)
        void pending.dismiss().catch((cause: unknown) => {
          console.warn('[ui-user-questions] The accepted answer panel could not close.', cause)
          setError({ key: 'status.sent' })
        })
      })
      .catch((cause: unknown) => {
        sentVia.current = null
        setBusy(null)
        console.warn('[ui-user-questions] Question submission was not confirmed.', cause)
        setError({ key: 'error.submit' })
      })
  }

  return (
    <QuestionForm
      requestKey={pending.key} questions={questions} progress={{ index, drafts }} t={t} resolveText={resolveText}
      replaceProgress={replaceProgress} send={send} dismissFlow={dismissFlow} busy={busy} error={error?.key}
      composer={{ active, pending, card, engage, takeTime, answerSurface, focusAnswerSurface, blurAnswerSurface }}
    />
  )
}

interface FormProps extends Pick<QuestionFlowProps, 't' | 'resolveText'> {
  requestKey: string
  questions: PendingQuestion['questions']
  choices?: ProjectQuestionChoices | undefined
  progress: QuestionDraftProgress
  replaceProgress: (index: number, drafts: QuestionDraftAnswer[]) => void
  send: (answer: QuestionAnswer) => void
  dismissFlow: () => void
  busy: 'answer' | 'cancel' | null
  error?: Feedback['key'] | 'project.invalid' | undefined
  composer?: Pick<QuestionFlowProps, 'active' | 'pending'> & {
    card: QuestionCardSnapshot
    engage: () => void
    takeTime: () => void
    answerSurface: React.RefObject<HTMLDivElement | null>
    focusAnswerSurface: (event: FocusEvent<HTMLDivElement>) => void
    blurAnswerSurface: (event: FocusEvent<HTMLDivElement>) => void
  }
}

/**
 * Render one editable or recorded question batch. The caller owns drafts and submission.
 * @param props - Composer waits or an inline project question with its own answer authority.
 * @returns The question card and its navigation controls.
 */
export function QuestionForm({
  requestKey, questions, choices, progress: { index, drafts }, t, resolveText, replaceProgress, send, dismissFlow, busy, error, composer,
}: FormProps) {
  const card = composer?.card
  const canSubmit = card?.channel !== 'none'
  const review = composer?.pending.review
  const locked = busy !== null || review !== undefined
  const [validation, setError] = useState<Feedback | null>(null)
  const feedback = validation?.key ?? error
  const closeLabel = !composer ? 'project.hide' : composer.pending.dismissal === 'hide' ? 'nav.close' : 'nav.cancel'
  const markdownLabels = useMemo(() => ({
    code: {
      copyLabel: t('copy'), copiedLabel: t('copied'),
      toolbarLabels: { codeLabel: t('codeBlock.title'), wrapLabel: t('codeBlock.wrap'), unwrapLabel: t('codeBlock.unwrap') },
    },
    footnotes: t('markdown.footnotes'),
  }), [t])
  // The countdown belongs to the carrier, not to this component: the user can
  // close the panel and reopen it from the tool call row, and a timer that died
  // with the mount would leave the tool call waiting past its deadline.
  const countdown = card?.countdown
  // Collapsed to the header strip so the conversation above stays readable
  // while the user decides; answer drafts live in the Session store above.
  const [minimized, setMinimized] = useState(false)
  // The free-form textarea autofocuses on first presentation; re-expanding a
  // collapsed question must not steal focus from the expand toggle back into
  // the input, so focus is granted once per question index.
  const focusedQuestions = useRef(new Set<number>())
  // Every navigation write stays in bounds and drafts mirrors questions 1:1.
  // oxlint-disable-next-line typescript/no-non-null-assertion
  const question = questions[index]!
  // oxlint-disable-next-line typescript/no-non-null-assertion
  const draft = drafts[index]!
  const hasOptions = (question.options?.length ?? 0) > 0
  const approval = question.intent?.kind === 'approval' ? question.intent : undefined
  const copy = approval?.display
  const headingText = copy?.question ?? question.displayQuestion
  const previewLayout = approval !== undefined || headingText !== undefined
  const detail = copy?.detail === undefined ? question.detail : resolveText(copy.detail)
  const optionText = (label: string) => {
    if (!approval) return parseRecommendedLabel(label)
    const text = label === approval.reject ? t('approval.reject')
      : label === approval.always ? t('approval.always')
        : label === approval.approve && copy?.approve ? resolveText(copy.approve) : label
    return { label: text, recommended: false }
  }

  const updateDraft = (
    update: (current: QuestionDraftAnswer) => QuestionDraftAnswer,
    nextIndex = index,
  ): void => {
    composer?.engage()
    const nextDrafts = drafts.map((item, itemIndex) => itemIndex === index ? update(item) : item)
    replaceProgress(nextIndex, nextDrafts)
    setError(null)
  }

  const choose = (label: string): void => {
    updateDraft((current) => {
      if (question.multiSelect === true) {
        const selected = current.selected.includes(label)
          ? current.selected.filter(item => item !== label)
          : [...current.selected, label]
        return { ...current, selected, skipped: false }
      }
      return { selected: [label], custom: '', skipped: false }
    }, question.multiSelect !== true && index < questions.length - 1 ? index + 1 : index)
  }

  const answered = (item: QuestionDraftAnswer): boolean =>
    item.selected.length > 0 || item.custom.trim() !== ''

  const completed = (item: QuestionDraftAnswer): boolean => answered(item) || item.skipped

  const submitDrafts = (values: QuestionDraftAnswer[]): void => {
    const missing = values.findIndex(item => !completed(item))
    if (missing >= 0) {
      replaceProgress(missing, values)
      setError({ key: 'error.incomplete' })
      return
    }
    if (!canSubmit) {
      setError({ key: 'error.unavailable' })
      return
    }
    setError(null)
    send({ answers: questions.map((item, itemIndex) =>
      submittedAnswer(item, values[itemIndex] as QuestionDraftAnswer, composer === undefined)) })
  }

  const continueFlow = (): void => {
    if (!answered(draft)) {
      setError({ key: 'error.unanswered' })
      return
    }
    if (index < questions.length - 1) {
      replaceProgress(index + 1, drafts)
      setError(null)
      return
    }
    submitDrafts(drafts)
  }

  // Shared by the inline custom field and the optionless one: a multi-select
  // draft retains checked labels, while a single-select custom answer replaces
  // its selection. Enter continues the flow, Shift+Enter breaks a line.
  const draftCustom = (event: ChangeEvent<HTMLTextAreaElement>): void => {
    const value = event.target.value
    updateDraft(current => ({
      ...current,
      selected: question.multiSelect === true ? current.selected : [],
      custom: value,
      skipped: false,
    }))
  }

  const continueFromCustom = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || event.shiftKey || isComposing(event)) return
    event.preventDefault()
    continueFlow()
  }

  const skipQuestion = (): void => {
    composer?.engage()
    const nextDrafts = drafts.map((item, itemIndex) => itemIndex === index
      ? { selected: [], custom: '', skipped: true }
      : item)
    replaceProgress(index < questions.length - 1 ? index + 1 : index, nextDrafts)
    setError(null)
    if (index < questions.length - 1) {
      return
    }
    submitDrafts(nextDrafts)
  }

  const heading = (
    <div className={css.headingBlock}>
      {question.header !== undefined && <div className={css.eyebrow}>{question.header}</div>}
      <h2 className={css.title} id={`question-${requestKey}-${String(index)}`}>
        {headingText === undefined ? question.question : resolveText(headingText)}
      </h2>
    </div>
  )
  return (
    <div className={composer ? css.frame : css.inlineFrame} data-question-key={requestKey}>
      <section
        className={clsx(css.card, previewLayout && css.approval, minimized && css.cardMinimized)}
        aria-labelledby={`question-${requestKey}-${String(index)}`}
      >
        <header className={css.header}>
          {!previewLayout && heading}
          <div className={css.headerActions}>
            {card && countdown !== undefined && card.waitState !== 'waiting' && card.waitState !== 'editing' && card.waitState !== 'continued' && (
              <span className={css.waitStatus}>
                {t(countdown.running ? 'wait.countdown' : 'wait.paused', {
                  seconds: Math.ceil(countdown.remainingMs / 1000),
                })}
              </span>
            )}
            {card && countdown !== undefined && card.waitState !== 'waiting' && card.waitState !== 'editing' && card.waitState !== 'continued' && (
              <Button variant="outline" className={css.waitButton} onClick={composer.takeTime}>
                {t('wait.takeTime')}
              </Button>
            )}
            {card?.state === 'continued' && <span className={css.waitStatus}>{t('wait.continued')}</span>}
            {/* A held or frozen countdown says so; a request that never carried
                one waits silently, as the blocking question always has. */}
            {card && countdown !== undefined && (card.waitState === 'waiting' || card.waitState === 'editing') && (
              <span className={css.waitStatus}>{t('wait.held')}</span>
            )}
            {review !== undefined && <span className={css.waitStatus}>{t('review.status')}</span>}
            <button
              type="button" className={css.iconButton}
              aria-label={t(minimized ? 'nav.maximize' : 'nav.minimize')}
              title={t(minimized ? 'nav.maximize' : 'nav.minimize')}
              aria-expanded={!minimized}
              disabled={busy !== null}
              onClick={() => { setMinimized(current => !current) }}
            >
              {minimized ? <IconChevronUpOutline14 /> : <IconChevronDownOutline14 />}
            </button>
            <button
              type="button" className={css.iconButton}
              aria-label={t(closeLabel)}
              title={t(closeLabel)}
              disabled={busy !== null} onClick={dismissFlow}
            >
              <IconCloseOutline16 />
            </button>
          </div>
          {previewLayout && heading}
        </header>

        {!minimized && (
          <>
            <div
              ref={composer?.answerSurface}
              className={css.body}
              data-question-scroll
              onFocusCapture={composer?.focusAnswerSurface}
              onBlurCapture={composer?.blurAnswerSurface}
            >
              {detail !== undefined && (
                <div className={clsx(css.detail, headingText && !copy?.detail && css.preview)}>
                  {previewLayout ? detail : <MarkdownText text={detail} labels={markdownLabels} />}
                </div>
              )}
              <div className={css.options} role={question.multiSelect === true ? 'group' : 'radiogroup'}>
                {(question.options ?? []).map((option, optionIndex) => {
                  const selected = draft.selected.includes(option.label)
                  const bound = choices?.questionId === question.id ? choices.options.find(item => item.label === option.label) : undefined
                  const localized = bound?.description ?? option.displayDescription
                  const display = localized ? { label: bound?.name ?? option.label, recommended: false } : optionText(option.label)
                  const description = localized ? resolveText(localized) : option.description
                  return (
                    <button
                      type="button" key={`${option.label}-${String(optionIndex)}`}
                      className={clsx(css.option, selected && question.multiSelect !== true && css.optionSelected)}
                      role={question.multiSelect === true ? 'checkbox' : 'radio'}
                      aria-checked={selected}
                      aria-label={display.label}
                      disabled={locked}
                      onClick={() => { choose(option.label) }}
                    >
                      {question.multiSelect === true
                        ? (
                          <span className={clsx(css.checkbox, selected && css.checkboxChecked)} aria-hidden="true">
                            {selected && <IconCheckOutline16 size={12} />}
                          </span>
                        )
                        : <span className={css.number} aria-hidden={previewLayout ? true : undefined}>{optionIndex + 1}</span>}
                      <span className={css.optionCopy}>
                        <span className={css.optionLine}>
                          <span className={css.optionLabel}>{display.label}</span>
                          {display.recommended && (
                            <span className={css.badge}>{t('option.recommended')}</span>
                          )}
                          {description !== undefined && (
                            <span className={css.description}>{description}</span>
                          )}
                        </span>
                      </span>
                    </button>
                  )
                })}

                {review !== undefined && draft.skipped && (
                  <p className={css.reviewNote}>{t('review.skipped')}</p>
                )}

                {/* A review card keeps the free-text field only when the
                    recorded answer used it; an empty disabled box with a
                    placeholder would read as somewhere to type. */}
                {!approval && (review === undefined || draft.custom !== '') && (hasOptions
                  ? (
                    <div className={clsx(css.customRow, draft.custom !== '' && css.customRowActive)}>
                      {question.multiSelect === true
                        ? (
                          <span
                            className={clsx(css.checkbox, draft.custom !== '' && css.checkboxChecked)}
                            aria-hidden="true"
                          >
                            {draft.custom !== '' && <IconCheckOutline16 size={12} />}
                          </span>
                        )
                        : (
                          <span className={css.number} aria-hidden="true">
                            <IconEditOutline16 size={12} />
                          </span>
                        )}
                      <AnswerField
                        variant="inline"
                        value={draft.custom}
                        disabled={locked}
                        placeholder={t('custom.placeholder')}
                        onChange={draftCustom}
                        onKeyDown={continueFromCustom}
                      />
                    </div>
                  )
                  : (
                    <AnswerField
                      // A missing countdown does not imply an indefinite request:
                      // a timed request can still be awaiting its claim's first frame.
                      autoFocus={composer?.active === true && canSubmit && countdown === undefined
                        && !locked && !focusedQuestions.current.has(index)}
                      variant="block"
                      value={draft.custom}
                      disabled={locked}
                      placeholder={t('custom.placeholder')}
                      onFocus={() => { focusedQuestions.current.add(index) }}
                      onChange={draftCustom}
                      onKeyDown={continueFromCustom}
                    />
                  ))}
              </div>
            </div>

            <footer className={css.footer}>
              <div className={css.pager}>
                <button
                  type="button" className={css.iconButton} aria-label={t('nav.prev')}
                  disabled={index === 0 || busy !== null}
                  onClick={() => { replaceProgress(index - 1, drafts); setError(null) }}
                >
                  <IconChevronLeftOutline14 />
                </button>
                <span className={css.progress}>{index + 1} / {questions.length}</span>
                <button
                  type="button" className={css.iconButton} aria-label={t('nav.next')}
                  disabled={index === questions.length - 1 || busy !== null}
                  onClick={() => { replaceProgress(index + 1, drafts); setError(null) }}
                >
                  <IconChevronRightOutline14 />
                </button>
              </div>
              <div className={css.feedback} role="status">
                {feedback && t(feedback)}
              </div>
              {/* A review card has nothing to send: the pager alone walks the record. */}
              {review === undefined && (
                <div className={css.footerActions}>
                  {composer && !approval && (
                    <Button variant="outline" disabled={busy !== null} onClick={skipQuestion}>
                      {t('action.skip')}
                    </Button>
                  )}
                  <Button
                    variant="primary"
                    disabled={busy !== null || !answered(draft) || (index === questions.length - 1 && !canSubmit)}
                    onClick={continueFlow}
                  >
                    {busy === 'answer'
                      ? t('submitting')
                      : index === questions.length - 1 ? t('submit') : t('action.next')}
                  </Button>
                </div>
              )}
            </footer>
          </>
        )}
      </section>
    </div>
  )
}
