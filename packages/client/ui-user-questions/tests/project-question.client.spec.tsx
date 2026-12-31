// @vitest-environment jsdom
import type { ComponentProps } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { clientSessionKey, EMPTY_CHAT_SNAPSHOT, ProjectUiPolicyRuntime, type ConversationMatch, type ConversationSnapshot, type SessionRuntimeTarget, type TurnLocation } from '@deepseek-ai/dsh-client-runtime/client'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { SessionSeq, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session/types'
import { en } from '../src/client/locales.ts'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { projectQuestionAddress, projectQuestionDefinition } from '../src/client/project-question.ts'
import { projectDecision } from '../src/client/project-decision.ts'
import { ProjectQuestionView } from '../src/client/ProjectQuestionView.tsx'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })
const english = () => 'en'
const original = 'review#7' as SessionId
type Props = ComponentProps<typeof ProjectQuestionView>
const question: Props['node'] = {
  key: 'release', id: 'release', kind: 'project-question', target: 'chat', anchorSeq: 4, visibility: 'visible',
  location: { kind: 'session' }, data: { decisionId: 'release', callId: 'ask', questions: [{ id: 'window', question: 'Which window?' }] },
}
function questionProps(policy: ProjectUiPolicyRuntime, latest = () => 4, language = english): Props {
  const props: Partial<Props> = {
    resolveText: text => text.en, t: makeTranslate(en, commonEn), address: projectQuestionAddress(original, owner, language),
    useProjectPolicy: bindSnapshotSelector(policy),
    useSession: (select) => {
      const chat: ConversationSnapshot['chat'] = { ...EMPTY_CHAT_SNAPSHOT, timeline: { ...EMPTY_CHAT_SNAPSHOT.timeline, turnOrder: [latest()] } }
      return select({ chat } as ConversationSnapshot)
    },
    node: { ...question, location: { kind: 'turn', turn: { turn: 4 } as TurnLocation } },
  }
  return props as Props
}
const owner = { kind: 'project', projectId: 5,
  runtimeId: '10000000-0000-4000-8000-000000000001' as NonNullable<SessionRuntimeTarget['runtimeId']>,
  nodeId: '20000000-0000-4000-8000-000000000001' as NonNullable<SessionRuntimeTarget['nodeId']> } satisfies SessionRuntimeTarget
type Opening = SessionEvent<'project-question/opened'>
const opening: Opening = { type: 'project-question/opened', seq: SessionSeq(4), time: 100,
  data: { decisionId: 'release' as Opening['data']['decisionId'], callId: ToolCallId('ask'),
    questions: [{ id: 'window', question: 'Which window?' }], scopeId: 'scope-1' as Opening['data']['scopeId'] } }
const match = { event: opening, role: 'start', view: undefined, location: { kind: 'session' } } as const satisfies ConversationMatch

it('locates a recorded project question before its tool result is available', () => {
  expect(projectQuestionDefinition.match(opening)).toEqual({ id: 'release', role: 'start' })
  const unrelated: SessionEvent<'turn/start'> = { type: 'turn/start', seq: opening.seq, time: opening.time, data: { turn: 1 } }
  expect(projectQuestionDefinition.match(unrelated)).toBeNull()
  const data = projectQuestionDefinition.start({} as never, match, {} as never)
  expect(data).toEqual({ decisionId: 'release', callId: 'ask', questions: [{ id: 'window', question: 'Which window?' }] })
  const choices: NonNullable<Opening['data']['choices']> = {
    kind: 'preset', questionId: 'window', options: [{ label: 'A', name: 'Morning', scope: 'project',
      id: 'morning' as NonNullable<Opening['data']['choices']>['options'][number]['id'], description: { en: 'Morning', zh: '上午' } }],
  }
  const event: Opening = { ...opening, data: { ...opening.data, choices } }
  expect(projectQuestionDefinition.start({} as never, { ...match, event }, {} as never)).toEqual({ ...data, choices })
  expect(() => projectQuestionDefinition.start({} as never, { ...match, event: unrelated }, {} as never)).toThrow('opening event')
  expect(projectQuestionDefinition.update({ state: data } as never, match)).toBe(data)
  expect(projectQuestionDefinition.buildViewNode!({ state: undefined, start: match } as never)).toBeNull()
  expect(projectQuestionDefinition.buildViewNode!({ state: data, start: undefined } as never)).toBeNull()
  expect(projectQuestionDefinition.buildViewNode!({ state: data, start: match, id: 'release', key: 'k' } as never))
    .toMatchObject({ data, anchorSeq: 4, location: match.location })
})

