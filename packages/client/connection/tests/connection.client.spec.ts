/**
 * ConnectionController: stream pumping into sinks, the strict readiness
 * handshake (describe + both streams' onOpen, timeout-guarded), generation
 * abort on loss, backoff reconnection, state transitions, and sink-exception
 * isolation. Real (short) timers — the timeout and backoff are configurable,
 * so tests run them at millisecond scale.
 */

import { describe, expect, it, vi } from 'vitest'
import type { HostDescription, HostFrame, MuxFrame, RpcRequest, SessionId } from '../src/client/api.ts'
import type { ConnectionFailure, ConnectionState } from '../src/client/connection.ts'
import { ApiTransportError, RpcId } from '../src/client/api.ts'
import { ConnectionController } from '../src/client/connection.ts'
import { FakeApiClient, deferred, ok } from './fake-api.client.ts'

const SID = 'fk-c1' as SessionId
const FAST = { backoffBaseMs: 10, backoffFactor: 1, backoffMaxMs: 10, streamOpenTimeoutMs: 500 }

function subscribedFrame(lastSeq = 0) {
  return { type: 'session/subscribed', sessionId: SID, lastSeq } as const
}

describe('connection lifecycle', () => {
  it.each(['eof', 'rejection', 'rpc'] as const)('reports the first stream %s without logging its original error or payload', async (kind) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const api = new FakeApiClient()
    const privateText = 'private-session/secret?token=do-not-record'
    const original = new Error(privateText)
    const connected = deferred<undefined>()
    const reconnecting = deferred<undefined>()
    const failure = vi.fn<(value: ConnectionFailure) => void>()
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const controller = new ConnectionController(api, {
      onConnected: () => { connected.resolve(undefined) },
      onStateChange: (state) => { if (state === 'reconnecting') reconnecting.resolve(undefined) },
      onFailure: failure,
    }, { backoffBaseMs: 10_000, backoffMaxMs: 10_000 })
    controller.start()
    try {
      await connected.promise
      if (kind === 'eof') api.endStreams()
      else if (kind === 'rejection') api.failStreams(original)
      else api.pushMux({ type: 'stream/error', error: { code: 'internal', message: privateText, details: {} } })
      await reconnecting.promise
      controller.stop()
      await vi.runAllTimersAsync()
      expect(failure).toHaveBeenCalledOnce()
      const value = failure.mock.calls[0]![0]
      expect(value.diagnostic).toMatchObject({
        clientGeneration: 1, source: 'mux', phase: 'connected',
        cause: kind === 'eof' ? 'stream-eof' : kind === 'rpc' ? 'rpc-error' : 'transport-rejection',
      })
      expect(value.diagnostic).not.toHaveProperty('closeCode')
      if (kind === 'rejection') expect(value.error).toBe(original)
      if (kind === 'eof') expect(value.error).toMatchObject({ message: 'Connection downlink ended' })
      if (kind === 'rpc') expect(value).toMatchObject({ kind: 'rpc', error: { code: 'internal', message: privateText, details: {} } })
      expect(warning).toHaveBeenCalledOnce()
      const text = warning.mock.calls.flat().join('\n')
      expect(JSON.parse(text.slice(text.indexOf('{')))).toEqual(value.diagnostic)
      expect(text).not.toContain(privateText)
      expect(api.openMuxCount).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      controller.stop()
      await vi.runAllTimersAsync()
      warning.mockRestore()
      vi.useRealTimers()
    }
  })

  it('releases replayed frames only after the readiness callback', async () => {
    const api = new FakeApiClient()
    const describe = deferred<Awaited<ReturnType<FakeApiClient['onDescribe']>>>()
    api.onDescribe = () => describe.promise
    const order: string[] = []
    const controller = new ConnectionController(api, {
      onMuxEnvelope: (envelope) => { order.push(envelope.payload.type) },
      onConnected: () => { order.push('connected') },
    }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(api.openMuxCount).toBe(1) })
      api.pushMux(subscribedFrame())
      describe.resolve(ok({ version: '0', cwd: '/f', attachedSessions: 0, home: '/h', canOpenPath: true }))
      await vi.waitFor(() => { expect(order).toEqual(['connected', 'session/subscribed']) })
    } finally {
      controller.stop()
    }
  })

  it.each([
    { moved: false, initialHostOpen: true },
    { moved: true, initialHostOpen: true },
    { moved: false, initialHostOpen: false },
  ])('offers the same managed Mux (moved: $moved, initial Host open: $initialHostOpen)', async ({ moved, initialHostOpen }) => {
    const api = new FakeApiClient()
    const target = { kind: 'personal', runtimeId: 'old-runtime', nodeId: 'owner' } as NonNullable<HostDescription['runtimeTarget']>
    const identity: HostDescription = {
      version: '0', cwd: '/f', home: '/h', canOpenPath: true, attachedSessions: 1,
      executionAuthorityRequired: true, runtimeTarget: target,
    }
    let description = identity
    api.onDescribe = () => Promise.resolve(ok(description))
    let reconnecting = false
    const hostReady = deferred<() => void>()
    const host = api.events.host.bind(api.events)
    api.events.host = (payload, signal, onOpen) => host(payload, signal, () => {
      if (reconnecting) hostReady.resolve(() => { onOpen?.() })
      else if (initialHostOpen) onOpen?.()
    })
    const allReady = vi.fn()
    const delivered = vi.fn()
    const offered = vi.fn<NonNullable<import('../src/client/connection.ts').ConnectionSinks['onResumeMuxEnvelope']>>()
      .mockReturnValue(true)
    const controller = new ConnectionController(api, {
      onConnected: allReady, onMuxEnvelope: delivered, onResumeMuxEnvelope: offered,
    }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(api.openMuxCount).toBe(1) })
      await new Promise<void>((resolve) => { setImmediate(resolve) })
      const previousFullHandshakes = initialHostOpen ? 1 : 0
      expect(allReady).toHaveBeenCalledTimes(previousFullHandshakes)
      reconnecting = true
      if (moved) description = { ...identity, runtimeTarget: { ...target, nodeId: 'other' as NonNullable<typeof target.nodeId> } }
      controller.reconnect()
      const finishHost = await hostReady.promise
      await vi.waitFor(() => { expect(api.openMuxCount).toBe(1) })
      api.pushMux(subscribedFrame(3))
      if (!moved) {
        await vi.waitFor(() => { expect(offered).toHaveBeenCalledOnce() })
        expect(offered.mock.calls[0]?.[0].payload).toEqual(subscribedFrame(3))
        expect(offered.mock.calls[0]?.[2].aborted).toBe(false)
      }
      expect(allReady).toHaveBeenCalledTimes(previousFullHandshakes)
      expect(delivered).not.toHaveBeenCalled()
      finishHost()
      await vi.waitFor(() => { expect(allReady).toHaveBeenCalledTimes(previousFullHandshakes + 1) })
      expect(offered).toHaveBeenCalledTimes(moved ? 0 : 1)
      expect(delivered).toHaveBeenCalledTimes(moved ? 1 : 0)
    } finally {
      controller.stop()
    }
    if (!moved) expect(offered.mock.calls[0]?.[2].aborted).toBe(true)
  })

  it.each(['describe', 'mux', 'host'] as const)('keeps preparation and replay behind the final %s prerequisite', async (last) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const api = new FakeApiClient()
    const description = deferred<Awaited<ReturnType<FakeApiClient['onDescribe']>>>()
    const muxOpen = deferred<() => void>()
    const hostOpen = deferred<() => void>()
    api.onDescribe = () => description.promise
    const openMux = api.events.mux.bind(api.events)
    const openHost = api.events.host.bind(api.events)
    api.events.mux = (payload, signal, onOpen) => openMux(payload, signal, () => {
      muxOpen.resolve(() => { onOpen?.() })
    })
    api.events.host = (payload, signal, onOpen) => openHost(payload, signal, () => {
      hostOpen.resolve(() => { onOpen?.() })
    })
    const value = { version: '0', cwd: '/f', attachedSessions: 0, home: '/h', canOpenPath: true }
    const order: string[] = []
    const controller = new ConnectionController(api, {
      onBeforeConnected: (next) => { expect(next).toBe(value); order.push('before-connected') },
      onStateChange: state => order.push(`state:${state}`),
      onConnected: () => { order.push('connected') },
      onMuxEnvelope: envelope => order.push(envelope.payload.type),
    }, FAST)
    controller.start()
    try {
      const releases = {
        describe: () => { description.resolve(ok(value)) },
        mux: await muxOpen.promise,
        host: await hostOpen.promise,
      }
      api.pushMux(subscribedFrame())
      for (const prerequisite of ['describe', 'mux', 'host'] as const) {
        if (prerequisite !== last) releases[prerequisite]()
      }
      await vi.advanceTimersByTimeAsync(0)
      expect(order).toEqual([])
      releases[last]()
      await vi.advanceTimersByTimeAsync(0)
      expect(order).toEqual(['before-connected', 'state:connected', 'connected', 'session/subscribed'])
    } finally {
      controller.stop()
      await vi.advanceTimersByTimeAsync(0)
      vi.useRealTimers()
    }
  })

  it('publishes neither connected state nor buffered frames when preparation stops the controller', async () => {
    const api = new FakeApiClient()
    const description = deferred<Awaited<ReturnType<FakeApiClient['onDescribe']>>>()
    api.onDescribe = () => description.promise
    const beforeConnected = vi.fn(() => { controller.stop() })
    const connected = vi.fn()
    const state = vi.fn()
    const frame = vi.fn()
    const controller = new ConnectionController(api, {
      onBeforeConnected: beforeConnected,
      onConnected: connected,
      onStateChange: state,
      onMuxEnvelope: frame,
    }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(api.openMuxCount).toBe(1) })
      api.pushMux(subscribedFrame())
      description.resolve(ok({ version: '0', cwd: '/f', attachedSessions: 0, home: '/h', canOpenPath: true }))
      await vi.waitFor(() => { expect(api.openMuxCount).toBe(0) })
      expect(beforeConnected).toHaveBeenCalledOnce()
      expect(connected).not.toHaveBeenCalled()
      expect(state).not.toHaveBeenCalled()
      expect(frame).not.toHaveBeenCalled()
    } finally { controller.stop() }
  })

  it('discards a generation replaced during preparation before announcing its successor', async () => {
    const api = new FakeApiClient()
    const description = deferred<Awaited<ReturnType<FakeApiClient['onDescribe']>>>()
    api.onDescribe = () => description.promise
    const order: string[] = []
    let preparations = 0
    const controller = new ConnectionController(api, {
      onBeforeConnected: () => {
        preparations++
        order.push(`before:${preparations}`)
        if (preparations === 1) controller.reconnect()
      },
      onStateChange: state => order.push(`state:${state}`),
      onConnected: () => { order.push('connected') },
      onMuxEnvelope: envelope => order.push(envelope.payload.type),
    }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(api.openMuxCount).toBe(1) })
      api.pushMux(subscribedFrame())
      description.resolve(ok({ version: '0', cwd: '/f', attachedSessions: 0, home: '/h', canOpenPath: true }))
      await vi.waitFor(() => { expect(order).toEqual(['before:1', 'state:reconnecting', 'before:2', 'state:connected', 'connected']) })
      expect(api.callsOf('host.describe')).toHaveLength(2)
      api.pushMux(subscribedFrame())
      await vi.waitFor(() => { expect(order.at(-1)).toBe('session/subscribed') })
    } finally { controller.stop() }
  })

  it('stops releasing a buffered generation when a sink stops the controller', async () => {
    const api = new FakeApiClient()
    const describe = deferred<Awaited<ReturnType<FakeApiClient['onDescribe']>>>()
    api.onDescribe = () => describe.promise
    const order: string[] = []
    const controller = new ConnectionController(api, {
      onMuxEnvelope: (envelope) => {
        order.push(`${envelope.payload.type}:${envelope.rpcId}`)
        controller.stop()
      },
      onConnected: () => { order.push('connected') },
    }, FAST)
    controller.start()
    await vi.waitFor(() => { expect(api.openMuxCount).toBe(1) })
    api.pushMux(subscribedFrame(1), 'first')
    api.pushMux(subscribedFrame(2), 'second')
    describe.resolve(ok({ version: '0', cwd: '/f', attachedSessions: 0, home: '/h', canOpenPath: true }))
    await vi.waitFor(() => { expect(order).toEqual(['connected', 'session/subscribed:first']) })
  })

  it('announces connected after describe + both streams open, then pumps frames to sinks', async () => {
    const api = new FakeApiClient()
    const muxSeen: string[] = []
    const descriptions: boolean[] = []
    let connected = 0
    const controller = new ConnectionController(api, {
      onMuxEnvelope: envelope => muxSeen.push(envelope.payload.type),
      onConnected: (description) => {
        connected++
        descriptions.push(description.canOpenPath)
      },
    }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(connected).toBe(1) })
      api.pushMux(subscribedFrame())
      await vi.waitFor(() => { expect(muxSeen).toEqual(['session/subscribed']) })
      expect(api.callsOf('host.describe')).toHaveLength(1)
      expect(descriptions).toEqual([true])
    } finally {
      controller.stop()
    }
  })

  it('reconnects with a fresh generation when a stream fails, and stop() ends the loop', async () => {
    const api = new FakeApiClient()
    let connected = 0
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, { onConnected: () => { connected++ } }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(connected).toBe(1) })
      api.failStreams(new Error('stream torn'))
      await vi.waitFor(() => { expect(connected).toBe(2) }) // new generation after backoff
      expect(api.openMuxCount).toBe(1) // the dead generation's stream is gone, exactly one live
    } finally {
      controller.stop()
      warnSpy.mockRestore()
    }
    // stop() aborts the live generation (streams tear down) and no reconnect follows.
    await vi.waitFor(() => { expect(api.openMuxCount).toBe(0) })
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(api.openMuxCount).toBe(0)
  })

  it('reconnect() aborts the active generation and retries immediately', async () => {
    const api = new FakeApiClient()
    let connected = 0
    const controller = new ConnectionController(api, { onConnected: () => { connected++ } }, {
      ...FAST,
      backoffBaseMs: 200,
      backoffMaxMs: 200,
    })
    controller.start()
    try {
      await vi.waitFor(() => { expect(connected).toBe(1) })
      controller.reconnect()
      await vi.waitFor(() => { expect(connected).toBe(2) }, { timeout: 100 })
    } finally {
      controller.stop()
    }
  })

  it('replaces Host and Mux while the old carrier keeps both reads and cleanup pending', async () => {
    const api = new FakeApiClient()
    const host = api.events.host.bind(api.events)
    const mux = api.events.mux.bind(api.events)
    const ready = vi.fn()
    const onHostEnvelope = vi.fn()
    const onMuxEnvelope = vi.fn()
    const failure = vi.fn()
    const old = <F>() => {
      const read = deferred<IteratorResult<RpcRequest<F>>>()
      const closed = deferred<IteratorResult<RpcRequest<F>>>()
      const next = vi.fn(() => read.promise)
      const close = vi.fn(() => closed.promise)
      return { read, closed, next, close, stream: { [Symbol.asyncIterator]: () => ({ next, return: close }) } }
    }
    const oldHost = old<HostFrame>()
    const oldMux = old<MuxFrame>()
    const signals: AbortSignal[] = []
    api.events.host = (payload, signal, onOpen) => {
      if (signals.length > 1) return host(payload, signal, onOpen)
      signals.push(signal)
      onOpen?.()
      return oldHost.stream
    }
    api.events.mux = (payload, signal, onOpen) => {
      if (signals.length > 0) return mux(payload, signal, onOpen)
      signals.push(signal)
      onOpen?.()
      return oldMux.stream
    }
    const controller = new ConnectionController(api, { onConnected: ready, onHostEnvelope, onMuxEnvelope, onFailure: failure }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(ready).toHaveBeenCalledOnce() })
      controller.reconnect()
      await vi.waitFor(() => { expect(ready).toHaveBeenCalledTimes(2) })
      expect(signals).toHaveLength(2)
      expect(signals.every(signal => signal.aborted)).toBe(true)
      expect(oldMux.close).toHaveBeenCalledOnce()
      expect(oldHost.close).toHaveBeenCalledOnce()

      oldMux.read.resolve({ done: false, value: { rpcId: RpcId('old'), payload: subscribedFrame(7) } })
      oldHost.read.reject(new Error('late failure from the withdrawn transport'))
      oldHost.closed.reject(new Error('late cleanup from the withdrawn transport'))
      api.pushMux(subscribedFrame(8), 'fresh')
      api.pushHost({ type: 'host/session-removed', sessionId: SID }, 'fresh')
      await vi.waitFor(() => {
        expect(onHostEnvelope).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ rpcId: 'fresh' }))
        expect(onMuxEnvelope).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ rpcId: 'fresh' }))
      })
      expect(failure).not.toHaveBeenCalled()
      expect(oldMux.next).toHaveBeenCalledOnce()
      expect(oldHost.next).toHaveBeenCalledOnce()
    } finally {
      controller.stop()
      oldMux.read.resolve({ done: true, value: undefined })
      oldHost.read.resolve({ done: true, value: undefined })
      oldMux.closed.resolve({ done: true, value: undefined })
      oldHost.closed.resolve({ done: true, value: undefined })
    }
  })

  it('treats describe failure as generation failure and retries', async () => {
    const api = new FakeApiClient()
    const gate = deferred<Awaited<ReturnType<FakeApiClient['onDescribe']>>>()
    let describeCalls = 0
    api.onDescribe = () => {
      describeCalls++
      return describeCalls === 1 ? Promise.reject(new Error('host down')) : gate.promise
    }
    let connected = 0
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, { onConnected: () => { connected++ } }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(describeCalls).toBe(2) }) // retried after backoff
      expect(connected).toBe(0) // never announced during the failed generation
      gate.resolve(ok({ version: '0', cwd: '/f', attachedSessions: 0, home: '/h', canOpenPath: true }))
      await vi.waitFor(() => { expect(connected).toBe(1) })
    } finally {
      controller.stop()
      warnSpy.mockRestore()
    }
  })

  it('treats a host.describe business error as generation failure', async () => {
    const api = new FakeApiClient()
    let describeCalls = 0
    api.onDescribe = () => {
      describeCalls += 1
      if (describeCalls === 1) {
        return Promise.resolve({
          rpcId: 'bad-describe' as never,
          result: {
            ok: false as const,
            error: { code: 'internal' as const, message: 'not ready', details: {} },
          },
        })
      }
      return Promise.resolve(ok({ version: '0', cwd: '/f', attachedSessions: 0, home: '/h', canOpenPath: true }))
    }
    let connected = 0
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, { onConnected: () => { connected++ } }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(describeCalls).toBe(2) })
      await vi.waitFor(() => { expect(connected).toBe(1) })
    } finally {
      controller.stop()
      warnSpy.mockRestore()
    }
  })

  it('converges stream/error frames into reconnect instead of dispatching them', async () => {
    const api = new FakeApiClient()
    const muxSeen: string[] = []
    const failure = vi.fn()
    let connected = 0
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, {
      onMuxEnvelope: envelope => muxSeen.push(envelope.payload.type),
      onConnected: () => { connected++ },
      onFailure: failure,
    }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(connected).toBe(1) })
      api.pushMux({ type: 'stream/error', error: { code: 'internal', message: 'impl broke', details: {} } })
      await vi.waitFor(() => { expect(connected).toBe(2) }) // treated as loss → reconnect
      expect(muxSeen).toEqual([]) // never forwarded to the business sink
      expect(failure).toHaveBeenCalledWith(expect.objectContaining({ kind: 'rpc', error: { code: 'internal', message: 'impl broke', details: {} } }))
    } finally {
      controller.stop()
      warnSpy.mockRestore()
    }
  })

  it.each([401, 403, 429, 503])('preserves HTTP %i handshake failures for the resource owner', async (status) => {
    const api = new FakeApiClient()
    api.onDescribe = () => Promise.reject(new ApiTransportError(status, '/api/host.describe'))
    const failure = vi.fn()
    const controller = new ConnectionController(api, { onFailure: failure }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(failure).toHaveBeenCalledWith(expect.objectContaining({ kind: 'transport', error: new ApiTransportError(status, '/api/host.describe') })) })
    } finally { controller.stop() }
  })

  it('isolates sink exceptions from the pump', async () => {
    const api = new FakeApiClient()
    const seen: string[] = []
    let connected = 0
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, {
      onBeforeConnected: () => { throw new Error('preparation subscriber bug') },
      onMuxEnvelope: (envelope) => {
        seen.push(envelope.payload.type)
        throw new Error('business layer bug')
      },
      onConnected: () => { connected++ },
    }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(connected).toBe(1) })
      api.pushMux(subscribedFrame(1))
      api.pushMux(subscribedFrame(2))
      await vi.waitFor(() => { expect(seen).toHaveLength(2) }) // second frame still pumped
      expect(connected).toBe(1) // no reconnect triggered by the sink throw
      expect(errorSpy).toHaveBeenCalledTimes(3)
      expect(api.callsOf('host.describe')).toHaveLength(1)
    } finally {
      controller.stop()
      errorSpy.mockRestore()
    }
  })

  it('holds onConnected until both streams establish even after describe succeeds', async () => {
    const api = new FakeApiClient()
    api.holdStreamOpen = true // describe resolves immediately; stream establishment is in the case's hand
    let connected = 0
    const controller = new ConnectionController(api, { onConnected: () => { connected++ } }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(api.callsOf('host.describe')).toHaveLength(1) })
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(connected).toBe(0) // describe alone must not announce
      api.releaseStreamOpens()
      await vi.waitFor(() => { expect(connected).toBe(1) })
    } finally {
      controller.stop()
    }
  })

  it('rejects a generation whose streams end during readiness and retries', async () => {
    const api = new FakeApiClient()
    const firstDescribe = deferred<Awaited<ReturnType<FakeApiClient['onDescribe']>>>()
    let describeCalls = 0
    api.onDescribe = () => {
      describeCalls++
      return describeCalls === 1
        ? firstDescribe.promise
        : Promise.resolve(ok({ version: '0', cwd: '/f', attachedSessions: 0, home: '/h', canOpenPath: true }))
    }
    const states: ConnectionState[] = []
    let connected = 0
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, {
      onConnected: () => { connected++ },
      onStateChange: state => states.push(state),
    }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(api.openMuxCount).toBe(1) })
      api.endStreams()
      firstDescribe.resolve(ok({ version: '0', cwd: '/f', attachedSessions: 0, home: '/h', canOpenPath: true }))

      await vi.waitFor(() => { expect(describeCalls).toBe(2) })
      await vi.waitFor(() => { expect(connected).toBe(1) })
      expect(states).toEqual(['reconnecting', 'connected'])
    } finally {
      controller.stop()
      warnSpy.mockRestore()
    }
  })

  it('retries when a carrier never completes the readiness handshake', async () => {
    const api = new FakeApiClient()
    api.suppressStreamOpen = true // misbehaving carrier: streams open but onOpen never fires
    let connected = 0
    const states: ConnectionState[] = []
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, {
      onConnected: () => { connected++ },
      onStateChange: state => states.push(state),
    }, { ...FAST, streamOpenTimeoutMs: 20, generationReadyTimeoutMs: 20 })
    controller.start()
    try {
      await vi.waitFor(() => { expect(states).toContain('reconnecting') })
      expect(connected).toBe(0)
    } finally {
      controller.stop()
      warnSpy.mockRestore()
    }
  })

  it('emits deduplicated connected/reconnecting state transitions', async () => {
    const api = new FakeApiClient()
    const states: ConnectionState[] = []
    let connected = 0
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, {
      onConnected: () => { connected++ },
      onStateChange: state => states.push(state),
    }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(connected).toBe(1) })
      expect(states).toEqual(['connected'])
      api.failStreams(new Error('torn'))
      await vi.waitFor(() => { expect(connected).toBe(2) })
      expect(states).toEqual(['connected', 'reconnecting', 'connected'])
    } finally {
      controller.stop()
      warnSpy.mockRestore()
    }
  })

  it('does not announce a generation stopped synchronously by its connected state sink', async () => {
    const api = new FakeApiClient()
    const states: ConnectionState[] = []
    let connected = 0
    const controller = new ConnectionController(api, {
      onConnected: () => { connected++ },
      onStateChange: (state) => {
        states.push(state)
        if (state === 'connected') controller.stop()
      },
    }, FAST)

    controller.start()
    await vi.waitFor(() => { expect(states).toEqual(['connected']) })
    await vi.waitFor(() => { expect(api.openMuxCount).toBe(0) })
    expect(connected).toBe(0)
  })

  it('deduplicates consecutive reconnecting emissions across two straight failures', async () => {
    const api = new FakeApiClient()
    const gate = deferred<Awaited<ReturnType<FakeApiClient['onDescribe']>>>()
    let describeCalls = 0
    api.onDescribe = () => {
      describeCalls++
      return describeCalls <= 2 ? Promise.reject(new Error('down')) : gate.promise
    }
    const states: ConnectionState[] = []
    let connected = 0
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = new ConnectionController(api, {
      onConnected: () => { connected++ },
      onStateChange: state => states.push(state),
    }, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(describeCalls).toBe(3) })
      gate.resolve(ok({ version: '0', cwd: '/f', attachedSessions: 0, home: '/h', canOpenPath: true }))
      await vi.waitFor(() => { expect(connected).toBe(1) })
      expect(states).toEqual(['reconnecting', 'connected']) // two failures, one reconnecting emission
    } finally {
      controller.stop()
      warnSpy.mockRestore()
    }
  })

  it('runs with no sinks at all (every callback slot optional)', async () => {
    const api = new FakeApiClient()
    const controller = new ConnectionController(api, {}, FAST)
    controller.start()
    try {
      await vi.waitFor(() => { expect(api.callsOf('host.describe')).toHaveLength(1) })
      api.pushMux(subscribedFrame()) // pumped with sink undefined: dropped silently
      await new Promise(resolve => setTimeout(resolve, 20))
    } finally {
      controller.stop()
    }
  })

  it('start() is idempotent (one loop, one stream set)', async () => {
    const api = new FakeApiClient()
    let connected = 0
    const controller = new ConnectionController(api, { onConnected: () => { connected++ } }, FAST)
    controller.start()
    controller.start()
    try {
      await vi.waitFor(() => { expect(connected).toBe(1) })
      expect(api.openMuxCount).toBe(1)
      expect(api.callsOf('host.describe')).toHaveLength(1)
    } finally {
      controller.stop()
    }
  })

  it('publishes connected again when a stopped controller is started anew', async () => {
    const api = new FakeApiClient()
    const states: ConnectionState[] = []
    const controller = new ConnectionController(api, { onStateChange: state => states.push(state) }, FAST)
    controller.start()
    await vi.waitFor(() => { expect(states).toEqual(['connected']) })
    controller.stop()
    controller.start()
    await vi.waitFor(() => { expect(states).toEqual(['connected', 'connected']) })
    controller.stop()
  })
})

