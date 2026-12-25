/**
 * Automatic-compaction position control. Contributes a slider and its tick to
 * the composer's context panel, plus the row that names who changed the
 * position of a shared conversation. The Host service owns the selection, its
 * limits, and its authorization.
 */
import type { ClientContext, SessionId } from '@deepseek-ai/dsh-client-runtime/client'
// Type-only: pulls the generated Remote API and ctx.remote merge through the Client assembly boundary.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the ui-conversation SlotMap merge (the context panel's entries).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: the `compactionThreshold` SessionProjectionMap key and event merges.
import type {} from '@deepseek-ai/dsh-compaction-threshold/client'
import { en, zh, type CompactionThresholdKey } from './locales.ts'
import { PositionControl } from './PositionControl.tsx'
import { PositionMarker } from './PositionMarker.tsx'
import type { PositionControlInjected } from './slots.ts'
import { createPositionStore } from './store.ts'
import { thresholdChangeDefinition, ThresholdChangeRow } from './ThresholdChangeRow.tsx'

export type { CompactionThresholdKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** The compaction-position control's copy. */
    compactionThreshold: CompactionThresholdKey
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'compactionThreshold'

/** Required services for the control, its Host calls, the change row, and copy. */
export const inject = ['slots', 'remote', 'remote.compactionThreshold', 'locale', 'conversationEvents']

/**
 * Client plugin body: both context-panel entries over one shared store, and the change row.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-compaction-threshold: dictionaries')
  ctx.conversationEvents.register(thresholdChangeDefinition)
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node', key: 'compaction-threshold', locale: NS,
  }, ThresholdChangeRow))

  const store = createPositionStore()
  ctx.slots.inject('conversation.context.marker', () => ctx.slots.register({
    name: 'conversation.context.marker', id: 'compaction-threshold', store,
  }, PositionMarker))
  ctx.slots.inject('conversation.context.control', () => ctx.slots.register({
    name: 'conversation.context.control',
    id: 'compaction-threshold',
    locale: NS,
    store,
    inject: (sessionId: SessionId, actions): PositionControlInjected => {
      const host = ctx.remote.compactionThreshold
      let reads = 0
      let writes = 0
      const refresh = async (): Promise<void> => {
        const read = ++reads
        const result = await host.budget(sessionId)
        // A newer read already describes a later state of the session.
        if (read !== reads) return
        if (result.ok) actions.loaded(result.value)
        // A shared link opens the conversation without its settings.
        else if (result.error.code === 'collaboration-forbidden') actions.loaded(null)
        else actions.readFailed()
      }
      const settle = async (request: Promise<{ ok: true } | { ok: false; error: { message: string } }>): Promise<void> => {
        const write = ++writes
        const result = await request
        // The latest write alone decides what the control shows.
        if (write !== writes) return
        if (result.ok) await refresh()
        else actions.writeFailed(result.error.message)
      }
      return {
        refresh,
        select: async (percent) => {
          actions.choose({ percent, stage: 'saving' })
          await settle(host.select(sessionId, percent))
        },
        saveDefault: percent => settle(host.saveDefault(percent)),
      }
    },
  }, PositionControl))
}