it('encodes an original Session and call only for its exact project allocation', () => {
  const key = clientSessionKey(owner, original)
  const address = projectQuestionAddress(key, owner, english)!
  const url = new URL(address('decision/#', 'ask?one', 7), 'https://example.test')
  expect(Object.fromEntries(url.searchParams)).toEqual({ dshTarget: 'project:5', dshRuntime: owner.runtimeId, dshNode: owner.nodeId,
    dshPrincipal: '7', decisionId: 'decision/#', callId: 'ask?one', sessionId: original, dshLang: 'en' })
  expect(projectQuestionAddress(key, undefined, english)).toBeUndefined()
  expect(projectQuestionAddress(key, { kind: 'project', projectId: 5, runtimeId: owner.runtimeId }, english)).toBeUndefined()
  expect(projectQuestionAddress(original, owner, english)!('q', 'c', 7)).toContain('review%237')
  expect(projectQuestionAddress(original, { kind: 'personal' }, english)).toBeUndefined()
  expect(projectQuestionAddress(original, { kind: 'project', projectId: 5 }, english)).toBeUndefined()
  expect(projectQuestionAddress(original, undefined, english)).toBeUndefined()
})


const choices = [{ id: 'window', question: 'Which window?', options: [{ label: 'Monday (recommended)' }, { label: 'Tuesday' }] }]
const open = { sessionId: original, decisionId: 'release', callId: 'ask', state: 'open', version: 1, historical: false, canAnswer: true, canWithdraw: false, canVoid: false, continuation: 'pending' }
const policyWithUser = () => {
  const policy = new ProjectUiPolicyRuntime()
  policy.setVerifiedAccountId(7)
  return policy
}
function panel(policy: ProjectUiPolicyRuntime, latest = () => 4) {
  const props = questionProps(policy, latest)
  return <ProjectQuestionView {...props} node={{ ...props.node, data: { ...props.node.data, questions: choices } }} />
}

it('opens current project choices in the standard card without an iframe, a skip or a second answer route', async () => {
  const policy = policyWithUser()
  const request = vi.fn(async () => Response.json({ decisions: [open] }))
  vi.stubGlobal('fetch', request)
  let latest = 4
  const view = render(panel(policy, () => latest))
  const choice = await screen.findByRole('radio', { name: 'Monday' })
  expect(view.container.querySelector('iframe')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Skip' })).toBeNull()
  fireEvent.click(choice)
  fireEvent.click(screen.getByRole('button', { name: 'Close decision' }))
  expect(screen.queryByRole('radio')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'View or answer decision' }))
  expect((await screen.findByRole('radio', { name: 'Monday' })).getAttribute('aria-checked')).toBe('true')
  expect(request).toHaveBeenCalledTimes(2)
  act(() => { policy.setVerifiedAccountId(8) })
  expect(screen.queryByRole('radio')).toBeNull()
  latest++
  view.rerender(panel(policy, () => latest))
  expect(screen.getByText('Which window?')).toBeTruthy()
})

