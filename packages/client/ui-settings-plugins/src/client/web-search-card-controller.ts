/**
 * The web-search card's staged form over three settings namespaces: `web`,
 * whose provider selection the Search API switch writes, `web-search-deepseek`
 * for Messages search, and `web-deepseek-api` for the Search and Fetch APIs.
 *
 * The switch selects `deepseek-search-api` and `deepseek-fetch-api` together, or
 * Messages search with local HTTP fetch. A selection equal to the deployment's
 * composed value clears the override instead of storing a copy of it.
 *
 * The key is the one control that does not live in a section: its literal
 * never rides a response, so the card learns only whether one is configured
 * and writes it through the credentials domain, addressed by the reference the
 * selected API's section names. It is still staged with the rest of the form,
 * so one save covers everything the card shows.
 */

import type { SettingsMutationScope } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { IApiClient } from '@deepseek-ai/dsh-client-connection/client'
import { createSnapshotStore, type SettingsScope, type SettingsScopeSnapshot, type SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import {
  CardForm, numberField, textField,
  type CardActions, type CardFieldSpec, type CardFieldState, type CardShell,
} from './card-form.ts'

/**
 * Namespace of the DeepSeek search provider. Spelled here rather than
 * imported: a client package must not depend on a Host package.
 */
export const WEB_SEARCH_NS = 'web-search-deepseek'
/** Namespace of the DeepSeek Search and Fetch API providers. */
export const WEB_API_NS = 'web-deepseek-api'
/** Namespace of the web service's provider selection. */
export const WEB_NS = 'web'

/** Provider ids the switch writes into the web service's selection. */
const PROVIDERS = {
  searchProvider: { api: 'deepseek-search-api', messages: 'deepseek-official' },
  fetchProvider: { api: 'deepseek-fetch-api', messages: 'http' },
} as const

/** Credential reference the providers resolve when a section names none. */
const DEFAULT_API_KEY_REF = 'DEEPSEEK_API_KEY'

/** Form field the credential control stages under. */
const API_KEY_FIELD = 'apiKey'

/** The web service's provider selection. */
export interface WebProviderSelection {
  /** Search provider id. */
  searchProvider?: string
  /** Project administrator opt-in. The manual selection remains stored while routing is active. */
  routeSearchByModel?: boolean
  /** Fetch provider id. */
  fetchProvider?: string
}

/** The Messages search fields this card edits. */
export interface WebSearchSettings {
  /** Credential reference naming the environment key. */
  apiKeyEnv?: string
  /** Messages endpoint; blank inherits the provider default. */
  baseURL?: string
  /** Maximum Messages server-tool uses. */
  maxUses?: number
}

/** The Search and Fetch API fields this card edits. */
export interface WebApiSettings {
  /** Credential reference naming the environment key. */
  apiKeyEnv?: string
  /** Search and Fetch API base with its path prefix; blank inherits the provider default. */
  baseURL?: string
  /** Search API results per search. */
  count?: number
  /** Include a bounded excerpt of the triggering user question with the query. */
  sendOriginalQuestion?: boolean
}

/** What the credentials domain last reported, and for which reference. */
interface CredentialState {
  /** Reference this answer describes; a stale response for another one is dropped. */
  ref: string
  /** Whether any layer supplies a value for it. */
  configured: boolean
  /** Whether `credentials.set` can affect it; false disables the control. */
  writable: boolean
  /** Whether the configured hint is known, pending, or unavailable. */
  status: 'unknown' | 'loading' | 'ready' | 'unavailable'
}

/** What the web-search card renders. */
export interface WebSearchCardState extends CardShell {
  /** Whether the Host serves both the selection and the Search / Fetch API section. */
  apiSwitchAvailable: boolean
  /** Invalid edits or failed saves that switching APIs must keep visible. */
  apiSwitchBlocked: boolean
  /** Staged switch position: true selects the Search and Fetch APIs. */
  useSearchApi: boolean
  /** Whether search routing follows the model request instead of the saved manual selection. */
  routeSearchByModel: boolean
  /** Staged choice for the Search API, retained across provider switches. */
  sendOriginalQuestion: boolean
  /** Endpoint of the selected API. */
  baseURL: CardFieldState
  /** Maximum Messages server-tool uses. */
  maxUses: CardFieldState
  /** Search API results per search. */
  count: CardFieldState
  /** The staged credential, which starts blank on every load. */
  apiKey: CardFieldState
  /** Whether the Host reports a credential configured for the referenced key. */
  apiKeyConfigured: boolean
  /** Whether the credentials domain accepts a write for it; false disables the control. */
  apiKeyWritable: boolean
  /** Read status of the credential hint; unknown never means unconfigured. */
  apiKeyStatus: CredentialState['status']
}

/** The registration-side face the web-search card's slot entry injects. */
export interface WebSearchCardFace extends CardActions {
  hooks: {
    /** Card snapshot bound by the renderer as useWebSearchCard. */
    webSearchCard: SnapshotStore<WebSearchCardState>
  }
  /** Stage the API switch: true selects the Search and Fetch APIs, false Messages search with local fetch. */
  setSearchApi: (enabled: boolean) => void
  /** Read the credential hint when the detailed configuration page becomes visible. */
  ensureCredential: () => void
}

/** Settings scopes for the namespaces the card edits. */
export interface WebSearchCardScopes {
  /** The web service's provider selection. */
  web: SettingsMutationScope<WebProviderSelection>
  /** Messages search settings. */
  messages: SettingsScope<WebSearchSettings>
  /** Search and Fetch API settings. */
  api: SettingsScope<WebApiSettings>
}

/** A number field restricted to the Search API's 1–50 result range. */
function countField(field: string): CardFieldSpec {
  const base = numberField(field)
  return {
    ...base,
    parse: (text) => {
      if (text.trim() === '') return { kind: 'clear' }
      const value = Number(text)
      return Number.isInteger(value) && value >= 1 && value <= 50 ? { kind: 'set', value } : undefined
    },
  }
}

/** Bridges the three settings scopes and the credentials domain onto the card. */
export class WebSearchCardController {
  private readonly selection: CardForm<WebProviderSelection>
  private readonly messages: CardForm<WebSearchSettings>
  private readonly api: CardForm<WebApiSettings>
  private readonly store: SnapshotStore<WebSearchCardState>
  private readonly unsubscribe: (() => void)[]
  private credential: CredentialState = { ref: '', configured: false, writable: true, status: 'unknown' }
  private credentialRead = 0
  private credentialActive = false
  private credentialFlight: Promise<void> | undefined
  private readonly readLifetime = new AbortController()
  private readonly pending = new Set<Promise<void>>()
  private readonly showCredential = () => { void this.ensureCredential() }

  /**
   * @param scopes - the bound settings scopes for the card's namespaces.
   * @param api - wire face used for the credential the selected section references.
   */
  constructor(
    private readonly scopes: WebSearchCardScopes,
    private readonly apiClient: Pick<IApiClient, 'credentials'>,
  ) {
    this.selection = new CardForm(
      scopes.web,
      [textField('searchProvider'), textField('fetchProvider'), {
        field: 'routeSearchByModel',
        format: value => String(value === true),
        parse: text => text === 'true' || text === 'false' ? { kind: 'set', value: text === 'true' } : undefined,
      }],
      [{ field: API_KEY_FIELD, write: text => this.writeKey(text) }],
      ops => scopes.web.mutate(ops),
    )
    this.messages = new CardForm(
      scopes.messages,
      [textField('baseURL'), numberField('maxUses')],
    )
    this.api = new CardForm(
      scopes.api,
      [textField('baseURL'), countField('count'), {
        field: 'sendOriginalQuestion',
        format: value => value === false ? 'false' : 'true',
        parse: text => text === 'true' || text === 'false' ? { kind: 'set', value: text === 'true' } : undefined,
      }],
    )
    this.store = createSnapshotStore(this.projection())
    // A staged switch can change which section names the key, without any
    // scope publishing; a scope change can rename the reference itself.
    const publish = () => {
      if (this.credentialActive && this.ref() !== this.credential.ref) void this.readCredential()
      else this.store.set(this.projection())
    }
    this.unsubscribe = [this.selection, this.messages, this.api].map(form => form.subscribe(publish))
  }

  /** Whether the Host serves both sections the switch needs. */
  private switchAvailable(): boolean {
    return this.selection.shell().available && this.api.shell().available
  }

  /** The staged switch position, read from the staged search selection. */
  private searchApi(): boolean {
    return this.switchAvailable() && this.selection.field('searchProvider').text === PROVIDERS.searchProvider.api
  }

  private projection(): WebSearchCardState {
    const primary = this.messages.shell()
    const served = [primary, this.selection.shell(), this.api.shell()].filter(item => item.available)
    const shell: CardShell = {
      available: primary.available,
      writable: served.every(item => item.writable),
      dirty: served.some(item => item.dirty),
      invalid: served.some(item => item.invalid),
      saving: served.some(item => item.saving),
      failed: served.some(item => item.failed),
    }
    const searchApi = this.searchApi()
    return {
      ...shell,
      apiSwitchAvailable: this.switchAvailable(),
      apiSwitchBlocked: shell.invalid || shell.failed,
      useSearchApi: searchApi,
      routeSearchByModel: this.selection.field('routeSearchByModel').text === 'true',
      sendOriginalQuestion: this.api.field('sendOriginalQuestion').text === 'true',
      baseURL: (searchApi ? this.api : this.messages).field('baseURL'),
      maxUses: this.messages.field('maxUses'),
      count: this.api.field('count'),
      apiKey: this.selection.field(API_KEY_FIELD),
      apiKeyConfigured: this.credential.configured,
      apiKeyWritable: this.credential.writable,
      apiKeyStatus: this.credential.status,
    }
  }

  /** The reference the selected API's section names, or the providers' default. */
  private ref(): string {
    return refOf(this.searchApi() ? this.scopes.api.getSnapshot() : this.scopes.messages.getSnapshot())
  }

  /**
   * Ask the credentials domain about the reference the selected section currently names.
   *
   * The answer is stored with the reference it describes: `apiKeyEnv` and the
   * switch can change between the request and its response, and two reads can
   * settle out of order, so a response is published only while it still
   * answers for the reference in force.
   */
  private readCredential(): Promise<void> {
    if (this.isDisposed()) return Promise.resolve()
    const ref = this.ref()
    const generation = ++this.credentialRead
    if (ref !== this.credential.ref) {
      // A new reference knows nothing yet; keeping the old answer would claim
      // the key is configured under a name nobody has checked.
      this.credential = { ref, configured: false, writable: true, status: 'loading' }
    } else {
      this.credential = { ...this.credential, status: 'loading' }
    }
    const promise = this.own(async () => {
      await Promise.resolve()
      if (this.isDisposed() || generation !== this.credentialRead) return
      await this.fetchCredential(ref, generation)
    })
    this.credentialFlight = promise
    this.store.set(this.projection())
    void promise.then(() => {
      if (this.credentialFlight === promise) this.credentialFlight = undefined
    })
    return promise
  }

  private async fetchCredential(ref: string, generation: number): Promise<void> {
    let response: Awaited<ReturnType<IApiClient['credentials']['describe']>>
    try {
      response = await this.apiClient.credentials.describe({ refs: [ref] }, this.readLifetime.signal)
    } catch (_credentialReadFailure) {
      // The hint is optional; a failed read cannot establish whether a key exists.
      this.credentialUnavailable(ref, generation)
      return
    }
    if (this.isDisposed() || generation !== this.credentialRead || ref !== this.ref()) return
    if (!response.result.ok) {
      this.credentialUnavailable(ref, generation)
      return
    }
    const view = response.result.value.credentials[ref]
    const next: CredentialState = {
      ref,
      configured: view?.configured ?? false,
      // An unknown reference is treated as writable: the control stays usable
      // and the Host is what refuses, rather than the card guessing a refusal.
      writable: view?.writable ?? true,
      status: 'ready',
    }
    this.credential = next
    this.store.set(this.projection())
  }

  private credentialUnavailable(ref: string, generation: number): void {
    if (this.isDisposed() || generation !== this.credentialRead || ref !== this.ref()) return
    this.credential = { ...this.credential, status: 'unavailable' }
    this.store.set(this.projection())
  }

  /**
   * Activate credential hints for the detailed page; repeated consumers share an in-flight read.
   * A failed hint can be retried when the page is reopened.
   * @returns settlement of the current hint read, or immediate settlement when already current.
   */
  ensureCredential(): Promise<void> {
    if (this.isDisposed()) return Promise.resolve()
    if (this.credentialActive && this.credential.status !== 'unavailable') return this.credentialFlight ?? Promise.resolve()
    this.credentialActive = true
    return this.readCredential()
  }

  /** Refresh an activated hint for the newly connected target. */
  resetConnection(): void {
    if (!this.credentialActive || this.isDisposed()) return
    this.credential = { ref: '', configured: false, writable: true, status: 'unknown' }
    void this.readCredential()
  }

  /**
   * Re-read after the Host reports a change to the reference this card watches.
   *
   * A key can be written from somewhere else — the Models page addresses the
   * same reference — and the settings section does not change when it is, so
   * without this the badge keeps reporting a state the Host already replaced.
   * @param ref - the reference the Host reports as changed.
   */
  refreshCredential(ref: string): void {
    if (!this.credentialActive || ref !== this.ref()) return
    void this.readCredential()
  }

  /**
   * Build the face the card's slot registration injects. `baseURL` edits the
   * selected API's endpoint; `maxUses` and `count` edit their own sections.
   * @returns the card's snapshot and its form actions.
   */
  inject(): WebSearchCardFace {
    const formOf = (field: string): CardForm<never> => {
      if (field === API_KEY_FIELD || field === 'routeSearchByModel') return this.selection as CardForm<never>
      if (field === 'maxUses') return this.messages as CardForm<never>
      if (field === 'count' || field === 'sendOriginalQuestion') return this.api as CardForm<never>
      return (this.searchApi() ? this.api : this.messages) as CardForm<never>
    }
    return {
      hooks: { webSearchCard: this.store },
      ensureCredential: this.showCredential,
      edit: (field, text) => { formOf(field).actions().edit(field, text) },
      resetField: (field) => { formOf(field).actions().resetField(field) },
      setSearchApi: (enabled) => { this.select(enabled) },
      save: () => { if (!this.isDisposed()) void this.own(() => this.save()) },
      discard: () => {
        for (const form of [this.selection, this.messages, this.api]) form.actions().discard()
      },
    }
  }

  /**
   * Stage both provider selections for one switch position. A target equal to
   * the composed value clears the override so the deployment default keeps
   * applying.
   * @param enabled - true for the Search and Fetch APIs.
   */
  private select(enabled: boolean): void {
    const base = this.scopes.web.getSnapshot().base as WebProviderSelection | undefined
    const actions = this.selection.actions()
    for (const field of ['searchProvider', 'fetchProvider'] as const) {
      const target = PROVIDERS[field][enabled ? 'api' : 'messages']
      if (base?.[field] === target) actions.resetField(field)
      else actions.edit(field, target)
    }
  }

  /**
   * Save the provider sections before the selection, so a switch takes effect
   * only after the endpoint it uses has landed. A refused section stops the
   * selection from saving and keeps every remaining draft for correction.
   * @returns settlement after every attempted write.
   */
  private async save(): Promise<void> {
    const state = this.projection()
    if (this.isDisposed() || !state.available || state.invalid || state.saving) return
    for (const form of [this.messages, this.api]) {
      if (this.isDisposed()) return
      if (!form.shell().available || !form.shell().dirty) continue
      await form.save()
      if (form.shell().failed) return
    }
    if (!this.isDisposed() && this.selection.shell().dirty) await this.selection.save()
  }

  /**
   * Write the staged key, then re-read whether the Host now holds one.
   * @param value - the staged credential literal.
   * @returns whether the Host reports a configured credential afterwards.
   */
  private async writeKey(value: string): Promise<boolean> {
    if (this.isDisposed()) return false
    this.credentialActive = true
    const ref = this.ref()
    let accepted = false
    try {
      const response = await this.apiClient.credentials.set({ ref, value })
      accepted = response.result.ok
    } catch (_credentialWriteFailure) {
      // A failed transport cannot acknowledge replacement of an existing credential.
    }
    await this.readCredential()
    return !this.isDisposed() && accepted && ref === this.ref() && this.credential.status === 'ready' && this.credential.configured
  }

  private async own(operation: () => Promise<void>): Promise<void> {
    const completion = Promise.withResolvers<void>()
    this.pending.add(completion.promise)
    try {
      await operation()
    } finally {
      this.pending.delete(completion.promise)
      completion.resolve()
    }
  }

  private isDisposed(): boolean {
    return this.readLifetime.signal.aborted
  }

  /**
   * Stop hint reads and subscriptions, and await every admitted read and save.
   * Credential writes retain their acknowledgement path after disposal begins.
   * @returns settlement after all owned operations finish.
   */
  async dispose(): Promise<void> {
    this.readLifetime.abort()
    ++this.credentialRead
    for (const off of this.unsubscribe) off()
    for (const form of [this.selection, this.messages, this.api]) form.dispose()
    await Promise.allSettled(this.pending)
  }
}

/**
 * The credential reference a section names, or the providers' default.
 * @param snapshot - the section's current scope snapshot.
 * @returns the reference to address.
 */
function refOf(snapshot: SettingsScopeSnapshot<{ apiKeyEnv?: string }>): string {
  const declared = snapshot.value?.apiKeyEnv
  return declared !== undefined && declared.length > 0 ? declared : DEFAULT_API_KEY_REF
}
