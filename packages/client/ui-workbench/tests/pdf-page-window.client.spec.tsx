// @vitest-environment jsdom
/** The scrolling element and real page wrappers share a deterministic vertical layout. */
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PdfPageWindow } from '../src/client/pdf/page-window.tsx'
import type { PdfViewState } from '../src/client/contract/pdf-preview.ts'

afterEach(cleanup)

function reader(count: number, position: PdfViewState) {
  const port = document.createElement('div')
  document.body.append(port)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this === port) return new DOMRect(0, 20, 220, 300)
    if (this.dataset.pdfPage === undefined) return new DOMRect()
    let start = 0
    for (let sibling = this.previousElementSibling; sibling instanceof HTMLElement; sibling = sibling.previousElementSibling) {
      start += sibling.dataset.pdfPage === undefined ? parseFloat(sibling.style.height) : 100
    }
    return new DOMRect(0, 20 + start - port.scrollTop, 220, 100)
  })
  const view = render(<PdfPageWindow count={count} position={position} scrollport={port}
    render={page => <div data-pdf-page={page}>{page}</div>} />, { container: port })
  const scroll = (top: number): void => {
    port.scrollTop = top
    fireEvent.scroll(port)
  }
  const current = () => [...port.querySelectorAll<HTMLElement>('[data-pdf-page]')].map(row => Number(row.dataset.pdfPage))
  return { port, view, scroll, current }
}

describe('PDF reading position', () => {
  it('follows the scrollbar into both spacers and keeps the same place when replacing surrounding pages', () => {
    const position: PdfViewState = { page: 1 }
    const { current, scroll, port } = reader(96, position)
    expect(current()).toHaveLength(25)
    scroll(2_500 + 24.25 * 720)
    expect(position.page).toBe(50)
    expect(position.offset).toBeCloseTo(0.25)
    expect(current()).toContain(50)
    const mid = port.querySelector<HTMLElement>('[data-pdf-page="50"]')!
    expect(mid.getBoundingClientRect().top).toBe(-5)
    scroll(port.scrollTop + 20)
    expect(position.page).toBe(50)
    expect(position.offset).toBeCloseTo(0.45)
    scroll(720 * 8.5)
    expect(position.page).toBe(9)
    expect(position.offset).toBeCloseTo(0.5)
    expect(current()[0]).toBe(1)
    scroll(100_000)
    expect(position).toEqual({ page: 96, offset: 1 })
    expect(current().at(-1)).toBe(96)
    scroll(0)
    expect(position).toEqual({ page: 1, offset: 0 })
  })

  it('restores a fractional position when reopening and clamps the retained page after a shorter reload', () => {
    const position = { page: 57, offset: 0.45 }
    const opened = reader(96, position)
    expect(opened.port.querySelector('[data-pdf-page="57"]')!.getBoundingClientRect().top).toBe(-25)
    act(() => { opened.view.unmount() })
    const shorter = reader(3, { page: 57 })
    expect(shorter.current()).toEqual([1, 2, 3])
    expect(shorter.port.scrollTop).toBe(200)
  })

  it('honours the most recent scroll if the reader returns before the previous window mounts', () => {
    const position = { page: 1 }
    const { current, scroll } = reader(96, position)
    act(() => {
      scroll(30_000)
      scroll(125)
    })
    expect(current()[0]).toBe(1)
    expect(position.page).toBe(2)
  })

  it('can reopen an empty PDF after reading another version at a fractional position', () => {
    const { current, scroll } = reader(0, { page: 9, offset: 0.4 })
    expect(current()).toEqual([])
    scroll(0)
    expect(current()).toEqual([])
  })
})