it('only restores a draft after confirming its account, call, editable version and current access', async () => {
  const policy = policyWithUser()
  let row = open
  vi.stubGlobal('fetch', async () => Response.json({ decisions: [row] }))
  function reconnect(id: number) {
    act(() => { policy.setVerifiedAccountId(undefined) })
    expect(screen.queryByRole('textbox')).toBeNull()
    act(() => { policy.setVerifiedAccountId(id) })
  }
  render(panel(policy))
  const input = async () => screen.findByRole<HTMLTextAreaElement>('textbox')
  fireEvent.change(await input(), { target: { value: 'Monday' } })
  reconnect(7)
  expect((await input()).value).toBe('Monday')
  row = { ...row, version: 2 }
  reconnect(7)
  expect((await input()).value).toBe('')
  fireEvent.change(await input(), { target: { value: 'Later' } })
  reconnect(8)
  expect((await input()).value).toBe('')
  fireEvent.change(await input(), { target: { value: 'Private' } })
  row = { ...row, canAnswer: false }
  reconnect(8)
  await screen.findByText('View only')
  expect(screen.queryByRole('textbox')).toBeNull()
  row = { ...row, canAnswer: true }
  reconnect(8)
  expect((await input()).value).toBe('')
  row = { ...row, callId: 'different' }
  reconnect(8)
  await screen.findByText(/question is unavailable/)
  expect(screen.queryByRole('radio')).toBeNull()
})

const east = 'Dispatch East — in use (occupied)'
type ChoiceId = NonNullable<Props['node']['data']['choices']>['options'][number]['id']
const west = 'Dispatch West — available'

function identityQuestion(data: Props['node']['data']) {
  return {
    ...data, questions: [{ id: 'identity', question: 'Choose a profile', options: [{ label: east }, { label: west }, { label: 'Cancel' }] }],
    choices: { kind: 'browser-profile', questionId: 'identity', options: [
      { label: east, name: 'Dispatch East', scope: 'system', id: '10000000-0000-4000-8000-000000000001' as ChoiceId,
        description: { en: 'In use', zh: '使用中' } },
      { label: west, name: 'Dispatch West', scope: 'system', id: '10000000-0000-4000-8000-000000000002' as ChoiceId,
        description: { en: 'Available', zh: '空闲' } },
    ] },
  }
}

it('shows only the catalog name and translated status but submits the exact recorded project label', async () => {
  const request = vi.fn<(_url: string, init: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(Response.json({ decisions: [open] }))
    .mockResolvedValueOnce(Response.json({ error: 'stale-version' }, { status: 409 }))
  vi.stubGlobal('fetch', request)
  const props = questionProps(policyWithUser())
  const data = identityQuestion(props.node.data)
  render(<ProjectQuestionView {...props} node={{ ...props.node, data }} />)
  fireEvent.click(await screen.findByRole('radio', { name: 'Dispatch East' }))
  expect(screen.getByText('In use')).toBeTruthy()
  expect(screen.queryByText(/occupied/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
  await screen.findByText(/question changed/)
  const body = request.mock.calls[1]?.[1].body
  if (typeof body !== 'string') throw new Error('Expected a JSON request')
  expect(JSON.parse(body)).toMatchObject({ answers: [{ id: 'identity', selected: [east] }] })
})

it('checks an ambiguous submission only on request, preserving its id, original labels and expected version', async () => {
  const posts: string[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get('x-dsh-expected-principal-id')).toBe('7')
    expect(url).toContain('dshRuntime=' + owner.runtimeId)
    if (!init.body) return Response.json({ decisions: [open] })
    if (typeof init.body !== 'string') throw new Error('Expected a JSON request')
    const body = init.body
    posts.push(body)
    if (posts.length === 1) throw new Error('lost response')
    return Response.json({ decision: mine,
      receipt: { decisionId: 'release', version: 2, actorUserId: 7, state: 'received', submissionId: (JSON.parse(body) as { operationId: string }).operationId } })
  })
  render(panel(policyWithUser()))
  fireEvent.click(await screen.findByRole('radio', { name: 'Monday' }))
  fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
  await screen.findByText(/Submission not confirmed/)
  expect(posts).toHaveLength(1)
  expect(JSON.parse(posts[0]!)).toMatchObject({ sessionId: original, expectedVersion: 1, answers: [{ id: 'window', selected: ['Monday (recommended)'] }] })
  fireEvent.click(screen.getByRole('button', { name: 'Check receipt' }))
  await screen.findByText(/Waiting for the original conversation/)
  expect(posts).toEqual([posts[0], posts[0]])
  expect(screen.queryByText(/Your answer was received/)).toBeNull()
  expect(screen.queryByRole('radio')).toBeNull()
})

it.each([
  [403, 'forbidden', /question is unavailable/],
  [409, 'account-changed', /question is unavailable/],
  [409, 'stale-version', /question changed/],
] as const)('closes a rejected draft without replaying it on %s %s', async (status, error, message) => {
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ decisions: [open] }))
    .mockResolvedValueOnce(Response.json({ error }, { status }))
  vi.stubGlobal('fetch', request)
  render(panel(policyWithUser()))
  fireEvent.click(await screen.findByRole('radio', { name: 'Tuesday' }))
  fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
  await screen.findByText(message)
  expect(screen.queryByRole('radio')).toBeNull()
  expect(screen.queryByText('Check receipt')).toBeNull()
  expect(request).toHaveBeenCalledTimes(2)
})

