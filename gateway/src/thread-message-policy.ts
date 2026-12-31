/** Account defaults, per-person Runtime preferences and project-wide restrictions. */
import { z } from 'zod'
import type { RuntimeId } from './runtime-catalog.ts'

const rounds = z.int().min(1).max(64)
const switches = z.enum(['enabled', 'crossWorkspace', 'crossProject', 'collaborators', 'allowExtension'])
const flag = z.boolean()
const runtimeId = z.guid().transform(id => id as RuntimeId)

/** Browser requests only identify a Runtime to detect a stale settings panel. */
export const threadConfiguration = z.union([
  z.strictObject({ action: z.literal('configure'), field: switches, value: flag }),
  z.strictObject({ action: z.literal('configure'), field: z.literal('maxRounds'), value: rounds }),
  z.strictObject({ action: z.literal('configure'), scope: z.literal('runtime'), runtimeId, field: switches, value: flag.nullable() }),
  z.strictObject({ action: z.literal('configure'), scope: z.literal('project'), runtimeId, field: switches, value: z.literal(false).nullable() }),
  z.strictObject({ action: z.literal('configure'), scope: z.enum(['runtime', 'project']), runtimeId, field: z.literal('maxRounds'), value: rounds.nullable() }),
])

export type ThreadConfiguration = z.infer<typeof threadConfiguration>

/** Fully resolved values. Only settings requests include the underlying layers. */
export interface ThreadMessageSettings {
  enabled: boolean
  crossWorkspace: boolean
  crossProject: boolean
  collaborators: boolean
  maxRounds: number
  allowExtension: boolean
}

export interface ThreadPolicy {
  settings: ThreadMessageSettings
  account: ThreadMessageSettings
  runtime: Partial<ThreadMessageSettings>
  project?: Partial<ThreadMessageSettings>
  canManage: boolean
}

/**
 * Apply explicit personal choices first, then intersect every restriction.
 * @param base - Account defaults with any per-Runtime replacements.
 * @param limits - Project limits or the peer's resolved permission ceiling.
 * @returns The strictest allowed values, without modifying personal preferences.
 */
export function restrictMessaging(base: ThreadMessageSettings, limits: Partial<ThreadMessageSettings>): ThreadMessageSettings {
  return {
    enabled: base.enabled && limits.enabled !== false,
    crossWorkspace: base.crossWorkspace && limits.crossWorkspace !== false,
    crossProject: base.crossProject && limits.crossProject !== false,
    collaborators: base.collaborators && limits.collaborators !== false,
    allowExtension: base.allowExtension && limits.allowExtension !== false,
    maxRounds: Math.min(base.maxRounds, limits.maxRounds ?? base.maxRounds),
  }
}
