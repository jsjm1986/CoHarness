// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useSyncExternalStore } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import { SessionLogDownloadController } from '../src/client/controller.ts'
import { SessionLogDownloadHeaderAction } from '../src/client/HeaderAction.tsx'
import { SessionLogDownloadMobileHeaderAction } from '../src/client/MobileHeaderAction.tsx'
import type { SessionLogDownloadDialogProps } from '../src/client/Dialog.tsx'
import { en } from '../src/client/locales.ts'

const SID = 'session-export-header' as SessionId

function bindSessionExport(controller: SessionLogDownloadController) {
  return function useSessionLogDownload<T>(selector: (state: ReturnType<typeof controller.store.getSnapshot>) => T): T {
    return useSyncExternalStore(
      listener => controller.store.subscribe(listener),
      () => selector(controller.store.getSnapshot()),
    )
  }
}

function bench() {
  const controller = new SessionLogDownloadController(async () => new Response('zip'), vi.fn())
  const request = vi.fn((sessionId: SessionId) => controller.download(sessionId))
  const dismiss = vi.fn((sessionId: SessionId) => { controller.dismiss(sessionId) })
  const useSessionLogDownload = bindSessionExport(controller)
  const props = {
    sessionId: SID,
    useSessionLogDownload,
    request,
    dismiss,
    t: (key: keyof typeof en): string => en[key],
  } as unknown as SessionLogDownloadDialogProps
  const view = render(<SessionLogDownloadHeaderAction {...props} />)
  return { controller, request, view, props }
}

afterEach(cleanup)

describe('Session export Header action', () => {
  it('keeps the same contribution usable across layout changes and resets confirmation for another Session', async () => {
    const b = bench()
    fireEvent.click(b.view.getByRole('button', { name: 'Session log' }))
    b.view.rerender(<SessionLogDownloadHeaderAction {...b.props} compact />)
    expect(b.view.queryByRole('button', { name: 'Confirm download?' })).toBeNull()
    b.view.rerender(<SessionLogDownloadHeaderAction {...b.props} />)
    fireEvent.click(b.view.getByRole('button', { name: 'Session log' }))

    const next = 'another-session' as SessionId
    b.view.rerender(<SessionLogDownloadHeaderAction {...b.props} sessionId={next} />)
    fireEvent.click(b.view.getByRole('button', { name: 'Session log' }))
    expect(b.request).not.toHaveBeenCalled()
    fireEvent.click(b.view.getByRole('button', { name: 'Confirm download?' }))
    await waitFor(() => { expect(b.request).toHaveBeenCalledExactlyOnceWith(next) })
  })

  it('renders the 111×32 text capsule and downloads through the shared controller', async () => {
    const b = bench()
    const button = b.view.getByRole('button', { name: 'Session log' })
    expect(button.querySelector('svg')).not.toBeNull()
    // First click arms the confirmation; the button label changes.
    fireEvent.click(button)
    expect(b.request).not.toHaveBeenCalled()
    const confirming = b.view.getByRole('button', { name: 'Confirm download?' })
    expect(confirming).toBeTruthy()
    fireEvent.click(confirming)
    await waitFor(() => { expect(b.request).toHaveBeenCalledWith(SID) })
    expect(await b.view.findByRole('dialog', { name: 'Session download started' })).toBeTruthy()
  })

  it('disables the capsule while either entry path downloads this Session', async () => {
    const b = bench()
    let release!: (response: Response) => void
    const pending = new Promise<Response>((resolve) => { release = resolve })
    const controller = new SessionLogDownloadController(() => pending, vi.fn())
    const useSessionLogDownload = bindSessionExport(controller)
    b.view.rerender(<SessionLogDownloadHeaderAction {...({
      sessionId: SID,
      useSessionLogDownload,
      request: (sessionId: SessionId) => controller.download(sessionId),
      dismiss: (sessionId: SessionId) => { controller.dismiss(sessionId) },
      t: (key: keyof typeof en): string => en[key],
    } as unknown as SessionLogDownloadDialogProps)} />)

    const download = controller.download(SID)
    const button = b.view.getByRole('button', { name: 'Session log' })
    await waitFor(() => { expect(button.getAttribute('aria-busy')).toBe('true') })
    expect((button as HTMLButtonElement).disabled).toBe(true)
    release(new Response('zip'))
    await download
    await waitFor(() => { expect(button.getAttribute('aria-busy')).toBe('false') })
  })

  it('renders the compact icon action with the shared download dialog', async () => {
    const b = bench()
    b.view.rerender(
      <SessionLogDownloadMobileHeaderAction
        {...b.props}
      />,
    )
    const button = b.view.getByRole('button', { name: 'Export Session log' })
    expect(button.querySelector('svg')).not.toBeNull()
    fireEvent.click(button)
    await waitFor(() => { expect(b.request).toHaveBeenCalledWith(SID) })
    expect(await b.view.findByRole('dialog', { name: 'Session download started' })).toBeTruthy()
  })
})
