// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import { RemoteDesktopBody } from '../src/client/RemoteDesktopBody.tsx'
import type { RemoteDesktopInjected, RemoteDesktopScreen } from '../src/client/face.ts'
import { en } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const TARGET = { nodeId: 'node-1', desktop: 'display-0' }
const ATTACHMENT = {
  id: 'att-1',
  spec: { target: TARGET, level: 'control' as const, recording: false },
  url: 'ws://host/remote-desktop/stream?token=t1',
}

function mountLive(withSave = true) {
  const sendClipboard = vi.fn()
  const saveScreenshotToDocuments = withSave ? vi.fn() : undefined
  let onClipboard: ((text: string) => void) | undefined
  const rfbScreen: RemoteDesktopScreen = {
    disconnect: vi.fn(),
    sendCredentials: vi.fn(),
    setZoom: vi.fn(),
    setQuality: vi.fn(),
    sendCtrlAltDel: vi.fn(),
    sendClipboard,
  }
  const openScreen = vi.fn<RemoteDesktopInjected['openScreen']>((container, _url, options) => {
    onClipboard = options.onClipboard
    const canvas = document.createElement('canvas')
    canvas.toBlob = (callback: BlobCallback) => {
      callback(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }))
    }
    container.appendChild(canvas)
    return rfbScreen
  })
  const gate = new AbortController()
  type TabInfo = ReturnType<ComponentProps<typeof RemoteDesktopBody>['useTabInfo']>
  const info: TabInfo = {
    sidebar: { expanded: true, fullscreen: true },
    panel: { id: 'pane-1' as TabInfo['panel']['id'] },
    tab: {
      id: 'tab-1' as TabInfo['tab']['id'],
      kind: 'remoteDesktop',
      contentId: 'sidebar://remoteDesktop',
      title: '',
      visible: true,
      signal: gate.signal,
      navigation: { address: 'sidebar://remoteDesktop', params: TARGET, revision: 1 },
      actions: {
        bindCommands: vi.fn(() => vi.fn()),
        openResource: vi.fn(),
        openTab: vi.fn(),
        setPanelMode: vi.fn(),
        close: vi.fn(),
      },
    },
  }
  const props = {
    status: vi.fn().mockResolvedValue({
      target: TARGET, available: true, attachments: 0, level: 'control' as const, recording: false, consented: true,
    }),
    confirm: vi.fn(),
    attach: vi.fn().mockResolvedValue(ATTACHMENT),
    openScreen,
    useTabInfo: () => info,
    useCanSaveToDocuments: <S,>(s: (v: boolean) => S) => s(withSave),
    saveScreenshotToDocuments,
    t: (key: keyof typeof en) => en[key],
  }
  const typedProps: ComponentProps<typeof RemoteDesktopBody> = props as never
  const view = render(<RemoteDesktopBody {...typedProps} />)
  return { view, sendClipboard, saveScreenshotToDocuments, emitClipboard: (text: string) => { onClipboard?.(text) } }
}

describe('RemoteDesktopBody screenshot and clipboard tools', () => {
  it('captures PNG screenshot for download and Save to My Documents', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:rdp-shot')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const h = mountLive(true)
    await screen.findByRole('button', { name: en.screenshot })

    fireEvent.click(screen.getByRole('button', { name: en.screenshot }))
    fireEvent.click(screen.getByRole('menuitem', { name: en.screenshotDownload }))
    expect(click).toHaveBeenCalledOnce()
    expect((click.mock.instances[0] as HTMLAnchorElement).download).toMatch(/^remote-desktop-node-1-.*\.png$/)

    fireEvent.click(screen.getByRole('button', { name: en.screenshot }))
    fireEvent.click(screen.getByRole('menuitem', { name: en.screenshotSave }))
    await waitFor(() => { expect(h.saveScreenshotToDocuments).toHaveBeenCalledOnce() })
    expect(h.saveScreenshotToDocuments!.mock.calls[0]![0]).toMatch(/^remote-desktop-node-1-.*\.png$/)
    expect(h.saveScreenshotToDocuments!.mock.calls[0]![1]).toBeInstanceOf(Uint8Array)
  })

  it('sends outbound clipboard text and displays received remote clipboard text', async () => {
    const h = mountLive(false)
    await screen.findByRole('button', { name: en.clipboard })
    fireEvent.click(screen.getByRole('button', { name: en.clipboard }))

    const input = screen.getByPlaceholderText(en.clipboardPlaceholder)
    fireEvent.change(input, { target: { value: 'hello remote' } })
    fireEvent.click(screen.getByRole('button', { name: en.clipboardSend }))
    expect(h.sendClipboard).toHaveBeenCalledExactlyOnceWith('hello remote')

    act(() => { h.emitClipboard('copied from linux') })
    expect(screen.getByText('copied from linux')).toBeTruthy()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByPlaceholderText(en.clipboardPlaceholder)).toBeNull()
  })
})