it('leaves a malformed receipt closed and shows the latest review state on explicit refresh', async () => {
  const row = { ...open, version: 2, state: 'adopted', canAnswer: false, continuation: 'needs-review' }
  const receipt = { actorUserId: 7, version: 2 }
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ decisions: [{ ...row, answer: receipt }] }))
    .mockResolvedValueOnce(Response.json({ decisions: [{ ...row, answer: {
      ...receipt, answers: [{ id: 'window', selected: ['Tuesday'] }],
    } }] })))
  render(panel(policyWithUser()))
  await screen.findByText(/Could not load/)
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  await screen.findByText(/Check permissions and task progress/)
  expect(screen.getByText('Tuesday')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Submit' })).toBeNull()
  expect(screen.queryByRole('radio')).toBeNull()
})

const latestAnswer = {
  ...open, state: 'received', canAnswer: false, version: 4,
  answer: { version: 4, actorUserId: 8, actorDisplayName: 'Kai', answers: [{ id: 'window', selected: ['Tuesday'] }] },
}
const mine = {
  ...latestAnswer, version: 2, canWithdraw: true,
  answer: { version: 2, actorUserId: 7, answers: [{ id: 'window', selected: ['Monday (recommended)'] }] },
}

it.each([{ ...open, version: 3 }, latestAnswer])('confirms the original answer separately from version $version on a manual check', async (decision) => {
  const policy = policyWithUser()
  const posts: string[] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (!init.body) return Response.json({ decisions: [open] })
    if (typeof init.body !== 'string') throw new Error('Expected a JSON request')
    posts.push(init.body)
    if (posts.length === 1) throw new Error('lost response')
    return Response.json({ decision, receipt: {
      decisionId: 'release', submissionId: (JSON.parse(init.body) as { operationId: string }).operationId,
      version: 2, actorUserId: 7, state: 'received',
    } })
  })
  render(panel(policy))
  fireEvent.click(await screen.findByRole('radio', { name: 'Monday' }))
  fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Check receipt' }))
  if (decision.version === 3) {
    expect((await screen.findByRole('radio', { name: 'Monday' })).getAttribute('aria-checked')).toBe('false')
  } else {
    await screen.findByText('Receipt · Version 4 · Kai')
    expect(screen.getByText('Tuesday')).toBeTruthy()
    expect(screen.queryByRole('radio')).toBeNull()
  }
  expect(posts).toEqual([posts[0], posts[0]])
  expect(screen.queryByText('Withdraw answer')).toBeNull()
  expect(screen.getByText('Your answer was received at version 2. Current version ' + String(decision.version) + '.')).toBeTruthy()
  act(() => { policy.setVerifiedAccountId(8) })
  expect(screen.queryByText(/Your answer was received/)).toBeNull()
  await screen.findByRole('radio', { name: 'Tuesday' })
})

