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
