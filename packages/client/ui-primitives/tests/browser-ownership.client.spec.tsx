// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { Menu } from '../src/Menu.tsx'
import { useCopyFeedback } from '../src/use-copy-feedback.ts'
import { useDismissOnHiddenOwner } from '../src/useDismissOnHiddenOwner.ts'

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals() })

it('keeps one observer across rerenders and calls the current dismissal callback', async () => {
  const observe = vi.spyOn(MutationObserver.prototype, 'observe')
  function Surface({ close }: { close: () => void }) {
    const ref = useRef<HTMLSpanElement>(null)
    useDismissOnHiddenOwner(ref, true, close)
    return <span ref={ref}>anchor</span>
  }
  const early = vi.fn(), latest = vi.fn()
  const view = render(<Surface close={early} />)
  const watched = observe.mock.calls.length
  view.rerender(<Surface close={latest} />)
  expect(observe).toHaveBeenCalledTimes(watched)
  await act(async () => { view.container.hidden = true })
  expect(latest).toHaveBeenCalledOnce()
  expect(early).not.toHaveBeenCalled()
})

it('releases copy feedback timers and ignores clipboard completion after unmount', async () => {
  function Copy() {
    const { onCopy, copied } = useCopyFeedback(() => 'one line')
    return <button onClick={onCopy}>{copied ? 'Copied' : 'Copy'}</button>
  }
  vi.useFakeTimers()
  const write = Promise.withResolvers<undefined>()
  vi.stubGlobal('navigator', { clipboard: { writeText: () => write.promise } })
  const pending = render(<Copy />)
  fireEvent.click(pending.getByRole('button'))
  pending.unmount()
  await act(async () => { write.resolve(undefined) })
  expect(vi.getTimerCount()).toBe(0)
  const settled = render(<Copy />)
  await act(async () => { fireEvent.click(settled.getByRole('button')) })
  expect(settled.getByRole('button').textContent).toBe('Copied')
  settled.unmount()
  expect(vi.getTimerCount()).toBe(0)
})

it('observes a portaled menu anchor without polling and follows a position-only change', () => {
  const observers: { notify: (ratio: number) => void; disconnect: () => void }[] = []
  class Observer {
    constructor(notify: (entries: { intersectionRatio: number }[]) => void) {
      observers.push({ notify: (ratio) => { notify([{ intersectionRatio: ratio }]) }, disconnect: this.disconnect })
    }
    observe = vi.fn()
    disconnect = vi.fn()
  }
  vi.stubGlobal('IntersectionObserver', Observer)
  const frames = vi.spyOn(window, 'requestAnimationFrame')
  const view = render(<Menu portal open anchor={<button>Choose</button>} items={[{ id: 'a', label: 'A' }]} onClose={() => {}} />)
  const anchor = view.getByRole('button', { name: 'Choose' }).parentElement!
  vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(80, 50, 30, 15))
  act(() => { observers[0]!.notify(1) })
  expect(view.getByRole('menu').style.left).toBe('80px')
  expect(frames).not.toHaveBeenCalled()
  act(() => { observers.at(-1)!.notify(0.5) })
  expect(frames).toHaveBeenCalledOnce()
  const cancel = vi.spyOn(window, 'cancelAnimationFrame')
  act(() => { observers.at(-1)!.notify(1) })
  expect(cancel).toHaveBeenCalledOnce()
  view.unmount()
  expect(observers.at(-1)?.disconnect).toHaveBeenCalledOnce()
})
