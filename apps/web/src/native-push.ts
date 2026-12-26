import { Capacitor, registerPlugin, type Plugin } from '@capacitor/core'
import { PushNotifications } from '@capacitor/push-notifications'

const DEVICE_ID_KEY = 'hgw.push.device-id'
const CHANNEL_ID = 'ai-replies'

type PushProvider = 'fcm' | 'jpush' | 'unifiedpush'

interface NativeNotificationAction {
  sessionId?: string
  runtimeId?: string
  eventSeq?: string
}

interface NativePushStatusPlugin extends Plugin {
  isFcmConfigured(): Promise<{ configured: boolean }>
  isJPushConfigured(): Promise<{ configured: boolean }>
  initializeJPush(): Promise<{ configured: boolean }>
  getJPushRegistrationId(): Promise<{ registrationId: string }>
  getPushStatus(): Promise<NativePushStatusResult>
  initializeUnifiedPush(): Promise<{ configured: boolean; distributors?: string[] }>
}

/** Device push health reported by the Android shell; absent in browsers and older shells. */
interface NativePushStatusResult {
  configured: boolean
  fcmConfigured: boolean
  jpushConfigured: boolean
  jpushInitialized: boolean
  notificationsEnabled: boolean
  registrationId: string
  pushDeviceId?: string
  unifiedpushDistributor?: string
  unifiedpushEndpoint?: string
}

const NativePushStatus = registerPlugin<NativePushStatusPlugin>('NativePushStatus')

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

async function registerToken(token: string, provider: PushProvider, deviceId?: string): Promise<void> {
  const storageKey = `${DEVICE_ID_KEY}.${provider}`
  let previousRegistrationId: string | undefined
  try {
    const existing = localStorage.getItem(storageKey)
    if (existing !== null && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(existing)) previousRegistrationId = existing
  } catch {
    // Storage may be unavailable in this WebView. Initial registration can still proceed.
  }
  const response = await fetch('/account/api/push-devices', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, platform: 'android', provider, deviceId, previousRegistrationId }),
  })
  if (!response.ok) throw new Error(`push device registration failed: HTTP ${String(response.status)}`)
  const body: unknown = await response.json()
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error('push device registration returned invalid data')
  }
  const id = stringValue((body as { id?: unknown }).id)
  if (id === undefined) throw new Error('push device registration returned no id')
  try { localStorage.setItem(storageKey, id) } catch {
    // The Gateway already registered the device even if this WebView cannot remember it.
  }
}

function openNotificationSession(data: unknown): void {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return
  const sessionId = stringValue((data as { sessionId?: unknown }).sessionId)
  const runtimeId = stringValue((data as { runtimeId?: unknown }).runtimeId)
  if (sessionId === undefined || runtimeId === undefined
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(runtimeId)) return
  const selection = new URLSearchParams({ dshPushSession: sessionId })
  window.location.assign(`/?dshRuntime=${runtimeId.toLowerCase()}#${selection}`)
}

function wait(milliseconds: number): Promise<void> {
  return new Promise(resolve => window.setTimeout(resolve, milliseconds))
}

async function registerJPushDevice(configured: boolean, deviceId?: string): Promise<void> {
  if (!configured) return
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      const result = await NativePushStatus.getJPushRegistrationId()
      const registrationId = stringValue(result.registrationId)
      if (registrationId !== undefined) {
        await registerToken(registrationId, 'jpush', deviceId)
        return
      }
    } catch (error: unknown) {
      console.warn('[web] JPush registration lookup failed:', error)
      return
    }
    await wait(1000)
  }
}

/** Read the shell's push configuration and consent state; `null` outside the Android shell or on older shells. */
async function getNativePushStatus(): Promise<NativePushStatusResult | null> {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android'
    || !Capacitor.isPluginAvailable('NativePushStatus')) return null
  try {
    return await NativePushStatus.getPushStatus()
  } catch (error: unknown) {
    console.warn('[web] native push status lookup failed:', error)
    return null
  }
}

