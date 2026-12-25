// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { SlotRegistry, type SaveToDocumentsSource } from '@deepseek-ai/dsh-client-runtime/client'
import type { ComposerAttachmentsProps, MessageImagesProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { downloadImageUrl, MessageImage, type MessageImageLabels } from '../src/MessageImage.tsx'
import { MessageImages } from '../src/client/MessageImages.tsx'
import { ComposerAttachments } from '../src/client/ComposerAttachments.tsx'
import { apply, inject } from '../src/client/index.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const attachment = {
  attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}`),
  mediaType: 'image/webp' as const,
  bytes: 120,
  width: 320,
  height: 200,
  name: 'diagram.webp',
}

const labels: MessageImageLabels = {
  image: 'Image',
  open: 'View original',
  openNamed: label => `${label}, click to view original`,
  loading: 'Loading…',
  loadFailed: 'Retry',
  lightbox: {
    dialog: 'Preview',
    close: 'Close',
    download: 'Download image',
    saveToDocuments: 'Save to My Documents',
    zoomIn: 'Zoom in',
    zoomOut: 'Zoom out',
    zoomReset: 'Reset zoom',
  },
}

describe('attachment remote-Web download and Save to My Documents', () => {
  it('downloads image bytes via fetch and falls back to anchor click on fetch error', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:downloaded')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 })))

    await downloadImageUrl('blob:source', 'diagram.webp')
    expect(createObjectURL).toHaveBeenCalledOnce()
    expect(click).toHaveBeenCalledOnce()

    vi.stubGlobal('fetch', vi.fn(async () => new Response('denied', { status: 403 })))
    await downloadImageUrl('https://remote.example/pic.png', 'pic.png')
    expect(click).toHaveBeenCalledTimes(2)
  })

  it('wires Lightbox download and Save to My Documents for durable and preview images', async () => {
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:dl')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([9]), { status: 200 })))
    const onSaveToDocuments = vi.fn()
    const view = render(
      <MessageImage
        image={{ attachment }}
        load={vi.fn().mockResolvedValue('blob:diagram')}
        variant="single"
        labels={labels}
        onSaveToDocuments={onSaveToDocuments}
      />,
    )
    await waitFor(() => { expect(view.getByAltText('diagram.webp')).toBeTruthy() })
    fireEvent.click(view.getByRole('button', { name: 'diagram.webp, click to view original' }))
    fireEvent.click(view.getByRole('button', { name: 'Download image' }))
    fireEvent.click(view.getByRole('button', { name: 'Save to My Documents' }))
    expect(onSaveToDocuments).toHaveBeenCalledWith({
      src: 'blob:diagram',
      fileName: 'diagram.webp',
      mediaType: 'image/webp',
    })
  })

  it('forwards ctx.userDocSave from the attachment plugin into MessageImages and ComposerAttachments', async () => {
    const ctx = new Context()
    await ctx.plugin(SlotRegistry).await()
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.input.attachments': { kind: 'single', scope: 'session-maybe' },
        'conversation.message.images': { kind: 'single', scope: 'session' },
        'conversation.details.images': { kind: 'single', scope: 'session' },
        'conversation.trajectory.images': { kind: 'single', scope: 'session' },
      },
    } as never, () => null)
    const opened: SaveToDocumentsSource[] = []
    ctx.provide('userDocSave', { open: (source) => { opened.push(source) } })
    const fiber = ctx.plugin({ inject: [...inject], apply })
    await fiber.await()

    const entry = ctx.slots.entries('conversation.message.images')[0]
    const injectFn: (() => {
      hooks: { canSaveToDocuments: { getSnapshot(): boolean } }
      saveToDocuments: (target: { src: string; fileName: string; mediaType: string }) => void
    }) = entry?.inject as never
    const injected = injectFn()
    expect(injected.hooks.canSaveToDocuments.getSnapshot()).toBe(true)
    injected.saveToDocuments({ src: 'blob:img', fileName: 'chart.png', mediaType: 'image/png' })
    expect(opened).toEqual([{ kind: 'url', url: 'blob:img', fileName: 'chart.png', mediaType: 'image/png' }])

    // Also cover ComposerAttachments lightbox Download + Save.
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:composer-dl')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const file = new File([new Uint8Array([4, 5])], 'draft-shot.png', { type: '' })
    const t: ComposerAttachmentsProps['t'] = (key: string) => key
    const composerProps: ComposerAttachmentsProps = {
      attachments: [{ id: 'a1', previewUrl: 'blob:draft', file }],
      canAcceptDrop: true,
      onAddImages: vi.fn(),
      onRemoveImage: vi.fn(),
      t,
      useCanSaveToDocuments: (select: (v: boolean) => unknown) => select(true),
      saveToDocuments: injected.saveToDocuments,
    } as never
    const composer = render(<ComposerAttachments {...composerProps} />)
    fireEvent.click(composer.getByAltText('draft-shot.png').closest('button')!)
    fireEvent.click(composer.getByRole('button', { name: 'image.download' }))
    fireEvent.click(composer.getByRole('button', { name: 'image.saveToDocuments' }))
    expect(opened).toHaveLength(2)
    expect(opened[1]).toEqual({ kind: 'url', url: 'blob:draft', fileName: 'draft-shot.png', mediaType: 'image/png' })
    composer.unmount()

    // Also render MessageImages with save hook false (hidden) and with saveToDocuments only (visible).
    const hiddenProps: MessageImagesProps = {
      images: [{ preview: { url: 'blob:p' } }],
      loadImage: vi.fn(),
      align: 'start',
      t: ((key: string) => key) as never,
      useCanSaveToDocuments: (select: (v: boolean) => unknown) => select(false),
      saveToDocuments: vi.fn(),
    } as never
    const hidden = render(<MessageImages {...hiddenProps} />)
    fireEvent.click(hidden.getByRole('button'))
    expect(hidden.queryByRole('button', { name: 'image.saveToDocuments' })).toBeNull()
    hidden.unmount()

    const directSave = vi.fn()
    const visibleProps: MessageImagesProps = {
      images: [{ preview: { url: 'blob:p2' } }],
      loadImage: vi.fn(),
      align: 'start',
      t: ((key: string) => key) as never,
      saveToDocuments: directSave,
    } as never
    const visible = render(<MessageImages {...visibleProps} />)
    fireEvent.click(visible.getByRole('button'))
    fireEvent.click(visible.getByRole('button', { name: 'image.saveToDocuments' }))
    expect(directSave).toHaveBeenCalledOnce()
    await fiber.dispose()
  })
})
