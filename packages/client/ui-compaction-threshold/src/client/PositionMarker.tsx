/** Tick on the context-usage bar where automatic compaction runs. */
import type { PositionMarkerProps } from './slots.ts'
import { positionOf } from './store.ts'
import css from './PositionControl.module.css'

/**
 * Follows the slider while it moves. The control states the position in text,
 * so the tick itself stays out of the accessibility tree.
 * @param props - composed slot props.
 * @returns the tick, or nothing without a position.
 */
export function PositionMarker({ useStore }: PositionMarkerProps) {
  const percent = useStore((state) => {
    if (state.budget === null) return undefined
    const position = state.draft === null ? state.budget.current : positionOf(state.budget, state.draft.percent)
    return position?.percent
  })
  return percent === undefined
    ? null
    : <span className={css.marker} style={{ left: `${percent}%` }} data-compaction-marker={percent} aria-hidden />
}