/** Register configured Android push providers; browser sessions remain unchanged. */
export async function setupNativePush(): Promise<void> {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') return
  const jpushAvailable = Capacitor.isPluginAvailable('NativePushStatus')
  const pushPluginAvailable = Capacitor.isPluginAvailable('PushNotifications')
  let fcmConfigured = true
  let jpushConfigured = jpushAvailable
  let nativeStatus: NativePushStatusResult | null = null
  if (jpushAvailable) {
    const status = await getNativePushStatus()
    nativeStatus = status
    if (status !== null) {
      fcmConfigured = status.fcmConfigured
      jpushConfigured = status.jpushConfigured
    } else {
      try {
        fcmConfigured = (await NativePushStatus.isFcmConfigured()).configured
      } catch (error: unknown) {
        // Older shells do not expose the method; retain the previous FCM behavior.
        console.warn('[web] FCM configuration lookup failed:', error)
      }
      try {
        jpushConfigured = (await NativePushStatus.isJPushConfigured()).configured
      } catch (error: unknown) {
        console.warn('[web] JPush configuration lookup failed:', error)
        jpushConfigured = false
      }
    }
  }
  // A status-capable shell can still deliver UnifiedPush when FCM/JPush are absent.
  const unifiedpushCapable = nativeStatus !== null
  if (!fcmConfigured && !jpushConfigured && !unifiedpushCapable) return

  if (pushPluginAvailable) {
    try {
      const permission = await PushNotifications.checkPermissions()
      const received = permission.receive === 'granted'
        ? permission
        : await PushNotifications.requestPermissions()
      if (received.receive !== 'granted') return
    } catch (error: unknown) {
      console.warn('[web] push permission check failed:', error)
      if (!jpushConfigured && !unifiedpushCapable) return
    }
  }

  if (jpushAvailable && jpushConfigured) {
    try {
      jpushConfigured = (await NativePushStatus.initializeJPush()).configured
    } catch (error: unknown) {
      console.warn('[web] JPush initialization failed:', error)
      jpushConfigured = false
    }
  }
  if (!fcmConfigured && !jpushConfigured && !unifiedpushCapable) return

  if (fcmConfigured && pushPluginAvailable) {
    await PushNotifications.addListener('registration', ({ value }) => {
      void registerToken(value, 'fcm').catch((error: unknown) => {
        console.warn('[web] FCM device registration failed:', error)
      })
    })
    await PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
      openNotificationSession(action.notification.data)
    })
  }
  if (jpushAvailable && (jpushConfigured || unifiedpushCapable)) {
    await NativePushStatus.addListener('notificationAction', (action: NativeNotificationAction) => {
      openNotificationSession(action)
    })
  }
  if (pushPluginAvailable) {
    try {
      await PushNotifications.createChannel({
        id: CHANNEL_ID,
        name: 'AI 回复',
        description: 'AI 回复完成提醒',
        importance: 5,
        sound: 'default',
        vibration: true,
      })
    } catch (error: unknown) {
      console.warn('[web] push notification channel setup failed:', error)
    }
  }
  if (fcmConfigured && pushPluginAvailable) {
    try {
      await PushNotifications.register()
    } catch (error: unknown) {
      console.warn('[web] FCM registration failed:', error)
    }
  }
  const deviceId = stringValue(nativeStatus?.pushDeviceId)
  if (jpushAvailable && jpushConfigured) void registerJPushDevice(jpushConfigured, deviceId)

  // UnifiedPush: only shells new enough to return a status expose the method; a missing
  // distributor or picker cancellation resolves `configured: false` rather than throwing.
  if (jpushAvailable && nativeStatus !== null) {
    try {
      const unifiedpush = await NativePushStatus.initializeUnifiedPush()
      if (unifiedpush.configured) {
        await NativePushStatus.addListener('unifiedPushEndpoint', (event: { endpoint?: unknown }) => {
          const endpoint = stringValue(event.endpoint)
          if (endpoint === undefined) return
          void registerToken(endpoint, 'unifiedpush', deviceId).catch((error: unknown) => {
            console.warn('[web] UnifiedPush device registration failed:', error)
          })
        })
        const stored = stringValue(nativeStatus.unifiedpushEndpoint)
        if (stored !== undefined) {
          await registerToken(stored, 'unifiedpush', deviceId)
        }
      }
    } catch (error: unknown) {
      console.warn('[web] UnifiedPush initialization failed:', error)
    }
  }
}
