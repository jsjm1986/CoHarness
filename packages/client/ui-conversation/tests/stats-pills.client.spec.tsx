// @vitest-environment jsdom
/** Session statistics pills: token/cache totals and time details stay visible in the composer dock. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { ConversationSnapshot, SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import { conversationSnapshot } from '@deepseek-ai/dsh-client-test-runtime'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { StatsPills, type StatsPillsProps } from '../src/client/chat/StatsPills.tsx'
import { en } from '../src/client/locales.ts'
import { chatSnapshotFixture } from './chat-snapshot-fixture.client.ts'

afterEach(cleanup)

const SID = 'stats-pills-session' as SessionId
const t = makeTranslate(en, commonEn)

function snapshot(nodes: ConversationSnapshot['nodes'] = []): ConversationSnapshot {
  const base = conversationSnapshot(SID)
  return { ...base, nodes, chat: chatSnapshotFixture({ nodes }) }
}

function renderPills(
  values: Record<string, unknown>,
  nodes: ConversationSnapshot['nodes'] = [],
  performanceUsage: 'compact' | 'detailed' = 'detailed',
  live: Partial<ConversationSnapshot> = {},
) {
  const current = { ...snapshot(nodes), ...live }
  const useSession: StatsPillsProps['useSession'] = selector => selector(current)
  const useProjection = ((key: string) => values[key]) as StatsPillsProps['useProjection']
  const usePerformanceUsage: StatsPillsProps['usePerformanceUsage'] = selector => selector(performanceUsage)
  return render(
    <StatsPills
      useSession={useSession}
      useProjection={useProjection}
      usePerformanceUsage={usePerformanceUsage}
      t={t}
    />,
  )
}

describe('StatsPills', () => {
  it.each([
    { turns: 1, steps: 1, label: '1 turn · 1 step' },
    { turns: 1, steps: 2, label: '1 turn · 2 steps' },
    { turns: 2, steps: 1, label: '2 turns · 1 step' },
    { turns: 0, steps: 2, label: '0 turns · 2 steps' },
  ])('labels turn and step totals independently: $label', ({ turns, steps, label }) => {
    const view = renderPills({ sessionStats: {
      turns, steps, llmMs: 1_200, toolMs: 0, ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0,
    } })
    expect(view.getByRole('button', { name: label })).toBeTruthy()
  })

  it('shows token total and cache-hit share, then exposes exact buckets', () => {
    const view = renderPills({
      tokenUsage: { uncachedInputTokens: 100, outputTokens: 20, cacheReadTokens: 900, cacheWriteTokens: 0 },
      sessionStats: { turns: 1, steps: 1, llmMs: 1_200, toolMs: 0, ttftMs: 200, ttftSteps: 1, decodeMs: 800, decodeTokens: 20 },
    })

    expect(view.getByRole('button', { name: '1K tok · Cache hit 90%' })).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: '1K tok · Cache hit 90%' }))
    const dialog = view.getByRole('dialog', { name: 'Token usage' })
    expect(dialog.textContent).toContain('Cache hit90%')
    expect(dialog.textContent).toContain('Uncached input100 tok')
    expect(dialog.textContent).toContain('Cached input900 tok')
    expect(dialog.textContent).toContain('Output20 tok')
  })

  it('shows time and throughput in a separate dialog', () => {
    const view = renderPills({
      sessionStats: { turns: 2, steps: 3, llmMs: 61_000, toolMs: 3_000, ttftMs: 400, ttftSteps: 2, decodeMs: 2_000, decodeTokens: 80 },
    })

    const trigger = view.getByRole('button', { name: '2 turns · 3 steps · 40 tok/s' })
    fireEvent.click(trigger)
    const dialog = view.getByRole('dialog', { name: 'Session statistics' })
    expect(dialog.textContent).toContain('LLM time1m1s')
    expect(dialog.textContent).toContain('Tool time3s')
    expect(dialog.textContent).toContain('Avg time to first token (TTFT)0.2s')
    expect(dialog.textContent).toContain('Tokens per second (TPS)40 tok/s')
  })

  it('does not render an empty row before a turn or usage exists', () => {
    const view = renderPills({
      tokenUsage: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      sessionStats: { turns: 0, steps: 0, llmMs: 0, toolMs: 0, ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0 },
    })
    expect(view.container.querySelector('[data-composer-stats]')).toBeNull()
  })

  it('keeps the first open turn out of the closed counts until the first step finishes', () => {
    const view = renderPills({
      turnBoundary: { turn: 1, startSeq: 0, startedAt: 100_000, totalMs: 0 },
    }, [], 'detailed', { running: true })
    expect(view.container.querySelector('[data-composer-stats]')).toBeNull()
  })

  it('offers a completed turn with no counted steps under the statistics label', () => {
    const view = renderPills({
      turnBoundary: { turn: 1, startSeq: 0, startedAt: 100_000, endedAt: 110_000, totalMs: 10_000 },
    })
    fireEvent.click(view.getByRole('button', { name: 'Session statistics' }))
    expect(view.getByRole('dialog').textContent).toContain('Total run time10s')
  })

  it('offers the closed-turn sum in the compact speed pill', () => {
    const view = renderPills({
      turnBoundary: { turn: 4, startSeq: 12, startedAt: 90_000, endedAt: 120_000, totalMs: 72_000 },
      sessionStats: { turns: 4, steps: 8, llmMs: 100, toolMs: 0, ttftSteps: 0, decodeMs: 2_000, decodeTokens: 80 },
    }, [], 'compact')
    fireEvent.click(view.getByRole('button', { name: '40 tok/s' }))
    expect(view.getByRole('dialog').textContent).toContain('Total run time1m 12s')
  })

  it('includes the active turn only while the statistics dialog is open', () => {
    vi.useFakeTimers()
    try {
      const view = renderPills({
        turnBoundary: { turn: 2, startSeq: 8, startedAt: 100_000, totalMs: 12_500 },
      }, [], 'compact', {
        running: true,
        hostClock: { serverNow: 142_000, monotonicNow: performance.now(), wallNow: Date.now() },
      })
      const anchor = view.getByRole('button')
      fireEvent.click(anchor)
      expect(view.getByRole('dialog').textContent).toContain('Total run time54s')
      act(() => { vi.advanceTimersByTime(500) })
      expect(view.getByRole('dialog').textContent).toContain('Total run time55s')
      fireEvent.click(anchor)
      expect(view.queryByRole('dialog')).toBeNull()
    } finally {
      cleanup()
      vi.useRealTimers()
    }
  })

  it('compact mode without host timing keeps speed and cache-hit figures non-interactive', () => {
    const view = renderPills({
      tokenUsage: { uncachedInputTokens: 100, outputTokens: 20, cacheReadTokens: 900, cacheWriteTokens: 0 },
      sessionStats: { turns: 2, steps: 3, llmMs: 61_000, toolMs: 3_000, ttftMs: 400, ttftSteps: 2, decodeMs: 2_000, decodeTokens: 80 },
    }, [], 'compact')
    expect(view.getByText('40 tok/s')).toBeTruthy()
    expect(view.getByText('Cache hit 90%')).toBeTruthy()
    expect(view.queryByRole('button')).toBeNull()
    expect(view.queryByRole('dialog')).toBeNull()
  })
})
