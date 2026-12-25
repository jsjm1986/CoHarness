import { z } from 'zod'
import { appendPluginRecord, pluginRecordOf, type Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { SidechatForkedRecordType } from './types.ts'

const key: SidechatForkedRecordType = 'plugin:client-ui-sidechat/forked'
const recordSchema = z.object({ sourceId: z.string().min(1), childId: z.string().min(1), childCreatedAt: z.number() }).strict()
const stateSchema = z.object({
  id: z.string(), parent: z.string().nullable(), side: z.boolean(), parentIsSide: z.boolean(), hasTasks: z.boolean(),
}).strict()
type State = z.infer<typeof stateSchema>

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    /** The child id prevents a regular descendant from inheriting side-conversation policy. */
    sideConversation: State
  }
}

/**
 * Read a side marker without trusting an inherited record belonging to another Session.
 * @param event - candidate durable fact.
 * @param id - Session to identify.
 * @returns whether this marker identifies the requested side conversation.
 */
export function identifiesSide(event: SessionEvent, id: string): boolean {
  const fact = pluginRecordOf(event)
  if (fact?.type !== key) return false
  const parsed = recordSchema.safeParse(fact.data)
  return parsed.success && parsed.data.childId === id && parsed.data.sourceId !== id
}

/** Session-owned identity and one browser-visible boolean, with no sibling ids. */
export const sideProjection = {
  key: 'sideConversation',
  stateVersion: 2,
  stateSchema,
  init: header => ({
    id: header.id, parent: header.parentSession ?? null, side: false, parentIsSide: false, hasTasks: false,
  }),
  apply: (state, event) => {
    if (event.type === 'todo/write') return { ...state, hasTasks: event.data.todos.some(todo => todo.status !== 'completed') }
    if (identifiesSide(event, state.id)) return { ...state, side: true }
    if (state.parent !== null && identifiesSide(event, state.parent)) return { ...state, parentIsSide: true }
    return state
  },
  wire: { viewSchema: z.boolean(), view: state => state.side },
} satisfies ProjectionDefinition<'sideConversation', State>

/**
 * Label an unpublished child after its inherited plan has been released.
 * @param session - exact authorized child supplied by the fork initializer.
 * @param sourceId - parent recorded by the Host.
 */
export function recordSide(session: Session, sourceId: SessionId): void {
  appendPluginRecord(session, key, { sourceId, childId: session.id, childCreatedAt: session.header.createdAt })
}
