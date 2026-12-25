// @vitest-environment jsdom
import { createRef } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SelectionQuote } from '../src/client/chat/SelectionQuote.tsx'

afterEach(() => {
  document.getSelection()?.removeAllRanges()
  cleanup()
})

function select(range: Range) {
  Object.assign(range, { getClientRects: () => [new DOMRect(5, 15, 20, 20), new DOMRect(25, 100, 25, 25)] })
  const selection = document.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  fireEvent(document, new Event('selectionchange'))
}

function setup() {
  const root = createRef<HTMLElement>()
  const append = vi.fn(() => true)
  render(<section ref={root}>
    <div data-quote-source="assistant">
      <div data-quote-exclude="">Thinking</div>
      <p>Run <code>example</code>{'\n'}Done</p>
    </div>
    <div data-quote-source="user">Other message</div>
    <SelectionQuote root={root} label="Quote" append={append} />
  </section>)
  return { append, answer: screen.getByText('example').parentElement! }
}

it('anchors to the final rectangle and quotes inline code and line breaks in the reply', () => {
  const { append, answer } = setup()
  const range = document.createRange()
  range.selectNodeContents(answer)
  select(range)
  const action = screen.getByRole('button')
  expect(action.style.left).toBe('25px')
  expect(action.style.top).toBe('60px')
  fireEvent.click(action)
  expect(append).toHaveBeenCalledWith('> Run example\n> Done\n\n')
  expect(screen.queryByRole('button')).toBeNull()
})

it('rejects reasoning, selections touching reasoning, and selections crossing messages', () => {
  const { append, answer } = setup()
  const range = document.createRange()
  range.selectNodeContents(screen.getByText('Thinking'))
  select(range)
  expect(screen.queryByRole('button')).toBeNull()
  range.setEndAfter(answer)
  select(range)
  expect(screen.queryByRole('button')).toBeNull()
  range.selectNodeContents(answer)
  range.setEndAfter(screen.getByText('Other message'))
  select(range)
  expect(screen.queryByRole('button')).toBeNull()
  expect(append).not.toHaveBeenCalled()
})
