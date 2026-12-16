// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { SessionReading } from '../src/client/sessions/reading.ts'

const id = 'reading' as SessionId
const row = { sessionId: id, running: false, updatedAt: 12, visibleContentSeq: 42 }
afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

it('remembers explicit choices and failed finishes only for the verified user and runtime', () => {
  let scope = 'user/first'
  const reading = new SessionReading(() => scope)
  reading.sync([{ ...row, running: true }], undefined)
  reading.finish(id, true)
  reading.sync([row], undefined)
  expect([...reading.failed]).toEqual([id])
  for (const other of ['other/first', 'user/second']) {
    scope = other
    reading.sync([row], undefined)
    expect([...reading.unread]).toEqual([])
    expect([...reading.failed]).toEqual([])
  }
  scope = 'user/first'
  reading.sync([row], undefined)
  expect([...reading.failed]).toEqual([id])
  reading.mark(row, false)
  const restored = new SessionReading(() => scope)
  restored.sync([row], undefined)
  expect([...restored.unread]).toEqual([])
  restored.mark(row, true)
  expect([...restored.unread]).toEqual([id])
  restored.remove(id)
  const replay = new SessionReading(() => scope)
  replay.sync([row], undefined)
  expect([...replay.unread]).toEqual([])
})

it('ignores historical idle rows but notices a newer visible watermark while away', () => {
  const reading = new SessionReading(() => 'owner')
  reading.sync([row], undefined)
  expect(reading.unread.size).toBe(0)
  reading.mark(row, false)
  const replay = new SessionReading(() => 'owner')
  replay.sync([{ ...row, visibleContentSeq: 43 }], undefined)
  expect(replay.unread.has(id)).toBe(true)
  replay.finish(id, true)
  expect(replay.failed.has(id)).toBe(true)
  const opened = new SessionReading(() => 'owner')
  opened.sync([{ ...row, visibleContentSeq: 43 }], id)
  expect(opened.unread.size).toBe(0)
})

it('ignores a metadata-only update and uses time when the older catalog has no visible sequence', () => {
  const reading = new SessionReading(() => 'owner')
  reading.mark(row, false)
  const renamed = new SessionReading(() => 'owner')
  renamed.sync([{ ...row, updatedAt: row.updatedAt + 1 }], undefined)
  expect(renamed.unread.size).toBe(0)
  const legacy = new SessionReading(() => 'owner')
  legacy.sync([{ sessionId: id, running: false, updatedAt: row.updatedAt + 2 }], undefined)
  expect(legacy.unread.has(id)).toBe(true)
})

it('keeps in-memory reminders available when storage is disabled', () => {
  const fail = (): never => { throw new Error('storage disabled') }
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(fail)
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(fail)
  const reading = new SessionReading(() => 'owner')
  reading.sync([row], undefined)
  reading.mark(row, true)
  expect(reading.unread.has(id)).toBe(true)
})
