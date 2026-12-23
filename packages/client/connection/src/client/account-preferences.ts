/** Browser transport for account-scoped UI preferences. */

import { readApiResponseJson } from '@deepseek-ai/dsh-host-apiproxy/client'

const DEFAULT_CHAT_CONTENT_WIDTH = 748
const CHAT_CONTENT_WIDTH_MIN = 560
const CHAT_CONTENT_WIDTH_MAX = 1080
const DEFAULT_CHAT_FONT_SIZE = 14
const CHAT_FONT_SIZE_MIN = 12
const CHAT_FONT_SIZE_MAX = 17
const TRANSCRIPT_VIEW_MODES = ['compact', 'standard', 'detailed', 'verbose'] as const
const DEFAULT_TRANSCRIPT_VIEW_MODE = 'detailed'
const PERFORMANCE_USAGE_MODES = ['compact', 'detailed'] as const
const DEFAULT_PERFORMANCE_USAGE_MODE = 'detailed'
const LINK_OPENINGS = ['sidebar', 'new-tab'] as const
const DEFAULT_LINK_OPENING = 'sidebar'

const FONT_SIZE_RANGES = {
  fontSize: { min: 10, max: 22, default: 14 },
  codeFontSize: { min: 10, max: 16, default: 11 },
  terminalFontSize: { min: 10, max: 20, default: 13 },
} as const
const FONT_FAMILY_FIELDS = ['textFontFamily', 'codeFontFamily', 'terminalFontFamily'] as const

/** Effective appearance and font values owned by the authenticated account. */
export interface AccountThemePreferences {
  preference: 'light' | 'dark' | 'system'
  fontSize: number
  codeFontSize: number
  terminalFontSize: number
  textFontFamily: string
  codeFontFamily: string
  terminalFontFamily: string
}

/** Account preference namespace accepted by the Gateway. */
export type AccountPreferenceNamespace = 'locale' | 'ui-theme' | 'ui-conversation' | 'ui-settings'

/** One validated account preference response. */
export interface AccountPreferencesView {
  revision: number
  values: {
    locale: { preference?: 'zh' | 'en' }
    'ui-theme': AccountThemePreferences
    /** Older Gateways leave coding view storage with the Host. */
    'ui-settings'?: { enabled: boolean }
    'ui-conversation': {
      busyEnter: 'queue' | 'steer'
      chatContentWidth: number
      chatFullWidth: boolean
      chatFontSize: number
      transcriptView: typeof TRANSCRIPT_VIEW_MODES[number]
      performanceUsage: typeof PERFORMANCE_USAGE_MODES[number]
      linkOpening: typeof LINK_OPENINGS[number]
    }
  }
  overrides: {
    locale: { preference?: 'zh' | 'en' }
    'ui-theme': Partial<AccountThemePreferences>
    'ui-settings'?: { enabled?: boolean }
    'ui-conversation': {
      busyEnter?: 'queue' | 'steer'
      chatContentWidth?: number
      chatFullWidth?: boolean
      chatFontSize?: number
      transcriptView?: typeof TRANSCRIPT_VIEW_MODES[number]
      performanceUsage?: typeof PERFORMANCE_USAGE_MODES[number]
      linkOpening?: typeof LINK_OPENINGS[number]
    }
  }
  migrated: boolean
}

/** Narrow account preference mutation sent to the Gateway. */
export interface AccountPreferenceMutation {
  namespace: AccountPreferenceNamespace
  field:
    | 'preference' | 'enabled' | 'busyEnter' | 'chatContentWidth' | 'chatFullWidth' | 'chatFontSize'
    | 'transcriptView' | 'performanceUsage' | 'linkOpening'
    | 'fontSize' | 'codeFontSize' | 'terminalFontSize'
    | 'textFontFamily' | 'codeFontFamily' | 'terminalFontFamily'
  operation: 'set' | 'unset'
  value?: string | number | boolean
  expectedRevision?: number
}

