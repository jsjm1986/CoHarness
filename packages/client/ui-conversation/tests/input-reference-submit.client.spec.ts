/**
 * Reference-submit transaction coverage: chips serialize through their
 * owner, stay resident through Host rejection, and clear only after an
 * accepted prompt.
 */
import { describe, expect, it, vi } from 'vitest'
import type { ClientContext, ObservableSnapshot, SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import { InputTriggerController } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { SubmitOutcome } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import { SessionInputShell, type SessionInputDeps } from '../src/client/input/facade.ts'
import type { DraftAttachmentId, DraftDocumentId, QueuedMessage } from '../src/client/input/contract.ts'

const mention = '@[Research](dsh-session:InNvdXJjZSI)'
const spacedMention = '@[Research notes](dsh-session:InNvdXJjZSI)'
const commandImages = {
  serialize: () => Promise.resolve([]),
  release: () => {},
  unsupportedNotice: (token: string) => `${token.trim()} images-unsupported`,
}

function emptyTriggerController(): InputTriggerController {
  return new InputTriggerController({
    actx: {} as ClientContext, sessionId: 'draft' as SessionId,
    roster: { all: () => [], sources: () => [] },
  })
}

function chip(shell: SessionInputShell): void {
  shell.setDraft('@res')
  const accepted = shell.insertReference({
    source: 'reference',
    ref: mention,
    label: 'Research',
    clipboardText: mention,
  }, {
    start: 0,
    end: 4,
    draftRev: shell.snapshot.draftRev,
  })
  expect(accepted).toBe(true)
}

/** Runtime check that the SessionInputShell fake exposes the controller members this spec drives. */
function isInputTriggerController(value: unknown): value is InputTriggerController {
  return typeof value === 'object' && value !== null
    && 'serializeReference' in value && typeof value.serializeReference === 'function'
    && 'track' in value && typeof value.track === 'function'
}

describe('reference submission', () => {
  it.each(['text', 'command', 'attachments'] as const)('keeps %s in its originating draft while a new conversation is prepared', async (kind) => {
    let blocked = true
    const sink = vi.fn(() => Promise.resolve<SubmitOutcome>({ kind: 'success' }))
    const shell = new SessionInputShell({
      actx: {} as ClientContext, defaultSink: sink, commandImages,
      submissionBlock: () => blocked ? 'Opening the new conversation…' : undefined,
    })
    try {
      const text = kind === 'command' ? '/inspect' : kind === 'text' ? 'Keep this input' : ''
      shell.setDraft(text)
      if (kind === 'attachments') {
        shell.addImages(['image' as DraftAttachmentId])
        shell.addDocuments(['document' as DraftDocumentId])
      }
      const before = shell.snapshot
      shell.submit()
      await Promise.resolve()
      expect(sink).not.toHaveBeenCalled()
      expect(shell.snapshot).toEqual(before)
      expect(shell.notices.getSnapshot()).toMatchObject({ level: 'info', text: 'Opening the new conversation…' })
      blocked = false
      shell.submit()
      await vi.waitFor(() => { expect(sink).toHaveBeenCalledOnce() })
      expect(sink).toHaveBeenCalledWith(text,
        kind === 'attachments' ? ['image'] : [], kind === 'attachments' ? ['document'] : [],
        'queue', expect.any(AbortSignal))
    } finally { shell.dispose() }
  })
  it('restores reference chips from persisted data and serializes through their owner', async () => {
    const mirror = vi.fn()
    const first = new SessionInputShell({
      actx: {} as ClientContext,
      defaultSink: vi.fn(),
      commandImages,
    })
    first.bindMirror(mirror)
    first.setDraft('@res')
    expect(first.insertReference({
      source: 'reference',
      ref: spacedMention,
      label: 'Research notes',
      appearance: 'session',
      clipboardText: spacedMention,
    }, {
      start: 0,
      end: 4,
      draftRev: first.snapshot.draftRev,
    })).toBe(true)
    expect(first.snapshot.draft).toBe('@Research notes ')
    const saved: unknown = JSON.parse(JSON.stringify(mirror.mock.calls.at(-1)?.[0]))
    expect(saved).toEqual({
      text: '@Research notes ',
      references: [{
        source: 'reference', ref: spacedMention, label: 'Research notes',
        appearance: 'session', clipboardText: spacedMention, offset: 0, length: 15,
      }],
    })

    const sink = vi.fn(() => Promise.resolve<SubmitOutcome>({ kind: 'success' }))
    const serializeReference = vi.fn(() => Promise.resolve(spacedMention))
    const restored = new SessionInputShell({
      actx: {} as ClientContext,
      defaultSink: sink,
      inputTriggers: () => {
        const controller: unknown = { serializeReference, track: vi.fn() }
        if (!isInputTriggerController(controller)) throw new Error('inputTriggers fake is incomplete')
        return controller
      },
      commandImages,
    })
    const restoredMirror = vi.fn()
    const unmirror = restored.bindMirror(restoredMirror, saved)
    try {
      expect(restored.snapshot.draft).toBe('@Research notes ')
      expect(restored.snapshot.occurrences).toMatchObject([{
        source: 'reference', ref: spacedMention, label: 'Research notes',
        appearance: 'session', offset: 0, length: 15, occurrenceId: expect.any(Number) as number,
      }])
      restored.submit()
      await vi.waitFor(() => { expect(restored.snapshot.draft).toBe('') })
      expect(serializeReference).toHaveBeenCalledWith('reference', spacedMention, expect.any(AbortSignal))
      expect(sink).toHaveBeenCalledWith(spacedMention, [], [], 'queue', expect.any(AbortSignal))
      expect(restoredMirror).toHaveBeenLastCalledWith('')
    } finally {
      unmirror()
      first.dispose()
      restored.dispose()
    }
  })

  it('persists changed reference identity even when display and clipboard text stay the same', () => {
    const shell = new SessionInputShell({ actx: {} as ClientContext, defaultSink: vi.fn(), commandImages })
    const mirror = vi.fn()
    const unmirror = shell.bindMirror(mirror)
    try {
      const reference = {
        source: 'reference', ref: 'first', label: 'same', clipboardText: '@same', offset: 0, length: 5,
      }
      shell.setDraft({ text: '@same ', references: [reference] })
      shell.setDraft({ text: '@same ', references: [{ ...reference, ref: 'second' }] })
      expect(mirror).toHaveBeenLastCalledWith({
        text: '@same ', references: [{ ...reference, ref: 'second' }],
      })
    } finally {
      unmirror()
      shell.dispose()
    }
  })

  it('retains the chip on Host failure and clears it only after a later accepted retry', async () => {
    const serializeReference = vi.fn(() => Promise.resolve(mention))
    const sink = vi.fn<(
      _text: string,
      _imageIds: readonly DraftAttachmentId[],
      _documentIds: readonly DraftDocumentId[],
      _mode: 'queue' | 'steer',
      _signal: AbortSignal,
    ) => Promise<SubmitOutcome>>()
      .mockResolvedValueOnce({ kind: 'error', text: 'snapshot unavailable' })
      .mockResolvedValueOnce({ kind: 'success' })
    const inputTriggers = {
      serializeReference,
      track: vi.fn(),
    } as unknown as InputTriggerController
    const shell = new SessionInputShell({
      actx: {} as ClientContext,
      inputTriggers: () => inputTriggers,
      defaultSink: sink,
      commandImages,
    })
    chip(shell)
    expect(shell.snapshot).toMatchObject({
      draft: '@Research ',
      occurrences: [{ source: 'reference', ref: mention, label: 'Research', offset: 0, length: 9 }],
    })

    shell.submit('queue')
    expect(shell.snapshot.phase).toBe('submitting')
    await vi.waitFor(() => {
      expect(shell.snapshot.phase).toBe('plain')
    })
    expect(sink).toHaveBeenNthCalledWith(1, mention, [], [], 'queue', expect.any(AbortSignal))
    expect(shell.snapshot).toMatchObject({
      draft: '@Research ',
      occurrences: [{ source: 'reference', ref: mention, label: 'Research', offset: 0, length: 9 }],
    })
    expect(shell.notices.getSnapshot()).toMatchObject({
      level: 'error',
      text: 'snapshot unavailable',
    })

    shell.submit('queue')
    await vi.waitFor(() => {
      expect(shell.snapshot.draft).toBe('')
    })
    expect(sink).toHaveBeenNthCalledWith(2, mention, [], [], 'queue', expect.any(AbortSignal))
    expect(shell.snapshot.occurrences).toEqual([])
    expect(serializeReference).toHaveBeenCalledTimes(2)
  })

  it('blocks submission and retains the chip when its owner cannot serialize it', async () => {
    const sink = vi.fn()
    const inputTriggers = {
      serializeReference: () => Promise.reject(new Error('reference codec unavailable')),
      track: vi.fn(),
    } as unknown as InputTriggerController
    const shell = new SessionInputShell({
      actx: {} as ClientContext,
      inputTriggers: () => inputTriggers,
      defaultSink: sink,
      commandImages,
    })
    chip(shell)
    shell.submit()
    await vi.waitFor(() => {
      expect(shell.snapshot.phase).toBe('plain')
    })
    expect(sink).not.toHaveBeenCalled()
    expect(shell.snapshot.draft).toBe('@Research ')
    expect(shell.snapshot.occurrences).toHaveLength(1)
    expect(shell.notices.getSnapshot()).toMatchObject({
      level: 'error',
      text: 'reference codec unavailable',
    })
  })

  it('aborts Host-side preparation when the input shell is disposed', () => {
    let signal: AbortSignal | undefined
    const shell = new SessionInputShell({
      actx: {} as ClientContext,
      defaultSink: (_text, _imageIds, _documentIds, _mode, received) => {
        signal = received
        return new Promise<SubmitOutcome>(() => {})
      },
      commandImages,
    })
    shell.setDraft('send this')
    shell.submit()
    expect(signal?.aborted).toBe(false)
    shell.dispose()
    expect(signal?.aborted).toBe(true)
    expect(shell.snapshot.phase).toBe('plain')
    expect(shell.snapshot.draft).toBe('send this')
  })

  it('unsubscribes its queue projection exactly once on disposal', () => {
    let active = true
    let listener: (() => void) | undefined
    const unsubscribe = vi.fn(() => { active = false })
    const queue: ObservableSnapshot<readonly QueuedMessage[]> = {
      getSnapshot: () => [],
      subscribe: (received) => {
        listener = received
        return unsubscribe
      },
    }
    const shell = new SessionInputShell({
      actx: {} as ClientContext,
      defaultSink: vi.fn(),
      commandImages,
      queue,
    })
    const updates = vi.fn()
    const stop = shell.state.subscribe(updates)

    shell.dispose()
    expect(unsubscribe).toHaveBeenCalledOnce()

    const updateCount = updates.mock.calls.length
    if (active) listener?.()
    expect(updates).toHaveBeenCalledTimes(updateCount)

    shell.dispose()
    expect(unsubscribe).toHaveBeenCalledOnce()
    stop()
  })

  it('retains a rejected default message without duplicating its prompt error notice', async () => {
    const shell = new SessionInputShell({
      actx: {} as ClientContext,
      defaultSink: () => Promise.resolve({ kind: 'error' }),
      commandImages,
    })
    shell.setDraft('retry this')
    shell.submit()
    await vi.waitFor(() => {
      expect(shell.snapshot.phase).toBe('plain')
    })
    expect(shell.snapshot.draft).toBe('retry this')
    expect(shell.notices.getSnapshot()).toBeNull()
  })
})

describe('submit transaction hardening', () => {
  it('sends one image-only prompt per settlement, ignoring Enter during the round-trip', async () => {
    let settle!: (outcome: SubmitOutcome) => void
    const sink = vi.fn(() => new Promise<SubmitOutcome>((resolve) => { settle = resolve }))
    const shell = new SessionInputShell({
      actx: {} as ClientContext,
      defaultSink: sink,
      commandImages,
    })
    expect(shell.addImages(['img-1' as DraftAttachmentId])).toBe(true)
    shell.submit('queue')
    shell.submit('queue')
    expect(sink).toHaveBeenCalledTimes(1)
    settle({ kind: 'success' })
    await vi.waitFor(() => {
      expect(shell.snapshot.imageIds).toEqual([])
    })

    expect(shell.addImages(['img-2' as DraftAttachmentId])).toBe(true)
    shell.submit('queue')
    expect(sink).toHaveBeenCalledTimes(2)
  })

  it('reserves an image for exactly one send while later text and images can be sent independently', async () => {
    const original = 'original' as DraftAttachmentId
    const later = 'later' as DraftAttachmentId
    const pending = Promise.withResolvers<SubmitOutcome>()
    const sink = vi.fn<SessionInputDeps['defaultSink']>()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ kind: 'success' })
    const shell = new SessionInputShell({ actx: {} as ClientContext, defaultSink: sink, commandImages })
    shell.addImages([original])
    shell.submit()
    expect(shell.snapshot.lockedImageIds).toEqual([original])
    expect(shell.removeImage(original)).toBe(false)
    shell.addImages([later])
    shell.setDraft('next')
    shell.submit()
    expect(sink.mock.calls.map(([text, images]) => [text, images])).toEqual([['', [original]], ['next', [later]]])
    expect(shell.removeImage(later)).toBe(false)
    await vi.waitFor(() => { expect(shell.snapshot.phase).toBe('plain') })
    expect(shell.snapshot.imageIds).toEqual([original])
    pending.resolve({ kind: 'error' })
    await vi.waitFor(() => { expect(shell.snapshot.lockedImageIds).toBeUndefined() })
    expect(shell.removeImage(original)).toBe(true)
    expect(shell.removeImage(original)).toBe(false)
  })

  it('keeps reserved attachments out of command adjudication and freezes the draft while awaiting its decision', async () => {
    const original = 'original' as DraftAttachmentId
    const pending = Promise.withResolvers<SubmitOutcome>()
    const decision = Promise.withResolvers<Awaited<ReturnType<InputTriggerController['adjudicate']>>>()
    const controller = emptyTriggerController()
    const adjudicate = vi.spyOn(controller, 'adjudicate').mockImplementation(() => decision.promise)
    const deps = { actx: {} as ClientContext, defaultSink: () => pending.promise, commandImages }
    const shell = new SessionInputShell({ ...deps, inputTriggers: () => controller })
    const other = new SessionInputShell(deps)
    shell.addImages([original])
    shell.submit()
    shell.setDraft('/inspect')
    shell.submit()
    expect(adjudicate).toHaveBeenCalledWith('/inspect', expect.any(AbortSignal), { images: 0 })
    expect(shell.snapshot.phase).toBe('adjudicating')
    expect(shell.removeImage(original)).toBe(false)
    expect(shell.transferImagesTo(other)).toBe(false)
    decision.resolve('handled')
    await vi.waitFor(() => { expect(shell.snapshot.phase).toBe('plain') })
    expect(shell.snapshot.lockedImageIds).toEqual([original])
    pending.resolve({ kind: 'success' })
    await vi.waitFor(() => { expect(shell.snapshot.imageIds).toEqual([]) })
  })

  it('drops a reference serialized after its submit attempt is cancelled', async () => {
    const encoded = Promise.withResolvers<string>()
    const controller = emptyTriggerController()
    const serializeReference = vi.spyOn(controller, 'serializeReference').mockImplementation(() => encoded.promise)
    const defaultSink = vi.fn()
    const shell = new SessionInputShell({
      actx: {} as ClientContext, commandImages, defaultSink, inputTriggers: () => controller,
    })
    chip(shell)
    shell.submit()
    expect(serializeReference).toHaveBeenCalledOnce()
    shell.dispose()
    encoded.resolve(mention)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(defaultSink).not.toHaveBeenCalled()
  })

  it('transfers only unreserved images and rejects transfers involving a submitting draft', async () => {
    const original = 'original' as DraftAttachmentId
    const transferable = 'transferable' as DraftAttachmentId
    const pending = Promise.withResolvers<SubmitOutcome>()
    const deps = { actx: {} as ClientContext, defaultSink: () => pending.promise, commandImages }
    const source = new SessionInputShell(deps)
    const destination = new SessionInputShell(deps)
    source.addImages([original])
    source.submit()
    source.addImages([transferable])
    expect(source.transferImagesTo(destination)).toBe(true)
    expect(source.snapshot.imageIds).toEqual([original])
    expect(destination.snapshot.imageIds).toEqual([transferable])
    destination.setDraft('another send')
    destination.submit()
    expect(destination.transferImagesTo(source)).toBe(false)
    expect(source.transferImagesTo(destination)).toBe(false)
    expect(source.removeImage(transferable)).toBe(false)
    pending.resolve({ kind: 'success' })
    await vi.waitFor(() => { expect([source.snapshot.imageIds, destination.snapshot.imageIds]).toEqual([[], []]) })
  })

  it('retains an image-only rejection without duplicating its prompt error notice', async () => {
    const sink = vi.fn(() => Promise.resolve<SubmitOutcome>({ kind: 'error' }))
    const shell = new SessionInputShell({
      actx: {} as ClientContext,
      defaultSink: sink,
      commandImages,
    })
    const imageId = 'img-1' as DraftAttachmentId
    shell.addImages([imageId])
    shell.submit()
    await Promise.resolve()
    await Promise.resolve()
    expect(shell.snapshot.imageIds).toEqual([imageId])
    expect(shell.notices.getSnapshot()).toBeNull()
  })

  it('protects an empty-draft insertion against attachment changes independent of the text revision', () => {
    const shell = new SessionInputShell({ actx: {} as ClientContext, defaultSink: vi.fn(), commandImages })
    const span = shell.actions.captureInsertion()
    const restore = () => shell.actions.insertText('original', span, { onlyIfEmpty: true })
    const image = 'image' as DraftAttachmentId
    const document = 'document' as DraftDocumentId
    shell.addImages([image])
    expect(restore()).toBe(false)
    shell.removeImage(image)
    shell.addDocuments([document])
    expect(restore()).toBe(false)
    shell.removeDocument(document)
    expect(restore()).toBe(true)
    expect(shell.snapshot.draft).toBe('original')
    expect(restore()).toBe(false)
    shell.setDraft('')
    expect(restore()).toBe(false)
  })

  it('re-tracks at the caret when a continuing insert-text splice lands (directory descent)', () => {
    const track = vi.fn()
    const shell = new SessionInputShell({
      actx: {} as ClientContext,
      inputTriggers: () => ({ track } as unknown as InputTriggerController),
      defaultSink: vi.fn(),
      commandImages,
    })
    shell.setDraft('@sr')
    const applied = shell.insertText('@src/', { start: 0, end: 3, draftRev: shell.snapshot.draftRev }, true)
    expect(applied).toBe(true)
    expect(shell.snapshot.draft).toBe('@src/')
    expect(track).toHaveBeenCalledWith('@src/', 5, { tier: 'plain' }, shell.snapshot.draftRev)

    track.mockClear()
    shell.insertText(' plain ', { start: 0, end: 0, draftRev: shell.snapshot.draftRev })
    expect(track).not.toHaveBeenCalled()
  })
})
