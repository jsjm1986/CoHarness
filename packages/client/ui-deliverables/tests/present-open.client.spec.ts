// @vitest-environment jsdom
/** Desktop gestures honor current capability and abandon results from a revoked Session. */
import { describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { changedFileUrl } from '../src/changes.ts'
import { presentedFileUrl } from '../src/presented.ts'
import { PresentedOpenController } from '../src/client/present-open.ts'

const SESSION = SessionId('delivery-owner')

describe('PresentedOpenController', () => {
  it('checks capability for every gesture, keeps actions distinct, and redacts provider errors', async () => {
    let available = false
    const open = vi.fn<(path: string, action: 'open' | 'reveal', application: string | undefined, signal: AbortSignal) => Promise<void>>().mockResolvedValue()
    const controller = new PresentedOpenController(() => ({ available, name: '', fileManager: 'directory' }), open, async () => [])
    await controller.loadHost()
    expect(controller.host.getSnapshot()).toMatchObject({ available: false })
    await controller.open(SESSION, 1, 0, 'open', 'report.txt')
    expect(open).not.toHaveBeenCalled()
    expect(controller.state.getSnapshot()[presentedFileUrl(SESSION, 1, 0)]).toBe('nativeUnavailable')
    available = true
    await controller.open(SESSION, 1, 0, 'reveal', 'report.txt')
    expect(open).toHaveBeenCalledWith('report.txt', 'reveal', undefined, expect.any(AbortSignal))
    expect(controller.state.getSnapshot()[presentedFileUrl(SESSION, 1, 0)]).toBe('revealed')
    open.mockRejectedValueOnce(new Error('/private/provider-secret'))
    await controller.openChanged(SESSION, 2, 0, 'open', 'report.txt')
    expect(controller.state.getSnapshot()[changedFileUrl(SESSION, 2, 0)]).toBe('error')
    expect(JSON.stringify(controller.state.getSnapshot())).not.toContain('provider-secret')
    await controller.openChanged(SESSION, 2, 0, 'open', 'report.txt')
    expect(controller.state.getSnapshot()[changedFileUrl(SESSION, 2, 0)]).toBe('opened')
    // Reviewed files support the same reveal and registered-application gestures as deliveries.
    await controller.openChanged(SESSION, 2, 0, 'reveal', 'report.txt')
    expect(open).toHaveBeenLastCalledWith('report.txt', 'reveal', undefined, expect.any(AbortSignal))
    expect(controller.state.getSnapshot()[changedFileUrl(SESSION, 2, 0)]).toBe('revealed')
    await controller.openChanged(SESSION, 2, 0, 'open', 'report.txt', 'com.editor.zed')
    expect(open).toHaveBeenLastCalledWith('report.txt', 'open', 'com.editor.zed', expect.any(AbortSignal))
    expect(controller.state.getSnapshot()[changedFileUrl(SESSION, 2, 0)]).toBe('opened')
    available = false
    await controller.openChanged(SESSION, 2, 0, 'open', 'report.txt')
    expect(open).toHaveBeenCalledTimes(5)
    await controller.dispose()
    expect(controller.state.getSnapshot()).toEqual({})
    expect(controller.host.getSnapshot()).toBeNull()
  })

  it('reports a failed directory open and ignores host reads after disposal', async () => {
    const open = vi.fn().mockRejectedValue(new Error('desktop unavailable'))
    const controller = new PresentedOpenController(() => ({ available: true, name: '', fileManager: 'directory' }), open, async () => [])
    await controller.open(SESSION, 1, 0, 'reveal', 'report.txt')
    expect(controller.state.getSnapshot()[presentedFileUrl(SESSION, 1, 0)]).toBe('revealError')
    await controller.open(SESSION, 1, 0)
    expect(controller.state.getSnapshot()[presentedFileUrl(SESSION, 1, 0)]).toBe('nativeUnavailable')
    expect(open).toHaveBeenCalledOnce()
    await controller.dispose()
    await controller.loadHost()
    expect(controller.host.getSnapshot()).toBeNull()
  })

  it('deduplicates an in-flight gesture and waits for disposal without publishing its late result', async () => {
    let settle!: () => void
    const open = vi.fn<(path: string, action: 'open' | 'reveal', application: string | undefined, signal: AbortSignal) => Promise<void>>()
      .mockImplementation(() => new Promise<void>((resolve) => { settle = resolve }))
    const controller = new PresentedOpenController(() => ({ available: true, name: '', fileManager: 'directory' }), open, async () => [])
    const request = controller.open(SESSION, 1, 0, 'open', 'report.txt')
    await controller.open(SESSION, 1, 0, 'open', 'report.txt')
    expect(open).toHaveBeenCalledOnce()
    const signal = open.mock.calls[0]![3]
    let disposed = false
    const disposal = controller.dispose().then(() => { disposed = true })
    expect(signal.aborted).toBe(true)
    expect(disposed).toBe(false)
    expect(controller.state.getSnapshot()).toEqual({})
    settle()
    await Promise.all([request, disposal])
    await controller.open(SESSION, 1, 0, 'open', 'report.txt')
    expect(open).toHaveBeenCalledOnce()
    expect(controller.state.getSnapshot()).toEqual({})
  })

  it('invalidates desktop capability and old responses on connection replacement', async () => {
    let settle!: () => void
    const open = vi.fn<(path: string, action: 'open' | 'reveal', application: string | undefined, signal: AbortSignal) => Promise<void>>()
      .mockImplementationOnce(() => new Promise<void>((resolve) => { settle = resolve }))
      .mockResolvedValue()
    const controller = new PresentedOpenController(() => ({ available: true, name: '', fileManager: 'directory' }), open, async () => [])
    await controller.loadHost()
    const stale = controller.open(SESSION, 1, 0, 'reveal', 'report.txt')
    controller.resetHost()
    expect(open.mock.calls[0]![3].aborted).toBe(true)
    expect(controller.host.getSnapshot()).toBeNull()
    await controller.open(SESSION, 1, 0, 'open', 'report.txt')
    settle()
    await stale
    expect(controller.state.getSnapshot()[presentedFileUrl(SESSION, 1, 0)]).toBe('opened')
    await controller.dispose()
  })

  it('ignores stale overlapping application reads so the latest request wins and ignores resetHost after dispose', async () => {
    const first = Promise.withResolvers<readonly { id: string; name: string; default: boolean; icon: string | null }[]>()
    const second = Promise.withResolvers<readonly { id: string; name: string; default: boolean; icon: string | null }[]>()
    const listApplications = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    const controller = new PresentedOpenController(
      () => ({ available: true, name: '', fileManager: 'directory' }),
      async () => {},
      listApplications,
    )
    const key = presentedFileUrl(SESSION, 1, 0)
    controller.loadApplications(key, 'report.txt')
    controller.loadApplications(key, 'report.txt')
    second.resolve([{ id: 'new.app', name: 'New', default: true, icon: null }])
    await vi.waitFor(() => {
      expect(controller.apps.getSnapshot()[key]).toEqual({
        applications: [{ id: 'new.app', name: 'New', default: true, icon: null }],
        loading: false,
        failed: false,
      })
    })
    // Resolving the older first read later must not overwrite the newer result.
    first.resolve([{ id: 'old.app', name: 'Old', default: true, icon: null }])
    await Promise.resolve()
    await Promise.resolve()
    expect(controller.apps.getSnapshot()[key]?.applications.map(app => app.id)).toEqual(['new.app'])

    await controller.dispose()
    const hostUpdates = vi.fn()
    controller.host.subscribe(hostUpdates)
    controller.resetHost()
    expect(hostUpdates).not.toHaveBeenCalled()
  })
})
