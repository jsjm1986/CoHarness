// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  WorkspaceResourceRegistry, workspaceResourceAddress, type SessionId, type WorkspaceResourceOpenRequest,
} from '@deepseek-ai/dsh-client-runtime/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { WorkspacePreviewActions } from '../src/client/components/WorkspacePreviewActions.tsx'
import { WorkspaceFileBrowser } from '../src/client/components/WorkspaceFileBrowser.tsx'
import { WorkspaceHtmlPreview } from '../src/client/components/WorkspaceHtmlPreview.tsx'
import { WorkspaceMarkdownPreview } from '../src/client/components/WorkspaceMarkdownPreview.tsx'
import { en as htmlEn } from '../src/client/html/locales.ts'
import { en as mdEn } from '../src/client/markdown/locales.ts'
import { previewRecoveryLabels, PreviewResourceBinding } from './workspace-preview-resource.fixture.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('WorkspacePreviewActions remote download & Save to My Documents', () => {
  const labels = {
    close: 'Close',
    reload: 'Reload',
    reconnecting: 'Reconnecting',
    reconnectingNotice: 'Reconnecting',
    reloadFailed: 'Reload failed',
    requestFailed: 'Failed',
    requestFailedRetained: 'Retained failure',
    download: 'Download',
    downloading: 'Downloading…',
    share: 'Share',
    downloadFailed: 'Download failed',
    saveToDocuments: 'Save to My Documents',
  }

  it('triggers download, shows error without hiding content on failure, and invokes Save to My Documents', async () => {
    const onDownload = vi.fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('offline'))
    const onSaveToDocuments = vi.fn()
    const onShare = vi.fn()

    render(
      <WorkspacePreviewActions
        close={vi.fn()}
        reload={vi.fn(async () => {})}
        onDownload={onDownload}
        onSaveToDocuments={onSaveToDocuments}
        onShare={onShare}
        disabled={false}
        denied={false}
        hasContent={true}
        failure={undefined}
        message={undefined}
        labels={labels}
      />,
    )

    const downloadBtn = screen.getByRole('button', { name: 'Download' })
    fireEvent.click(downloadBtn)
    await waitFor(() => { expect(onDownload).toHaveBeenCalledTimes(1) })
    expect(screen.queryByText('Download failed')).toBeNull()

    fireEvent.click(downloadBtn)
    expect(await screen.findByText('Download failed')).toBeTruthy()

    fireEvent.click(downloadBtn)
    await waitFor(() => { expect(onDownload).toHaveBeenCalledTimes(3) })

    fireEvent.click(screen.getByRole('button', { name: 'Save to My Documents' }))
    expect(onSaveToDocuments).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Share' }))
    expect(onShare).toHaveBeenCalledOnce()
  })

  it('falls back to the download label when no downloading label is supplied', async () => {
    const pending = Promise.withResolvers<boolean>()
    const { downloading: _downloading, ...labelsWithoutDownloading } = labels
    render(
      <WorkspacePreviewActions
        close={vi.fn()}
        reload={vi.fn(async () => {})}
        onDownload={() => pending.promise}
        disabled={false}
        denied={false}
        hasContent={true}
        failure={undefined}
        message={undefined}
        labels={labelsWithoutDownloading}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Download' }))
    expect(screen.getByRole('button', { name: 'Download' })).toHaveProperty('disabled', true)
    await act(async () => { pending.resolve(true); await Promise.resolve() })
  })
})

