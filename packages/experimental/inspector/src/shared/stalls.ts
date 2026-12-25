/** Metadata for retained Host stalls, without CPU samples or profile contents. */

import type { InspectorId } from './identity.ts'

/** One retained capture; IDs are canonical positive decimal numbers scoped to the Worker. */
export interface StallProfileSummary {
  readonly id: InspectorId<'StallProfileId'>
  /** Capture time in milliseconds since the Unix epoch. */
  readonly capturedAt: number
  /** Measured heartbeat gap in milliseconds, up to capture time if the stall is ongoing. */
  readonly durationMs: number
}

/** Upper bound and default of retained stall captures; twenty metadata entries fit the smallest source frame. */
export const MAX_STALL_PROFILES = 20

/** Source URL of the profiler's own main-thread rotation scripts, which the Host Sources catalog omits. */
export const STALL_ROTATION_SOURCE_URL = 'dsh-inspector-stall-rotation'
