// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TrajectoryMobileFeed, type TrajectoryMobileFeedItem } from '../src/client/TrajectoryMobileFeed.tsx'
import type { TrajectoryCellProps } from '../src/client/trajectory-record.ts'
import { t } from './locale.client.ts'

const cell = (over: Partial<TrajectoryCellProps> = {}): TrajectoryCellProps => ({
  index: 1,
  recordId: 'tool-1',
  kind: 'tool',
  text: 'bash · {"command":"echo ok"}',
  timeSeconds: 0.125,
  startedAt: 1_700_000_000_000,
  outputDetail: 'ok',
  ...over,
})

const item = (over: Partial<TrajectoryMobileFeedItem> = {}): TrajectoryMobileFeedItem => ({
  record: {
    turn: 1,
    section: 0,
    group: 'Step 1',
    groupStart: true,
    turnStart: true,
    cell: cell(),
    turnEnd: true,
  },
  position: 0,
  request: 1,
  requestInfo: { number: 1, status: 'complete', seq: 10 },
  requestSelected: false,
  terminalRequestBoundary: false,
  ...over,
})

function mount(items: readonly TrajectoryMobileFeedItem[] = [item()], selectedIndex: number | null = null, logicalCount = items.length) {
  const onRecordSelect = vi.fn()
  const onRequestSelect = vi.fn()
  const onToggleTurn = vi.fn()
  const onToggleAssistant = vi.fn()
  const view = render(
    <TrajectoryMobileFeed
      t={t}
      items={items}
      logicalCount={logicalCount}
      scrollReady
      virtualTop={0}
      virtualBottom={0}
      historyLoading={false}
      olderBusy={false}
      hasOlderRecords={false}
      selectedIndex={selectedIndex}
      timelineFocusIndexes={null}
      onRecordSelect={onRecordSelect}
      onRequestSelect={onRequestSelect}
      onToggleTurn={onToggleTurn}
      onToggleAssistant={onToggleAssistant}
    />,
  )
  return { view, onRecordSelect, onRequestSelect, onToggleTurn, onToggleAssistant }
}

afterEach(cleanup)

describe('TrajectoryMobileFeed', () => {
  it('renders a flat event stream with request metadata and no table', () => {
    mount()
    expect(screen.getByRole('list', { name: 'Trajectory events' })).toBeTruthy()
    expect(screen.getAllByRole('button', { name: /^Request #1$/ })).toHaveLength(1)
    expect(screen.getByRole('button', { name: /TOOL, bash/ })).toBeTruthy()
    expect(document.querySelector('table')).toBeNull()
  })

  it.each([null, 100] as const)('reports the assistant completion time %s in the row and accessible name', (completedTime) => {
    const record = item().record
    const message = cell({ kind: 'message', text: 'Reply', assistantMetrics: {
      timingRecorded: true, stepStartTime: 1, firstTokenTime: 2, completedTime, usageProvided: false, outputTokens: null,
    } })
    mount([item({ record: { ...record, cell: message } })])
    expect(document.querySelector('[data-kind="message"]')?.hasAttribute('data-running')).toBe(completedTime === null)
    expect(screen.getByRole('button', { name: completedTime === null ? /Pending/ : /Completed/ })).toBeTruthy()
  })

  it('separates request selection from record selection', () => {
    const b = mount()
    fireEvent.click(screen.getByRole('button', { name: 'Request #1' }))
    expect(b.onRequestSelect).toHaveBeenCalledWith({ turn: 1, group: 'Step 1', seq: 10 })
    expect(b.onRecordSelect).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /TOOL, bash/ }))
    expect(b.onRecordSelect).toHaveBeenCalledWith(1)
  })

  it('opens a failed request without an assistant message from a single full row', () => {
    const row = item({ requestInfo: { number: 1, seq: 10, status: 'error' } })
    const b = mount([{ ...row, record: { ...row.record, cell: cell({ kind: 'message', text: '', requestOnly: true }) } }])
    const action = screen.getByRole('button', { name: /Request #1.*Failed/ })
    expect(screen.getAllByRole('button')).toHaveLength(1)
    fireEvent.click(action)
    expect(b.onRequestSelect).toHaveBeenCalledWith({ turn: 1, group: 'Step 1', seq: 10 })
    expect(b.onRecordSelect).not.toHaveBeenCalled()
  })

  it('exposes virtual positions on list items and selection on their action buttons', () => {
    mount([item({ position: 19 })], 1, 100)
    const list = screen.getByRole('list', { name: 'Trajectory events' })
    const row = screen.getByRole('listitem')
    expect(list.hasAttribute('aria-setsize')).toBe(false)
    expect(row.getAttribute('aria-setsize')).toBe('100')
    expect(row.getAttribute('aria-posinset')).toBe('20')
    expect(row.hasAttribute('aria-selected')).toBe(false)
    expect(screen.getByRole('button', { name: /TOOL, bash/, pressed: true })).toBeTruthy()
  })

  it('uses the compact fold row action and exposes running/error metadata', () => {
    const summary = item({
      record: {
        ...item().record,
        cell: cell({ index: 2, recordId: 'assistant-2', kind: 'message', text: 'Tool call only' }),
        collapsedSummary: '2 tool calls',
        collapsedSummaryKind: 'assistant',
      },
    })
    delete summary.request
    delete summary.requestInfo
    const runningCell = cell({ index: 3, kind: 'tool' })
    delete runningCell.outputDetail
    const running = item({
      record: { ...item().record, cell: runningCell },
    })
    delete running.request
    delete running.requestInfo
    const b = mount([summary, running])
    fireEvent.click(screen.getByRole('button', { name: /ASSISTANT, 2 tool calls/ }))
    expect(b.onToggleAssistant).toHaveBeenCalledWith('assistant-2')
    expect(screen.getByRole('button', { name: /Pending/ })).toBeTruthy()
  })
})
