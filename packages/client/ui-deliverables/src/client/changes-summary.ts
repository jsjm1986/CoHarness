/** Fetch-once cache of the change summaries the Host serves for announced `workspace/changes` events. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { changesSummaryUrl, isChangesSummary, type ChangesSummary } from '../changes.ts'
import { HostReadStore } from './host-read-store.ts'

/** Missing records are distinct from failed reads that the review tab can retry. */
export type ChangesSummaryState = ChangesSummary | 'missing' | 'error' | 'loading'

/** One browser plugin's summary reads; unavailable records can be explicitly retried. */
export class ChangesSummaryStore extends HostReadStore<ChangesSummaryState> {
  constructor(fetchRecord: (url: string, signal: AbortSignal) => Promise<Response>) {
    super({
      loading: 'loading',
      failed: 'error',
      retryable: state => state === 'missing' || state === 'error',
      decode: async (response) => {
        if (response.status === 404 || response.status === 403) return 'missing'
        if (!response.ok) return 'error'
        const value: unknown = await response.json()
        return isChangesSummary(value) ? value : 'error'
      },
    }, fetchRecord)
  }

  /**
   * Reuse a cached summary or retry an unavailable read at the same coordinates.
   * @param sessionId - viewed Session.
   * @param seq - the announcing event's sequence.
   * @returns after the state is published.
   */
  load(sessionId: SessionId, seq: number): Promise<void> {
    return this.loadUrl(changesSummaryUrl(sessionId, seq))
  }
}
