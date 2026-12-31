// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { EMPTY_CHAT_SNAPSHOT, EMPTY_CONVERSATION_VIEWS } from '@deepseek-ai/dsh-client-runtime/client'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import {
  createWaterfallRequest, PendingQuestion, planReviewOf, type QuestionComposerProps, type QuestionWait,
} from '../src/client/contract/slots.ts'
import { createQuestionDraftStore } from '../src/client/draft-store.ts'
import { QuestionComposer } from '../src/client/QuestionComposer.tsx'
import { en, zh } from '../src/client/locales.ts'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'

afterEach(() => { cleanup(); vi.restoreAllMocks() })


const SID = 's1' as SessionId

const seatOver = (dict: Record<string, string>, common: Record<string, string>): QuestionComposerProps['t'] =>
  (key => dict[key] ?? common[key] ?? key)

type SessionState = Parameters<Parameters<QuestionComposerProps['useSession']>[0]>[0]
type SessionList = Parameters<Parameters<QuestionComposerProps['useSessions']>[0]>[0]
type WorkspaceState = Parameters<Parameters<QuestionComposerProps['useWorkspaces']>[0]>[0]
type InputState = Parameters<Parameters<QuestionComposerProps['useInput']>[0]>[0]

const sessionState: SessionState = {
  sessionId: SID,
  views: EMPTY_CONVERSATION_VIEWS,
  chat: EMPTY_CHAT_SNAPSHOT,
  nodes: [],
  turnTimings: new Map(),
  turnEnds: new Map(),
  openTurn: undefined,
  partial: null,
  runningCalls: [],
  pending: [],
  pendingSubmissions: [],
  queue: [],
  running: false,
  subagent: null,
  composerPhase: 'active',
  removed: false,
  openState: 'open',
  openError: null,
  hasMore: false,
  loadingOlder: false,
  historyWindowMode: 'live',
  historyDetail: 'conversation',
  promptError: null,
  blank: false,
  lastAgentError: null,
}
const sessionList: SessionList = {
  ids: [SID],
  byId: { [SID]: { id: SID, displayTitle: 'Session', running: false, blank: false, updatedAt: 0 } },
  archivedById: {},
  current: SID,
  phase: 'ready',
  state: 'idle', error: null,
  subagentsByParent: {},
  jobsBySession: {},
  observedJobs: {},
  currentAddress: undefined,
}
const workspaceState: WorkspaceState = {
  items: [],
  archivedSessionIds: [],
  pinnedSessionIds: [],
  state: 'idle',
  phase: 'ready',
  error: null,
  baselinesReady: true,
  recentWorkspaceId: undefined,
}
const inputState: InputState = {
  draft: '',
  imageIds: [],
  documentIds: [],
  draftRev: 0,
  phase: 'plain',
  occurrences: [],
  queue: [],
}

const questionDraftStore = createQuestionDraftStore().create(SID)

/** Framework standard-kit stubs: the panel consumes only the locale seat. */
const kit: Omit<QuestionComposerProps, 'matched'> = {
  useQuestionCard: () => { throw new Error('plan review does not read question card state') },
  resolveText: text => text.zh ?? text.en,
  appendToDraft: () => false,
  renderSlot: () => null,
  SessionProvider: () => null,
  interactions: [],
  session: sessionState,
  sessionId: SID,
  useSession: selector => selector(sessionState),
  useSessions: selector => selector(sessionList),
  useWorkspaces: selector => selector(workspaceState),
  usePanelInfo: selector => selector({ activePanelId: null }),
  useRemoteAccess: () => true,
  useProjection: (() => undefined),
  useInput: selector => selector(inputState),
  inputActions: {
    setDraft: () => { throw new Error('unused') },
    addImages: () => false,
    removeImage: () => { throw new Error('unused') },
    pruneImages: () => { throw new Error('unused') },
    addDocuments: () => false,
    removeDocument: () => { throw new Error('unused') },
    pruneDocuments: () => { throw new Error('unused') },
    captureInsertion: () => ({ start: 0, end: 0, draftRev: 0 }),
    insertText: () => false,
    submit: () => { throw new Error('unused') },
  },
  useStore: selector => selector(questionDraftStore.getSnapshot()),
  actions: questionDraftStore.actions,
  t: seatOver(zh, commonZh),
}