it('confirms a withdrawal even when another member has already answered the reopened question', async () => {
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (!init.body) return Response.json({ decisions: [mine] })
    if (typeof init.body !== 'string') throw new Error('Expected a JSON request')
    return Response.json({ decision: latestAnswer, receipt: {
      decisionId: 'release', submissionId: (JSON.parse(init.body) as { operationId: string }).operationId,
      version: 3, actorUserId: 7, state: 'open',
    } })
  })
  render(panel(policyWithUser()))
  fireEvent.click(await screen.findByText('Withdraw answer'))
  await screen.findByText('Receipt · Version 4 · Kai')
  expect(screen.getByText('Your withdrawal was recorded at version 3. Current version 4.')).toBeTruthy()
  expect(screen.queryByText('Withdraw answer')).toBeNull()
})

it.each([{ version: 4 }, { actorUserId: 8 }, { state: 'open' }, { submissionId: 'another' }, { decisionId: 'other' }])(
  'keeps a mismatched acknowledgement uncertain for %o', async (override) => {
    const request = vi.fn(async (_url: string, init: RequestInit) => {
      if (!init.body) return Response.json({ decisions: [open] })
      if (typeof init.body !== 'string') throw new Error('Expected a JSON request')
      return Response.json({ decision: latestAnswer, receipt: {
        decisionId: 'release', submissionId: (JSON.parse(init.body) as { operationId: string }).operationId,
        version: 2, actorUserId: 7, state: 'received', ...override,
      } })
    })
    vi.stubGlobal('fetch', request)
    render(panel(policyWithUser()))
    fireEvent.click(await screen.findByRole('radio', { name: 'Tuesday' }))
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    await screen.findByText(/Submission not confirmed/)
    expect(screen.getByText('Check receipt')).toBeTruthy()
    expect(screen.queryByText(/Receipt · Version/)).toBeNull()
    expect(request).toHaveBeenCalledTimes(2)
  },
)

it.each([open, mine])('shows the review requirement without hiding allowed controls on $state', async (row) => {
  vi.stubGlobal('fetch', async () => Response.json({ decisions: [{ ...row, continuation: 'needs-review' }] }))
  render(panel(policyWithUser()))
  if (row.state === 'open') await screen.findByRole('radio', { name: 'Monday' })
  else await screen.findByText('Withdraw answer')
  expect(screen.getByText('Check permissions and task progress.')).toBeTruthy()
  expect(screen.queryByText(/Waiting for the original conversation/)).toBeNull()
})

it('keeps a historical answer readable without announcing pending work', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ decisions: [{ ...latestAnswer, historical: true }] }))
  render(panel(policyWithUser()))
  await screen.findByText('Receipt · Version 4 · Kai')
  expect(screen.getByText('View only')).toBeTruthy()
  expect(screen.queryByText(/Waiting for the original conversation/)).toBeNull()
})

it('drops stale withdrawal controls when a new turn follows a manually reopened answer', async () => {
  const policy = policyWithUser()
  const received = { ...open, state: 'received', canAnswer: false, canWithdraw: true, version: 2 }
  let latest = 4
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ decisions: [open] }))
    .mockResolvedValueOnce(Response.json({ decisions: [received] }))
    .mockResolvedValueOnce(Response.json({ decisions: [{ ...received, state: 'adopted', canWithdraw: false, continuation: 'completed' }] })))
  const view = render(panel(policy, () => latest))
  await screen.findByRole('radio', { name: 'Tuesday' })
  fireEvent.click(screen.getByRole('button', { name: 'Close decision' }))
  const reopen = () => { fireEvent.click(screen.getByRole('button', { name: 'View or answer decision' })) }
  reopen()
  await screen.findByText('Withdraw answer')
  latest++
  view.rerender(panel(policy, () => latest))
  expect(screen.queryByText('Withdraw answer')).toBeNull()
  reopen()
  await screen.findByText(/Used in the original conversation.*Completed/)
  expect(screen.queryByText('Withdraw answer')).toBeNull()
})

