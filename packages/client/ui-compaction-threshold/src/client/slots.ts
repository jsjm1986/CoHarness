/** Composed props of the context-panel entries this plugin contributes. */
import type { InjectFace, PropsLocale, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pulls the conversation.context.* slot declarations.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PositionStore } from './store.ts'

/** Host calls behind the control; each settles its outcome into the shared store. */
export interface PositionControlInjected {
  /** Read the budget again. */
  refresh: () => Promise<void>
  /** Save this session's selection; null returns to the automatic position. */
  select: (percent: number | null) => Promise<void>
  /** Save the personal position for sessions started later. */
  saveDefault: (percent: number | null) => Promise<void>
}

/** Slider entry props. */
export type PositionControlProps =
  PropsRuntime<'conversation.context.control'>
  & PropsStore<PositionStore>
  & InjectFace<PositionControlInjected>
  & PropsLocale<'compactionThreshold'>

/** Usage-bar mark props. */
export type PositionMarkerProps =
  PropsRuntime<'conversation.context.marker'>
  & PropsStore<PositionStore>
