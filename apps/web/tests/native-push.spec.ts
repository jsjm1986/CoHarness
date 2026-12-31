import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setupNativePush } from '../src/native-push.ts'

const bridge = vi.hoisted(() => ({
  native: true,
  requestedName: '',
  listeners: new Map<string, (data: unknown) => void>(),
  fcm: false,
  jpush: true,
  statusSupported: true,
  pushDeviceId: '',
  unifiedpushConfigured: false,
  unifiedpushEndpoint: '',
}))
vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => bridge.native,
    getPlatform: () => 'android',
    isPluginAvailable: () => true,
  },
  registerPlugin: (name: string) => { bridge.requestedName = name; return {
    isFcmConfigured: async () => ({ configured: bridge.fcm }),
    isJPushConfigured: async () => ({ configured: bridge.jpush }),
    getPushStatus: async () => {
      if (!bridge.statusSupported) throw new Error('method not found')
      return {
        configured: bridge.fcm || bridge.jpush,
        fcmConfigured: bridge.fcm,
        jpushConfigured: bridge.jpush,
        jpushInitialized: true,
        pushDeviceId: bridge.pushDeviceId,
        notificationsEnabled: true,
        registrationId: 'private-test-token',
        unifiedpushDistributor: bridge.unifiedpushConfigured ? 'io.heckel.ntfy' : '',
        unifiedpushEndpoint: bridge.unifiedpushEndpoint,
      }
    },
    initializeJPush: async () => ({ configured: true }),
    initializeUnifiedPush: async () => {
      if (!bridge.statusSupported) throw new Error('method not found')
      return { configured: bridge.unifiedpushConfigured, distributors: [] }
    },
    getJPushRegistrationId: async () => ({ registrationId: 'private-test-token' }),
    addListener: async (event: string, callback: (data: unknown) => void) => { bridge.listeners.set(event, callback) },
  } },
}))
vi.mock('@capacitor/push-notifications', () => ({
  PushNotifications: {
    checkPermissions: async () => ({ receive: 'granted' }),
    createChannel: async () => {},
    register: async () => {},
    addListener: async (event: string, callback: (data: unknown) => void) => { bridge.listeners.set(event, callback) },
  },
}))