const PLAN = '# Ship the picker\n\n- read the store\n- render the rows\n'

/** The plan-mode request shape: one question, the plan as detail, approve named. */
const questions = (): QuestionWait['questions'] => [{
  id: 'plan-review',
  header: 'Plan review',
  question: 'Approve this plan and leave plan mode?',
  detail: PLAN,
  options: [
    { label: 'Approve', description: 'Leave plan mode; the plan is carried out from the next step.' },
    { label: 'Keep planning', description: 'Stay in plan mode; feedback goes back to the model.' },
  ],
  intent: { kind: 'plan-review', approve: 'Approve' },
}]

/** Pending waterfall fixture with observable Client response methods. */
function wait(items: QuestionWait['questions'] = questions()) {
  const carrier = new PendingQuestion(SID, items)
  const request = createWaterfallRequest(undefined, undefined, (channel) => { carrier.detachWaterfall(channel) })
  carrier.attachWaterfall(request.channel)
  const answer = vi.spyOn(carrier, 'answer')
  const cancel = vi.spyOn(carrier, 'dismiss')
  void request.result.catch(() => {})
  return { carrier, answer, cancel }
}

const decision = (label: string) => ({ answers: [{ id: 'plan-review', selected: [label] }] })

describe('planReviewOf', () => {
  it('narrows a plan-review request to its decision, options included', () => {
    expect(planReviewOf(questions())).toEqual({
      id: 'plan-review',
      question: 'Approve this plan and leave plan mode?',
      plan: PLAN,
      approve: { label: 'Approve', description: 'Leave plan mode; the plan is carried out from the next step.' },
      decline: { label: 'Keep planning', description: 'Stay in plan mode; feedback goes back to the model.' },
    })
  })

  it('retains the logged invocation so the review can reopen its exact plan', () => {
    const question = questions()[0]!
    const callId = 'plan-call' as ToolCallId
    const review = planReviewOf([{
      ...question,
      intent: { kind: 'plan-review', approve: 'Approve', callId },
    }])
    expect(review).toEqual({ ...planReviewOf([question]), callId })
  })

  it('leaves the decline absent when the asker offered approve alone', () => {
    const [question] = questions()
    const review = planReviewOf([{ ...question as object, options: [{ label: 'Approve' }] } as never])
    expect(review?.approve).toEqual({ label: 'Approve' })
    expect(review === undefined ? true : 'decline' in review).toBe(false)
  })

  it.each([
    ['a batch of more than one question', () => [...questions(), ...questions()]],
    ['no intent at all', () => [{ ...questions()[0] as object, intent: undefined }]],
    ['an intent without the plan as detail', () => [{ ...questions()[0] as object, detail: undefined }]],
    ['an intent whose approve names no option', () => [{
      ...questions()[0] as object, intent: { kind: 'plan-review', approve: 'Ship it' },
    }]],
    ['an intent with no options at all', () => [{ ...questions()[0] as object, options: undefined }]],
    // Two buttons cannot send a third label or a combination, and the generic
    // flow can: an intent never costs the user a reachable answer.
    ['a third option the card could not offer', () => [{
      ...questions()[0] as object,
      options: [{ label: 'Approve' }, { label: 'Keep planning' }, { label: 'Start over' }],
    }]],
    ['a multi-select decision', () => [{ ...questions()[0] as object, multiSelect: true }]],
  ])('declines %s, leaving the request to the generic flow', (_case, build) => {
    expect(planReviewOf(build() as never)).toBeUndefined()
  })

  it('declines an empty batch, which the generic flow reports as such', () => {
    expect(planReviewOf([])).toBeUndefined()
  })
})

