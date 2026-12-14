// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceFileTextPage, WorkspaceFileByteWindow } from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionId } from '@deepseek-ai/dsh-client-connection/client'
import {
  WorkspaceResourceError, WorkspaceResourceRegistry, workspaceResourceAddress,
} from '@deepseek-ai/dsh-client-runtime/client'
import type { WorkspaceResourceOpenRequest } from '@deepseek-ai/dsh-client-runtime/client'
import { WorkspaceFilePreview } from '../src/client/components/WorkspaceFilePreview.tsx'
import type { ZoomPreference } from '../src/client/contract/zoom/types.ts'
import { previewRecoveryLabels, PreviewResourceBinding } from './workspace-preview-resource.fixture.tsx'

afterEach(() => { cleanup(); vi.restoreAllMocks() })
const sessionId = 'preview-session' as SessionId
const request: WorkspaceResourceOpenRequest = {
  runtimeTarget: { kind: 'base' }, sessionId, path: 'notes.txt', address: workspaceResourceAddress(sessionId, 'notes.txt'),
}
const imageRequest: WorkspaceResourceOpenRequest = {
  ...request, path: 'assets/screenshot.png', address: workspaceResourceAddress(sessionId, 'assets/screenshot.png'),
}
const extensionlessRequest: WorkspaceResourceOpenRequest = {
  ...request, path: 'README', address: workspaceResourceAddress(sessionId, 'README'),
}
const labels = {
  close: 'Close', reload: 'Reload', reconnecting: 'Reload · reconnecting', ...previewRecoveryLabels, previous: 'Previous', next: 'Next', loading: 'Loading',
  changed: 'Changed; reload', binary: 'Binary (Base64)', openNative: 'Open a copy in the default app', revealOriginal: 'Locate original in file manager',
  imageAlt: (name: string) => `Image preview: ${name}`, imageFailed: 'This image could not be displayed.',
}
const zoomLabels = {
  controls: 'Zoom controls', menu: 'Choose zoom', out: 'Zoom out', into: 'Zoom in',
  fitWidth: 'Fit width', value: (percent: number) => `${String(percent)}%`,
}
function harness(value: { version: string; bytes: number } = { version: 'v1', bytes: 10 }, path = request.path) {
  const resources = new WorkspaceResourceRegistry()
  let current = value
  resources.register({ kind: 'base' }, {
    stat: async () => ({ sessionId, path, type: 'file', ...current, changed: false }),
  }, 5)
  return {
    resources,
    setVersion: (version: string) => { current = { ...current, version } },
    revalidate: (version: string, bytes: number) => {
      current = { version, bytes }
      resources.disconnect({ kind: 'base' })
      resources.connected({ kind: 'base' })
    },
  }
}
function renderPreview(
  read: (
    request: { resource: WorkspaceResourceOpenRequest; offset: number; version: string }, signal: AbortSignal,
  ) => Promise<WorkspaceFileTextPage>,
  options: {
    path?: string
    bytes?: number
    nativeOpen?: (action: 'open' | 'reveal') => Promise<void>
    readBytes?: (
      request: { resource: WorkspaceResourceOpenRequest; offset: number; length: number; version: string },
      signal: AbortSignal,
    ) => Promise<WorkspaceFileByteWindow>
  } = {},
) {
  const path = options.path ?? request.path
  const file = { ...request, path, address: workspaceResourceAddress(sessionId, path) }
  const h = harness({ version: 'v1', bytes: options.bytes ?? 10 }, path)
  const view: { zoom?: ZoomPreference } = {}
  return {
    ...h,
    view,
    ...render(<PreviewResourceBinding resources={h.resources} request={file}>{resource =>
      <WorkspaceFilePreview request={file} read={read} readBytes={options.readBytes} nativeOpen={options.nativeOpen}
        resource={resource} close={vi.fn()} labels={labels} zoomLabels={zoomLabels} view={view} />
    }</PreviewResourceBinding>),
  }
}

