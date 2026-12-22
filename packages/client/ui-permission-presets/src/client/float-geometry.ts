/** Placement of the floating desktop window in CSS pixels. */

/** Top-left corner and width; height follows the content. */
export interface FloatPlacement { readonly x: number; readonly y: number; readonly width: number }
/** Layout viewport. */
export interface FloatBounds { readonly width: number; readonly height: number }

/** Distance kept from the viewport edges. */
export const EDGE = 16
/** Clears the conversation header, whose controls stay reachable at the initial position. */
const TOP = 64
const MIN_WIDTH = 260
const MAX_WIDTH = 720
const INITIAL_WIDTH = 360

const between = (value: number, low: number, high: number): number => Math.max(low, Math.min(value, high))

/**
 * Keep a window reachable after movement, resizing, new content or a changed viewport.
 * @param placement - requested corner and width.
 * @param height - current rendered height.
 * @param bounds - layout viewport.
 * @returns the nearest placement inside the viewport.
 */
export function within(placement: FloatPlacement, height: number, bounds: FloatBounds): FloatPlacement {
  const width = between(placement.width, Math.min(MIN_WIDTH, bounds.width - 2 * EDGE), Math.min(MAX_WIDTH, bounds.width - 2 * EDGE))
  return { width, x: between(placement.x, EDGE, bounds.width - width - EDGE), y: between(placement.y, EDGE, bounds.height - height - EDGE) }
}

/**
 * Place a new window in the upper right corner of the conversation.
 * @param bounds - layout viewport.
 * @returns the initial placement.
 */
export function initialPlacement(bounds: FloatBounds): FloatPlacement {
  return { x: bounds.width - INITIAL_WIDTH - EDGE, y: TOP, width: INITIAL_WIDTH }
}

/** Corners visited in order by activating the move control without dragging. */
export type FloatCorner = 'topRight' | 'bottomRight' | 'bottomLeft' | 'topLeft'
const NEXT: Record<FloatCorner, FloatCorner> = { topRight: 'bottomRight', bottomRight: 'bottomLeft', bottomLeft: 'topLeft', topLeft: 'topRight' }

/**
 * Choose the corner after the one nearest to the window.
 * @param placement - current placement.
 * @param height - current rendered height.
 * @param bounds - layout viewport.
 * @returns the next corner and its placement.
 */
export function nextCorner(placement: FloatPlacement, height: number,
  bounds: FloatBounds): { corner: FloatCorner; placement: FloatPlacement } {
  const right = placement.x + placement.width / 2 > bounds.width / 2, bottom = placement.y + height / 2 > bounds.height / 2
  const corner = NEXT[bottom ? right ? 'bottomRight' : 'bottomLeft' : right ? 'topRight' : 'topLeft']
  return { corner, placement: within({ width: placement.width, x: corner.endsWith('Right') ? bounds.width : 0,
    y: corner.startsWith('bottom') ? bounds.height : TOP }, height, bounds) }
}
