/** Images generated in one Turn, and which of them the Turn's reply already shows. */
import { defineStore, isAppendSurfaceEvent } from '@deepseek-ai/dsh-client-runtime/client'
import type { ConversationNodeDefinition, EngineStoreHandle } from '@deepseek-ai/dsh-client-runtime/client'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment/types'

/** Wire name of the tool whose results this plugin presents. */
export const TOOL_NAME = 'generate_image'

/** One successful call and its image. */
export interface TurnImage {
  readonly callId: string
  readonly seq: number
  readonly attachment: ImageAttachmentRef
}

/** Generated images published against one Turn. */
export interface TurnImagesData { readonly images: readonly TurnImage[] }

declare module '@deepseek-ai/dsh-client-runtime/client' {
  interface ConversationTurnDataMap {
    /** Images this Turn generated, in completion order. */
    generatedImages: TurnImagesData
  }
}

interface TurnImagesState extends TurnImagesData {
  readonly turn: number
  readonly calls: ReadonlySet<string>
}

/** Collects the images of one Turn; it publishes no view Node. */
export const turnImagesDefinition: ConversationNodeDefinition<TurnImagesState> = {
  // The engine accepts Turn data only under the definition's own kind.
  kind: 'generatedImages',
  match: (event) => {
    if (event.type === 'turn/start') return { id: String(event.data.turn), role: 'start' }
    if (event.type === 'tool/call') return event.data.name === TOOL_NAME ? { id: String(event.data.turn), role: 'update' } : null
    if (event.type === 'tool/result' && isAppendSurfaceEvent(event)) return { id: String(event.data.turn), role: 'update' }
    return null
  },
  start: (_context, { event }) => {
    if (event.type !== 'turn/start') throw new Error('generatedImages start requires turn/start')
    return { turn: event.data.turn, calls: new Set(), images: [] }
  },
  update: ({ state }, { event }) => {
    if (event.type === 'tool/call') return { ...state, calls: new Set([...state.calls, String(event.data.callId)]) }
    if (event.type !== 'tool/result') return state
    const { message } = event.data
    const callId = String(message.toolCallId)
    if (message.isError === true || !state.calls.has(callId)) return state
    const images = message.content.flatMap(block =>
      block.type === 'image' ? [{ callId, seq: event.seq, attachment: block.attachment }] : [])
    return images.length === 0 ? state : { ...state, images: [...state.images, ...images] }
  },
  buildLocationData: ({ state }, scope, previous) => {
    if (scope !== 'turn' || state === undefined) return null
    if (previous?.kind === 'turn' && previous.key === 'generatedImages' && previous.turn === state.turn
      && previous.value.images === state.images) return previous
    return { kind: 'turn', turn: state.turn, key: 'generatedImages', value: { images: state.images } }
  },
}

/** Calls whose image a finished reply shows, so their rows stay collapsed. */
export interface ShownCallsState { calls: Record<string, true> }

type ShownCallsActions = { shown: (state: ShownCallsState, callIds: readonly string[]) => void }

/**
 * Create the per-session record shared by the tool rows and the Turn tail.
 * @returns a transient store handle whose instances belong to Session scopes.
 */
export function createShownCallsStore(): EngineStoreHandle<ShownCallsState, ShownCallsActions> {
  return defineStore({
    init: (): ShownCallsState => ({ calls: {} }),
    actions: {
      shown: (state, callIds) => { for (const callId of callIds) state.calls[callId] = true },
    },
  })
}
