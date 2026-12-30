/** Derive live exchanges from incoming messages and accepted cross-space sends. */
import type { UserMessage } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import { COLLABORATION_PREFIX, RESULT_PREFIX } from './protocol.ts'

/** Fields shared with reply processing. The projection never exposes proof material. */
const headerSchema = z.object({
  type: z.enum(['NEW_TASK', 'MESSAGE']), source: z.string().min(1), step: z.int().positive().lt(Number.MAX_SAFE_INTEGER),
  limit: z.union([z.int().min(1).max(64), z.literal('unlimited')]),
  stopAtLimit: z.literal(true).optional(),
  consult: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  signature: z.string().regex(/^[A-Za-z0-9_-]+$/u),
})

/**
 * Read the existing two-block delivery format. The messaging service verifies reply proofs separately.
 * @param rpcId - Inbox receipt from the original message source.
 * @param content - Original blocks from the Session log.
 * @returns Parsed routing fields and body, or the reason this cannot be used for a reply.
 */
export function readDelivery(rpcId: string, content: UserMessage['content']): (z.infer<typeof headerSchema> & { body: string }) | string {
  const receipt = /^thread-message-(NEW_TASK|MESSAGE)-[0-9a-f]{64}$/u.exec(rpcId)
  const [header, body] = content
  const invalid = 'Only a current collaboration request can receive a reply'
  if (!receipt || content.length !== 2 || header?.type !== 'text' || body?.type !== 'text') return invalid
  const prefix = receipt[1] === 'NEW_TASK' ? COLLABORATION_PREFIX : RESULT_PREFIX
  let raw: unknown
  try { raw = JSON.parse(header.text.split('\n', 2)[1] ?? '') }
  catch { return 'Invalid collaboration header' }
  const fields = headerSchema.safeParse(raw)
  if (!fields.success || fields.data.type !== receipt[1] || !header.text.startsWith(prefix)) return invalid
  const { step, limit } = fields.data
  if ((step % 2 === 1) !== (receipt[1] === 'NEW_TASK') || (limit !== 'unlimited' && step > limit * 2)) {
    return 'Invalid collaboration round'
  }
  return { ...fields.data, body: body.text }
}

const link = z.strictObject({
  readOnly: z.literal(true).optional(), peer: headerSchema.shape.source, step: headerSchema.shape.step, limit: headerSchema.shape.limit,
})
const activity = z.array(link)
const state = z.strictObject({ inherited: z.int().nonnegative(), active: activity })

function update(current: z.infer<typeof state>, item: z.infer<typeof link>) {
  const others = current.active.filter(active => active.peer !== item.peer)
  return { ...current, active: [...others, item] }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    threadActivity: z.infer<typeof state>
  }
}

/** Keep the pair active until this turn closes or a person takes over. */
export const threadActivity = {
  key: 'threadActivity',
  stateSchema: state,
  stateVersion: 2,
  init: (_header, inherited) => ({ inherited, active: [] }),
  apply(current, event) {
    if (event.seq < current.inherited) return current
    if (event.type === 'turn/end' || event.type === 'turn/start') {
      return current.active.length ? { ...current, active: [] } : current
    }
    if (event.type === 'tool/result') {
      const { message, meta } = event.data
      if (message.isError || !meta || typeof meta !== 'object' || !('threadActivity' in meta)) return current
      const sent = link.safeParse(meta.threadActivity)
      return sent.success ? update(current, sent.data) : current
    }
    if (event.type !== 'user/message' || event.data.source.kind !== 'user') return current
    const { source, content } = event.data
    const delivery = 'rpcId' in source && source.rpcId.startsWith('thread-message-')
      ? readDelivery(source.rpcId, content) : undefined
    if (!delivery || typeof delivery === 'string') return current.active.length ? { ...current, active: [] } : current
    const { source: peer, step, limit } = delivery
    return update(current, { peer, step, limit, ...(delivery.consult && { readOnly: true }) })
  },
  wire: { viewSchema: activity, view: current => current.active },
} satisfies ProjectionDefinition<'threadActivity'>