it.each(['pending', 'needs-review', 'completed'])('shows adoption without tracking a recovered historical continuation in state %s', async (continuation) => {
  const historical = { ...latestAnswer, state: 'adopted', historical: true, continuation }
  vi.stubGlobal('fetch', async () => Response.json({ decisions: [historical] }))
  render(panel(policyWithUser()))
  await screen.findByText('Receipt · Version 4 · Kai')
  expect(screen.getByRole('status').textContent).toBe('Used in the original conversation · View only')
  expect(screen.queryByText('Withdraw answer')).toBeNull()
  expect(screen.queryByRole('radio')).toBeNull()
})

it.each(['open', 'received', 'old answer'])('accepts a same-version withdrawal only with a reopened question and no answer in %s', async (state) => {
  const posts: string[] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (!init.body) return Response.json({ decisions: [mine] })
    if (typeof init.body !== 'string') throw new Error('Expected a JSON request')
    posts.push(init.body)
    const decision = { ...open, version: 3, state: state === 'received' ? state : 'open', ...(state === 'old answer' && { answer: mine.answer }) }
    return Response.json({ decision, receipt: {
      decisionId: 'release', submissionId: (JSON.parse(init.body) as { operationId: string }).operationId,
      version: 3, actorUserId: 7, state: 'open',
    } })
  })
  render(panel(policyWithUser()))
  fireEvent.click(await screen.findByText('Withdraw answer'))
  if (state === 'open') {
    await screen.findByRole('radio', { name: 'Monday' })
    expect(screen.queryByText(/Your withdrawal was recorded/)).toBeNull()
    expect(screen.queryByText(/Receipt · Version/)).toBeNull()
  } else {
    await screen.findByText('Check receipt')
    expect(screen.queryByText('Withdraw answer')).toBeNull()
    expect(screen.queryByRole('radio')).toBeNull()
  }
  expect(posts).toHaveLength(1)
  const operationId: unknown = expect.any(String)
  expect(JSON.parse(posts[0] ?? '')).toEqual({ sessionId: original, expectedVersion: 2, operationId })
})

it.each([
  { version: 1 }, { state: 'open' }, { answer: { ...mine.answer, actorUserId: 8 } },
  { answer: { ...mine.answer, version: 1 } }, { answer: undefined }, { callId: 'different' },
])('leaves a contradictory acknowledgement open for an explicit check with %o', async (override) => {
  const request = vi.fn(async (_url: string, init: RequestInit) => {
    if (!init.body) return Response.json({ decisions: [open] })
    if (typeof init.body !== 'string') throw new Error('Expected a JSON request')
    return Response.json({ decision: { ...mine, ...override }, receipt: {
      decisionId: 'release', submissionId: (JSON.parse(init.body) as { operationId: string }).operationId,
      version: 2, actorUserId: 7, state: 'received',
    } })
  })
  vi.stubGlobal('fetch', request)
  render(panel(policyWithUser()))
  fireEvent.click(await screen.findByRole('radio', { name: 'Monday' }))
  fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
  await screen.findByText('Check receipt')
  expect(screen.queryByText('Withdraw answer')).toBeNull()
  expect(request).toHaveBeenCalledTimes(2)
})

it.each(['received', 'adopted'])('recognizes the same answer version after a fast transition to %s', async (state) => {
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (!init.body) return Response.json({ decisions: [open] })
    if (typeof init.body !== 'string') throw new Error('Expected a JSON request')
    return Response.json({ decision: { ...mine, state, canWithdraw: state === 'received' }, receipt: {
      decisionId: 'release', submissionId: (JSON.parse(init.body) as { operationId: string }).operationId,
      version: 2, actorUserId: 7, state: 'received',
    } })
  })
  render(panel(policyWithUser()))
  fireEvent.click(await screen.findByRole('radio', { name: 'Monday' }))
  fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
  await screen.findByText('Receipt · Version 2 · 7')
  expect(screen.queryByText(/Your answer was received/)).toBeNull()
  expect(!!screen.queryByText('Withdraw answer')).toBe(state === 'received')
})

