/** Shared rules for browser scenarios that mount the catalog and skip replay consumption. */
import type { parseSessionLog } from '@deepseek-ai/dsh-llm-replay'

interface ProviderOptions<T> {
  readonly replayFixture?: T | undefined
  readonly replayOverride?: unknown
  readonly replayChildFixtures?: unknown
  readonly replayChildOverrideFiles?: unknown
}

/**
 * Select the only recording allowed when no replay calls will be consumed.
 * @param options - Browser options or the corresponding expressions from a scenario.
 * @returns The primary recording path or expression.
 */
export function providerRecording<T>(options: ProviderOptions<T>): T {
  if (options.replayFixture === undefined) {
    throw new Error('replayProvidersOnly requires replayFixture (its file supplies the header)')
  }
  if (options.replayOverride !== undefined || options.replayChildFixtures !== undefined || options.replayChildOverrideFiles !== undefined) {
    throw new Error('replayProvidersOnly cannot combine with replayOverride, replayChildFixtures or replayChildOverrideFiles')
  }
  return options.replayFixture
}

/**
 * Reject a recording that would hide unconsumed model activity.
 * @param events - Decoded events from the selected Session.
 */
export function assertProviderEvents(events: ReturnType<typeof parseSessionLog>): void {
  if (events.some(event => (
    event.type === 'assistant/message' || event.type === 'assistant/attempt'
    || event.type === 'request/header' || event.type === 'tool/call'
    || event.type === 'compaction/summary' && event.data.llmStreamCall === true
    || event.type === 'compaction/end' && event.data.unappliedSummary?.llmStreamCall === true
  ))) throw new Error('replayProvidersOnly fixture must record no model calls')
}
