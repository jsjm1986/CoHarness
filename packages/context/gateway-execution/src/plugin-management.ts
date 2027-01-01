/** Fresh Gateway role checks for profile operations, independent of tool approval. */
import type {
  InstallSpecKind,
  ParsedInstallSpec,
  PluginDesiredState,
  PluginDesiredStatePublish,
  PluginDesiredStateSnapshot,
  PluginInventoryReport,
  PluginManagementAuthorization,
} from '@deepseek-ai/dsh-plugin-manager/types'
import type {} from '@deepseek-ai/dsh-plugin-manager'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { readGatewayResponseJson, type GatewayRuntime } from '@deepseek-ai/dsh-gateway-runtime'
import { discardGatewayRead } from './response.ts'

const protectedModules = new Set([
  '@deepseek-ai/dsh-gateway-runtime',
  '@deepseek-ai/dsh-gateway-runtime/resource-budget',
  '@deepseek-ai/dsh-gateway-execution',
  '@deepseek-ai/dsh-gateway-execution/desktop-availability',
  '@deepseek-ai/dsh-collaboration',
  '@deepseek-ai/dsh-collaboration-gateway',
  '@deepseek-ai/dsh-collaboration-context',
  '@deepseek-ai/dsh-session-persistence-gateway',
  '@deepseek-ai/dsh-model-governance',
  '@deepseek-ai/dsh-directory-guard',
  '@deepseek-ai/dsh-sandbox-policy',
  '@deepseek-ai/dsh-fs-sandbox',
  '@deepseek-ai/dsh-sandbox-local',
  '@deepseek-ai/dsh-bash-sandbox',
  '@deepseek-ai/dsh-pwsh-sandbox',
  '@deepseek-ai/dsh-permission-presets',
  '@deepseek-ai/dsh-user-approval',
  '@deepseek-ai/dsh-userdoc-gateway',
  '@deepseek-ai/dsh-steward-tools',
  '@deepseek-ai/dsh-archive-gateway',
  '@deepseek-ai/dsh-project-questions-gateway',
  '@deepseek-ai/dsh-browser-profile-gateway',
  '@deepseek-ai/dsh-tool-browser-profile',
])

/** Admit the effective on-disk project profile before hot reload can import or stop a plugin.
 * @param runtime - current Gateway connection.
 * @param signal - Runtime lifetime.
 */
export async function verifyGatewayProjectProfile(runtime:Pick<GatewayRuntime,'request'>,signal:AbortSignal):Promise<void> {
  const response=await runtime.request('/internal/runtime/plugin-state/verify-profile',{ method:'POST',signal })
  if(response.status!==204) {
    discardGatewayRead(response.body)
    throw new RemoteError('plugin-management/forbidden','The Gateway could not verify the project’s plugin storage.',{})
  }
}

const pluginStatePath = '/internal/runtime/plugin-state'

/**
 * The spec forms the organization lets a managed profile install from, keyed by
 * kind. A kind's host set is undefined when every host is allowed; git and
 * tarball specs require a matching host when the form has a host rule.
 * A registry host rule restricts the actual pnpm registry destinations.
 */
export type InstallSourcePolicy = ReadonlyMap<InstallSpecKind, ReadonlySet<string> | undefined>

const INSTALL_SOURCE_KINDS: readonly InstallSpecKind[] = ['registry', 'path', 'git', 'tarball']

/**
 * Read `HGW_PLUGIN_INSTALL_SOURCES`: comma-separated `kind` or `kind:host`
 * entries. A bare kind allows the whole form; a `kind:host` entry restricts the
 * kind to that host. The absent or empty variable means registry specs only.
 * @param raw - the environment value, when set.
 * @returns the policy map; an unknown or malformed entry throws at startup.
 */
export function parseInstallSourcePolicy(raw: string | undefined): InstallSourcePolicy {
  const policy = new Map<InstallSpecKind, Set<string> | undefined>()
  for (const entry of (raw ?? '').split(',').map(part => part.trim()).filter(part => part !== '')) {
    const colon = entry.indexOf(':')
    const kind = colon === -1 ? entry : entry.slice(0, colon)
    const host = colon === -1 ? undefined : entry.slice(colon + 1).toLowerCase()
    if (!INSTALL_SOURCE_KINDS.includes(kind as InstallSpecKind) || host === '') {
      throw new Error(`HGW_PLUGIN_INSTALL_SOURCES: unknown entry ${JSON.stringify(entry)}`)
    }
    const key = kind as InstallSpecKind
    if (host === undefined) policy.set(key, undefined)
    else if (policy.get(key) !== undefined || !policy.has(key)) {
      policy.set(key, new Set([...(policy.get(key) ?? []), host]))
    }
  }
  if (!policy.has('registry')) policy.set('registry', undefined)
  return policy
}

