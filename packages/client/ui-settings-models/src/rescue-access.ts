/** Authenticated model settings for one standalone rescue host. */
import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { CredentialProvider, CredentialRef } from '@deepseek-ai/dsh-credentials'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { SettingsProvider } from '@deepseek-ai/dsh-settings'

/** Sole HTTP route for the rescue editor. */
export const RESCUE_PATH = '/api/rescue-models'
const NS = 'llm-pi-ai'
const GRANT_LIFETIME = 10 * 60 * 1000
const MAX_BODY = 256 * 1024
const MAX_GRANTS = 128
const ROUTE = /^rescue-[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const OWN_KEY = /^COHARNESS_RESCUE_[A-F0-9]{32}_API_KEY$/
const MODEL_FIELDS = ['id', 'name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts']
const PROFILE_FIELDS = ['displayName', 'api', 'baseURL', 'models']

type Fields = Record<string, unknown>
type Credentials = Pick<CredentialProvider, 'reference' | 'describe' | 'set' | 'unset'>
type Settings = Pick<SettingsProvider, 'describe' | 'mutate' | 'writable'>

type Discovery = Pick<LlmRuntime, 'discoverModels' | 'modelListing'>
interface Services {
  credentials: Credentials
  settings: Settings
  llm: Discovery
}

function record(value: unknown): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function only(value: Fields, fields: string[]): boolean {
  return Object.keys(value).every(key => fields.includes(key))
}

function endpoint(value: unknown): value is string {
  if (typeof value !== 'string' || value !== value.trim() || /[?#\\\s]/u.test(value)) return false
  const url = URL.parse(value)
  return url !== null && !url.username && !url.password
    && (url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
}

function validKey(value: unknown): value is string {
  return typeof value === 'string' && /^[!-~]{1,1024}$/u.test(value)
}

function editable(value: unknown, llm: Discovery): value is Fields & { models: Fields[]; api: string; baseURL: string } {
  if (!record(value) || !endpoint(value.baseURL) || typeof value.api !== 'string' || !llm.modelListing.supports(value.api)
    || (value.displayName !== undefined && typeof value.displayName !== 'string')
    || !Array.isArray(value.models) || !value.models.length) return false
  const ids = new Set<string>()
  for (const model of value.models) {
    if (!record(model) || typeof model.id !== 'string' || !model.id.trim() || ids.has(model.id)) return false
    ids.add(model.id)
  }
  return true
}

function view(profile: Fields & { models: Fields[] }) {
  return {
    displayName: profile.displayName, api: profile.api, baseURL: profile.baseURL,
    models: profile.models.map(model => Object.fromEntries(Object.entries(model).filter(([key]) => MODEL_FIELDS.includes(key)))),
  }
}

function ownedRef(credentials: Credentials, id: string, profile: Fields, providers: Fields): CredentialRef | undefined {
  const ref = profile.apiKeyEnv
  // Existing installations may have a deliberately provisioned legacy route.
  const legacy = id === 'rescue-deepseek-official' && ref === 'COHARNESS_RESCUE_DEEPSEEK_API_KEY'
    && profile.api === 'openai-completions' && profile.baseURL === 'https://api.deepseek.com'
  if (!ROUTE.test(id) || typeof ref !== 'string' || (!legacy && !OWN_KEY.test(ref))
    || Object.entries(providers).some(([name, other]) => name !== id && record(other) && other.apiKeyEnv === ref)) return
  return credentials.reference(ref)
}

function snapshot({ settings, credentials, llm }: Services) {
  const descriptor = settings.describe({ redactSecrets: true }).find(entry => entry.ns === NS)
  if (!descriptor) return
  const user = record(descriptor.user) && record(descriptor.user.providers) ? descriptor.user.providers : {}
  const base = record(descriptor.base) && record(descriptor.base.providers) ? descriptor.base.providers : {}
  const providers = record(descriptor.value) && record(descriptor.value.providers) ? descriptor.value.providers : {}
  const routes = new Map<string, { ref: CredentialRef; profile: Fields & { models: Fields[]; api: string; baseURL: string } }>()
  for (const [id, profile] of Object.entries(user)) {
    if (Object.hasOwn(base, id) || !editable(profile, llm)) continue
    const ref = ownedRef(credentials, id, profile, providers)
    if (ref !== undefined) routes.set(id, { ref, profile })
  }
  return { routes, providers, schema: descriptor.schema, revision: descriptor.revision }
}

type Snapshot = NonNullable<ReturnType<typeof snapshot>>

async function readBody(req: IncomingMessage): Promise<unknown> {
  const parts: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk as Uint8Array)
    size += bytes.length
    if (size > MAX_BODY) {
      req.resume()
      return
    }
    parts.push(bytes)
  }
  try {
    const decoded: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'))
    return decoded
  } catch {
    // Malformed JSON cannot authorize an operation.
    return
  }
}

/** Change one server-owned route. A new credential stays unreachable until the revision-checked settings commit. */
async function change(
  services: Services, state: Snapshot, body: Fields, id: string,
): Promise<number> {
  const { credentials, settings, llm } = services
  const current = state.routes.get(id)
  if (!settings.writable || (current && !(await credentials.describe(current.ref)).writable)) return 403
  const path = ['providers', id]
  if (body.op === 'remove') {
    if (!current) return 409
    await settings.mutate(NS, [{ op: 'unset', path }], state.revision)
    await credentials.unset(current.ref)
    return 200
  }
  const profile = body.profile
  if (!editable(profile, llm) || !only(profile, PROFILE_FIELDS) || !profile.models.every(model => only(model, MODEL_FIELDS))
    || (body.key !== undefined && !validKey(body.key))) return 400
  if (body.op === 'create' ? Object.hasOwn(state.providers, id) : !current) return 409
  const same = current && current.profile.api === profile.api && current.profile.baseURL === profile.baseURL
  if (!same && !body.key) return 422
  const ref = current && !body.key ? current.ref
    : credentials.reference('COHARNESS_RESCUE_' + randomBytes(16).toString('hex').toUpperCase() + '_API_KEY')
  const prior = same ? current.profile : undefined
  const previousModels = new Map(prior?.models.map(model => [model.id, model]))
  const models = profile.models.map((model) => {
    const compat = previousModels.get(model.id)?.compat
    return compat === undefined ? model : { ...model, compat }
  })
  // A different upstream never inherits headers, tuning or the previous secret.
  const value: Fields = { ...prior, ...profile, models, apiKeyEnv: ref }
  if (profile.displayName === undefined) delete value.displayName
  if (body.key) await credentials.set(ref, body.key)
  try {
    await settings.mutate(NS, [{ op: 'set', path, value }], state.revision)
  } catch (error) {
    const latest = snapshot(services)
    if (body.key && latest && latest.routes.get(id)?.ref !== ref) await credentials.unset(ref)
    throw error
  }
  if (current && current.ref !== ref) await credentials.unset(current.ref)
  return 200
}

/**
 * Same-origin reads issue a browser-bound grant for discovery and one revision-checked write.
 * @param credentials - Private credential store on this node.
 * @param settings - Registered settings provider for this node.
 * @param llm - The same model discovery service used by the ordinary Models editor.
 * @returns Route handler and disposer for pending operations.
 */
export function createRescueAccess(
  credentials: Credentials,
  settings: Settings,
  llm: Discovery,
): {
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  dispose(): Promise<void>
} {
  const grants = new Map<string, { session: string; expires: number; revision: number }>()
  const lifetime = new AbortController()
  let saving: Promise<number> | undefined
  let revision = 0
  const services = { credentials, settings, llm }
  const stopped = () => lifetime.signal.aborted

  async function execute(req: IncomingMessage, res: ServerResponse): Promise<[number, object?]> {
    const { host, origin, cookie } = req.headers
    const localRoute = req.url === RESCUE_PATH || req.url === RESCUE_PATH + '?dshTarget=personal'
    if (req.method !== 'POST' || !localRoute || !host || origin !== 'https://' + host
      || !cookie || req.headers.authorization !== undefined || req.headers['x-rescue-models'] !== '1'
      || (req.headers['sec-fetch-site'] !== undefined && req.headers['sec-fetch-site'] !== 'same-origin')
      || req.headers['content-type'] !== 'application/json') {
      return [403]
    }

    const body = await readBody(req)
    if (!record(body)) return [400]
    if (stopped()) return [503]
    if (saving) return [409]
    const observed = revision
    const session = createHash('sha256').update(origin).update('\0').update(cookie).digest('hex')
    const state = snapshot(services)
    if (!state) return [503]
    if (body.op === 'read' && only(body, ['op'])) {
      const providers = await Promise.all([...state.routes].map(async ([id, { profile, ref }]) => {
        const { configured, writable } = await credentials.describe(ref)
        return { id, profile: view(profile), configured, writable }
      }))
      if (stopped()) return [503]
      if (observed !== revision) return [409]
      const now = Date.now()
      for (const [key, grant] of grants) {
        if (grant.expires <= now || grants.size >= MAX_GRANTS) grants.delete(key)
      }
      const grant = randomBytes(32).toString('base64url')
      grants.set(grant, { session, expires: now + GRANT_LIFETIME, revision: state.revision })
      return [200, { providers, protocols: llm.modelListing.protocols, schema: state.schema,
        revision: state.revision, writable: settings.writable, grant }]
    }
    if (typeof body.grant !== 'string') return [400]
    const grant = grants.get(body.grant)
    if (grant?.session !== session || grant.expires <= Date.now()) return [403]
    if (grant.revision !== state.revision) return [409]
    if (body.op === 'discover') {
      const draft = body.draft
      if (!only(body, ['op', 'draft', 'grant']) || !record(draft) || !only(draft, ['api', 'baseURL', 'apiKey', 'provider'])
        || !endpoint(draft.baseURL) || typeof draft.api !== 'string' || !llm.modelListing.supports(draft.api)
        || (draft.apiKey !== undefined && !validKey(draft.apiKey))) return [400]
      const stored = typeof draft.provider === 'string' ? state.routes.get(draft.provider) : undefined
      if (draft.provider !== undefined && !stored) return [403]
      const same = stored?.profile.api === draft.api && stored.profile.baseURL === draft.baseURL
      const controller = new AbortController()
      const cancel = () => { controller.abort() }
      res.once('close', cancel)
      try {
        const models = await llm.discoverModels(NS, {
          api: draft.api, baseURL: draft.baseURL,
          ...(same && typeof draft.provider === 'string') ? { provider: draft.provider } : {},
          ...draft.apiKey === undefined ? {} : { apiKey: draft.apiKey },
        }, AbortSignal.any([controller.signal, lifetime.signal]))
        return [200, { models }]
      } catch {
        // Upstream errors may include secrets and response bodies.
        return [502]
      } finally {
        res.off('close', cancel)
      }
    }
    if ((body.op !== 'create' && body.op !== 'save' && body.op !== 'remove')
      || !only(body, body.op === 'remove' ? ['op', 'id', 'grant'] : ['op', 'id', 'grant', 'profile', 'key'])
      || typeof body.id !== 'string' || !ROUTE.test(body.id)) return [400]
    revision++
    saving = change(services, state, body, body.id)
    try {
      const result = await saving
      if (result === 200) grants.clear()
      return [result, result === 200 ? { saved: true } : {}]
    } catch {
      grants.clear()
      return [500]
    } finally {
      saving = undefined
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let reply: [number, object?]
    try {
      reply = await execute(req, res)
    } catch {
      // Storage and transport diagnostics can contain sensitive input.
      reply = [500]
    }
    res.writeHead(reply[0], {
      'content-type': 'application/json', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
    })
    res.end(JSON.stringify(reply[1] ?? {}))
  }

  return {
    handle,
    async dispose() {
      lifetime.abort()
      grants.clear()
      await saving?.catch(() => {}) // The pending handler owns its failure response.
    },
  }
}
