/** Composer `@` source and transcript rule for canonical plugin references. */
import { localizedValues, TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { BundleInfo } from '@deepseek-ai/dsh-api-remotes/client'
import type { InputTriggerSource } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { LocalizedText } from '@deepseek-ai/dsh-package-manifest'
import { formatPluginMention, isPluginPackageName } from '@deepseek-ai/dsh-plugin-manager/grammar'
import type { Translate } from './presentation.ts'

/** Inventory and localization capabilities the source consumes. */
export interface PluginReferenceDeps {
  readonly listBundles: (signal: AbortSignal) => Promise<readonly BundleInfo[]>
  readonly resolveText: (text: LocalizedText) => string
  readonly t: Translate
}

/**
 * Build the `@` source that lists installed packages and inserts canonical mentions.
 * @param deps - inventory, locale, and navigation capabilities.
 * @returns the plugin reference source.
 */
export function createPluginReferenceSource(deps: PluginReferenceDeps): InputTriggerSource {
  return {
    trigger: '@',
    name: 'plugin',
    order: 1,
    showGroupTitle: false,
    async candidates(_session, { query, signal }) {
      const bundles = await deps.listBundles(signal)
      if (signal.aborted) return []
      const installed = bundles.filter(bundle => bundle.installed && isPluginPackageName(bundle.name))
        .sort((left, right) => left.name.localeCompare(right.name))
      return new TextSearchIndex(installed, bundle => ({
        fuzzy: [bundle.name, ...localizedValues(bundle.meta?.title)],
        substring: localizedValues(bundle.meta?.description),
      })).search(query)
        .map(bundle => ({
          packageName: bundle.name,
          title: bundle.meta?.title === undefined ? bundle.name : deps.resolveText(bundle.meta.title) || bundle.name,
          description: bundle.meta?.description === undefined ? undefined : deps.resolveText(bundle.meta.description) || undefined,
        }))
        .map(row => ({
          name: row.packageName,
          label: row.title,
          ...(row.description === undefined ? {} : { description: row.description }),
          section: deps.t('pluginReferenceSection'),
          value: formatPluginMention({ packageName: row.packageName, label: row.title }),
        }))
    },
    onPick({ candidate }) {
      if (candidate.value === undefined) return undefined
      return {
        insert: {
          source: 'plugin',
          ref: candidate.value,
          label: candidate.label ?? candidate.name,
          clipboardText: candidate.value,
        },
      }
    },
    codec: {
      clipboardText: ref => ref,
      serialize: ref => Promise.resolve(ref),
    },
  }
}

/** Offer installed bundles through the active target's authorized inventory.
 * @param ctx Client plugin context.
 * @param t Plugin manager dictionary.
 */
export function installPluginReference(ctx: ClientContext, t: Translate): void {
  ctx.inject(['inputTriggers'], (scope) => {
    const source = createPluginReferenceSource({
      async listBundles(signal) {
        const result = await ctx.remote.pluginManager.catalog(false, signal)
        return result.ok && result.value.managementAvailable ? result.value.bundles : []
      },
      resolveText: text => ctx.locale.resolveText(text),
      t,
    })
    scope.effect(() => scope.inputTriggers.registerSource(source), 'ui-plugin-manager: @ plugin source')
  })
}