/** Bind management authorization to the authenticated runtime and its lifetime.
 * @param runtime - Gateway request context and authenticated transport.
 * @param signal - Aborts when the authorizing provider unloads.
 * @param sources - the deployment's install-source policy; omitted allows every spec form.
 * @returns Policy that rejects missing, restricted, expired or revoked administrators.
 */
export function gatewayPluginManagementAuthorization(
  runtime: Pick<GatewayRuntime, 'current' | 'request'>, signal: AbortSignal,
  sources?: InstallSourcePolicy,
): PluginManagementAuthorization {
  return {
    protectedModules,
    async authorize(capability = 'manage') {
      signal.throwIfAborted()
      if (capability === 'read') return
      const principal = runtime.current()
      // The Gateway endpoint decides who manages: administrators and
      // qualified members both reach it, while restricted-purpose and expired
      // assertions never leave this runtime.
      if (principal === undefined
        || (principal.claims.purpose !== undefined && principal.claims.purpose !== 'plugin-admin') || principal.claims.expiresAt <= Date.now()) {
        throw new RemoteError('plugin-management/forbidden', 'Profile management requires an authenticated account.', {})
      }
      const response = await runtime.request('/internal/runtime/plugin-management/authorize', {
        method: 'POST', principal, signal,
      })
      if (response.status !== 204) {
        discardGatewayRead(response.body)
        throw new RemoteError('plugin-management/forbidden', 'The Gateway did not authorize profile management.', {})
      }
    },
    async observeSelection(selection) {
      signal.throwIfAborted()
      const response = await runtime.request(pluginStatePath, {
        method: 'POST', principal: false, signal, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ selection }),
      })
      if (response.status === 200) {
        const receipt = await readGatewayResponseJson(response, undefined, signal)
        if (typeof receipt === 'object' && receipt !== null && 'recorded' in receipt && receipt.recorded === true) return
      } else {
        discardGatewayRead(response.body)
      }
      throw new RemoteError('plugin-management/forbidden',
        'Could not confirm the plugin change. Ask an administrator to review it. / 无法确认插件变更，请管理员核对。', {})
    },
    async readDesiredState(): Promise<PluginDesiredStateSnapshot> {
      signal.throwIfAborted()
      const response = await runtime.request(pluginStatePath, { method: 'GET', signal })
      if (response.status !== 200) {
        discardGatewayRead(response.body)
        throw new Error(`Gateway plugin-state read failed: ${response.status}`)
      }
      return await readGatewayResponseJson(response, undefined, signal) as PluginDesiredStateSnapshot
    },
    async publishDesiredState(state: PluginDesiredState, baseRevision: string): Promise<PluginDesiredStatePublish> {
      signal.throwIfAborted()
      const response = await runtime.request(pluginStatePath, {
        method: 'POST', signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state, baseRevision }),
      })
      if (response.status === 200) {
        const body = await readGatewayResponseJson(response, undefined, signal) as { revision: string }
        return { status: 'applied', revision: body.revision }
      }
      if (response.status === 409) {
        // A startup hold also returns 409. Only revision conflicts supply a composition to apply.
        const current = await readGatewayResponseJson(response, undefined, signal)
        if (typeof current !== 'object' || current === null || !('revision' in current)
          || typeof current.revision !== 'string' || !('state' in current) || 'error' in current) {
          throw new Error('Gateway rejected plugin-state publication (409). Review the plugin settings before another start.')
        }
        return { status: 'conflict', current: current as PluginDesiredStateSnapshot }
      }
      discardGatewayRead(response.body)
      throw new Error(`Gateway plugin-state publish failed: ${response.status}`)
    },
    async reportInventory(snapshot: PluginInventoryReport): Promise<void> {
      signal.throwIfAborted()
      const response = await runtime.request('/internal/runtime/plugin-inventory', {
        method: 'POST', signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ snapshot }),
      })
      if (response.status !== 204) {
        discardGatewayRead(response.body)
        throw new Error(`Gateway plugin-inventory report failed: ${response.status}`)
      }
    },
    authorizeInstall(spec: ParsedInstallSpec): Promise<void> {
      return Promise.resolve().then(() => {
        signal.throwIfAborted()
        if (sources === undefined) return
        const host = 'host' in spec ? spec.host : undefined
        const rule = sources.get(spec.kind)
        if (sources.has(spec.kind) && (spec.kind === 'registry' || rule === undefined
          || (host !== undefined && rule.has(host.toLowerCase())))) return
        throw new RemoteError(
          'plugin-management/install-source',
          `The organization does not allow installing plugins from ${spec.kind}${host === undefined ? '' : ` host ${host}`} specs.`,
          {},
        )
      })
    },
    allowsInstallRegistry(registry, configured) {
      signal.throwIfAborted()
      const url = new URL(registry)
      if (url.username !== '' || url.password !== '' || url.hash !== '') return false
      if (sources === undefined) return true
      const rule = sources.get('registry')
      return rule === undefined ? configured : rule.has(url.host)
    },
  }
}
