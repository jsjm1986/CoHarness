import type { ContextPressureProjection } from '@deepseek-ai/dsh-token-meter/client'

export { formatCompactTokens as formatTokens } from '@deepseek-ai/dsh-client-ui-primitives'

/** Context occupancy values projected for the compact context meter. */
export interface ContextOccupancy {
  percent: number
  usedTokens: number
  contextWindow: number
}

/**
 * Approximate context occupancy from the latest pressure projection.
 * @param pressure - session context-pressure projection.
 * @returns occupancy or null until numerator and capacity are known.
 */
export function contextOccupancy(pressure: ContextPressureProjection | undefined): ContextOccupancy | null {
  const usedTokens = pressure?.projectedTokens ?? pressure?.pressureTokens
  if (usedTokens === undefined || pressure?.contextWindow === undefined) return null
  return {
    percent: Math.min(100, Math.round(usedTokens / pressure.contextWindow * 100)),
    usedTokens,
    contextWindow: pressure.contextWindow,
  }
}