describe('Android Web notification protocol', () => {
  let server: Server | undefined
  afterEach(async () => {
    if (server !== undefined) {
      const owned = server
      owned.closeAllConnections()
      await new Promise<void>((resolve, reject) => owned.close((error) => {
        if (error) reject(error)
        else resolve()
      }))
      server = undefined
    }
    vi.unstubAllGlobals()
    bridge.listeners.clear()
    bridge.native = true
    bridge.fcm = false
    bridge.pushDeviceId = ''
    bridge.jpush = true
    bridge.statusSupported = true
    bridge.unifiedpushConfigured = false
    bridge.unifiedpushEndpoint = ''
  })

  it('registers the Android provider on a private endpoint and navigates notification sessions', async () => {
    const requests: { url: string | undefined; method: string | undefined; body: unknown }[] = []
    server = createServer((request, response) => {
      request.setEncoding('utf8')
      let body = ''
      request.on('data', (chunk: string) => { body += chunk })
      request.on('end', () => {
        requests.push({ url: request.url, method: request.method, body: JSON.parse(body) as unknown })
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ id: 'test-device' }))
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('test endpoint has no TCP address')
    const endpoint = `http://127.0.0.1:${String(address.port)}`
    const originalFetch = globalThis.fetch
    const fetcher = vi.fn((url: string, options: RequestInit) => originalFetch(new URL(url, endpoint), options))
    bridge.pushDeviceId = 'ch-00000000-0000-4000-8000-000000000001'
    const storage = new Map<string, string>()
    const assign = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    })
    vi.stubGlobal('sessionStorage', { setItem: () => { throw new Error('storage disabled') } })
    vi.stubGlobal('window', { location: { assign } })
    await setupNativePush()
    expect(bridge.requestedName).toBe('NativePushStatus')
    await vi.waitFor(() =>{  expect(storage.get('hgw.push.device-id.jpush')).toBe('test-device') })
    expect(requests).toEqual([{ url: '/account/api/push-devices', method: 'POST', body: {
      token: 'private-test-token', platform: 'android', provider: 'jpush', deviceId: bridge.pushDeviceId,
    } }])
    expect(fetcher.mock.calls[0]?.[1].credentials).toBe('include')
    const action = bridge.listeners.get('notificationAction')
    expect(action).toBeTypeOf('function')
    const runtimeA = '10000000-0000-4000-8000-000000000001', runtimeB = '20000000-0000-4000-8000-000000000002'
    action!({ sessionId: 'session-17', runtimeId: runtimeA, eventSeq: '42' })
    expect(assign).toHaveBeenCalledExactlyOnceWith(`/?dshRuntime=${runtimeA}#dshPushSession=session-17`)
    action!({ sessionId: 'session & 17', runtimeId: runtimeB })
    expect(assign).toHaveBeenLastCalledWith(`/?dshRuntime=${runtimeB}#dshPushSession=session+%26+17`)
    expect(storage.has('dsh.sessions.current')).toBe(false)
    action!({ sessionId: 'session-17' })
    action!({ sessionId: 'session-17', runtimeId: 'invalid' })
    action!({ eventSeq: '42' })
    expect(assign).toHaveBeenCalledTimes(2)
  })

  it('falls back to per-method configuration lookups on shells without getPushStatus', async () => {
    bridge.statusSupported = false
    const storage = new Map<string, string>()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ id: 'test-device' }))))
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    })
    await setupNativePush()
    await vi.waitFor(() => { expect(storage.get('hgw.push.device-id.jpush')).toBe('test-device') })
  })

  it('registers stored and live UnifiedPush endpoints under their own provider', async () => {
    bridge.jpush = false
    bridge.unifiedpushConfigured = true
    bridge.unifiedpushEndpoint = 'https://ntfy.example.com/upSTORED'
    const requests: { url: string | undefined; body: unknown }[] = []
    server = createServer((request, response) => {
      request.setEncoding('utf8')
      let body = ''
      request.on('data', (chunk: string) => { body += chunk })
      request.on('end', () => {
        requests.push({ url: request.url, body: JSON.parse(body) })
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ id: 'test-device' }))
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('test endpoint has no TCP address')
    const endpoint = `http://127.0.0.1:${String(address.port)}`
    const originalFetch = globalThis.fetch
    vi.stubGlobal('fetch', (url: string, options: RequestInit) => originalFetch(new URL(url, endpoint), options))
    const storage = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    })
    await setupNativePush()
    await vi.waitFor(() => { expect(storage.get('hgw.push.device-id.unifiedpush')).toBe('test-device') })
    expect(requests).toContainEqual({ url: '/account/api/push-devices', body: {
      token: 'https://ntfy.example.com/upSTORED', platform: 'android', provider: 'unifiedpush',
    } })
    expect(bridge.listeners.get('notificationAction')).toBeTypeOf('function')
    const endpointListener = bridge.listeners.get('unifiedPushEndpoint')
    expect(endpointListener).toBeTypeOf('function')
    requests.length = 0
    const previousRegistrationId = '018f8c3e-9d74-7f2e-b4a1-2c3d4e5f6a7b'
    storage.set('hgw.push.device-id.unifiedpush', previousRegistrationId)
    endpointListener!({ endpoint: 'https://ntfy.example.com/upNEW' })
    await vi.waitFor(() => {
      expect(requests).toEqual([{ url: '/account/api/push-devices', body: {
        token: 'https://ntfy.example.com/upNEW', platform: 'android', provider: 'unifiedpush', previousRegistrationId,
      } }])
    })
  })

  it('keeps hosted Web sessions outside native registration', async () => {
    bridge.native = false
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    await setupNativePush()
    expect(fetcher).not.toHaveBeenCalled()
    expect(bridge.listeners.size).toBe(0)
  })
})
