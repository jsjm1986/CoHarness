/** Continuous PDF scrolling with a bounded number of mounted page renderers. */
import { Fragment, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { PdfViewState } from '../contract/pdf-preview.ts'
import css from './PdfBody.module.css'

const PAGE_WINDOW = 25
const WINDOW_MARGIN = 4
// Keep distant page numbers reachable within browser layout coordinate limits.
const MAX_SPACER_PIXELS = 8_000_000
const ESTIMATED_PAGE_HEIGHT = 720

function firstPage(page: number, count: number): number {
  return Math.max(1, Math.min(count - PAGE_WINDOW + 1, page - Math.floor(PAGE_WINDOW / 2)))
}

/**
 * Unmounted pages share two scroll spacers. Mounted pages retain their actual dimensions.
 * @param props - page count, tab-owned position, scrollport, and document page renderer.
 * @returns the continuous document surface.
 */
export function PdfPageWindow({ count, position, scrollport, render }: {
  readonly count: number
  readonly position: PdfViewState
  readonly scrollport: HTMLElement | null
  readonly render: (page: number, initial: number) => ReactNode
}): ReactNode {
  const initial = useRef(Math.max(1, Math.min(position.page, count))).current
  const [first, setFirst] = useState(() => firstPage(initial, count))
  const last = Math.min(first + PAGE_WINDOW - 1, count)
  const step = Math.min(ESTIMATED_PAGE_HEIGHT, MAX_SPACER_PIXELS / count)
  const section = useRef<HTMLElement>(null)
  const restore = useRef<{ page: number; offset: number } | undefined>(initial === 1 && !position.offset
    ? undefined : { page: initial, offset: position.offset ?? 0 })

  useLayoutEffect(() => {
    if (scrollport === null || count === 0) return
    const surface = section.current as HTMLElement
    const target = restore.current
    if (target !== undefined) {
      const row = surface.querySelector<HTMLElement>(`[data-pdf-page="${target.page}"]`) as HTMLElement
      const box = row.getBoundingClientRect()
      scrollport.scrollTop += box.top - scrollport.getBoundingClientRect().top + box.height * target.offset
      position.page = target.page
      restore.current = undefined
    }
    const onScroll = (): void => {
      const rows = surface.querySelectorAll<HTMLElement>('[data-pdf-page]')
      const top = scrollport.getBoundingClientRect().top
      let at = first
      for (const row of rows) {
        const box = row.getBoundingClientRect()
        if (box.top > top) {
          at += (top - box.top) / step
          break
        }
        if (box.bottom > top) {
          at += (top - box.top) / box.height
          break
        }
        at++
        if (at > last) at += (top - box.bottom) / step
      }
      at = Math.min(count + 1, Math.max(1, at))
      const page = Math.min(count, Math.floor(at))
      position.page = page
      position.offset = at - page
      const next = page < first + WINDOW_MARGIN || page > last - WINDOW_MARGIN ? firstPage(page, count) : first
      restore.current = next === first ? undefined : { page, offset: position.offset }
      setFirst(next)
    }
    scrollport.addEventListener('scroll', onScroll, { passive: true })
    return () => { scrollport.removeEventListener('scroll', onScroll) }
  }, [count, first, last, position, scrollport, step])

  return <section ref={section} className={css.body} data-pdf-preview>
    {first > 1 && <div aria-hidden="true" className={css.spacer} style={{ height: (first - 1) * step }} />}
    {Array.from({ length: last - first + 1 }, (_, index) => (
      <Fragment key={first + index}>{render(first + index, initial)}</Fragment>
    ))}
    {last < count && <div aria-hidden="true" className={css.spacer} style={{ height: (count - last) * step }} />}
  </section>
}
