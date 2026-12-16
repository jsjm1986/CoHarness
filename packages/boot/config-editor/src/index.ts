/** Profile and home patch configuration edits, serialized with Loader hot reload. */
import { readFileSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Context, FiberState, Service, resolveConfig } from '@deepseek-ai/cordis'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import type { Entry, EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-hmr'
import {
  composeEntries, readConfigLayers, parsePatchList, PROFILE_PATCH_FILENAME, readProfilePatches, reconcileProfilePatches,
} from '@deepseek-ai/dsh-app-boot'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { isMap, isNode, isSeq, parseDocument, Scalar, visit, type Document, type YAMLSeq } from 'yaml'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Persistent edits to the active profile's plugin configuration, stored in its profile or home patch. */
    configEditor: ConfigEditor
  }
}

function flatten(rows: EntryOptions[]): EntryOptions[] {
  return rows.flatMap(row => [row, ...row.group && Array.isArray(row.config) ? flatten(row.config as EntryOptions[]) : []])
}

/** Delete one top-level patch item. The comment above it, which can be the file header, moves above the item that
 * takes its place, stays above an emptied list, or follows the items that remain. */
function deleteItem(document: Document, items: YAMLSeq, index: number): void {
  const [item] = items.items.splice(index, 1)
  const comment = isNode(item) && item.commentBefore
  if (!comment) return
  const next = items.items[index]
  if (isNode(next)) next.commentBefore = next.commentBefore ? `${comment}\n${next.commentBefore}` : comment
  else if (items.items.length === 0) items.commentBefore = comment
  else document.comment = document.comment ? `${comment}\n${document.comment}` : comment
}

/** The patch file that receives an entry's config edits. */
interface Target {
  /** The parsed contents of the patch to edit. */
  layer: PatchOptions[]
  /** Patch layers applied before `layer`. */
  below: PatchOptions[][]
}

/** Persist complete raw configs and apply them through the normal Loader path. */
export class ConfigEditor extends Service {
  static inject = ['loader', 'profileContext']

  constructor(private readonly ownerContext: Context) {
    super(ownerContext, 'configEditor')
  }

  /** The active profile's patch file. */
  get documentPath(): string { return this.ownerContext.profileContext.patchPath }

  /** Addressable profile rows; nested Includes have independent configuration ownership.
   * @returns Active entries with unique profile patch ids.
   */
  entries(): Entry[] {
    const candidates = [...this.ownerContext.loader.entries()].filter(entry => entry.parent.tree.ctx.fiber.entry?.id === 'include')
    const counts = new Map<string, number>()
    for (const entry of candidates) counts.set(entry.options.id, (counts.get(entry.options.id) ?? 0) + 1)
    return candidates.filter(entry => counts.get(entry.options.id) === 1)
  }

  /** The home patch shared by all profiles. */
  private get homePatchPath(): string { return join(this.ownerContext.profileContext.home, PROFILE_PATCH_FILENAME) }

  /** Read inherited and explicit values of each entry's written layer.
   * @returns Detached layer values alongside their Loader entries.
   */
  configuration(): Array<{ entry: Entry; inherited: Record<string, unknown>; override: Record<string, unknown> }> {
    const loaded = readConfigLayers(this.ownerContext.profileContext)
    return this.entries().map((entry) => {
      const target = this.target(entry, loaded)
      const override = target.layer.findLast(row => overridesConfig(row, entry))
      return {
        entry,
        inherited: override === undefined
          ? structuredClone((loaded.declared.get(entry.options.id)?.config ?? {}) as Record<string, unknown>)
          : inherited(entry, target),
        override: structuredClone((override?.config ?? {}) as Record<string, unknown>),
      }
    })
  }

  private target(entry: Entry, loaded: ReturnType<typeof readConfigLayers>): Target {
    const bundles = loaded.profile.layers.map(layer => layer.patches)
    if (loaded.source(entry.options.id, entry.options.name) === 'home') {
      return { layer: loaded.home, below: [...bundles, loaded.profile.patches] }
    }
    return { layer: loaded.profile.patches, below: bundles }
  }

