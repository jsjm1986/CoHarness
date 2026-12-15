/** Activity feed grouping, member roster, and label rendering. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  agoLabel,
  convTone,
  feedMembers,
  groupItems,
  hasReadableProgress,
  keyedActivityRows,
  relativeDayLabel,
  timeLabel,
  type ActivityItem,
  type ProgressEntry,
} from '../src/client/feed.ts'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 9, 23, 12))
})
afterEach(() => { vi.useRealTimers() })

function item(partial: Partial<ActivityItem> & Pick<ActivityItem, 'kind' | 'occurredAt'>): ActivityItem {
  return {
    sessionId: 'session-a',
    conversationTitle: 'Migration',
    actorUserId: 7,
    actorLabel: 'Lin',
    seq: 3,
    text: 'body',
    ...partial,
  }
}

const TITLE = (sessionId: string): string => `untitled ${sessionId}`

it('keeps activity keys across insertions, renames and equal timestamps', () => {
  const message = item({ kind: 'message', occurredAt: '2026-10-23T07:00:00Z' })
  const answer = { ...message, kind: 'answer' as const }
  const unanchored = { ...answer, seq: null }
  const rows = [message, answer, unanchored, { ...unanchored, text: 'another' }, unanchored]
  const keys = keyedActivityRows(rows).map(row => row.key)
  expect(new Set(keys).size).toBe(rows.length)
  const next = [{ ...message, seq: 7 }, ...rows.map(row => ({ ...row, conversationTitle: 'Revised' }))]
  expect(keyedActivityRows(next).slice(1).map(row => row.key)).toEqual(keys)
})

describe('groupItems', () => {
  it('orders sections and labels the latest activity by instant across UTC offsets', () => {
    const sections = groupItems([
      item({ kind: 'message', sessionId: 'a', occurredAt: '2026-10-17T08:00:00Z' }),
      item({ kind: 'message', sessionId: 'b', occurredAt: '2026-10-17T14:00:00+08:00' }),
      item({ kind: 'message', sessionId: 'a', occurredAt: '2026-10-17T13:00:00+08:00' }),
    ], 'conversation', TITLE)
    expect(sections.map(section => [section.id, section.latest])).toEqual([
      ['a', '2026-10-17T08:00:00Z'], ['b', '2026-10-17T14:00:00+08:00'],
    ])
  })

  it('keeps different conversation IDs separate when title concatenations collide', () => {
    const sections = groupItems([
      item({ kind: 'message', occurredAt: '2026-10-17T10:00:00Z', sessionId: 'c', conversationTitle: 'ab' }),
      item({ kind: 'message', occurredAt: '2026-10-17T09:00:00Z', sessionId: 'bc', conversationTitle: 'a' }),
    ], 'conversation', TITLE)
    expect(sections.map(section => section.rows.map(row => row.sessionId))).toEqual([['c'], ['bc']])
  })

  it('groups a renamed conversation by ID and keeps its newest answer as the digest', () => {
    const rows = [
      item({ kind: 'answer', occurredAt: '2026-10-17T10:00:00Z', sessionId: 'a', conversationTitle: 'Renamed', text: 'new' }),
      item({ kind: 'answer', occurredAt: '2026-10-17T09:00:00Z', sessionId: 'a', conversationTitle: 'Old', text: 'old' }),
    ]
    const sections = groupItems(rows, 'conversation', TITLE)
    expect(sections).toHaveLength(1)
    expect(sections[0]).toMatchObject({ title: 'Renamed', answers: 2, digest: rows[0], rows })
  })

  it('keeps member identities separate and folds a renamed member into one group', () => {
    const rows = [
      item({ kind: 'message', occurredAt: '2026-10-17T11:00:00Z', actorUserId: 23, actorLabel: 'Lin1' }),
      item({ kind: 'message', occurredAt: '2026-10-17T10:00:00Z', actorUserId: 3, actorLabel: 'Lin12' }),
      item({ kind: 'message', occurredAt: '2026-10-17T09:00:00Z', actorUserId: 23, actorLabel: 'Before rename' }),
    ]
    const sections = groupItems(rows, 'member', TITLE)
    expect(sections.map(section => section.rows.map(row => row.actorUserId))).toEqual([[23, 23], [3]])
    expect(sections[0]?.title).toBe('Lin1')
  })

  const rows = [
    item({ kind: 'message', occurredAt: '2026-10-17T09:00:00', sessionId: 'a', conversationTitle: 'Alpha' }),
    item({ kind: 'message', occurredAt: '2026-10-17T10:00:00', sessionId: 'b', conversationTitle: 'Beta' }),
    item({ kind: 'answer', occurredAt: '2026-10-17T11:00:00', sessionId: 'a', conversationTitle: 'Alpha', text: 'Approve' }),
    item({ kind: 'message', occurredAt: '2026-10-16T08:00:00', sessionId: 'a', conversationTitle: 'Alpha' }),
  ]

  it('folds one section per day in time mode, rows staying in feed order', () => {
    const sections = groupItems(rows, 'time', TITLE)
    expect(sections.map(section => [section.day, section.rows.length])).toEqual([
      ['2026-10-17', 3],
      ['2026-10-16', 1],
    ])
    expect(sections[0]?.rows.map(row => row.occurredAt)).toEqual([
      '2026-10-17T09:00:00',
      '2026-10-17T10:00:00',
      '2026-10-17T11:00:00',
    ])
    expect(sections.every(section => section.day !== undefined)).toBe(true)
  })

  it('groups by conversation ordered by latest activity', () => {
    const sections = groupItems(rows, 'conversation', TITLE)
    expect(sections.map(section => [section.title, section.rows.length])).toEqual([
      ['Alpha', 3],
      ['Beta', 1],
    ])
    expect(sections.every(section => section.day === undefined)).toBe(true)
    expect(sections[0]?.latest).toBe('2026-10-17T11:00:00')
  })

  it('groups by member ordered by latest activity', () => {
    const members = [
      item({ kind: 'message', occurredAt: '2026-10-17T09:00:00', actorUserId: 7, actorLabel: 'Lin' }),
      item({ kind: 'message', occurredAt: '2026-10-17T10:00:00', actorUserId: 8, actorLabel: 'Zhou' }),
      item({ kind: 'answer', occurredAt: '2026-10-17T11:00:00', actorUserId: 7, actorLabel: 'Lin' }),
    ]
    const sections = groupItems(members, 'member', TITLE)
    expect(sections.map(section => [section.title, section.rows.length])).toEqual([
      ['Lin', 2],
      ['Zhou', 1],
    ])
  })

  it('surfaces the newest answer as the section digest and counts answers and actors', () => {
    const sections = groupItems(rows, 'conversation', TITLE)
    const alpha = sections[0]
    expect(alpha?.answers).toBe(1)
    expect(alpha?.digest?.kind).toBe('answer')
    expect(alpha?.digest?.text).toBe('Approve')
    expect(alpha?.actors).toEqual([{ userId: 7, label: 'Lin' }])
    const beta = sections[1]
    expect(beta?.answers).toBe(0)
    expect(beta?.digest?.kind).toBe('message')
  })

  it('falls back to the conversation-title resolver for null titles', () => {
    const sections = groupItems(
      [item({ kind: 'message', occurredAt: '2026-10-17T09:00:00Z', conversationTitle: null, sessionId: 'x' })],
      'conversation', TITLE,
    )
    expect(sections[0]?.title).toBe('untitled x')
  })
})

describe('feedMembers', () => {
  it('lists each actor once in first-seen order', () => {
    const members = feedMembers([
      item({ kind: 'message', occurredAt: 'a', actorUserId: 7, actorLabel: 'Lin' }),
      item({ kind: 'message', occurredAt: 'b', actorUserId: 8, actorLabel: 'Zhou' }),
      item({ kind: 'answer', occurredAt: 'c', actorUserId: 7, actorLabel: 'Lin' }),
    ])
    expect(members).toEqual([{ userId: 7, label: 'Lin' }, { userId: 8, label: 'Zhou' }])
  })

  it('keeps the current roster and adds former members from visible history', () => {
    const roster = [{ userId: 7, label: 'Lin Wu' }, { userId: 8, label: 'Zhou' }]
    const history = [
      item({ kind: 'message', occurredAt: 'a', actorUserId: 7, actorLabel: 'Lin' }),
      item({ kind: 'answer', occurredAt: 'b', actorUserId: 9, actorLabel: 'Ada' }),
    ]
    expect(feedMembers(history, roster)).toEqual([...roster, { userId: 9, label: 'Ada' }])
  })
})

it('opens progress only when the project has a readable summary or a published week', () => {
  const empty = { enabled: false, periods: [],
    status: { enabled: false, pending: 1, generating: false, canGenerate: false } }
  const period: ProgressEntry = { id: 'week', kind: 'period', activityCount: 1, generatedAt: '2026-10-17T10:00:00Z',
    content: { sections: { decided: [], done: [], doing: [], blocked: [] } } }
  expect(hasReadableProgress(empty)).toBe(false)
  expect(hasReadableProgress({ ...empty, periods: [period] })).toBe(true)
  expect(hasReadableProgress({ ...empty, current: { ...period, kind: 'current', content: { ...period.content, summary: 'Progress' } } })).toBe(true)
})

describe('convTone', () => {
  it('keeps one conversation on one tone and lands inside the palette', () => {
    expect(convTone('session-a')).toBe(convTone('session-a'))
    expect(convTone('session-a')).toBeGreaterThanOrEqual(0)
    expect(convTone('session-a')).toBeLessThan(5)
  })
})

describe('timeLabel', () => {
  it('renders HH:mm in local time', () => {
    const label = timeLabel('2026-10-17T09:05:00')
    expect(label).toMatch(/^\d{2}:\d{2}$/)
    expect(label.endsWith(':05')).toBe(true)
  })
})

describe('relativeDayLabel', () => {
  it('labels today and yesterday, older days keep the raw date', () => {
    const now = new Date()
    const pad = (value: number): string => String(value).padStart(2, '0')
    const fmt = (date: Date): string => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    const labels = { today: 'Today', yesterday: 'Yesterday' }
    expect(relativeDayLabel(fmt(now), labels)).toBe('Today')
    expect(relativeDayLabel(fmt(new Date(Date.now() - 86_400_000)), labels)).toMatch(/^Yesterday · \d{2}-\d{2}$/)
    expect(relativeDayLabel('2026-01-01', labels)).toBe('2026-01-01')
  })
})

describe('agoLabel', () => {
  it('shows HH:mm today, yesterday word yesterday, MM-DD otherwise', () => {
    const now = new Date()
    const iso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}T15:44:00`
    expect(agoLabel(iso, 'Yesterday')).toBe('15:44')
    const yesterday = new Date(Date.now() - 86_400_000)
    const yIso = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}T15:44:00`
    expect(agoLabel(yIso, 'Yesterday')).toBe('Yesterday 15:44')
    expect(agoLabel('2026-01-02T15:44:00', 'Yesterday')).toBe('01-02')
  })
})
