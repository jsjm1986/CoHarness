// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { sampleBrowserPerformance } from '../src/browser-performance.ts'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function bodyOf(init: RequestInit): unknown {
  if (typeof init.body !== 'string') throw new Error('Expected JSON text')
  const body: unknown = JSON.parse(init.body)
  return body
}

it('does not observe a document outside the configured sample', () => {
  vi.spyOn(Math, 'random').mockReturnValue(0.75)
  expect(sampleBrowserPerformance(undefined)).toBeUndefined()
  expect(sampleBrowserPerformance(0)).toBeUndefined()
  expect(sampleBrowserPerformance(1)).toBeUndefined()
})

it('queues one replacement batch and starts a new batch after its predecessor is delivered', () => {
  const first = { activated: false }
  const second = { activated: false }
  const third = { activated: false }
  const defer = vi.fn<(url: string, init: RequestInit) => { activated: boolean }>()
    .mockReturnValueOnce(first).mockReturnValueOnce(second).mockReturnValueOnce(third)
  vi.stubGlobal('fetchLater', defer)
  const report = sampleBrowserPerformance(100)!
  try {
    report.mount('pageMount', 29.9)
    report.mount('switchMount', 7)
    expect(defer.mock.calls[0]![1].signal?.aborted).toBe(true)
    expect(defer.mock.calls[1]![0]).toBe('account/api/performance/browser')
    expect(bodyOf(defer.mock.calls[1]![1])).toEqual({ samples: [['pageMount', 30], ['switchMount', 7]] })
    second.activated = true
    report.mount('switchMount', 8)
    expect(bodyOf(defer.mock.calls[2]![1])).toEqual({ samples: [['switchMount', 8]] })
  } finally { report.dispose() }
  expect(defer.mock.calls[2]![1].signal?.aborted).toBe(true)
})

it('sends only same-origin fixed operation names and elapsed values once when hidden', () => {
  let deliver: (entries: PerformanceEntry[]) => void = () => { throw new Error('not observing') }
  const disconnect = vi.fn()
  const observe = vi.fn()
  class Observer {
    static supportedEntryTypes = ['resource']
    constructor(callback: (list: { getEntries(): PerformanceEntry[] }) => void) {
      deliver = (entries) => { callback({ getEntries: () => entries }) }
    }
    observe = observe
    disconnect = disconnect
  }
  vi.stubGlobal('PerformanceObserver', Observer)
  vi.stubGlobal('fetchLater', undefined)
  const send = vi.fn<(url: string, init: RequestInit) => Promise<Response>>().mockResolvedValue(new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', send)
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const report = sampleBrowserPerformance(100)!
  try {
    expect(observe).toHaveBeenCalledWith({ type: 'resource', buffered: true })
    const entry = (name: string, duration: number) => ({ name, duration } as PerformanceEntry)
    report.mount('pageMount', 20.4)
    deliver([
      entry(location.origin + '/api/session.list?dshRuntime=private', 283),
      entry('https://elsewhere.test/api/session.list', 99),
      entry(location.origin + '/api/session.history?sessionId=private', 4),
    ])
    expect(send).not.toHaveBeenCalled()
    visibility.mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('pagehide'))
    expect(send).toHaveBeenCalledTimes(1)
    const [url, init] = send.mock.calls[0]!
    expect(url).toBe('account/api/performance/browser')
    expect(bodyOf(init)).toEqual({ samples: [['pageMount', 20], ['sessionList', 283]] })
    expect(init.keepalive).toBe(true)
  } finally { report.dispose() }
  expect(disconnect).toHaveBeenCalledOnce()
})