  /** Validate, persist, and reconcile a plugin's next config; ordinary fields keep normal lifecycle rules.
   * @param entry Current Loader entry, also used to detect replacement during the write.
   * @param change Derive a raw config from the current entry and its inherited layer.
   * @returns Fulfillment after Loader reconciliation completes.
   */
  async edit(
    entry: Entry,
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void> {
    const edit = () => withFileLock(this.homePatchPath, async () => {
      if (!this.entries().includes(entry) || entry.fiber === undefined) throw new Error('Configuration entry is no longer available')
      const profile = this.ownerContext.profileContext
      const loaded = readConfigLayers(profile)
      await reconcileProfilePatches(this.ownerContext.root, loaded.patches, 'dsh')
      if (!this.entries().includes(entry)) throw new Error('Configuration entry changed during reload')
      const id = entry.options.id
      const source = loaded.source(id, entry.options.name)
      if (source === 'overlay') throw overridden(id)
      const base = inherited(entry, this.target(entry, loaded))
      const next = change(structuredClone((entry.options.config ?? {}) as Record<string, unknown>), base)
      const fiber = entry.fiber
      if (fiber.state !== FiberState.ACTIVE) throw new Error('Configuration plugin is no longer active')
      const resolved: unknown = fiber.ctx.waterfall(fiber, 'internal/config', next, () => next)
      resolveConfig(fiber.runtime as NonNullable<typeof fiber.runtime>, resolved)
      const target = source === 'home' ? this.homePatchPath : this.documentPath
      const path = source === 'home' ? realpathSync(target) : target
      const before = await readPatch(target)
      const document = parseDocument(before, {
        customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
      })
      if (document.errors[0] !== undefined) throw document.errors[0]
      const items = document.contents
      if (!isSeq(items)) throw new Error(`Patch ${target} must be a YAML sequence`)
      items.flow = false
      const rows = parsePatchList('dsh', target, before, 'patches')
      const matches = (item: unknown, index: number): boolean => {
        const patch = rows[index]
        return isMap(item) && matchesOverride(patch, entry)
      }
      const index = items.items.findLastIndex(matches)
      if (isDeepStrictEqual(next, base)) {
        for (let index = items.items.length - 1; index >= 0; index--) {
          const row = items.items[index]
          if (!isMap(row) || !row.has('config') || !matches(row, index)) continue
          row.delete('config')
          if (row.items.length === Number(row.has('id')) + Number(row.has('name'))) deleteItem(document, items, index)
        }
      } else if (index < 0) document.add(document.createNode({ id, name: entry.options.name, config: next }))
      else document.setIn([index, 'config'], document.createNode(next))
      visit(document, { Map(_key, node) {
        if (node.items.length !== 1 || typeof node.get('__jsExpr') !== 'string') return
        const expression = new Scalar(node.get('__jsExpr'))
        expression.tag = 'tag:yaml.org,2002:js'
        return expression
      } })
      const text = String(document)
      const edited = parsePatchList('dsh', target, text, 'patches')
      const patches = source === 'home'
        ? readProfilePatches('dsh', profile, loaded.profile, edited)
        : readProfilePatches('dsh', profile, { ...loaded.profile, patches: edited }, loaded.home)
      const effective = flatten(composeEntries([patches])).find(row => row.id === id)
      if (!isDeepStrictEqual(effective?.config ?? {}, next)) throw overridden(id)
      if (!isDeepStrictEqual(readProfilePatches('dsh', profile), loaded.patches) || await readPatch(target) !== before) {
        throw new Error('Configuration changed during the edit. Reload and try again.')
      }
      await writeFileAtomic(path, text, { mode: 0o600 })
      try {
        await reconcileProfilePatches(this.ownerContext.root, patches, 'dsh', [id])
      } catch (error) {
        if (readFileSync(path, 'utf8') !== text) {
          throw new Error('The patch changed after the write was rejected. Reload to apply the current file.', { cause: error })
        }
        await writeFileAtomic(path, before, { mode: 0o600 })
        await reconcileProfilePatches(this.ownerContext.root, loaded.patches, 'dsh')
        throw error
      }
    })
    await withFileLock(join(this.ownerContext.profileContext.dir, 'package.json'), () => {
      const hmr = this.ownerContext.get('hmr')
      return hmr === undefined ? edit() : hmr.runExclusive(edit)
    })
  }
}

async function readPatch(path: string): Promise<string> {
  try { return await readFile(path, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return '[]\n'
  }
}

/** Match overrides the Loader applies to this entry, excluding rows for another plugin. */
function matchesOverride(patch: PatchOptions | undefined, entry: Entry): patch is PatchOptions {
  return patch?.id === entry.options.id && patch.insert === undefined && (!patch.name || patch.name === entry.options.name)
}

/** An own config key replaces inherited config even when its value is undefined. */
function overridesConfig(patch: PatchOptions, entry: Entry): boolean {
  return Object.hasOwn(patch, 'config') && matchesOverride(patch, entry)
}

/** Compose the write target with the entry's config overrides removed from its layer. */
function inherited(entry: Entry, target: Target): Record<string, unknown> {
  const layer = target.layer.map((patch) => {
    if (!overridesConfig(patch, entry)) return patch
    const rest = { ...patch }; Reflect.deleteProperty(rest, 'config')
    return rest
  })
  const row = flatten(composeEntries([...target.below, layer])).find(row => row.id === entry.options.id)
  return structuredClone((row?.config ?? {}) as Record<string, unknown>)
}

function overridden(id: string): Error {
  return new Error(`Configuration for "${id}" is overridden by a home patch or command-line overlay`)
}

export default ConfigEditor
