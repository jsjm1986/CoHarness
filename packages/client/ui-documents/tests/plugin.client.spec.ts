// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore, SlotRegistry } from '@deepseek-ai/dsh-client-runtime/client'
import type { SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { UserDocRef } from '@deepseek-ai/dsh-userdoc'
import { ArtifactShareOverlay } from '../src/client/ArtifactShareDialog.tsx'
import { DocumentsButton } from '../src/client/DocumentsButton.tsx'
import type { DocumentsButtonInjected } from '../src/client/DocumentsButton.tsx'
import { DocumentsOverlay } from '../src/client/DocumentsOverlay.tsx'
import { apply, inject } from '../src/client/index.ts'

describe('ui-documents apply', () => {
  it('declares only the services it reads', () => {
    expect(inject).toEqual(['slots', 'locale', 'sessions', 'conversation', 'connection', 'deploymentContext'])
  })

  it('registers the picker and share dialog and removes both on disposal', async () => {
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const firstEditableComposer = createSnapshotStore(false)
    await ctx.plugin(SlotRegistry).await()
    ctx.provide('locale', { register: vi.fn(() => () => {}), bind: () => (key: string) => key })
    const attachDocument = vi.fn(() => true)
    ctx.provide('sessions', {
      list: { getSnapshot: () => ({ current: 'session-1' }), subscribe: () => () => {} },
    })
    ctx.provide('conversation', { firstEditableComposer, attachDocument })
    ctx.provide('connection', {} as never)
    ctx.provide('deploymentContext', { getSnapshot: () => ({ phase: 'ready', showComputer: false, aggregateComputers: false }), subscribe: () => () => {} } as never)
    ctx.slots.register({
      name: 'root',
      children: {
        'sidebar.footer.action': { kind: 'list', scope: 'root' },
        'shell.overlay': { kind: 'list', scope: 'root' },
      },
    } as never, () => null)

    const fiber = ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    firstEditableComposer.set(true)

    const entries = ctx.slots.entries('sidebar.footer.action')
    const docEntry = entries.find(entry => entry.component === DocumentsButton)!
    expect(docEntry).toBeDefined()
    expect(docEntry.options).toMatchObject({ id: 'documents', order: -10 })
    expect(docEntry.inject).toBeDefined()
    const overlays = ctx.slots.entries('shell.overlay')
    expect(overlays).toHaveLength(2)
    const picker = overlays.find(entry => entry.options.id === 'documents.picker')
    const publication = overlays.find(entry => entry.options.id === 'documents.publication')
    expect(picker?.component).toBe(DocumentsOverlay)
    expect(publication?.component).toBe(ArtifactShareOverlay)
    expect(publication?.inject).toBeDefined()
    expect(ctx.get('artifactShare')?.available()).toBe(false)
    expect(ctx.get('userDocSave')).toBeDefined()
    const ref = {
      docId: 'folder/report.pdf', path: '/documents/folder/report.pdf', name: 'report.pdf',
      bytes: 10, mediaType: 'application/pdf', modifiedAt: 1,
    } as UserDocRef
    const injected = picker!.inject!() as unknown as DocumentsButtonInjected
    expect(injected.attachDocument?.(ref)).toBe(true)
    expect(attachDocument).toHaveBeenCalledWith('session-1', ref)
    expect(injected.attachDocument?.(ref, 'session-2' as SessionId)).toBe(true)
    expect(attachDocument).toHaveBeenLastCalledWith('session-2', ref)
    await fiber.dispose()
    expect(ctx.get('userDocSave')).toBeUndefined()
    expect(ctx.get('artifactShare')).toBeUndefined()
    expect(ctx.slots.entries('sidebar.footer.action')).toHaveLength(0)
    expect(ctx.slots.entries('shell.overlay')).toHaveLength(0)
  })
})
