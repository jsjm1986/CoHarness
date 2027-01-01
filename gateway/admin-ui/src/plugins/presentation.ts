/** Display labels and toast sentences for global plugin management. */

import type { ManagementError, IncompatiblePlugin, Registry } from '../../../../packages/boot/plugin-manager/src/types.ts'
import type { LocalizedText } from '../../../../packages/util/package-manifest/src/types.ts'

import { translateCopy, type AdminLanguage } from '../language.ts'
import { en, zh, type PluginManagerLocaleKey } from './locales.ts'
import type { FailedAction, ManagerNotice, PackageRow, PackageView } from './manager-store.ts'

/** The translate seat of the manager's dictionary. */
export type Translate = (key: PluginManagerLocaleKey, parameters?: Record<string, string>) => string

/**
 * The translate seat bound to one admin language; `{name}` placeholders interpolate from the parameters.
 * @param language - the dictionary to read.
 * @returns the translate seat for that dictionary.
 */
export function translatePlugin(language: AdminLanguage): Translate {
  return translateCopy(language, { en, zh })
}

/** The registries with a name of their own, by host. */
const REGISTRY_COPY = new Map<string, PluginManagerLocaleKey>([
  ['registry.npmmirror.com', 'registryNpmmirror'],
])

/** npm's own registry, which reads by name rather than by host. */
const OFFICIAL_NPM_HOST = 'registry.npmjs.org'

/**
 * What a registry reads as: npm's own by its name, a known mirror by its name, any other registry by its host;
 * and the host each names, for where the name alone would leave it unsaid. The registry pnpm's own configuration
 * names reads by the registry it names, so the label never claims npm's own for another one.
 * @param registry - the registry, null for the one pnpm's own configuration names.
 * @param t - the manager's translate seat.
 * @param resolved - the URL pnpm's own configuration names, null while the Host could not read it.
 * @returns the name and the host, empty when the default is unknown.
 */
export function registryText(registry: Registry, t: Translate, resolved: string | null): { name: string; host: string } {
  const url = registry ?? resolved
  // A configuration the Host could not read names no registry: the entry keeps the neutral default name.
  if (url === null) return { name: t('registryDefault'), host: '' }
  const host = registryHost(url)
  const key = host === OFFICIAL_NPM_HOST ? 'registryOfficial' : REGISTRY_COPY.get(host)
  return { name: key === undefined ? host : t(key), host }
}

/** The host of a registry URL; the URL as written when it does not parse. */
function registryHost(registry: string): string {
  try {
    return new URL(registry).host
  } catch {
    // The Host validated its own registries; a remembered one that no longer parses is shown as written.
    return registry
  }
}

/**
 * Resolve a Host-supplied localized string for the surface's language.
 * @param text - the metadata's translations, or a literal string.
 * @param language - the preferred translation; the other language is the fallback.
 * @returns the resolved text, or undefined for an empty dictionary.
 */
export function resolveLocalized(text: LocalizedText, language: AdminLanguage): string | undefined {
  if (typeof text === 'string') return text === '' ? undefined : text
  return text[language] ?? text.zh ?? text.en
}

/** The sentence each of the Host's refusal codes reads as. */
const CODE_KEYS = {
  'management-required': 'reasonManagementRequired',
  'unaddressable': 'reasonUnaddressable',
  'unknown-plugin': 'reasonUnknownPlugin',
  'invalid-spec': 'reasonInvalidSpec',
  'already-installed': 'reasonAlreadyInstalled',
  'ambiguous-install': 'reasonAmbiguousInstall',
  'not-bundle': 'reasonNotBundle',
  'not-removable': 'reasonNotRemovable',
  'stop-profile': 'reasonStopProfile',
  'bundle-in-use': 'reasonBundleInUse',
  'stale-approval': 'reasonStaleApproval',
  'incompatible-version': 'reasonIncompatibleVersionUnnamed',
  'install-source': 'reasonInstallSource',
  'invalid-config': 'reasonInvalidConfig',
  'operation-error': 'reasonOperationError',
} satisfies Record<ManagementError['code'], PluginManagerLocaleKey>

/** Transport refusal codes that bypass ManagementFailure; an unmapped code falls back to the generic sentence. */
const REMOTE_KEYS: Record<string, PluginManagerLocaleKey> = {
  'plugin-management/install-source': 'reasonInstallSource',
}

/** The sentence a failed action opens with, by what was being done. */
const FAILED_KEYS = {
  enable: 'failedEnable',
  disable: 'failedDisable',
  uninstall: 'failedUninstall',
  rowEnable: 'failedRowEnable',
  rowDisable: 'failedRowDisable',
  rowConfig: 'failedRowConfig',
} satisfies Record<FailedAction, PluginManagerLocaleKey>

