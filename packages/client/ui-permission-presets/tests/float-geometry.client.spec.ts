/** The floating desktop window stays reachable in every supported viewport. */
import { describe, expect, it } from 'vitest'
import { EDGE, initialPlacement, nextCorner, within } from '../src/client/float-geometry.ts'

const page = { width: 1200, height: 800 }

describe('float placement', () => {
  it('starts in the upper right corner below the header', () => {
    expect(initialPlacement(page)).toEqual({ x: 1200 - 360 - EDGE, y: 64, width: 360 })
  })

  it.each([
    [{ x: -500, y: -500, width: 360 }, { x: EDGE, y: EDGE, width: 360 }],
    [{ x: 5000, y: 5000, width: 360 }, { x: 1200 - 360 - EDGE, y: 800 - 200 - EDGE, width: 360 }],
    [{ x: 100, y: 100, width: 10 }, { x: 100, y: 100, width: 260 }],
    [{ x: 100, y: 100, width: 9000 }, { x: 100, y: 100, width: 720 }],
  ])('keeps %o inside the page', (requested, expected) => {
    expect(within(requested, 200, page)).toEqual(expected)
  })

  it('fits a small page and pins content taller than the page to its top', () => {
    expect(within({ x: 900, y: 900, width: 360 }, 700, { width: 240, height: 320 })).toEqual({ x: EDGE, y: EDGE, width: 208 })
  })

  it('visits all four corners in order and returns to the first', () => {
    let placement = initialPlacement(page)
    const visited = Array.from({ length: 4 }, () => {
      const next = nextCorner(placement, 200, page)
      placement = next.placement
      return next.corner
    })
    expect(visited).toEqual(['bottomRight', 'bottomLeft', 'topLeft', 'topRight'])
    expect(placement).toEqual(initialPlacement(page))
  })
})
