/** Position arithmetic for the route sizes people actually configure. */
import { describe, expect, it } from 'vitest'
import { resolvePositions } from '../src/budget.ts'
import type { CompactionFacts, ContextEstimate, PositionLimits } from '../src/budget.ts'

const LIMITS: PositionLimits = {
  fallbackRatio: 0.7, maxRatio: 0.85, minConversationTokens: 48_000, minReplyTokens: 32_000, summaryTokens: 4_096,
}
/** System prompt and tools of the shipped standard preset. */
const FIXED = 43_700
/** Estimates that match the provider's own count. */
const CONTEXT: ContextEstimate = { fixedTokens: FIXED, density: 1 }

/** A relay route whose rule and retained tail follow compaction-basic's defaults. */
function route(contextWindow: number, outputTokens: number, options: Partial<CompactionFacts> = {}): CompactionFacts {
  const rule = Math.floor(Math.min(contextWindow * 0.8, contextWindow - outputTokens - 65_536))
  return {
    contextWindow,
    outputTokens,
    outputFitsContext: true,
    ruleTokens: rule > 0 ? rule : undefined,
    retainTokens: Math.floor((contextWindow - outputTokens) * 0.16),
    paused: false,
    ...options,
  }
}

describe('automatic position', () => {
  it('keeps the backend rule while it leaves room for conversation', () => {
    const { automatic, current } = resolvePositions(route(1_000_000, 128_000), CONTEXT, null, LIMITS)
    expect(automatic).toEqual({ percent: 80, tokens: 800_000, replyTokens: 80_000 })
    expect(current).toEqual(automatic)
  })

  it.each([
    { name: 'a 256K window with a 128K output cap', facts: route(262_144, 131_072), tokens: 183_500 },
    { name: 'a 200K window with a 64K output cap', facts: route(200_000, 64_000), tokens: 140_000 },
  ])('moves to the fallback share when the rule would compact again right away: $name', ({ facts, tokens }) => {
    const { automatic, afterTokens } = resolvePositions(facts, CONTEXT, null, LIMITS)
    expect(facts.ruleTokens).toBeLessThan(afterTokens + LIMITS.minConversationTokens)
    expect(automatic).toMatchObject({ percent: 70, tokens })
  })

  it('never moves the position earlier than the backend rule', () => {
    for (const contextWindow of [128_000, 200_000, 262_144, 400_000, 1_000_000]) {
      for (const outputTokens of [0, 8_192, 32_000, 64_000, 128_000]) {
        for (const fixedTokens of [0, 20_000, FIXED, 90_000]) {
          for (const density of [1, 1.6, 2.4, 5]) {
            const facts = route(contextWindow, outputTokens)
            const { automatic } = resolvePositions(facts, { fixedTokens, density }, null, LIMITS)
            expect(automatic?.tokens ?? 0).toBeGreaterThanOrEqual(facts.ruleTokens ?? 0)
          }
        }
      }
    }
  })

  it('uses the fallback share where the backend rule has no answer', () => {
    const facts = route(128_000, 64_000)
    expect(facts.ruleTokens).toBeUndefined()
    // 70% of the window; the selectable range also fits this lighter prompt.
    const { automatic } = resolvePositions(facts, { fixedTokens: 20_000, density: 1 }, null, LIMITS)
    expect(automatic).toMatchObject({ percent: 70, tokens: 89_600 })
  })
})

describe('selectable range', () => {
  it('spans from one useful conversation after a compaction to the largest share that leaves a reply', () => {
    const { positions, afterTokens } = resolvePositions(route(262_144, 131_072), CONTEXT, null, LIMITS)
    expect(afterTokens).toBe(68_767)
    expect(positions[0]).toEqual({ percent: 45, tokens: 117_964, replyTokens: 126_485 })
    expect(positions.find(position => position.percent === 70)).toMatchObject({ tokens: 183_500, replyTokens: 51_119 })
    expect(positions.at(-1)).toEqual({ percent: 85, tokens: 222_822, replyTokens: 32_768 })
    expect(positions).toHaveLength(41)
  })

  it('starts later in a conversation the estimator underprices', () => {
    const chinese = { fixedTokens: 12_000, density: 2.4 }
    const { positions, afterTokens } = resolvePositions(route(262_144, 128_000), chinese, 30, LIMITS)
    expect(afterTokens).toBe(84_408)
    expect(positions[0]).toMatchObject({ percent: 51 })
    expect(resolvePositions(route(262_144, 128_000), chinese, 30, LIMITS).current).toMatchObject({ percent: 51 })
  })

  it('compacts as late as possible once real usage shows the window to be too small', () => {
    const facts = route(128_000, 8_192)
    const underpriced = { fixedTokens: 12_000, density: 2.4 }
    expect(resolvePositions(facts, { ...underpriced, density: 1 }, null, LIMITS).positions).not.toHaveLength(0)
    const latest = { percent: 71, tokens: 90_880 }
    expect(resolvePositions(facts, underpriced, 65, LIMITS)).toMatchObject({ current: latest, automatic: latest, positions: [] })
  })

  it('stops where a route that sends its cap unchanged would overflow', () => {
    const { positions } = resolvePositions(
      route(1_000_000, 256_000, { outputFitsContext: false }), CONTEXT, null, LIMITS,
    )
    expect(positions.at(-1)).toEqual({ percent: 74, tokens: 740_000, replyTokens: 256_000 })
  })

  it('offers nothing and keeps the backend rule when the window is too small', () => {
    const facts = route(128_000, 32_000)
    const rule = { percent: 24, tokens: 30_464, replyTokens: 32_000 }
    expect(resolvePositions(facts, CONTEXT, 80, LIMITS)).toMatchObject({ current: rule, automatic: rule, positions: [] })
    expect(resolvePositions(route(128_000, 64_000), CONTEXT, null, LIMITS)).toMatchObject({
      current: null, automatic: null, positions: [],
    })
  })

  it('reports an unknown reply size for a route without a declared cap', () => {
    const facts = route(400_000, 0)
    expect(resolvePositions({ ...facts, outputFitsContext: false }, CONTEXT, 50, LIMITS).current?.replyTokens).toBeNull()
    expect(resolvePositions(facts, CONTEXT, 50, LIMITS).current?.replyTokens).toBe(170_000)
  })

  it('never reports a negative reply', () => {
    const facts = route(100_000, 0, { ruleTokens: 99_000 })
    expect(resolvePositions(facts, CONTEXT, null, LIMITS).current?.replyTokens).toBe(0)
  })
})

describe('selected position', () => {
  it('takes the chosen share of the window and clamps it to the route', () => {
    const facts = route(262_144, 131_072)
    expect(resolvePositions(facts, CONTEXT, 60, LIMITS).current).toMatchObject({ percent: 60, tokens: 157_286 })
    expect(resolvePositions(facts, CONTEXT, 10, LIMITS).current?.percent).toBe(45)
    expect(resolvePositions(facts, CONTEXT, 100, LIMITS).current?.percent).toBe(85)
    expect(resolvePositions(route(1_000_000, 128_000), CONTEXT, 60, LIMITS).current?.tokens).toBe(600_000)
  })
})
