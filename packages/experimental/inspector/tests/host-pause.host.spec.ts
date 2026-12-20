/** Breakpoints suspend stall reporting until every paused connection resumes or closes. */
import type { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { HostInspectorRealm } from '../src/worker/realms/host/index.ts'

const transports: EventEmitter[] = []
vi.mock('node:inspector', async () => {
  const { EventEmitter: Emitter } = await import('node:events')
  return { Session: class extends Emitter {
    constructor() {
      super()
      transports.push(this)
    }
  } }
})

it('tracks debugger pauses across simultaneous connections and ignores a detached target', () => {
  const realm = new HostInspectorRealm('Test Host')
  const first = realm.openSession()
  const second = realm.openSession()
  const notify = (index: number, method: string) => {
    transports[index]!.emit('inspectorNotification', { method })
  }
  try {
    notify(0, 'Runtime.consoleAPICalled')
    expect(realm.paused()).toBe(false)
    notify(0, 'Debugger.paused')
    notify(1, 'Debugger.paused')
    notify(0, 'Debugger.resumed')
    expect(realm.paused()).toBe(true)
    notify(1, 'Debugger.resumed')
    expect(realm.paused()).toBe(false)
    notify(0, 'Debugger.paused')
    expect(realm.paused()).toBe(true)
  } finally {
    first.close()
    second.close()
  }
  notify(1, 'Debugger.paused')
  expect(realm.paused()).toBe(false)
})
