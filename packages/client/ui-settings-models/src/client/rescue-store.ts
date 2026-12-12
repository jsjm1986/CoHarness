/** Rescue transport for the shared Models list, provider editors and model discovery. */
import type { CredentialView, SettingsNamespaceView } from '@deepseek-ai/dsh-api-remotes/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { ModelDiscoveryProbe, ModelDiscoveryView } from './ModelListEditor.tsx'
import type { ModelsSettingsState } from './store.ts'
import type { ModelsKey } from './locales.ts'

interface RescueProvider extends CredentialView {
  id: string
  profile: { displayName?: string; api: string; baseURL: string; models: { id: string; name?: string }[] }
}

interface Directory {
  grant: string
  revision: number
  providers: RescueProvider[]
  schema: unknown
  protocols: string[]
  writable: boolean
}

async function request(body: object, signal?: AbortSignal): Promise<Response> {
  return await fetch('/api/rescue-models', {
    method: 'POST', credentials: 'same-origin', mode: 'same-origin', redirect: 'error',
    referrerPolicy: 'same-origin', cache: 'no-store',
    headers: { 'content-type': 'application/json', 'x-rescue-models': '1' },
    body: JSON.stringify(body), ...(signal && { signal }),
  })
}

function initial(): ModelsSettingsState {
  return { status: 'idle', error: null, credentialError: null, writable: false, rows: [], namespaces: new Map() }
}

/** Keeps browser grants private to one mounted Models section. */
export class RescueModelsStore {
  /** Supplies the shared Models views with the rescue directory and request state. */
  readonly store = createSnapshotStore<ModelsSettingsState>(initial())
  private current: AbortController | undefined
  private directory?: Directory

  constructor(private readonly t: (key: ModelsKey) => string) {}

  /** End outstanding reads and probes when the settings page closes. */
  close(): void {
    this.current?.abort()
    this.current = undefined
  }

  /** Load only editable rescue profiles and the pi-ai schema used by the normal editors. */
  async load(): Promise<void> {
    this.close()
    const active = new AbortController()
    this.current = active
    try {
      const response = await request({ op: 'read' }, active.signal)
      if (!response.ok) throw new Error()
      const directory = await response.json() as Directory
      if (active.signal.aborted) return
      if (typeof directory.grant !== 'string' || typeof directory.writable !== 'boolean' || !directory.schema
        || !Number.isSafeInteger(directory.revision) || !Array.isArray(directory.protocols)) throw new Error()
      const providers = Object.fromEntries(directory.providers.map(row => [row.id, row.profile]))
      const namespace: SettingsNamespaceView = {
        ns: 'llm-pi-ai', value: { providers }, user: { providers }, schema: directory.schema,
        applies: 'live', secrets: [], revision: directory.revision,
      }
      this.directory = directory
      this.store.set({
        ...initial(), status: 'ready', writable: directory.writable, namespaces: new Map([[namespace.ns, namespace]]),
        rows: directory.providers.map(({ id, profile, configured, writable }) => ({
          entry: {
            provider: id, displayName: profile.displayName || id, settingsNs: namespace.ns,
            settingsPath: ['providers', id], active: configured, declared: true, management: 'personal',
          },
          configured: true, removable: writable, credential: undefined, apiKeyEnv: undefined,
          derivedCredential: { configured, writable }, catalogFailure: undefined,
          models: profile.models.map(model => ({ id: model.id, name: model.name ?? model.id })),
        })),
      })
    } catch {
      if (active.signal.aborted) return
      const error = this.t('rescueLoadFailed')
      this.store.set({ ...initial(), status: 'error', error })
      throw new Error(error)
    }
  }

  /** Protocols supported by both the installed provider and model listing. */
  get protocols(): readonly string[] {
    return this.directory?.protocols ?? []
  }

  /**
   * Read the selected rescue route's key status.
   * @param id - Rescue provider ID.
   * @returns Credential presence and writability when the route exists.
   */
  credential(id: string): CredentialView | undefined {
    return this.directory?.providers.find(row => row.id === id)
  }

  /** Probe the draft through the same Host discovery service as the main application. */
  readonly discoverModels: ModelDiscoveryProbe = async (_ns, draft) => {
    const failure = (key: ModelsKey) => ({ ok: false as const, error: { message: this.t(key) } })
    try {
      const response = await request({ op: 'discover', grant: this.directory?.grant, draft }, this.current?.signal)
      if (response.status === 403 || response.status === 409) return failure('rescueExpired')
      if (response.status === 400) return failure('rescueInvalid')
      if (response.ok) {
        const body = await response.json() as { models: ModelDiscoveryView[] }
        if (Array.isArray(body.models)) return { ok: true, value: body.models }
      }
    } catch {
      // Never display transport diagnostics containing the draft.
    }
    return failure('rescueDiscoveryFailed')
  }

  /**
   * Submit only the fields owned by the selected provider editor.
   * @param op - Create, edit or remove a provider.
   * @param route - Provider ID from the card.
   * @param profile - Visible provider fields for creation and editing.
   * @param key - Newly entered key, never a stored credential.
   * @returns A localized error or undefined on success.
   */
  async save(op: 'create' | 'save' | 'remove', route: string, profile?: object, key?: string): Promise<string | undefined> {
    const id = route.startsWith('rescue-') ? route : 'rescue-' + route
    let error: ModelsKey = 'rescueSaveFailed'
    try {
      const response = await request({ op, id, grant: this.directory?.grant, profile, key: key || undefined })
      if (response.status === 400) return this.t('rescueInvalid')
      if (response.status === 422) return this.t('rescueNewKey')
      if (response.status === 403 || response.status === 409) error = 'rescueExpired'
      if (response.ok && (await response.json() as { saved?: boolean }).saved === true) return
    } catch {
      // A lost response can follow a committed write. Require a new read before retry.
    }
    this.store.set({ ...initial(), status: 'error', error: this.t(error) })
    return this.t(error)
  }

  /**
   * Remove a route and refresh the provider list.
   * @param id - Confirmed provider ID.
   * @returns A localized error or undefined on success.
   */
  async remove(id: string): Promise<string | undefined> {
    const failure = await this.save('remove', id)
    if (failure) return failure
    try {
      await this.load()
    } catch {
      return this.t('rescueLoadFailed')
    }
    return undefined
  }
}
