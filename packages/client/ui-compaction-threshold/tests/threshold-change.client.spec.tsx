// @vitest-environment jsdom
/** Shared conversations name the member who moved the position; personal ones stay quiet. */
import { cleanup, render } from '@testing-library/react'
import type {
  ConversationContextReader, ConversationMatch, ConversationNodeContext, SessionEventLike,
} from '@deepseek-ai/dsh-client-runtime/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEventMap } from '@deepseek-ai/dsh-session/types'
import { afterEach, describe, expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { thresholdChangeDefinition as definition, ThresholdChangeRow } from '../src/client/ThresholdChangeRow.tsx'
import type { ThresholdChangeData, ThresholdChangeRowProps } from '../src/client/ThresholdChangeRow.tsx'

afterEach(cleanup)

const envelope = { seq: SessionSeq(12), time: 1 }
const change = (data: SessionEventMap['compaction/threshold']): SessionEventLike =>
  ({ ...envelope, type: 'compaction/threshold', data })
const turnStart: SessionEventLike = { ...envelope, type: 'turn/start', data: { turn: 1 } }
const matchOf = (event: SessionEventLike): ConversationMatch =>
  ({ event, view: undefined, role: 'start', location: { kind: 'session' } })
const reader: ConversationContextReader = { previous: () => undefined }
const actor = { userId: 7, displayName: '小林' }

describe('row Definition', () => {
  it('claims only changes that carry an actor', () => {
    expect(definition.match(change({ percent: 60, applies: 'now', actor }))).toEqual({ id: '12', role: 'start' })
    expect(definition.match(change({ percent: 60, applies: 'now' }))).toBeNull()
    expect(definition.match(turnStart)).toBeNull()
  })

  it('builds one row at the change', () => {
    const start = matchOf(change({ percent: 60, applies: 'now', actor }))
    const context: ConversationNodeContext<ThresholdChangeData> = {
      key: 'k', kind: definition.kind, id: '12', matches: [start], start, state: undefined, current: new Map(),
    }
    const state = definition.start(context, start, reader)
    expect(state).toEqual({ name: '小林', percent: 60, applies: 'now' })
    const settled = { ...context, state }
    expect(definition.update(settled, start)).toBe(state)
    expect(definition.buildViewNode?.(settled)).toMatchObject({ kind: 'compaction-threshold', anchorSeq: 12, data: state })
    expect(definition.buildViewNode?.(context)).toBeNull()
    expect(() => definition.start(context, matchOf(turnStart), reader)).toThrow(/attributed/)
  })
})

it.each([
  { data: { name: '小林', percent: 60, applies: 'now' }, text: '小林 将自动压缩位置改为 60%' },
  { data: { name: '小林', percent: null, applies: 'after-turn' }, text: '小林 将自动压缩位置恢复为自动 · 当前任务结束后生效' },
] as const)('reads "$text"', ({ data, text }) => {
  const node: ThresholdChangeRowProps['node'] = {
    key: 'k', kind: 'compaction-threshold', id: '12', target: 'chat', anchorSeq: 12,
    location: { kind: 'session' }, visibility: 'visible', data,
  }
  expect(render(<ThresholdChangeRow node={node} t={makeTranslate(zh, commonZh)} />).container.textContent).toBe(text)
})