/**
 * What a management error reads as: the code's sentence; for an incompatibility, one sentence per
 * package it names, then the remedy for an install or for an installed plugin; or, for an operation error, the Host's diagnostic as it is.
 * @param error - the Host's code, its diagnostic, and its named incompatibilities when it has them.
 * @param t - the manager's translate seat.
 * @returns the sentence.
 */
export function managementText(error: { readonly code: ManagementError['code']; readonly diagnostic?: string; readonly incompatible?: readonly IncompatiblePlugin[]; readonly installing?: true }, t: Translate): string {
  if (error.code === 'incompatible-version') {
    const named = error.incompatible ?? []
    const sentences = named.length === 0
      ? [t('reasonIncompatibleVersionUnnamed')]
      : named.map(plugin => t('reasonIncompatibleVersion', {
        plugin: `${plugin.name}@${plugin.version}`, runtime: plugin.runtimeVersion,
        requirements: Object.entries(plugin.requirements).map(([name, range]) => `${name} ${range}`).join(', '),
      }))
    return [...sentences, t(error.installing ? 'reasonIncompatibleInstall' : 'reasonIncompatibleInstalled')].join(t('sentenceSeparator'))
  }
  if (error.code !== 'operation-error') {
    const key = REMOTE_KEYS[error.code] ?? CODE_KEYS[error.code]
    return key === undefined ? t('reasonOperationError') : t(key)
  }
  return error.diagnostic === undefined || error.diagnostic === '' ? t('reasonOperationError') : error.diagnostic
}

/**
 * Compact a package name to what a person calls it.
 * @param name - the package name.
 * @returns the unscoped name without the harness prefixes.
 */
export function shortName(name: string): string {
  const unscoped = name.startsWith('@') ? name.slice(name.indexOf('/') + 1) : name
  return unscoped.replace(/^dsh-(?:host-|client-)?/, '')
}

/** Current-locale package text resolver; undefined means the metadata carries no usable string. */
export type ResolveText = (text: LocalizedText) => string | undefined

/**
 * Resolve installed package metadata without changing its technical identity.
 * @param pkg - package identity and local metadata.
 * @param resolveText - current-locale package text resolver.
 * @returns localized copy with a technical-name fallback and the independent beta status.
 */
export function packageText(
  pkg: Pick<PackageView, 'name' | 'meta'>, resolveText: ResolveText,
): { title: string; description: string | undefined; beta: boolean } {
  return {
    title: pkg.meta?.title === undefined ? pkg.name : resolveText(pkg.meta.title) ?? pkg.name,
    description: pkg.meta?.description === undefined ? undefined : resolveText(pkg.meta.description) || undefined,
    beta: pkg.name.startsWith('@deepseek-ai/dsh-experimental-'),
  }
}

/**
 * Resolve a bundle row's plugin metadata, using its full module specifier as the final title fallback.
 * @param row - row identity and local metadata.
 * @param resolveText - current-locale package text resolver.
 * @returns the row's display title and optional description.
 */
export function rowText(
  row: Pick<PackageRow, 'moduleName' | 'meta'>, resolveText: ResolveText,
): { title: string; description: string | undefined } {
  return {
    title: row.meta?.title === undefined ? row.moduleName : resolveText(row.meta.title) ?? row.moduleName,
    description: row.meta?.description === undefined ? undefined : resolveText(row.meta.description) || undefined,
  }
}

/**
 * Keep the action outcome visible when the managed plugin selection needs review.
 * @param notice - the last action's outcome.
 * @param t - the manager's translate seat.
 * @returns the localized notice.
 */
export function noticeText(notice: ManagerNotice, t: Translate): string {
  const outcome = outcomeText(notice, t)
  return notice.selectionUnconfirmed ? `${t('selectionUnconfirmed')} ${outcome}` : outcome
}

function outcomeText(notice: ManagerNotice, t: Translate): string {
  switch (notice.kind) {
    case 'applied': return t('selectionApplied')
    case 'restart': return t('restartNotice')
    case 'overridden': return t('overriddenNotice', { name: notice.packageName })
    case 'cancelled': return t('installCancelled')
    case 'refresh-failed': return t('cachedRefreshError')
    case 'install': return t(({
      done: 'installBackgroundDone', failed: 'installBackgroundFailed',
      unconfirmed: 'installBackgroundUnconfirmed', applying: 'installBackgroundApplying', unknown: 'installBackgroundUnknown',
    } as const)[notice.outcome])
    case 'failed': {
      const reason = notice.code === undefined ? notice.reason : managementText({
        code: notice.code, diagnostic: notice.reason, ...notice.incompatible === undefined ? {} : { incompatible: notice.incompatible },
      }, t)
      return t(FAILED_KEYS[notice.action], { reason: reason === '' ? t('reasonOperationError') : reason })
    }
  }
}