/** HTTP transport used by the settings scope binder. */
export interface AccountPreferencesTransport {
  describe(signal?: AbortSignal): Promise<AccountPreferencesView>
  mutate(mutation: AccountPreferenceMutation, signal?: AbortSignal): Promise<AccountPreferencesView>
}

/** Error retaining the Gateway status and machine-readable error code. */
export class AccountPreferencesRequestError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super(code ?? `account preferences request failed with status ${String(status)}`)
    this.name = 'AccountPreferencesRequestError'
  }
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('invalid account preferences response')
  }
  return value as Record<string, unknown>
}

function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('invalid account preferences response')
  }
  return value
}

function optionalLocale(value: unknown): { preference?: 'zh' | 'en' } {
  const row = object(value)
  if (row.preference !== undefined && row.preference !== 'zh' && row.preference !== 'en') {
    throw new Error('invalid account preferences response')
  }
  return row.preference === undefined ? {} : { preference: row.preference }
}

function optionalTheme(value: unknown): Partial<AccountThemePreferences> {
  const row = object(value)
  if (row.preference !== undefined && row.preference !== 'light' && row.preference !== 'dark' && row.preference !== 'system') {
    throw new Error('invalid account preferences response')
  }
  return { ...optionalFonts(row), ...(row.preference === undefined ? {} : { preference: row.preference }) }
}

function optionalFonts(row: Record<string, unknown>): Partial<Omit<AccountThemePreferences, 'preference'>> {
  const result: Partial<Omit<AccountThemePreferences, 'preference'>> = {}
  for (const field of Object.keys(FONT_SIZE_RANGES) as (keyof typeof FONT_SIZE_RANGES)[]) {
    const value = row[field], spec = FONT_SIZE_RANGES[field]
    if (value !== undefined) result[field] = numberPreference(value, spec.default, spec.min, spec.max)
  }
  for (const field of FONT_FAMILY_FIELDS) {
    const value = row[field]
    if (value === undefined) continue
    if (typeof value !== 'string') throw new Error('invalid account preferences response')
    result[field] = value
  }
  return result
}

function optionalBusyEnter(value: unknown): { busyEnter?: 'queue' | 'steer' } {
  const row = object(value)
  if (row.busyEnter !== undefined && row.busyEnter !== 'queue' && row.busyEnter !== 'steer') {
    throw new Error('invalid account preferences response')
  }
  return row.busyEnter === undefined ? {} : { busyEnter: row.busyEnter }
}

function theme(value: unknown): AccountThemePreferences {
  const row = object(value)
  if (row.preference !== 'light' && row.preference !== 'dark' && row.preference !== 'system') {
    throw new Error('invalid account preferences response')
  }
  return {
    fontSize: 14, codeFontSize: 11, terminalFontSize: 13,
    textFontFamily: '', codeFontFamily: '', terminalFontFamily: '',
    ...optionalFonts(row), preference: row.preference,
  }
}

function busyEnter(value: unknown): { busyEnter: 'queue' | 'steer' } {
  const row = object(value)
  if (row.busyEnter !== 'queue' && row.busyEnter !== 'steer') {
    throw new Error('invalid account preferences response')
  }
  return { busyEnter: row.busyEnter }
}

function numberPreference(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error('invalid account preferences response')
  }
  return value
}

function enumPreference<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  if (value === undefined) return fallback
  if (!allowed.includes(value as T)) {
    throw new Error('invalid account preferences response')
  }
  return value as T
}

function optionalEnumPreference<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  if (value === undefined) return undefined
  if (!allowed.includes(value as T)) {
    throw new Error('invalid account preferences response')
  }
  return value as T
}

function optionalNumberPreference(value: unknown, min: number, max: number): number | undefined {
  if (value === undefined) return undefined
  return numberPreference(value, min, min, max)
}