describe('WorkspaceFileBrowser remote download, save, and upload', () => {
  it('exposes row Download and Save to My Documents and footer Upload with refresh', async () => {
    const list = vi.fn(async () => ({
      entries: [{ name: 'report.md', path: 'report.md', type: 'file' as const, version: 'v1', bytes: 12 }],
      truncated: false,
    }))
    const download = vi.fn(async () => {})
    const share = vi.fn()
    const saveToDocuments = vi.fn()
    const upload = vi.fn(async () => {})
    const labels = {
      close: 'Close',
      title: 'Workspace files',
      root: 'Root',
      up: 'Up',
      loading: 'Loading',
      empty: 'Empty',
      directory: 'Dir ',
      truncated: 'Truncated',
      error: 'Error',
      reload: 'Reload',
      download: 'Download',
      downloadFailed: 'Download failed',
      saveToDocuments: 'Save to Docs',
      share: 'Share',
      upload: 'Upload file',
      uploading: 'Uploading…',
      uploadFailed: 'Upload failed',
    }

    const view = render(
      <WorkspaceFileBrowser
        sessionId={'s1' as SessionId}
        runtimeTarget={{ kind: 'base' }}
        list={list}
        open={vi.fn()}
        download={download}
        share={share}
        saveToDocuments={saveToDocuments}
        upload={upload}
        close={vi.fn()}
        labels={labels}
      />,
    )

    expect(await screen.findByText('report.md')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Share report.md' }))
    expect(share).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', runtimeTarget: { kind: 'base' } },
      { name: 'report.md', path: 'report.md', type: 'file', version: 'v1', bytes: 12 })
    fireEvent.click(screen.getByRole('button', { name: 'Download report.md' }))
    await waitFor(() => { expect(download).toHaveBeenCalledTimes(1) })

    // Transfer failures use the localized operation label.
    download.mockRejectedValueOnce(new Error('Denied'))
    fireEvent.click(screen.getByRole('button', { name: 'Download report.md' }))
    expect(await screen.findByText('Download failed')).toBeTruthy()
    download.mockRejectedValueOnce('plain-download-err')
    fireEvent.click(screen.getByRole('button', { name: 'Download report.md' }))
    expect(await screen.findByText('Download failed')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Save to Docs report.md' }))
    expect(saveToDocuments).toHaveBeenCalledTimes(1)

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const clickInput = vi.spyOn(input, 'click').mockImplementation(() => {})
    fireEvent.click(screen.getByRole('button', { name: 'Upload file' }))
    expect(clickInput).toHaveBeenCalledOnce()

    // Empty selection is ignored
    fireEvent.change(input, { target: { files: [] } })
    expect(upload).not.toHaveBeenCalled()

    const file = new File(['abc'], 'new.txt', { type: 'text/plain' })
    fireEvent.change(input, { target: { files: [file] } })
    await waitFor(() => { expect(upload).toHaveBeenCalledTimes(1) })
    await waitFor(() => { expect(list).toHaveBeenCalledTimes(2) })

    // An upload error leaves the file list usable.
    upload.mockRejectedValueOnce(new Error('Too big'))
    fireEvent.change(input, { target: { files: [file] } })
    expect(await screen.findByText('Upload failed')).toBeTruthy()

    upload.mockRejectedValueOnce('non-error-upload')
    fireEvent.change(input, { target: { files: [file] } })
    expect(await screen.findByText('Upload failed')).toBeTruthy()

    // Rerender without uploadFailed / uploading / reload to exercise fallback branches
    const {
      reload: _reload, uploading: _uploading, uploadFailed: _uploadFailed, downloadFailed: _downloadFailed, ...minimalLabels
    } = labels
    view.rerender(
      <WorkspaceFileBrowser
        sessionId={'s1' as SessionId}
        runtimeTarget={{ kind: 'base' }}
        list={list}
        open={vi.fn()}
        download={download}
        upload={upload}
        close={vi.fn()}
        labels={minimalLabels}
      />,
    )
    download.mockRejectedValueOnce(new Error('denied'))
    fireEvent.click(await screen.findByRole('button', { name: 'Download report.md' }))
    expect(await screen.findByText('Error')).toBeTruthy()
    upload.mockRejectedValueOnce('plain-fallback')
    fireEvent.change(input, { target: { files: [file] } })
    expect(await screen.findByText('Error')).toBeTruthy()

    // Unmounting while upload is in-flight aborts and suppresses late state updates (both resolve and reject)
    const pendingSuccess = Promise.withResolvers<undefined>()
    upload.mockReturnValueOnce(pendingSuccess.promise.then(() => {}))
    fireEvent.change(input, { target: { files: [file] } })
    view.unmount()
    await act(async () => { pendingSuccess.resolve(undefined); await Promise.resolve() })

    const { uploading: _uploading2, ...noUploadingLabels } = labels
    const view2 = render(
      <WorkspaceFileBrowser
        sessionId={'s1' as SessionId}
        runtimeTarget={{ kind: 'base' }}
        list={list}
        open={vi.fn()}
        upload={upload}
        close={vi.fn()}
        labels={noUploadingLabels}
      />,
    )
    expect(await screen.findByText('report.md')).toBeTruthy()
    const input2 = document.querySelector('input[type="file"]') as HTMLInputElement
    const pendingFail = Promise.withResolvers<undefined>()
    upload.mockReturnValueOnce(pendingFail.promise.then(() => { throw new Error('aborted fail') }))
    fireEvent.change(input2, { target: { files: [file] } })
    view2.unmount()
    await act(async () => { pendingFail.resolve(undefined); await Promise.resolve() })
  })
})

describe('WorkspaceHtmlPreview and WorkspaceMarkdownPreview remote toolbar actions', () => {
  it('opens packed HTML preview in a new browser tab with noopener,noreferrer', async () => {
    const id = 'html-tab-s1' as SessionId
    const request: WorkspaceResourceOpenRequest = {
      sessionId: id, runtimeTarget: { kind: 'base' }, path: 'index.html', address: workspaceResourceAddress(id, 'index.html'),
    }
    const resources = new WorkspaceResourceRegistry()
    resources.register(request.runtimeTarget, {
      stat: async () => ({ sessionId: id, path: request.path, type: 'file', version: 'v1', bytes: 12, changed: false }),
    }, 5)
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:html-preview-1')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)
    render(
      <PreviewResourceBinding resources={resources} request={request}>{resource => (
        <WorkspaceHtmlPreview
          request={request}
          resource={resource}
          read={async () => ({ bytes: btoa('<p>hi</p>'), version: 'v1' })}
          renderHtml={async () => '<p>hi</p>'}
          htmlT={key => (htmlEn as Record<string, string>)[key] ?? key}
          close={vi.fn()}
          labels={{
            close: 'Close', reload: 'Reload', reconnecting: 'Reconnecting',
            ...previewRecoveryLabels, changed: 'Changed', openNewTab: 'Open in new tab',
          }}
        />
      )}</PreviewResourceBinding>,
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Open in new tab' }))
    expect(openSpy).toHaveBeenCalledWith('blob:html-preview-1', '_blank', 'noopener,noreferrer')
  })

  it('copies Markdown source, resets copied indicator after timeout, and handles clipboard denial', async () => {
    const id = 'md-copy-s1' as SessionId
    const request: WorkspaceResourceOpenRequest = {
      sessionId: id, runtimeTarget: { kind: 'base' }, path: 'notes.md', address: workspaceResourceAddress(id, 'notes.md'),
    }
    const resources = new WorkspaceResourceRegistry()
    resources.register(request.runtimeTarget, {
      stat: async () => ({ sessionId: id, path: request.path, type: 'file', version: 'v1', bytes: 10, changed: false }),
    }, 5)
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const view = render(
      <PreviewResourceBinding resources={resources} request={request}>{resource => (
        <WorkspaceMarkdownPreview
          request={request}
          resource={resource}
          read={async () => ({ path: request.path, offset: 1, limit: 5, text: '# Hello\n', eof: true, version: 'v1' })}
          markdownT={makeTranslate(mdEn)}
          close={vi.fn()}
          labels={{
            close: 'Close', reload: 'Reload', reconnecting: 'Reconnecting',
            ...previewRecoveryLabels, loading: 'Reading', changed: 'Changed',
            copyMarkdown: 'Copy Markdown', copied: 'Copied',
          }}
        />
      )}</PreviewResourceBinding>,
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Copy Markdown' }))
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeTruthy()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Copy Markdown' })).toBeTruthy()
    }, { timeout: 3000 })

    // Failed clipboard copy leaves button unchanged
    writeText.mockRejectedValueOnce(new Error('denied'))
    fireEvent.click(screen.getByRole('button', { name: 'Copy Markdown' }))
    await Promise.resolve()
    expect(screen.getByRole('button', { name: 'Copy Markdown' })).toBeTruthy()

    // Fallback when copied label is omitted
    view.rerender(
      <PreviewResourceBinding resources={resources} request={request}>{resource => (
        <WorkspaceMarkdownPreview
          request={request}
          resource={resource}
          read={async () => ({ path: request.path, offset: 1, limit: 5, text: '# Hello\n', eof: true, version: 'v1' })}
          markdownT={makeTranslate(mdEn)}
          close={vi.fn()}
          labels={{
            close: 'Close', reload: 'Reload', reconnecting: 'Reconnecting',
            ...previewRecoveryLabels, loading: 'Reading', changed: 'Changed',
            copyMarkdown: 'Copy Markdown',
          }}
        />
      )}</PreviewResourceBinding>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Copy Markdown' }))
    await waitFor(() => { expect(writeText).toHaveBeenCalledTimes(3) })
  })
})