describe('WorkspaceFilePreview', () => {
  it('loads versioned text, pages forward and back, and reloads metadata', async () => {
    const read = vi.fn(async ({ offset, version }: { offset: number; version: string }) => ({ path: request.path, offset, limit: 2, text: `${version}:${offset}`, eof: offset > 1, version }))
    const view = renderPreview(read)
    await waitFor(() => { expect(view.getByText('v1:1')).toBeTruthy() })
    fireEvent.click(view.getByRole('button', { name: 'Next' }))
    await waitFor(() => { expect(view.getByText('v1:3')).toBeTruthy() })
    fireEvent.click(view.getByRole('button', { name: 'Previous' }))
    await waitFor(() => { expect(view.getByText('v1:1')).toBeTruthy() })
    view.setVersion('v2')
    fireEvent.click(view.getByRole('button', { name: 'Reload' }))
    await waitFor(() => { expect(view.getByText('v2:1')).toBeTruthy() })
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ offset: 1, version: 'v2' }), expect.any(AbortSignal))
  })

  it('keeps the last line reachable and disables Next for a complete 5000-line page', async () => {
    const lines = Array.from({ length: 5000 }, (_unused, index) =>
      index === 4999 ? 'Line05000 SYNTHETIC_LONG_END' : `Line${String(index + 1).padStart(5, '0')} synthetic text`)
    const text = `${lines.join('\n')}\n`
    const read = vi.fn(async () => ({ path: request.path, offset: 1, limit: 5000, text, eof: true, version: 'v1' }))
    const view = renderPreview(read)
    await waitFor(() => { expect(view.container.querySelector('[data-workspace-file-preview]')?.textContent).toContain('SYNTHETIC_LONG_END') })
    expect(view.container.querySelector('[data-workspace-file-preview]')?.textContent?.startsWith('Line00001')).toBe(true)
    const next = view.getByRole('button', { name: 'Next' }) as HTMLButtonElement
    expect(next.disabled).toBe(true)
    expect((view.getByRole('button', { name: 'Previous' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(next)
    expect(read).toHaveBeenCalledOnce()
  })

  it('marks an observation stale without replacing visible text', async () => {
    const read = vi.fn(async ({ version }: { version: string }) => ({
      path: request.path, offset: 1, limit: 2, text: version, eof: true, version,
    }))
    const view = renderPreview(read)
    await waitFor(() => { expect(view.getByText('v1')).toBeTruthy() })
    view.resources.handleChange({ kind: 'base' }, { sessionId, path: request.path, version: 'v2' })
    await waitFor(() => { expect(view.getByText('Changed; reload')).toBeTruthy() })
    expect(view.getByText('v1')).toBeTruthy()
  })

  it('retains the text page and focus without another read during transient connection recovery', async () => {
    const read = vi.fn(async () => ({ path: request.path, offset: 1, limit: 2, text: 'Retained text', eof: true, version: 'v1' }))
    const view = renderPreview(read)
    await waitFor(() => { expect(view.getByText('Retained text')).toBeTruthy() })
    const text = view.getByText('Retained text')
    const reload = view.getByRole('button', { name: 'Reload' })
    reload.focus()
    act(() => { view.resources.disconnect(request.runtimeTarget) })
    expect(view.getByText('Retained text')).toBe(text)
    expect(document.activeElement).toBe(reload)
    expect(reload.getAttribute('data-workspace-preview-reconnecting')).toBe('true')
    expect(view.getByRole('alert').textContent).toBe('Workspace connection is reconnecting')
    expect(reload.getAttribute('aria-describedby')).toBe(view.getByRole('alert').id)
    expect(read).toHaveBeenCalledOnce()
    act(() => { view.resources.connected(request.runtimeTarget) })
    await waitFor(() => { expect(view.queryByRole('alert')).toBeNull() })
    expect(view.getByText('Retained text')).toBe(text)
    expect(read).toHaveBeenCalledOnce()
  })

  it('retries the same page when Next fails and keeps Previous tied to the displayed page', async () => {
    const offsets: number[] = []
    const view = renderPreview(async ({ offset, version }) => {
      offsets.push(offset)
      if (offsets.length === 2) throw new Error('Page unavailable')
      return { path: request.path, offset, limit: 2, text: String(offset), eof: false, version }
    })
    await waitFor(() => { expect(view.getByText('1')).toBeTruthy() })
    const next = view.getByRole('button', { name: 'Next' })
    fireEvent.click(next)
    await waitFor(() => { expect(view.getByRole('alert').textContent).toBe('Page unavailable') })
    expect(view.getByRole('button', { name: 'Previous' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(next)
    await waitFor(() => { expect(view.getByText('3')).toBeTruthy() })
    expect(offsets).toEqual([1, 3, 3])
  })

  it('keeps a page-read failure visible when a later metadata connection failure also retains the page', async () => {
    const read = vi.fn(async ({ offset }: { offset: number }) => {
      if (offset > 1) throw new Error('Next page read failed')
      return { path: request.path, offset, limit: 2, text: 'Retained text', eof: false, version: 'v1' }
    })
    const view = renderPreview(read)
    await waitFor(() => { expect(view.getByText('Retained text')).toBeTruthy() })
    fireEvent.click(view.getByRole('button', { name: 'Next' }))
    await waitFor(() => { expect(view.getByRole('alert').textContent).toBe('Next page read failed') })
    act(() => { view.resources.disconnect(request.runtimeTarget) })
    expect(view.getByText('Retained text')).toBeTruthy()
    expect(view.getByRole('alert').textContent).toBe('Next page read failed')
    expect(view.getByRole('button', { name: 'Reload' }).hasAttribute('data-workspace-preview-reconnecting')).toBe(false)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('retains the displayed page across a changed revalidation and re-reads the new size on reload', async () => {
    const read = vi.fn(async ({ offset, version }: { offset: number; version: string }) => ({
      path: request.path, offset, limit: 2, text: `${version}:${offset}`, eof: true, version,
    }))
    const view = renderPreview(read)
    await waitFor(() => { expect(view.getByText('v1:1')).toBeTruthy() })
    expect(read).toHaveBeenCalledTimes(1)
    act(() => { view.revalidate('v2', 30) })
    await waitFor(() => {
      expect(view.resources.source(request).getSnapshot().value).toMatchObject({ version: 'v2', bytes: 30, changed: true })
    })
    expect(view.getByText('Changed; reload')).toBeTruthy()
    expect(view.getByText('v1:1')).toBeTruthy()
    expect(read).toHaveBeenCalledTimes(1)
    fireEvent.click(view.getByRole('button', { name: 'Reload' }))
    await waitFor(() => { expect(view.getByText('v2:1')).toBeTruthy() })
    expect(read.mock.calls[1]![0]).toMatchObject({ version: 'v2' })
    expect(view.queryByText('Changed; reload')).toBeNull()
  })

  it('retains the displayed Base64 payload across a changed revalidation and re-reads the new size on reload', async () => {
    const reads: { version: string; length: number }[] = []
    const read = vi.fn(async () => { throw new WorkspaceResourceError('workspace-file/not-text', 'binary') })
    const readBytes = vi.fn(async ({ version, length }: { version: string; length: number }) => {
      reads.push({ version, length })
      return { path: request.path, offset: 0, bytes: 'AAEC', eof: true, version }
    })
    const view = renderPreview(read, { readBytes })
    await waitFor(() => { expect(view.getByText(/AAEC/)).toBeTruthy() })
    expect(reads).toEqual([{ version: 'v1', length: 10 }])
    act(() => { view.revalidate('v2', 30) })
    await waitFor(() => {
      expect(view.resources.source(request).getSnapshot().value).toMatchObject({ version: 'v2', bytes: 30, changed: true })
    })
    expect(view.getByText('Changed; reload')).toBeTruthy()
    expect(view.getByText(/AAEC/)).toBeTruthy()
    expect(read).toHaveBeenCalledTimes(1)
    expect(readBytes).toHaveBeenCalledTimes(1)
    fireEvent.click(view.getByRole('button', { name: 'Reload' }))
    await waitFor(() => { expect(reads).toHaveLength(2) })
    expect(reads[1]).toEqual({ version: 'v2', length: 30 })
    expect(view.queryByText('Changed; reload')).toBeNull()
  })

  it('falls back to a bounded Base64 window for a binary file', async () => {
    const read = vi.fn(async () => { throw new WorkspaceResourceError('workspace-file/not-text', 'binary') })
    const readBytes = vi.fn(async () => ({ path: request.path, offset: 0, bytes: 'AAEC', eof: true, version: 'v1' }))
    const view = renderPreview(read, { readBytes })
    await waitFor(() => { expect(view.getByText(/Binary \(Base64\)/)).toBeTruthy() })
    expect(view.getByText(/AAEC/)).toBeTruthy()
    expect(readBytes).toHaveBeenCalledWith(expect.objectContaining({ length: 10, version: 'v1' }), expect.any(AbortSignal))
  })

  it('offers the authorized native-open action only while the Host can open paths', async () => {
    const read = vi.fn(async () => { throw new WorkspaceResourceError('workspace-file/not-text', 'binary') })
    const readBytes = vi.fn(async () => ({ path: request.path, offset: 0, bytes: 'AAEC', eof: true, version: 'v1' }))
    const nativeOpen = vi.fn(async () => {})
    const rendered = renderPreview(read, { readBytes, nativeOpen })
    await waitFor(() => { expect(rendered.getByText(/AAEC/)).toBeTruthy() })
    fireEvent.click(rendered.getByRole('button', { name: 'Open a copy in the default app' }))
    fireEvent.click(rendered.getByRole('button', { name: labels.revealOriginal }))
    expect(nativeOpen.mock.calls).toEqual([['open'], ['reveal']])
    // Without the injected gesture the fallback degrades to the bytes preview alone.
    rendered.unmount()
    const plain = renderPreview(read, { readBytes })
    await waitFor(() => { expect(plain.getByText(/AAEC/)).toBeTruthy() })
    expect(plain.queryByRole('button', { name: labels.openNative })).toBeNull()
    expect(plain.queryByRole('button', { name: labels.revealOriginal })).toBeNull()
  })

  it.each(['media/voice.ogg', 'media/README'])('offers only file location for an unsupported binary %s', async (path) => {
    const read = vi.fn(async () => { throw new WorkspaceResourceError('workspace-file/not-text', 'binary') })
    const readBytes = vi.fn(async () => ({ path, offset: 0, bytes: 'AAEC', eof: true, version: 'v1' }))
    const nativeOpen = vi.fn(async () => {})
    const view = renderPreview(read, { path, readBytes, nativeOpen })
    await view.findByText(/AAEC/)
    expect(view.queryByRole('button', { name: labels.openNative })).toBeNull()
    fireEvent.click(view.getByRole('button', { name: labels.revealOriginal }))
    expect(nativeOpen).toHaveBeenCalledExactlyOnceWith('reveal')
  })

  it.each(['media/voice.MP3', 'media/voice.ogg', 'images/photo.png'])('keeps available desktop actions after %s exceeds the byte window', async (path) => {
    const read = vi.fn(async () => { throw new WorkspaceResourceError('workspace-file/not-text', 'binary') })
    const bytes = 2 * 1024 * 1024 + 1
    const readBytes = vi.fn(async () => { throw new WorkspaceResourceError('workspace-file/too-large', 'Window limit exceeded') })
    const nativeOpen = vi.fn().mockRejectedValueOnce(new Error('Application unavailable')).mockResolvedValue(undefined)
    const view = renderPreview(read, { path, bytes, readBytes, nativeOpen })
    await view.findByText('Window limit exceeded')
    expect(readBytes).toHaveBeenCalledWith(expect.objectContaining({ length: bytes }), expect.any(AbortSignal))
    expect(view.container.querySelector('[data-workspace-file-bytes]')).toBeNull()
    if (path.endsWith('.ogg')) {
      expect(view.queryByRole('button', { name: labels.openNative })).toBeNull()
      fireEvent.click(view.getByRole('button', { name: labels.revealOriginal }))
      expect(nativeOpen).toHaveBeenCalledExactlyOnceWith('reveal')
    } else {
      fireEvent.click(view.getByRole('button', { name: labels.openNative }))
      expect(nativeOpen).toHaveBeenCalledExactlyOnceWith('open')
    }
    await view.findByText('Application unavailable')
    fireEvent.click(view.getByRole('button', { name: labels.revealOriginal }))
    expect(nativeOpen).toHaveBeenLastCalledWith('reveal')
    expect(view.getByRole('alert').textContent).toBe('Window limit exceeded')
  })

  it('keeps an oversized preview without local desktop support read-only', async () => {
    const read = vi.fn(async () => { throw new WorkspaceResourceError('workspace-file/too-large', 'Page limit exceeded') })
    const view = renderPreview(read)
    await view.findByText('Page limit exceeded')
    expect(view.queryByRole('button', { name: labels.openNative })).toBeNull()
    expect(view.queryByRole('button', { name: labels.revealOriginal })).toBeNull()
  })

  it('returns to a text preview after reloading a smaller file following a desktop failure', async () => {
    const read = vi.fn<Parameters<typeof renderPreview>[0]>()
      .mockRejectedValueOnce(new WorkspaceResourceError('workspace-file/too-large', 'Page limit exceeded'))
      .mockResolvedValueOnce({ path: request.path, offset: 1, limit: 2, text: 'Shorter text', eof: true, version: 'v2' })
    const nativeOpen = vi.fn(async () => { throw new Error('Viewer unavailable') })
    const view = renderPreview(read, { nativeOpen })
    fireEvent.click(await view.findByRole('button', { name: labels.openNative }))
    await view.findByText('Viewer unavailable')
    view.setVersion('v2')
    fireEvent.click(view.getByRole('button', { name: labels.reload }))
    await view.findByText('Shorter text')
    expect(view.queryByRole('alert')).toBeNull()
    expect(view.queryByRole('button', { name: labels.openNative })).toBeNull()
    expect(view.queryByRole('button', { name: labels.revealOriginal })).toBeNull()
  })

  it('surfaces a native-open failure as the preview alert', async () => {
    const read = vi.fn(async () => { throw new WorkspaceResourceError('workspace-file/not-text', 'binary') })
    const readBytes = vi.fn(async () => ({ path: request.path, offset: 0, bytes: 'AAEC', eof: true, version: 'v1' }))
    const nativeOpen = vi.fn(async () => { throw new Error('path open failed: no handler') })
    const rendered = renderPreview(read, { readBytes, nativeOpen })
    await waitFor(() => { expect(rendered.getByText(/AAEC/)).toBeTruthy() })
    fireEvent.click(rendered.getByRole('button', { name: 'Open a copy in the default app' }))
    await waitFor(() => { expect(rendered.getByRole('alert').textContent).toBe('path open failed: no handler') })
    // The bounded bytes preview stays up beside the failure.
    expect(rendered.getByText(/AAEC/)).toBeTruthy()
  })

  it('hides content when the target loses access and reports an ordinary failure', async () => {
    const read = vi.fn(async () => ({ path: request.path, offset: 1, limit: 2, text: 'visible', eof: true, version: 'v1' }))
    const view = renderPreview(read)
    await waitFor(() => { expect(view.getByText('visible')).toBeTruthy() })
    view.resources.disconnect({ kind: 'base' }, new WorkspaceResourceError('access-revoked', 'revoked'))
    await waitFor(() => { expect(view.queryByText('visible')).toBeNull() })
    expect(view.getByRole('alert').textContent).toBe('revoked')
  })
})

it('renders a fixed image MIME type from the bounded byte window', async () => {
  const resources = new WorkspaceResourceRegistry()
  resources.register({ kind: 'base' }, {
    stat: async () => ({ sessionId, path: imageRequest.path, type: 'file', bytes: 3, version: 'v1', changed: false }),
  }, 5)
  const read = vi.fn(async () => { throw new WorkspaceResourceError('workspace-file/not-text', 'binary') })
  const readBytes = vi.fn(async () => ({ path: imageRequest.path, offset: 0, bytes: 'AAEC', eof: true, version: 'v1' }))
  const view: { zoom?: ZoomPreference } = {}
  render(<PreviewResourceBinding resources={resources} request={imageRequest}>{resource =>
    <WorkspaceFilePreview request={imageRequest} read={read} readBytes={readBytes}
      resource={resource} close={vi.fn()} labels={labels} zoomLabels={zoomLabels} view={view} />
  }</PreviewResourceBinding>)
  await waitFor(() => { expect(document.querySelector('[data-workspace-file-image]')).toBeTruthy() })
  expect(document.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AAEC')
})

it('zooms an image inside the viewport scrollport and retains the tab preference', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(500)
  const resources = new WorkspaceResourceRegistry()
  resources.register({ kind: 'base' }, {
    stat: async () => ({ sessionId, path: imageRequest.path, type: 'file', bytes: 3, version: 'v1', changed: false }),
  }, 5)
  const read = vi.fn(async () => { throw new WorkspaceResourceError('workspace-file/not-text', 'binary') })
  const readBytes = vi.fn(async () => ({ path: imageRequest.path, offset: 0, bytes: 'AAEC', eof: true, version: 'v1' }))
  const view: { zoom?: ZoomPreference } = {}
  render(<PreviewResourceBinding resources={resources} request={imageRequest}>{resource =>
    <WorkspaceFilePreview request={imageRequest} read={read} readBytes={readBytes}
      resource={resource} close={vi.fn()} labels={labels} zoomLabels={zoomLabels} view={view} />
  }</PreviewResourceBinding>)
  let image: HTMLImageElement | null = null
  await waitFor(() => { image = document.querySelector('[data-workspace-file-image]'); expect(image).toBeTruthy() })
  const section = document.querySelector('[data-image-preview]') as HTMLElement
  expect(section.closest('[data-document-zoom-scrollport]')).not.toBeNull()
  expect(document.querySelector(`[aria-label="${imageRequest.path}"]`)?.className).toContain('filePreviewZoom')
  Object.defineProperty(image, 'naturalWidth', { configurable: true, value: 800 })
  fireEvent.load(image!)
  const surface = document.querySelector('[data-document-zoom-surface]') as HTMLElement
  expect(surface.hasAttribute('hidden')).toBe(false)
  expect(surface.style.getPropertyValue('--document-zoom-width')).toBe('800px')
  fireEvent.click(screen.getByRole('button', { name: 'Choose zoom' }))
  fireEvent.click(screen.getByRole('menuitemradio', { name: '150%' }))
  expect(view.zoom).toEqual({ kind: 'fixed', scale: 1.5 })
  const frame = document.querySelector('[data-document-zoom-frame]') as HTMLElement
  expect(frame.getAttribute('data-document-zoom-mode')).toBe('fixed')
  expect(frame.style.getPropertyValue('--document-zoom')).toBe('1.5')
})

it('reports an image decode failure in the preview copy', async () => {
  const resources = new WorkspaceResourceRegistry()
  resources.register({ kind: 'base' }, {
    stat: async () => ({ sessionId, path: imageRequest.path, type: 'file', bytes: 3, version: 'v1', changed: false }),
  }, 5)
  const read = vi.fn(async () => { throw new WorkspaceResourceError('workspace-file/not-text', 'binary') })
  const readBytes = vi.fn(async () => ({ path: imageRequest.path, offset: 0, bytes: 'AAEC', eof: true, version: 'v1' }))
  const view: { zoom?: ZoomPreference } = {}
  render(<PreviewResourceBinding resources={resources} request={imageRequest}>{resource =>
    <WorkspaceFilePreview request={imageRequest} read={read} readBytes={readBytes}
      resource={resource} close={vi.fn()} labels={labels} zoomLabels={zoomLabels} view={view} />
  }</PreviewResourceBinding>)
  let image: HTMLImageElement | null = null
  await waitFor(() => { image = document.querySelector('[data-workspace-file-image]'); expect(image).toBeTruthy() })
  fireEvent.error(image!)
  await waitFor(() => { expect(document.querySelector('[role="alert"]')?.textContent).toContain('This image could not be displayed.') })
})

it('keeps unknown binary types in the Base64 fallback', async () => {
  const resources = new WorkspaceResourceRegistry()
  resources.register({ kind: 'base' }, {
    stat: async () => ({ sessionId, path: extensionlessRequest.path, type: 'file', bytes: 2, version: 'v1', changed: false }),
  }, 5)
  const read = vi.fn(async () => { throw new WorkspaceResourceError('workspace-file/not-text', 'binary') })
  const readBytes = vi.fn(async () => ({ path: extensionlessRequest.path, offset: 0, bytes: 'AAE=', eof: true, version: 'v1' }))
  const view: { zoom?: ZoomPreference } = {}
  render(<PreviewResourceBinding resources={resources} request={extensionlessRequest}>{resource =>
    <WorkspaceFilePreview request={extensionlessRequest} read={read} readBytes={readBytes}
      resource={resource} close={vi.fn()} labels={labels} zoomLabels={zoomLabels} view={view} />
  }</PreviewResourceBinding>)
  await waitFor(() => { expect(document.querySelector('[data-workspace-file-bytes]')).toBeTruthy() })
})

describe('WorkspaceFilePreview failure paths', () => {
  it('waits for a provider and keeps an unmounted request from publishing', async () => {
    const registry = new WorkspaceResourceRegistry()
    const read = vi.fn(() => new Promise<WorkspaceFileTextPage>(() => {}))
    const view = render(<PreviewResourceBinding resources={registry} request={request}>{resource =>
      <WorkspaceFilePreview request={request} read={read} resource={resource} close={vi.fn()} labels={labels} zoomLabels={zoomLabels}
        view={{}} />
    }</PreviewResourceBinding>)
    expect(view.queryByRole('status')).toBeNull()
    view.unmount()
  })

  it('retains a plain read failure and handles a failed byte fallback', async () => {
    const read = vi.fn(async () => { throw 'plain provider failure' })
    const readBytes = vi.fn(async () => { throw new Error('byte window failed') })
    const view = renderPreview(read, { readBytes })
    await waitFor(() => { expect(view.getByRole('alert').textContent).toBe('plain provider failure') })
    view.unmount()

    const binary = vi.fn(async () => { throw new WorkspaceResourceError('workspace-file/not-text', 'binary') })
    const bytes = vi.fn(async () => { throw 'plain byte failure' })
    const failed = renderPreview(binary, { readBytes: bytes })
    await waitFor(() => { expect(failed.getByRole('alert').textContent).toBe('plain byte failure') })
  })

  it('contains a failed binary access fallback and retains the error', async () => {
    const read = vi.fn(async () => { throw new WorkspaceResourceError('workspace-file/not-text', 'binary') })
    const readBytes = vi.fn(async () => { throw new WorkspaceResourceError('collaboration-forbidden', 'denied') })
    const view = renderPreview(read, { readBytes, nativeOpen: vi.fn() })
    await waitFor(() => { expect(view.resources.source(request).getSnapshot()).toMatchObject({ status: 'failed', error: { code: 'access-revoked' } }) })
    expect(view.getByRole('alert').textContent).toBe('denied')
    expect(view.queryByRole('button', { name: labels.openNative })).toBeNull()
    expect(view.queryByRole('button', { name: labels.revealOriginal })).toBeNull()
  })

  it('ignores a binary fallback rejection after unmount', async () => {
    const read = vi.fn(async () => { throw new WorkspaceResourceError('workspace-file/not-text', 'binary') })
    let reject!: (error: unknown) => void
    const readBytes = vi.fn(() => new Promise<WorkspaceFileByteWindow>((_resolve, yes) => { reject = yes }))
    const view = renderPreview(read, { readBytes })
    await waitFor(() => { expect(readBytes).toHaveBeenCalled() })
    view.unmount()
    reject(new Error('late bytes'))
    await Promise.resolve()
  })


  it('cancels a text request and a binary fallback on unmount', async () => {
    let resolveText!: (value: WorkspaceFileTextPage) => void
    const text = new Promise<WorkspaceFileTextPage>((resolve) => { resolveText = resolve })
    const read = vi.fn(() => text)
    const view = renderPreview(read)
    await waitFor(() => { expect(read).toHaveBeenCalled() })
    view.unmount()
    resolveText({ path: request.path, offset: 1, limit: 2, text: 'late', eof: true, version: 'v1' })
    await Promise.resolve()

    let rejectText!: (error: unknown) => void
    const rejectedText = new Promise<WorkspaceFileTextPage>((_resolve, reject) => { rejectText = reject })
    const rejectedView = renderPreview(vi.fn(() => rejectedText))
    await waitFor(() => { expect(rejectedView.getByRole('status')).toBeTruthy() })
    rejectedView.unmount()
    rejectText(new Error('late text'))
    await Promise.resolve()

    const binary = vi.fn(async () => { throw new WorkspaceResourceError('workspace-file/not-text', 'binary') })
    let resolveBytes!: (value: WorkspaceFileByteWindow) => void
    const bytes = new Promise<WorkspaceFileByteWindow>((resolve) => { resolveBytes = resolve })
    const fallback = renderPreview(binary, { readBytes: vi.fn(() => bytes) })
    await waitFor(() => { expect(fallback.getByRole('status')).toBeTruthy() })

    const byteError = renderPreview(binary, { readBytes: vi.fn(async () => { throw new Error('byte error') }) })
    await waitFor(() => { expect(byteError.getByRole('alert').textContent).toBe('byte error') })
    byteError.unmount()
    fallback.unmount()
    resolveBytes({ path: request.path, offset: 0, bytes: 'AAEC', eof: true, version: 'v1' })
    await Promise.resolve()
  })

  it('disconnects the target when a text read itself loses access', async () => {
    const read = vi.fn(async () => { throw new WorkspaceResourceError('collaboration-forbidden', 'denied') })
    const view = renderPreview(read)
    await waitFor(() => { expect(view.resources.source(request).getSnapshot()).toMatchObject({ status: 'failed', error: { code: 'access-revoked' } }) })
    expect(view.getByRole('alert').textContent).toBe('denied')
    expect(view.container.querySelector('[data-workspace-file-preview]')).toBeNull()
  })

})
