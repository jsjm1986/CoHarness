/** Shared evidence for the administrator inventory and the scoped Steward tool. */
import type { Branded } from '@deepseek-ai/dsh-brand'

/** One Host switch or saved selection. Each new saved revision receives a fresh identity. */
export type PluginSelectionId = Branded<'PluginSelectionId'>

export interface PluginDiagnosis {
  /** A pause protects this selection only. It never establishes which plugin caused a failure. */
  protection?: {
    phase: 'editing' | 'pending' | 'testing' | 'paused' | 'unknown'
    reason?: 'process-exited' | 'readiness-timeout' | 'interrupted' | 'failed' | 'cancelled' | 'profile-changed'
  }
  observed: 'stopped' | 'starting' | 'ready' | 'stopping' | 'failed'
  /** True only when this generation published ready, even if it has since stopped. */
  readyRecorded: boolean
  allocation: 'unknown' | 'not-started' | 'waiting' | 'possible'
  stopReason: 'manual' | 'idle' | 'shutdown' | 'failed' | 'access-change' | null
  savedRevision: string
  appliedRevision: string
  reportGeneration: number | null
  report: 'missing' | 'historical' | 'current' | 'unreadable'
  issue: 'runtime' | 'plugin' | 'unconfirmed' | 'pending' | null
  /** Counts refer to the indicated report, including when it is historical. */
  failedEntries: number
  bundleErrors: number
}

interface Composition {
  entries: { id: string; name?: string; disabled: boolean }[]
  bundles: string[]
}

/** No paths, URLs, descriptions or exception text in diagnostic examples.
 * @param value - raw entry or bundle identifier.
 * @returns whether the identifier is suitable for the bounded preview.
 */
export function displayIdentifier(value: string): boolean {
  return value.length <= 128 && /^(?:@[\w.-]+\/)?[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(value)
}

export interface ProfileComparison {
  profile: 'changed' | 'unknown' | 'unmanaged' | 'match' | 'different'
  /** A concrete switch difference when both sides address the same entry. */
  switchChange?: { id: string; savedEnabled: boolean; fileEnabled: boolean }
}

/**
 * Compare the managed projection only. File order matters to the loader.
 * @param row - inventory evidence selected before the profile read.
 * @param state - administrator's current profile view.
 * @returns whether the two observations are comparable and agree.
 */
export function compareProfile(
  row: { generation: number | null; live: boolean; diagnosis: PluginDiagnosis },
  state: { revision: string; appliedRevision: string; generation: number | null; observed: Composition | null; state: Composition | null },
): ProfileComparison {
  if (state.revision !== row.diagnosis.savedRevision || state.appliedRevision !== row.diagnosis.appliedRevision
    || state.generation !== (row.live ? row.generation : null)) return { profile: 'changed' }
  if (!state.observed) return { profile: 'unknown' }
  if (!state.state) return { profile: 'unmanaged' }
  const { entries, bundles } = state.observed
  const saved = state.state
  for (const [i, entry] of entries.entries()) {
    const expected = saved.entries[i]
    if (expected?.id !== entry.id || expected.name !== entry.name) return { profile: 'different' }
    if (expected.disabled !== entry.disabled) {
      return { profile: 'different', switchChange: displayIdentifier(entry.id)
        ? { id: entry.id, savedEnabled: !expected.disabled, fileEnabled: !entry.disabled } : undefined }
    }
  }
  const match = entries.length === saved.entries.length && bundles.length === saved.bundles.length
    && bundles.every((name, i) => name === saved.bundles[i])
  return { profile: match ? 'match' : 'different' }
}
