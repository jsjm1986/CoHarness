// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { MathTex } from '../src/markdown/katex.tsx'

afterEach(() => { cleanup(); vi.doUnmock('katex'); vi.restoreAllMocks() })

it('keeps both TeX sources readable while loading and renders only mounted formulas on arrival', async () => {
  const real = await vi.importActual<typeof import('katex')>('katex')
  const load = Promise.withResolvers<typeof real>()
  vi.doMock('katex', () => load.promise)
  const inline = render(<MathTex value="x^2" displayMode={false} />)
  const block = render(<MathTex value="E = mc^2" displayMode={true} />)
  expect(inline.container.querySelector('code.katex-pending')?.textContent).toBe('x^2')
  expect(block.container.querySelector('pre.katex-pending code')?.textContent).toBe('E = mc^2')
  inline.unmount()
  await act(async () => { load.resolve(real) })
  await waitFor(() => { expect(block.container.querySelector('.katex-display')).not.toBeNull() })
})

it('keeps the source readable after a chunk failure without repeatedly importing on edits', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.doMock('katex', () => { throw new Error('chunk unavailable') })
  const view = render(<MathTex value="x" displayMode={false} />)
  await waitFor(() => { expect(warn).toHaveBeenCalledOnce() })
  view.rerender(<MathTex value="y" displayMode={false} />)
  expect(view.container.textContent).toBe('y')
  expect(warn).toHaveBeenCalledOnce()
})

it('caps author-specified dimensions in both inline and display formulas', async () => {
  for (const displayMode of [false, true]) {
    const view = render(<MathTex value={String.raw`\rule{21em}{1em}`} displayMode={displayMode} />)
    await waitFor(() => { expect(view.container.querySelector('mspace')).not.toBeNull() })
    const rule = view.container.querySelector('mspace')
    expect(rule?.getAttribute('width')).toBe('20em')
    view.unmount()
  }
})

it('carries the dimension limit into the non-strict rendering fallback', async () => {
  const renderToString = vi.fn<typeof import('katex').default.renderToString>()
    .mockImplementationOnce(() => { throw new Error('strict syntax') }).mockReturnValue('<span>formula</span>')
  vi.doMock('katex', () => ({ default: { renderToString } }))
  const view = render(<MathTex value="x" displayMode={false} />)
  await waitFor(() => { expect(view.getByText('formula')).toBeDefined() })
  expect(renderToString.mock.calls.map(([, options]) => options)).toEqual([
    { displayMode: false, maxSize: 20, throwOnError: true },
    { displayMode: false, maxSize: 20, strict: 'ignore', throwOnError: false },
  ])
})
