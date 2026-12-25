/** Worker reports stay in bounded memory and disappear when the owning Inspector stops. */
import { expect, it, vi } from 'vitest'
import { captureChannel } from '../src/host/bridge/captures.ts'
import { resolveInspectorOptions } from '../src/host/bridge/controller.ts'

it('retains the newest valid stall profiles and returns independent copies until shutdown', async () => {
  const channel = captureChannel(resolveInspectorOptions({ maxStallProfiles: 2, maxJournalBytes: 4 }))
  const { reader, worker, stop } = channel
  const send = (id: string) => {
    worker.port.postMessage({ id, capturedAt: 12, durationMs: 2.5, profile: Uint8Array.of(1, 2, 3, 4) })
  }
  try {
    send('1')
    send('2')
    worker.port.postMessage(null)
    worker.port.postMessage({ id: '3', capturedAt: 12, durationMs: 2.5, profile: new Uint8Array(5) })
    send('04')
    send('5')
    await vi.waitFor(() => { expect(reader.list().map(row => row.id)).toEqual(['2', '5']) })
    expect(reader.get('1')).toBeUndefined()
    expect(reader.get('3')).toBeUndefined()
    reader.get('2')?.fill(0)
    expect(reader.get('2')).toEqual(Uint8Array.of(1, 2, 3, 4))
  } finally {
    stop()
  }
  stop()
  expect(reader.list()).toEqual([])
  expect(reader.get('2')).toBeUndefined()
})