it('does not publish buffered Session frames when a managed Host omits its runtime identity', async () => {
  const api = new FakeApiClient()
  const description = deferred<Awaited<ReturnType<FakeApiClient['onDescribe']>>>()
  api.onDescribe = () => description.promise
  const connected = vi.fn()
  const beforeConnected = vi.fn()
  const frame = vi.fn()
  const failure = vi.fn()
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const controller = new ConnectionController(api, {
    onBeforeConnected: beforeConnected, onConnected: connected, onMuxEnvelope: frame, onFailure: failure,
  }, FAST)
  controller.start()
  try {
    await vi.waitFor(() => { expect(api.openMuxCount).toBe(1) })
    api.pushMux(subscribedFrame())
    description.resolve(ok({ version: '0', cwd: '/project', home: '/home', attachedSessions: 0, canOpenPath: false, executionAuthorityRequired: true }))
    await vi.waitFor(() => { expect(failure).toHaveBeenCalled() })
    expect(beforeConnected).not.toHaveBeenCalled()
    expect(connected).not.toHaveBeenCalled()
    expect(frame).not.toHaveBeenCalled()
  } finally { controller.stop(); warning.mockRestore() }
  await vi.waitFor(() => { expect(api.openMuxCount).toBe(0) })
})

it('consumes a manual reconnect during backoff once and delays the following failed generation', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const api = new FakeApiClient()
  const generations = vi.fn(async () => { throw new Error('unavailable') })
  api.onDescribe = generations
  const controller = new ConnectionController(api, {}, { backoffBaseMs: 10_000, backoffMaxMs: 10_000 })
  try {
    controller.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(generations).toHaveBeenCalledTimes(1)
    controller.reconnect()
    await vi.advanceTimersByTimeAsync(0)
    expect(generations).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(4_999)
    expect(generations).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(5_001)
    expect(generations).toHaveBeenCalledTimes(3)
  } finally { controller.stop(); warning.mockRestore(); vi.useRealTimers() }
})