it('does not request a decision without its original call address', async () => {
  const request = vi.fn()
  vi.stubGlobal('fetch', request)
  const address = '/account/project-handoff?decisionId=release&sessionId=review&dshPrincipal=7'
  expect(await projectDecision(address, new AbortController().signal)).toBe('denied')
  expect(request).not.toHaveBeenCalled()
})

it('rejects an invalid permission response and allows a member to retry an unavailable read', async () => {
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ decisions: [{ ...open, canWithdraw: 'false' }] }))
    .mockResolvedValueOnce(Response.json({}, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ decisions: [open] }))
  vi.stubGlobal('fetch', request)
  render(panel(policyWithUser()))
  await screen.findByText(/Could not load/)
  await act(async () => { fireEvent.click(screen.getByText('Refresh')) })
  expect(screen.getByText(/Could not load/)).toBeTruthy()
  fireEvent.click(screen.getByText('Refresh'))
  await screen.findByRole('radio', { name: 'Tuesday' })
  expect(request).toHaveBeenCalledTimes(3)
})

it('ignores a late receipt for a detached account while another member is reading', async () => {
  const delayed = Promise.withResolvers<Response>()
  const policy = policyWithUser()
  vi.stubGlobal('fetch', vi.fn()
    .mockReturnValueOnce(delayed.promise)
    .mockResolvedValueOnce(Response.json({ decisions: [latestAnswer] })))
  render(panel(policy))
  act(() => { policy.setVerifiedAccountId(8) })
  await screen.findByText('Receipt · Version 4 · Kai')
  await act(async () => { delayed.resolve(Response.json({ decisions: [mine] })) })
  expect(screen.getByText('Receipt · Version 4 · Kai')).toBeTruthy()
  expect(screen.queryByText('Withdraw answer')).toBeNull()
})

it('keeps one submission across repeated Enter events and restores the draft after validation fails', async () => {
  const delayed = Promise.withResolvers<Response>()
  const request = vi.fn().mockResolvedValueOnce(Response.json({ decisions: [open] })).mockReturnValueOnce(delayed.promise)
  vi.stubGlobal('fetch', request)
  render(panel(policyWithUser()))
  const input = await screen.findByRole<HTMLTextAreaElement>('textbox')
  fireEvent.change(input, { target: { value: 'Monday morning' } })
  act(() => {
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Enter' })
  })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(request).toHaveBeenCalledTimes(2)
  await act(async () => { delayed.resolve(Response.json({}, { status: 400 })) })
  expect(screen.getByText('Check your answer before submitting again.')).toBeTruthy()
  expect(input.value).toBe('Monday morning')
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Submit' }).disabled).toBe(false)
})

it.each([[east, 'Dispatch East'], ['Cancel', 'Cancel']])('shows a single recorded choice %s with a manager link', async (label, name) => {
  const props = questionProps(policyWithUser())
  const data = identityQuestion(question.data)
  vi.stubGlobal('fetch', async () => Response.json({ decisions: [{
    ...latestAnswer, questions: data.questions, canVoid: true,
    answer: { ...latestAnswer.answer, answers: [{ id: 'identity', selected: [label] }] },
  }] }))
  render(<ProjectQuestionView {...props} node={{ ...question, data }} />)
  fireEvent.click(screen.getByRole('button', { name: 'View or answer decision' }))
  await screen.findByText(name)
  const link = screen.getByRole<HTMLAnchorElement>('link', { name: 'View decision details' })
  expect(new URL(link.href).searchParams.get('decisionId')).toBe('release')
  expect(screen.queryByText('Withdraw answer')).toBeNull()
})
