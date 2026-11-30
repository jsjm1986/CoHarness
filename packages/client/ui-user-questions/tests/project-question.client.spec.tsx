// @vitest-environment jsdom
import type { ComponentProps } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { clientSessionKey, ProjectUiPolicyRuntime, type ConversationMatch, type SessionRuntimeTarget } from '@deepseek-ai/dsh-client-runtime/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { SessionSeq, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session/types'
import { en } from '../src/client/locales.ts'
import { projectQuestionAddress, projectQuestionDefinition } from '../src/client/project-question.ts'
import { ProjectQuestionView } from '../src/client/ProjectQuestionView.tsx'

afterEach(cleanup)
const original = 'review#7' as SessionId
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
  expect(data).toEqual({ decisionId: 'release', callId: 'ask', questions: ['Which window?'] })
  expect(() => projectQuestionDefinition.start({} as never, { ...match, event: unrelated }, {} as never)).toThrow('opening event')
  expect(projectQuestionDefinition.update({ state: data } as never, match)).toBe(data)
  expect(projectQuestionDefinition.buildViewNode!({ state: undefined, start: match } as never)).toBeNull()
  expect(projectQuestionDefinition.buildViewNode!({ state: data, start: undefined } as never)).toBeNull()
  expect(projectQuestionDefinition.buildViewNode!({ state: data, start: match, id: 'release', key: 'k' } as never))
    .toMatchObject({ data, anchorSeq: 4, location: match.location })
})

it('encodes an original Session and call only for its exact project allocation', () => {
  const key = clientSessionKey(owner, original)
  const address = projectQuestionAddress(key, owner)!
  const url = new URL(address('decision/#', 'ask?one', 7), 'https://example.test')
  expect(Object.fromEntries(url.searchParams)).toEqual({ dshTarget: 'project:5', dshRuntime: owner.runtimeId, dshNode: owner.nodeId,
    dshPrincipal: '7', decisionId: 'decision/#', callId: 'ask?one', sessionId: original })
  expect(projectQuestionAddress(key, undefined)).toBeUndefined()
  expect(projectQuestionAddress(key, { kind: 'project', projectId: 5, runtimeId: owner.runtimeId })).toBeUndefined()
  expect(projectQuestionAddress(original, owner)!('q', 'c', 7)).toContain('review%237')
  expect(projectQuestionAddress(original, { kind: 'personal' })).toBeUndefined()
  expect(projectQuestionAddress(original, { kind: 'project', projectId: 5 })).toBeUndefined()
  expect(projectQuestionAddress(original, undefined)).toBeUndefined()
})

it('opens or closes a single matching decision, leaving bare historical questions readable', () => {
  const policy = new ProjectUiPolicyRuntime()
  const props = { t: makeTranslate(en), address: projectQuestionAddress(original, owner), policy,
    node: { data: { decisionId: 'release', callId: 'ask', questions: ['Which window?'] } } } as ComponentProps<typeof ProjectQuestionView>
  const { rerender } = render(<ProjectQuestionView {...props} />)
  expect(screen.getByText('Which window?')).toBeTruthy()
  expect(screen.queryByTitle('Project decision')).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
  act(() => { policy.setVerifiedAccountId(7) })
  fireEvent.click(screen.getByRole('button', { expanded: false }))
  expect(screen.getByTitle('Project decision').getAttribute('src')).toContain('decisionId=release&callId=ask')
  fireEvent.click(screen.getByRole('button', { expanded: true }))
  expect(screen.queryByTitle('Project decision')).toBeNull()
  fireEvent.click(screen.getByRole('button'))
  act(() => { policy.setVerifiedAccountId(8) })
  expect(screen.queryByTitle('Project decision')).toBeNull()
  fireEvent.click(screen.getByRole('button'))
  expect(screen.getByTitle('Project decision').getAttribute('src')).toContain('dshPrincipal=8')
  rerender(<ProjectQuestionView {...props} address={undefined} />)
  expect(screen.getByText('Which window?')).toBeTruthy()
  expect(screen.queryByRole('button')).toBeNull()
  rerender(<ProjectQuestionView {...props} policy={undefined} />)
  expect(screen.queryByRole('button')).toBeNull()
})
