/** Authenticated Workspace catalog publications and their durable receiver acknowledgments. @module */
import { z } from 'zod'

/** Personal conversation list metadata eligible for directory publication. */
export const conversation = z.object({ sessionId: z.string().min(1).max(256), updatedAt: z.number().finite().nonnegative(),
  blank: z.boolean(), title: z.string().optional(), cwd: z.string().max(4096).optional(), sshTarget: z.number().int().positive().optional(),
  visibleContentSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  lastPromptAt: z.number().finite().nonnegative().optional() }).strict()
/** Workspace metadata and the Session IDs currently grouped under it. */
export const workspace = z.object({ workspaceId: z.string().min(1).max(256), path: z.string().min(1).max(4096),
  title: z.string().max(4096), sessionIds: z.array(z.string().min(1).max(256)),
  createdAt: z.string().datetime(), updatedAt: z.string().datetime() }).strict()
/** Complete catalog input shared with senders that predate acknowledged changes. */
export const snapshot = z.object({ revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), items: z.array(workspace),
  conversations: z.array(conversation).optional() }).strict()

/** A complete publication at a Runtime-owned monotonic revision. */
export type PersonalWorkspaceSnapshot = z.infer<typeof snapshot>

const key = z.string().min(1).max(256)
function collection<T extends z.ZodType>(row: T, identity: (value: z.infer<T>) => string) {
  return z.object({ put: z.array(row).optional(), drop: z.array(key).optional(), first: z.array(key).optional() }).strict()
    .refine(value => {
      const writes = [...(value.put ?? []).map(identity), ...(value.drop ?? [])]
      return new Set(writes).size === writes.length && new Set(value.first).size === (value.first?.length ?? 0)
    }, 'Duplicate personal directory changes')
}

const delta = z.object({
  kind: z.literal('delta-v1'), base: z.string().max(192).regex(/^v1:(0|[1-9]\d*):[1-9]\d*:(?:node:[a-f0-9]{64}|control:[0-9]{1,10}):[0-9a-f]{64}$/u),
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  items: collection(workspace, row => row.workspaceId).optional(),
  conversations: collection(conversation, row => row.sessionId).optional(),
}).strict()

/** A unique keyed change against a specific acknowledged personal publication. */
export type PersonalCatalogDelta = z.infer<typeof delta>

/**
 * @param value - decoded HTTP body for a Runtime directory publication.
 * @returns the validated full snapshot or keyed changes.
 */
export function parseCatalogPublication(value: unknown): PersonalWorkspaceSnapshot | PersonalCatalogDelta {
  const parsed = z.union([snapshot, delta]).safeParse(value)
  if (!parsed.success) throw new Error('invalid workspace catalog publication')
  return parsed.data
}

/**
 * Older JSONB publications can hold duplicate keys. A key identifies exactly one row in a change.
 * @param snapshot - accepted complete publication.
 * @returns whether the receiver can identify every personal row by a unique key.
 */
export function canPatch(snapshot: PersonalWorkspaceSnapshot): boolean {
  return snapshot.conversations !== undefined
    && new Set(snapshot.items.map(item => item.workspaceId)).size === snapshot.items.length
    && new Set(snapshot.conversations.map(item => item.sessionId)).size === snapshot.conversations.length
}