function conversation(value: unknown): {
  busyEnter: 'queue' | 'steer'
  chatContentWidth: number
  chatFullWidth: boolean
  chatFontSize: number
  transcriptView: typeof TRANSCRIPT_VIEW_MODES[number]
  performanceUsage: typeof PERFORMANCE_USAGE_MODES[number]
  linkOpening: typeof LINK_OPENINGS[number]
} {
  const row = object(value)
  const chatFullWidth = row.chatFullWidth
  if (chatFullWidth !== undefined && typeof chatFullWidth !== 'boolean') {
    throw new Error('invalid account preferences response')
  }
  return {
    busyEnter: busyEnter(value).busyEnter,
    chatContentWidth: numberPreference(
      row.chatContentWidth, DEFAULT_CHAT_CONTENT_WIDTH, CHAT_CONTENT_WIDTH_MIN, CHAT_CONTENT_WIDTH_MAX,
    ),
    chatFullWidth: chatFullWidth ?? false,
    chatFontSize: numberPreference(row.chatFontSize, DEFAULT_CHAT_FONT_SIZE, CHAT_FONT_SIZE_MIN, CHAT_FONT_SIZE_MAX),
    transcriptView: enumPreference(row.transcriptView, TRANSCRIPT_VIEW_MODES, DEFAULT_TRANSCRIPT_VIEW_MODE),
    performanceUsage: enumPreference(row.performanceUsage, PERFORMANCE_USAGE_MODES, DEFAULT_PERFORMANCE_USAGE_MODE),
    linkOpening: enumPreference(row.linkOpening, LINK_OPENINGS, DEFAULT_LINK_OPENING),
  }
}

function optionalConversation(value: unknown): {
  busyEnter?: 'queue' | 'steer'
  chatContentWidth?: number
  chatFullWidth?: boolean
  chatFontSize?: number
  transcriptView?: typeof TRANSCRIPT_VIEW_MODES[number]
  performanceUsage?: typeof PERFORMANCE_USAGE_MODES[number]
  linkOpening?: typeof LINK_OPENINGS[number]
} {
  const row = object(value)
  const chatFullWidth = row.chatFullWidth
  if (chatFullWidth !== undefined && typeof chatFullWidth !== 'boolean') {
    throw new Error('invalid account preferences response')
  }
  const chatContentWidth = optionalNumberPreference(row.chatContentWidth, CHAT_CONTENT_WIDTH_MIN, CHAT_CONTENT_WIDTH_MAX)
  const chatFontSize = optionalNumberPreference(row.chatFontSize, CHAT_FONT_SIZE_MIN, CHAT_FONT_SIZE_MAX)
  const transcriptView = optionalEnumPreference(row.transcriptView, TRANSCRIPT_VIEW_MODES)
  const performanceUsage = optionalEnumPreference(row.performanceUsage, PERFORMANCE_USAGE_MODES)
  const linkOpening = optionalEnumPreference(row.linkOpening, LINK_OPENINGS)
  return {
    ...optionalBusyEnter(value),
    ...(chatContentWidth === undefined ? {} : { chatContentWidth }),
    ...(chatFullWidth === undefined ? {} : { chatFullWidth }),
    ...(chatFontSize === undefined ? {} : { chatFontSize }),
    ...(transcriptView === undefined ? {} : { transcriptView }),
    ...(performanceUsage === undefined ? {} : { performanceUsage }),
    ...(linkOpening === undefined ? {} : { linkOpening }),
  }
}

/** Decode a Gateway account preference response at the browser trust boundary.
 * @param value - untrusted JSON response.
 * @returns the validated account preference view.
 */