describe('PlanReviewPanel', () => {
  it('passes distinct pending request identities to the preview action for unlogged reviews', () => {
    const rendered = vi.fn<(key: string, owner: unknown) => void>()
    const renderSlot: QuestionComposerProps['renderSlot'] = (key, owner) => { rendered(key, owner); return null }
    const first = wait()
    const second = wait()
    const view = render(<QuestionComposer matched={first.carrier} {...kit} renderSlot={renderSlot} />)
    expect(rendered).toHaveBeenLastCalledWith('conversation.plan-review.actions', {
      review: planReviewOf(first.carrier.questions), requestKey: first.carrier.key,
    })
    view.rerender(<QuestionComposer matched={second.carrier} {...kit} renderSlot={renderSlot} />)
    expect(rendered).toHaveBeenLastCalledWith('conversation.plan-review.actions', {
      review: planReviewOf(second.carrier.questions), requestKey: second.carrier.key,
    })
    expect(first.carrier.key).not.toBe(second.carrier.key)
    expect(first.answer).not.toHaveBeenCalled()
    expect(second.answer).not.toHaveBeenCalled()
  })
  it('shows the plan title and summary above two review actions', () => {
    const { carrier } = wait()
    render(<QuestionComposer matched={carrier} {...kit} />)

    expect(document.querySelector('[data-plan-review-key]')?.getAttribute('data-plan-review-key')).toBe(carrier.key)
    expect(screen.getByText(zh['plan.header'])).toBeTruthy()
    expect(document.querySelector('[data-plan-review-key] [data-state="warning"]')).not.toBeNull()
    expect(screen.getByRole('heading', { name: 'Ship the picker' })).toBeTruthy()
    expect(screen.getByText('read the store')).toBeTruthy()
    expect(screen.getAllByRole('button')).toHaveLength(2)
    expect(screen.queryByText('render the rows')).toBeNull()
    expect(screen.getByRole('group', { name: zh['plan.header'] }).tabIndex).toBe(0)
    // The question text stays as the card's accessible name rather than a title
    // that reads like a test item.
    expect(screen.getByLabelText('Approve this plan and leave plan mode?')).toBeTruthy()
    // No pager, no numbered options, no skip, no custom answer.
    expect(screen.queryByText('1 / 1')).toBeNull()
    expect(screen.queryByRole('radio')).toBeNull()
    expect(screen.queryByText(zh['action.skip'])).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('extracts a plain summary and keeps a heading-only plan compact', () => {
    const question = questions()[0]!
    const detail = '# **Release** plan\n\nReview the [changes](https://example.com) before **shipping**.\n\n## Steps\n- Build'
    const { carrier } = wait([{ ...question, detail }])
    const view = render(<QuestionComposer matched={carrier} {...kit} />)
    expect(screen.getByRole('heading', { name: 'Release plan' })).toBeTruthy()
    expect(screen.getByText('Review the changes before shipping.')).toBeTruthy()
    expect(screen.queryByRole('link')).toBeNull()
    const onlyTitle = wait([{ ...question, detail: '# Plan without a summary' }])
    view.rerender(<QuestionComposer matched={onlyTitle.carrier} {...kit} />)
    expect(screen.getByRole('heading', { name: 'Plan without a summary' })).toBeTruthy()
    expect(document.querySelector('[data-plan-review-key] p')).toBeNull()
    const paragraph = wait([{ ...question, detail: 'A single paragraph plan.' }])
    view.rerender(<QuestionComposer matched={paragraph.carrier} {...kit} />)
    expect(screen.getAllByText('A single paragraph plan.')).toHaveLength(1)
  })

  it('answers with the asker\'s approve label and keeps its description as the tooltip', () => {
    const { carrier, answer } = wait()
    render(<QuestionComposer matched={carrier} {...kit} />)

    const approve = screen.getByRole('button', { name: zh['plan.approve'] })
    expect(approve.getAttribute('title')).toBe('Leave plan mode; the plan is carried out from the next step.')
    fireEvent.click(approve)
    expect(answer).toHaveBeenCalledWith(decision('Approve'))
    expect(document.querySelector('[data-plan-review-key] [data-state="ongoing"]')).not.toBeNull()
    expect(document.querySelector('[data-plan-review-key] section')?.getAttribute('aria-busy')).toBe('true')
    // One-shot: every action locks until the host's resolved frame lands.
    expect(approve.hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('button', { name: zh['plan.discuss'] }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(approve)
    expect(answer).toHaveBeenCalledTimes(1)
  })


  it('dismisses the request so the composer returns for a plain message', () => {
    const { carrier, cancel, answer } = wait()
    render(<QuestionComposer matched={carrier} {...kit} />)

    fireEvent.click(screen.getByRole('button', { name: zh['plan.discuss'] }))
    expect(cancel).toHaveBeenCalledWith()
    expect(answer).not.toHaveBeenCalled()
  })

  it('omits the tooltip for an option carrying no description', () => {
    const { carrier } = wait([{
      ...questions()[0] as object,
      options: [{ label: 'Approve' }, { label: 'Keep planning' }],
    }] as never)
    render(<QuestionComposer matched={carrier} {...kit} />)

    expect(screen.getByRole('button', { name: zh['plan.approve'] }).hasAttribute('title')).toBe(false)
  })

  it('hides the decline action when the asker offered approve alone', () => {
    const { carrier } = wait([{
      ...questions()[0] as object, options: [{ label: 'Approve' }],
    }] as never)
    render(<QuestionComposer matched={carrier} {...kit} />)

    expect(screen.queryByRole('button', { name: zh['plan.decline'] })).toBeNull()
    expect(screen.getByRole('button', { name: zh['plan.approve'] })).toBeTruthy()
  })

  it('re-arms the actions and says why when the decision does not land', async () => {
    const diagnostics = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { carrier, answer } = wait()
    answer.mockRejectedValue(new Error('question response rejected: not-pending'))
    render(<QuestionComposer matched={carrier} {...kit} />)

    fireEvent.click(screen.getByRole('button', { name: zh['plan.approve'] }))
    const failure = await screen.findByText(zh['error.decision'])
    expect(failure.getAttribute('role')).toBe('status')
    expect(screen.queryByText('question response rejected: not-pending')).toBeNull()
    expect(diagnostics).toHaveBeenCalledWith('[ui-user-questions] Plan decision was not confirmed.', expect.objectContaining({ message: 'question response rejected: not-pending' }))
    // Re-armed for the retry: a lost click must not leave a dead card.
    expect(screen.getByRole('button', { name: zh['plan.approve'] }).hasAttribute('disabled')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: zh['plan.approve'] }))
    expect(answer).toHaveBeenCalledTimes(2)
    await screen.findByText(zh['error.decision'])
    expect(diagnostics).toHaveBeenCalledTimes(2)
  })

  it('keeps non-Error diagnostics out of the localized decision failure', async () => {
    const diagnostics = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { carrier, cancel } = wait()
    cancel.mockRejectedValue('socket gone')
    render(<QuestionComposer matched={carrier} {...kit} />)

    fireEvent.click(screen.getByRole('button', { name: zh['plan.discuss'] }))
    expect(await screen.findByText(zh['error.decision'])).toBeTruthy()
    expect(screen.queryByText('socket gone')).toBeNull()
    expect(diagnostics).toHaveBeenCalledWith('[ui-user-questions] Plan decision was not confirmed.', 'socket gone')
  })

  it('distinguishes an accepted Remote decision from a failed local panel withdrawal', async () => {
    const diagnostics = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const carrier = new PendingQuestion(SID, questions(), 'plan-review-rpc-defense' as ToolCallId)
    const answer = vi.fn(async () => true)
    const hide = vi.fn(() => { throw new Error('local seat withdrawal failed') })
    carrier.attachRpc({ answer })
    carrier.attachSeat({ hide })
    carrier.setState('continued')
    render(<QuestionComposer matched={carrier} {...kit} />)
    fireEvent.click(screen.getByRole('button', { name: zh['plan.approve'] }))
    const feedback = await screen.findByText(zh['status.sent'])
    expect(feedback.getAttribute('role')).toBe('status')
    expect(answer).toHaveBeenCalledExactlyOnceWith(decision('Approve'))
    expect(hide).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: zh['plan.approve'] }).hasAttribute('disabled')).toBe(false)
    expect(screen.queryByText('local seat withdrawal failed')).toBeNull()
    expect(diagnostics).toHaveBeenCalledWith('[ui-user-questions] The accepted plan review panel could not close.', expect.objectContaining({ message: 'local seat withdrawal failed' }))
  })

  it('carries the same decision surface in English', () => {
    const { carrier } = wait()
    render(<QuestionComposer matched={carrier} {...kit} t={seatOver(en, commonEn)} />)

    expect(screen.getByText('Plan review')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Refuse' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Request changes' })).toBeTruthy()
  })
})
