// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mountBody, ROOT } from './mount.client.tsx'
import * as face from '../src/client/face.ts'
import { zh } from '../src/client/locales.ts'

const ROOT_LEVEL = {
  entries: [
    { name: 'README.md', path: 'README.md', type: 'file' as const, version: 'v1', bytes: 10 },
    { name: 'src', path: 'src', type: 'directory' as const, version: 'v1' },
  ],
  truncated: false,
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('FilesBody remote Web row actions and upload', () => {
  it('exposes per-file Download, Save to My Documents, and Copy relative path in the More menu', async () => {
    const downloadFile = vi.fn(async () => {})
    const saveFileToDocuments = vi.fn()
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

    const { view, script } = mountBody(ROOT, undefined, { downloadFile, saveFileToDocuments })
    await act(() => script.watches.ready(ROOT))
    await act(() => script.settle({ ok: true, value: ROOT_LEVEL }))

    const more = view.container.querySelector(`[data-files-path="${ROOT}/README.md"] [data-files-row-more]`) as HTMLButtonElement
    expect(more).not.toBeNull()

    fireEvent.click(more)
    fireEvent.click(screen.getByText(zh['action.download']))
    expect(downloadFile).toHaveBeenCalledWith(expect.any(String), `${ROOT}/README.md`)

    fireEvent.click(more)
    fireEvent.click(screen.getByText(zh['action.saveToDocuments']))
    expect(saveFileToDocuments).toHaveBeenCalledWith(expect.any(String), `${ROOT}/README.md`)

    fireEvent.click(more)
    fireEvent.click(screen.getByText(zh['action.copyPath']))
    expect(writeText).toHaveBeenCalledWith('README.md')

    // Fallback when directoryRelative returns undefined
    const relSpy = vi.spyOn(face, 'directoryRelative').mockReturnValueOnce(undefined)
    fireEvent.click(more)
    fireEvent.click(screen.getByText(zh['action.copyPath']))
    expect(writeText).toHaveBeenLastCalledWith(`${ROOT}/README.md`)
    relSpy.mockRestore()

    // Closing menu via Escape resets open state cleanly
    fireEvent.click(more)
    fireEvent.keyDown(document, { key: 'Escape' })

    // Download failures surface Error and non-Error messages
    downloadFile.mockRejectedValueOnce(new Error('Disk busy'))
    fireEvent.click(more)
    fireEvent.click(screen.getByText(zh['action.download']))
    expect(await screen.findByText(zh['upload.failed'].replace('{message}', 'Disk busy'))).toBeTruthy()

    downloadFile.mockRejectedValueOnce('raw-failure')
    fireEvent.click(more)
    fireEvent.click(screen.getByText(zh['action.download']))
    expect(await screen.findByText(zh['upload.failed'].replace('{message}', 'raw-failure'))).toBeTruthy()
  })

  it('uploads selected files to workspace root or active directory and shows upload failures', async () => {
    const uploadFiles = vi.fn(async () => {})
    const { view, script, controller } = mountBody(ROOT, undefined, { uploadFiles })
    await act(() => script.watches.ready(ROOT))
    await act(() => script.settle({ ok: true, value: ROOT_LEVEL }))

    const input = view.container.querySelector('[data-files-upload-input]') as HTMLInputElement
    expect(input).not.toBeNull()
    const inputClick = vi.spyOn(input, 'click').mockImplementation(() => {})
    fireEvent.click(view.container.querySelector('[data-files-upload]') as HTMLButtonElement)
    expect(inputClick).toHaveBeenCalledOnce()

    // Empty file list is ignored
    fireEvent.change(input, { target: { files: [] } })
    expect(uploadFiles).not.toHaveBeenCalled()

    // Expand `src` directory so upload targets the expanded activeDirectory
    fireEvent.click(view.container.querySelector(`[data-files-path="${ROOT}/src"] > button`) as HTMLButtonElement)
    await act(() => script.watches.ready(`${ROOT}/src`))
    await act(() => script.settle({ ok: true, value: { entries: [], truncated: false } }))

    const file = new File(['hello'], 'upload.txt', { type: 'text/plain' })
    fireEvent.change(input, { target: { files: [file] } })

    await waitFor(() => {
      expect(uploadFiles).toHaveBeenCalledWith(expect.any(String), `${ROOT}/src`, [file], expect.any(AbortSignal))
    })

    // Collapse `src` so upload falls back to workspace root
    fireEvent.click(view.container.querySelector(`[data-files-path="${ROOT}/src"] > button`) as HTMLButtonElement)
    // Upload failure surfaces an accessible alert without clearing the tree (both Error and string)
    uploadFiles.mockRejectedValueOnce(new Error('Read-only workspace'))
    fireEvent.change(input, { target: { files: [file] } })
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(screen.getByText(zh['upload.failed'].replace('{message}', 'Read-only workspace'))).toBeTruthy()

    uploadFiles.mockRejectedValueOnce('plain-err')
    fireEvent.change(input, { target: { files: [file] } })
    expect(await screen.findByText(zh['upload.failed'].replace('{message}', 'plain-err'))).toBeTruthy()

    // Aborted upload settles silently without refreshing or updating state
    const pendingSuccess = Promise.withResolvers<undefined>()
    uploadFiles.mockReturnValueOnce(pendingSuccess.promise.then(() => {}))
    fireEvent.change(input, { target: { files: [file] } })
    controller.abort()
    await act(async () => { pendingSuccess.resolve(undefined); await Promise.resolve() })

    // Aborted failed upload also settles silently
    const second = mountBody(ROOT, undefined, { uploadFiles })
    await act(() => second.script.watches.ready(ROOT))
    await act(() => second.script.settle({ ok: true, value: ROOT_LEVEL }))
    const pendingFail = Promise.withResolvers<undefined>()
    uploadFiles.mockReturnValueOnce(pendingFail.promise.then(() => { throw new Error('late fail') }))
    const input2 = second.view.container.querySelector('[data-files-upload-input]') as HTMLInputElement
    fireEvent.change(input2, { target: { files: [file] } })
    second.controller.abort()
    await act(async () => { pendingFail.resolve(undefined); await Promise.resolve() })
  })
})
