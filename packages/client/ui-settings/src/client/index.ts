/**
 * Settings domain base plugin, browser half. Provides `ctx.settingsScope`, the
 * settings-namespace scope service every preference row binds its durable
 * section through, and owns the one `settings.describe` reader in the browser:
 * the describe mirror, whose invalidation subscriptions
 * (`settings/document-updated`, `connection/reset`) live here so every derived
 * surface refreshes from a single wire read. It depends on no `ui-*`
 * presentation package, so any feature that owns a preference can reach it:
 * the settings SHELL — the `sidebar.settings` occupant, its navigation, and
 * the chrome — lives in ui-settings-general, because a shell dependency on
 * ui-sidebar would close a reference cycle through ui-layout and ui-theme.
 * Export discipline: packages/client/AGENTS.md.
 */
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
// Type-only pair supplying `$on` and its key face without dragging a build
// artifact into the Host graph (rationale beside the same pair in
// settings-scope.ts).
import type {} from '@deepseek-ai/dsh-api-remotes/types'
import type {} from '@deepseek-ai/dsh-settings/types'
import { SettingsSchemaService } from './schema.ts'
import { SettingsScopeBinder } from './settings-scope.ts'
import { SettingsDescribeMirror } from './settings-mirror.ts'
import { AccountPreferencesMirror } from './account-scope.ts'

export type {
  SettingsGeneralItemOwnerProps, SettingsHeaderOwnerProps, SettingsOnboardingOwnerProps,
  SettingsPluginsTabOwnerProps, SettingsSectionIconOwnerProps, SettingsSectionOwnerProps, SettingsTriggerOwnerProps,
} from './contract/slots.ts'
export type { SettingsScopeController, SettingsScopeBinder, SettingsMutationScope } from './settings-scope.ts'
export type { DeveloperToolsPreference } from './developer-tools.ts'
export type { SettingsSchemaService } from './schema.ts'
export type { SchemaNode } from './schema.ts'
export type { SettingsDescribeFace, SettingsDescribeView, SettingsMirrorSnapshot } from './settings-mirror.ts'
export { SettingsDescribeMirror } from './settings-mirror.ts'
export {
  AccountPreferencesMirror, AccountOrHostSettingsScopeController, AccountSettingsScopeController,
} from './account-scope.ts'

/**
 * Required services: the wire handle for the mirror's reads and the forwarded
 * settings invalidation the mirror refreshes on.
 */
export const inject = ['connection', 'remote']

/**
 * Provide the settings-namespace scope service over one shared describe
 * mirror, and keep that mirror fresh on the two signals that can move the
 * settings document: a document commit and a (re)connect.
 *
 * Constructing the service in this plugin's fiber keeps its traced methods
 * bound to each consuming plugin's context.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  const schema = new SettingsSchemaService(ctx)
  const connection = ctx.get('connection') as ConnectionHandle
  // The authenticated Gateway rewrites the upstream request to the instance's
  // loopback authority. Keep the browser mirror Host-backed even when the page
  // itself is served from a public origin; the Host privileged-method fence is
  // the authority for rejecting direct, unauthenticated remote requests.
  const firstSubscription = connection.documentIdentity !== undefined && connection.hostDescription.getSnapshot() === undefined
    ? Promise.withResolvers<boolean>() : undefined
  // The standalone rescue origin has its own narrow editor. It cannot read
  // the Host settings document, even with a signed browser session.
  const rescueModels = !connection.isLoopback && Reflect.get(globalThis, '__DSH_RESCUE_MODELS__') === true
  // Anonymous external share viewers may not read settings at all; serving
  // the memory-backed mirror keeps every surface on its defaults without a
  // forbidden describe read repeating against the share fence.
  const shareView = (() => {
    try {
      return new URL(globalThis.location.href).searchParams.has('dshShare')
    } catch (_unreadableLocation) {
      return false
    }
  })()
  const mirror = new SettingsDescribeMirror(
    connection.api, rescueModels || shareView ? 'memory' : 'host', firstSubscription?.promise,
  )
  const accountMirror = new AccountPreferencesMirror(connection.accountPreferences)
  ctx.effect(() => {
    const remote = (ctx.get('remote') as ClientContext['remote']).$forTarget()
    const disposers = [
      remote.$on('settings/document-updated', () => { void mirror.load() }),
      remote.$on('plugin-manager/changed', () => {
        if (mirror.getSnapshot().status === 'ready') void mirror.load()
      }),
      ctx.on('connection/reset', () => {
        firstSubscription?.resolve(true)
        void mirror.load()
      }),
      ctx.on('connection/reset', (initial) => { void (initial === true ? accountMirror.ensure() : accountMirror.load(true)) }),
    ]
    void mirror.ensure()
    // Account invalidations must read the post-change answer, not join a read
    // issued before the change — focus, visibility, and later resets force a read.
    const onFocus = (): void => {
      void accountMirror.load(true)
      // Retry an unanswered initial Host read without refreshing an accepted document.
      void mirror.ensure()
    }
    const onVisibility = (): void => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') onFocus()
    }
    if (typeof window !== 'undefined') window.addEventListener('focus', onFocus)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    return async () => {
      firstSubscription?.resolve(false)
      mirror.dispose()
      for (const dispose of disposers) dispose()
      if (typeof window !== 'undefined') window.removeEventListener('focus', onFocus)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
      await accountMirror.dispose()
    }
  }, 'ui-settings: describe mirror invalidations')
  new SettingsScopeBinder(ctx, { mirror, accountMirror, schema, rescueModels })
}
