/** Comment-preserving profile plugin enablement edits. */
import { readFile } from 'node:fs/promises'
import { type Document, isMap, isSeq, parseDocument } from 'yaml'
import { loadOptionalPatches } from '@deepseek-ai/dsh-app-boot'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { ManagementFailure } from './failure.ts'
import { managedRow } from './desired-state.ts'

function assertLiteralConfig(config: unknown): void {
  const pending = [config]
  while (pending.length > 0) {
    const value = pending.pop()
    if (value === null || typeof value !== 'object') continue
    if (Object.hasOwn(value, '__jsExpr')) throw new ManagementFailure('invalid-config')
    for (const item of Object.values(value)) pending.push(item)
  }
}

/** Replace the last matching override or append one after existing insertions.
 * @param filename Current profile patch file.
 * @param id Unique composition entry id.
 * @param name Module name used to match name-qualified overrides.
 * @param enabled Desired entry enablement.
 * @param separateSwitch Keep managed switches independent of user configuration rows.
 * @returns Whether the file changed.
 */
export async function writePluginEnabled(
  filename: string, id: string, name: string, enabled: boolean, separateSwitch = false,
): Promise<boolean> {
  let text: string
  try {
    text = await readFile(filename, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    text = '[]\n'
  }
  const document = parseDocument(text, {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
  })
  const error = document.errors[0]
  if (error !== undefined) throw error
  if (!isSeq(document.contents)) throw new Error('Profile patch must be a YAML sequence')
  loadOptionalPatches('dsh', filename)
  const items = document.contents.items
  const target = items.findLast((item, index) => {
    if (!isMap(item) || document.getIn([index, 'id']) !== id || item.has('insert')) return false
    const expectedName = document.getIn([index, 'name'])
    return !expectedName || expectedName === name
  })
  if (isMap(target)) {
    if (document.getIn([items.indexOf(target), 'disabled']) === !enabled) return false
    if (separateSwitch && !managedRow(target)) {
      document.add({ id, ...(target.has('name') ? { name } : {}), disabled: !enabled })
    } else document.setIn([items.indexOf(target), 'disabled'], !enabled)
  } else {
    document.add({ id, disabled: !enabled })
  }
  await writeFileAtomic(filename, String(document), { mode: 0o600 })
  return true
}

/**
 * Replace a managed row's effective `config` object. `null` clears every
 * matching config override in this profile patch so composition defaults apply.
 * @param filename Current profile patch file.
 * @param id Unique composition entry id.
 * @param name Module name used to match name-qualified overrides.
 * @param config Plain JSON-serializable configuration, or `null` to clear it.
 * @param separateSwitch Preserve manager-owned switches when adding a configuration override.
 * @returns Whether the file changed.
 */
export async function writePluginConfig(
  filename: string, id: string, name: string, config: unknown, separateSwitch = false,
): Promise<boolean> {
  assertLiteralConfig(config)
  let text: string
  try {
    text = await readFile(filename, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    text = '[]\n'
  }
  const document: Document = parseDocument(text, {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
  })
  const error = document.errors[0]
  if (error !== undefined) throw error
  if (!isSeq(document.contents)) throw new Error('Profile patch must be a YAML sequence')
  loadOptionalPatches('dsh', filename)
  const items = document.contents.items
  const matches = (item: unknown, index: number): boolean => {
    if (!isMap(item) || document.getIn([index, 'id']) !== id || item.has('insert')) return false
    const expectedName = document.getIn([index, 'name'])
    return !expectedName || expectedName === name
  }
  if (config === null) {
    let changed = false
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items[index]
      if (!isMap(item) || !matches(item, index) || !item.has('config')) continue
      item.delete('config')
      if (item.items.every(pair => String(pair.key) === 'id' || String(pair.key) === 'name')) items.splice(index, 1)
      changed = true
    }
    if (!changed) return false
  } else {
    const target = items.findLast((item, index) => matches(item, index)
      && (!separateSwitch || (isMap(item) && item.has('config'))))
    if (isMap(target)) document.setIn([items.indexOf(target), 'config'], config)
    else {
      const row = separateSwitch ? items.findLastIndex(matches) : -1
      if (row < 0) document.add({ id, name, config })
      else items.splice(row, 0, document.createNode({ id, name, config }))
    }
  }
  await writeFileAtomic(filename, String(document), { mode: 0o600 })
  return true
}
