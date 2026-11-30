// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { sampleBrowserPerformance } from '../src/browser-performance.ts'

afterEach(() => {
  vi.useRealTimers()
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

it('queues one replacement batch with activateAfter, resets after delivery, and flushes unsent batches on dispose', () => {
  vi.useFakeTimers({ toFake: ['performance'] })
  const first = { activated: false }
  const second = { activated: false }
  const third = { activated: false }
  const defer = vi.fn<(url: string, init: RequestInit & { activateAfter?: number }) => { activated: boolean }>()
    .mockReturnValueOnce(first).mockReturnValueOnce(second).mockReturnValueOnce(third)
  const send = vi.fn<(url: string, init: RequestInit) => Promise<Response>>().mockResolvedValue(new Response(null, { status: 204 }))
  vi.stubGlobal('fetchLater', defer)
  vi.stubGlobal('fetch', send)
  const report = sampleBrowserPerformance(100)!
  try {
    report.mount('pageMount', 29.9)
    vi.advanceTimersByTime(12_000)
    report.mount('switchMount', 7)
    expect(defer.mock.calls[0]![1].signal?.aborted).toBe(true)
    expect(defer.mock.calls[0]![1].activateAfter).toBe(60_000)
    expect(defer.mock.calls[1]![0]).toBe('account/api/performance/browser')
    expect(defer.mock.calls[1]![1].activateAfter).toBe(48_000)
    expect(bodyOf(defer.mock.calls[1]![1])).toEqual({ samples: [['pageMount', 30], ['switchMount', 7]] })
    second.activated = true
    report.mount('switchMount', 8)
    expect(bodyOf(defer.mock.calls[2]![1])).toEqual({ samples: [['switchMount', 8]] })
  } finally { report.dispose() }
  expect(defer.mock.calls[2]![1].signal?.aborted).toBe(true)
  expect(send).toHaveBeenCalledTimes(1)
  expect(bodyOf(send.mock.calls[0]![1])).toEqual({ samples: [['switchMount', 8]] })
  expect(send.mock.calls[0]![1].keepalive).toBe(true)
  expect(send.mock.calls[0]![1].priority).toBe('low')

  // Already-activated fetchLater batches are not sent again on dispose.
  const sent = { activated: true }
  const deferSent = vi.fn(() => sent)
  vi.stubGlobal('fetchLater', deferSent)
  const secondReport = sampleBrowserPerformance(100)!
  secondReport.mount('pageMount', 15)
  secondReport.dispose()
  expect(send).toHaveBeenCalledTimes(1)
})

it.each([false, true])('rolls full batches into the next batch while visible (fetchLater available: %s)', (available) => {
  const defer = vi.fn<(url: string, init: RequestInit) => { activated: boolean }>(() => ({ activated: false }))
  const send = vi.fn<(url: string, init: RequestInit) => Promise<Response>>().mockResolvedValue(new Response(null, { status: 204 }))
  vi.stubGlobal('fetchLater', available ? defer : undefined)
  vi.stubGlobal('fetch', send)
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const durations = Array.from({ length: 130 }, (_, index) => index)
  const report = sampleBrowserPerformance(100)!
  try {
    for (const duration of durations) report.mount('switchMount', duration)
    expect(send).toHaveBeenCalledTimes(2)
  } finally { report.dispose() }
  expect(defer).toHaveBeenCalledTimes(available ? 128 : 0)
  expect(defer.mock.calls.every(([, init]) => init.signal?.aborted)).toBe(true)
  expect(send.mock.calls.map(([, init]) => bodyOf(init))).toEqual([0, 64, 128].map(start => ({
    samples: durations.slice(start, start + 64).map(duration => ['switchMount', duration]),
  })))
  report.mount('switchMount', 131)
  report.dispose()
  expect(send).toHaveBeenCalledTimes(3)
})

it.each([false, true])('delivers a visible partial batch at its first sample deadline (fetchLater rejected: %s)', (rejected) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  const defer = vi.fn<(url: string, init: RequestInit) => { activated: boolean }>()
    .mockReturnValueOnce({ activated: false })
    .mockImplementation(() => { throw new DOMException('deferred request quota', 'QuotaExceededError') })
  const send = vi.fn<(url: string, init: RequestInit) => Promise<Response>>().mockResolvedValue(new Response(null, { status: 204 }))
  vi.stubGlobal('fetchLater', rejected ? defer : undefined)
  vi.stubGlobal('fetch', send)
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const report = sampleBrowserPerformance(100)!
  try {
    report.mount('pageMount', 12)
    vi.advanceTimersByTime(30_000)
    report.mount('switchMount', 13)
    if (rejected) expect(defer.mock.calls[0]![1].signal?.aborted).toBe(true)
    vi.advanceTimersByTime(29_999)
    expect(send).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(send).toHaveBeenCalledOnce()
    expect(bodyOf(send.mock.calls[0]![1])).toEqual({ samples: [['pageMount', 12], ['switchMount', 13]] })

    report.mount('switchMount', 14)
    visibility.mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(60_000)
    expect(send).toHaveBeenCalledTimes(2)
    expect(bodyOf(send.mock.calls[1]![1])).toEqual({ samples: [['switchMount', 14]] })
    expect(vi.getTimerCount()).toBe(0)
  } finally { report.dispose() }
  expect(send).toHaveBeenCalledTimes(2)
})

it('sends only same-origin verified-2xx fixed operation names, strips document base prefix, and flushes once when hidden', () => {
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
  const base = document.createElement('base')
  base.href = `${location.origin}/coharness/`
  document.head.append(base)
  vi.stubGlobal('PerformanceObserver', Observer)
  vi.stubGlobal('fetchLater', undefined)
  const send = vi.fn<(url: string, init: RequestInit) => Promise<Response>>().mockResolvedValue(new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', send)
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const report = sampleBrowserPerformance(100)!
  try {
    expect(observe).toHaveBeenCalledWith({ type: 'resource', buffered: true })
    const entry = (name: string, duration: number, responseStatus?: number) =>
      ({ name, duration, ...(responseStatus === undefined ? {} : { responseStatus }) } as PerformanceEntry)
    report.mount('pageMount', 20.4)
    deliver([
      entry(location.origin + '/coharness/api/session.list?dshRuntime=private', 283, 200),
      entry(location.origin + '/api/workspace.list', 41, 200),
      entry(location.origin + '/coharness/api/session.create?unverified=1', 77),
      entry(location.origin + '/coharness/api/session.list?failed=1', 512, 503),
      entry(location.origin + '/coharness/api/session.list?aborted=1', 9, 0),
      entry('https://elsewhere.test/api/session.list', 99, 200),
      entry(location.origin + '/api/session.history?sessionId=private', 4, 200),
    ])
    expect(send).not.toHaveBeenCalled()
    visibility.mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('pagehide'))
    expect(send).toHaveBeenCalledTimes(1)
    const [url, init] = send.mock.calls[0]!
    expect(url).toBe('account/api/performance/browser')
    expect(bodyOf(init)).toEqual({ samples: [['pageMount', 20], ['sessionList', 283], ['workspaceList', 41]] })
    expect(init.keepalive).toBe(true)
  } finally {
    report.dispose()
    base.remove()
  }
  expect(disconnect).toHaveBeenCalledOnce()
})
