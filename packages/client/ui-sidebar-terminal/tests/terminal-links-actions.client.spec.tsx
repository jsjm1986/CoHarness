// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { ILinkProvider } from '@xterm/xterm'
import { findTerminalLinks, readTerminalScrollback, registerTerminalLinkProvider } from '../src/client/terminal-links.ts'
import { TerminalRenameItem } from '../src/client/TerminalTitle.tsx'
import { en } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('terminal scrollback, link provider, and tab-menu remote actions', () => {
  it('reads active scrollback lines and strips trailing blank lines', () => {
    const lines = ['first line', 'second line', '', '']
    const text = readTerminalScrollback({
      buffer: {
        active: {
          length: lines.length,
          getLine: (index: number) => index === 2 ? undefined : { translateToString: () => lines[index] ?? '' },
        },
      } as never,
    })
    expect(text).toBe('first line\nsecond line')
    expect(readTerminalScrollback({})).toBe('')
  })

  it('detects http(s) links, strips trailing punctuation, and activates window.open safely', () => {
    const opened: string[] = []
    const links = findTerminalLinks('Visit https://example.test/docs?a=1. Also http://127.0.0.1:8080!', 3, (url) => {
      opened.push(url)
    })
    expect(links).toHaveLength(2)
    expect(links[0]?.text).toBe('https://example.test/docs?a=1')
    expect(links[0]?.range).toEqual({ start: { x: 7, y: 3 }, end: { x: 35, y: 3 } })
    expect(links[1]?.text).toBe('http://127.0.0.1:8080')
    links[0]?.activate({} as MouseEvent, links[0].text)
    expect(opened).toEqual(['https://example.test/docs?a=1'])

    let registered: ILinkProvider | undefined
    const dispose = vi.fn()
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)
    const handle = registerTerminalLinkProvider({
      buffer: {
        active: {
          getLine: (idx: number) => idx === 0
            ? { translateToString: () => 'See https://a.test/x' }
            : idx === 1
              ? { translateToString: () => 'plain text only' }
              : undefined,
        },
      } as never,
      registerLinkProvider: (provider: ILinkProvider) => {
        registered = provider
        return { dispose }
      },
    })

    const cb = vi.fn()
    registered?.provideLinks(1, cb)
    const returned = cb.mock.calls[0]?.[0] as { activate: (e: MouseEvent, text: string) => void }[] | undefined
    expect(returned).toHaveLength(1)
    returned?.[0]?.activate({} as MouseEvent, 'https://a.test/x')
    expect(openSpy).toHaveBeenCalledWith('https://a.test/x', '_blank', 'noopener,noreferrer')
    registered?.provideLinks(2, cb)
    expect(cb).toHaveBeenLastCalledWith(undefined)
    registered?.provideLinks(99, cb)
    expect(cb).toHaveBeenLastCalledWith(undefined)
    handle.dispose()
    expect(dispose).toHaveBeenCalledOnce()

    // Without registerLinkProvider, returns an inert disposable.
    expect(() => { registerTerminalLinkProvider({}).dispose() }).not.toThrow()
  })

  it('renders copy, paste, export, and save actions in the terminal tab menu', () => {
    const dismiss = vi.fn()
    const renameTitle = vi.fn()
    const actions = {
      copy: vi.fn(async () => true),
      paste: vi.fn(async () => true),
      exportScrollback: vi.fn(),
      saveScrollback: vi.fn(),
      writable: () => true,
    }
    const view = render(
      <TerminalRenameItem
        tab={{ id: 'tab-1', kind: 'terminal' }}
        dismiss={dismiss}
        renameTitle={renameTitle}
        actionsFor={() => actions}
        useCanSaveToDocuments={s => s(true)}
        t={makeTranslate(en)}
      />,
    )
    fireEvent.click(view.getByRole('menuitem', { name: en.copyOutput }))
    expect(actions.copy).toHaveBeenCalledOnce()
    fireEvent.click(view.getByRole('menuitem', { name: en.paste }))
    expect(actions.paste).toHaveBeenCalledOnce()
    fireEvent.click(view.getByRole('menuitem', { name: en.exportOutput }))
    expect(actions.exportScrollback).toHaveBeenCalledOnce()
    fireEvent.click(view.getByRole('menuitem', { name: en.saveOutput }))
    expect(actions.saveScrollback).toHaveBeenCalledOnce()
  })
})