export function parseAccountPreferences(value: unknown): AccountPreferencesView {
  const root = object(value)
  const values = object(root.values)
  const overrides = object(root.overrides)
  if (typeof root.migrated !== 'boolean') throw new Error('invalid account preferences response')
  let codingView
  if (values['ui-settings'] !== undefined || overrides['ui-settings'] !== undefined) {
    const enabled = object(values['ui-settings']).enabled
    const override = object(overrides['ui-settings']).enabled
    if (typeof enabled !== 'boolean' || (override !== undefined && typeof override !== 'boolean')) {
      throw new Error('invalid account preferences response')
    }
    codingView = { enabled, user: override === undefined ? {} : { enabled: override } }
  }
  return {
    revision: revision(root.revision),
    values: {
      locale: optionalLocale(values.locale),
      'ui-theme': theme(values['ui-theme']),
      ...(codingView === undefined ? {} : { 'ui-settings': { enabled: codingView.enabled } }),
      'ui-conversation': conversation(values['ui-conversation']),
    },
    overrides: {
      locale: optionalLocale(overrides.locale),
      'ui-theme': optionalTheme(overrides['ui-theme']),
      ...(codingView === undefined ? {} : { 'ui-settings': codingView.user }),
      'ui-conversation': optionalConversation(overrides['ui-conversation']),
    },
    migrated: root.migrated,
  }
}

async function errorCode(response: Response): Promise<string | undefined> {
  try {
    const body = object(await readApiResponseJson(response))
    return typeof body.error === 'string' ? body.error : undefined
  } catch (_invalidErrorResponse) {
    return undefined
  }
}

async function request(
  fetcher: typeof fetch,
  init: RequestInit,
  parse: (value: unknown) => AccountPreferencesView,
): Promise<AccountPreferencesView> {
  const response = await fetcher('/account/api/preferences', {
    credentials: 'same-origin',
    ...init,
  })
  if (!response.ok) throw new AccountPreferencesRequestError(response.status, await errorCode(response))
  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.toLowerCase().includes('json')) {
    // Only an explicit missing endpoint permits switching account fields to Host storage.
    throw new AccountPreferencesRequestError(response.status, 'invalid-account-preferences-response')
  }
  return parse(await readApiResponseJson(response))
}

/** Local-default account preferences mirroring the Gateway's own defaults. */
function shareViewPreferences(): AccountPreferencesView {
  return {
    revision: 0,
    values: {
      locale: {},
      'ui-theme': {
        preference: 'system', fontSize: 14, codeFontSize: 11, terminalFontSize: 13,
        textFontFamily: '', codeFontFamily: '', terminalFontFamily: '',
      },
      'ui-conversation': {
        busyEnter: 'queue',
        chatContentWidth: DEFAULT_CHAT_CONTENT_WIDTH,
        chatFullWidth: false,
        chatFontSize: DEFAULT_CHAT_FONT_SIZE,
        transcriptView: DEFAULT_TRANSCRIPT_VIEW_MODE,
        performanceUsage: DEFAULT_PERFORMANCE_USAGE_MODE,
        linkOpening: DEFAULT_LINK_OPENING,
      },
    },
    overrides: { locale: {}, 'ui-theme': {}, 'ui-conversation': {} },
    migrated: true,
  }
}

/** Detect the anonymous external share view from the page URL, whose cookie
 * cannot read the account API — every request would 401. */
function isExternalShareView(): boolean {
  try {
    return new URL(globalThis.location.href).searchParams.has('dshShare')
  } catch (_unreadableLocation) {
    return false
  }
}

/** Create the same-origin account preference transport used by the Web app.
 * External share viewers receive local defaults and mutations settle in
 * memory only, so the anonymous session never hits the account API.
 * @param fetcher - HTTP function used for same-origin requests.
 * @returns the account preference transport.
 */
export function createBrowserAccountPreferencesTransport(
  fetcher: typeof fetch = globalThis.fetch,
): AccountPreferencesTransport {
  if (isExternalShareView()) {
    const local = shareViewPreferences()
    return {
      describe: () => Promise.resolve(local),
      mutate: () => Promise.resolve(local),
    }
  }
  return {
    describe: signal => request(fetcher, {
      method: 'GET',
      headers: { accept: 'application/json' },
      ...(signal === undefined ? {} : { signal }),
    }, parseAccountPreferences),
    mutate: (mutation, signal) => request(fetcher, {
      method: 'PATCH',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(mutation),
      ...(signal === undefined ? {} : { signal }),
    }, parseAccountPreferences),
  }
}
