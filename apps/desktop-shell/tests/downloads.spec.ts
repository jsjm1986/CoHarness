import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { session } from 'electron'
import { beforeEach, expect, it, vi } from 'vitest'
import { wireDownloadHandling } from '../src/main/guards.js'

const native = vi.hoisted(() => ({ show: vi.fn(), reveal: vi.fn(), on: vi.fn() }))
vi.mock('electron', () => ({
  app: { getPath: () => 'downloads' },
  session: { fromPartition: () => new EventEmitter() },
  shell: { showItemInFolder: native.reveal },
  Notification: class { show = native.show; on = native.on },
}))

beforeEach(() => { vi.clearAllMocks() })

it.each(['completed', 'cancelled', 'interrupted'])('uses one native dialog and the final filename on %s', (state) => {
  const events = session.fromPartition('persist:downloads')
  wireDownloadHandling(events)
  wireDownloadHandling(events)
  const item = Object.assign(new EventEmitter(), {
    getFilename: () => 'original.pdf',
    setSaveDialogOptions: vi.fn(),
    getSavePath: () => join('chosen', 'renamed.pdf'),
  })
  events.emit('will-download', {}, item)
  expect(item.setSaveDialogOptions).toHaveBeenCalledExactlyOnceWith({ defaultPath: join('downloads', 'original.pdf') })
  expect(item.listenerCount('done')).toBe(1)
  item.emit('done', {}, state)
  if (state === 'completed') {
    expect(native.show).toHaveBeenCalledOnce()
    native.on.mock.calls[0]![1]()
    expect(native.reveal).toHaveBeenCalledWith(item.getSavePath())
  } else {
    expect(native.show).not.toHaveBeenCalled()
  }
})
