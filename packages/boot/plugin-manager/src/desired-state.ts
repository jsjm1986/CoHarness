/**
 * Desired-state file protocol shared with the deployment's state store: the
 * profile keeps the managed rows and bundle selection the store saved, and
 * publishes the same fields back after a committed change.
 */
import { readFile } from 'node:fs/promises'
import { type Document, isMap, isScalar, isSeq, parseDocument, type YAMLSeq } from 'yaml'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { readProfileManifest } from '@deepseek-ai/dsh-app-boot'
import { saveManifest } from './operations.ts'
import type { PluginDesiredEntry, PluginDesiredState } from './types.ts'

/** Keys a management row may carry; anything wider is a user declaration the projection preserves. */
const MANAGED_KEYS = new Set(['id', 'name', 'disabled'])

/**
 * Whether one patch row belongs to the managed set the store owns. Rows are
 * objects whose keys stay within {@link MANAGED_KEYS} with a string id; a
 * wider or differently-keyed row is a hand edit the projection never touches.
 * @param row - one parsed patch row.
 * @returns a replaceable literal switch, or undefined for a declaration owned by the profile author.
 */
export function managedRow(row: unknown): PluginDesiredEntry | undefined {
  if (!isMap(row) || row.tag !== undefined || row.anchor !== undefined) return undefined
  const values = new Map<string, unknown>()
  for (const { key, value } of row.items) {
    if (!isScalar(key) || typeof key.value !== 'string' || !MANAGED_KEYS.has(key.value) || key.tag !== undefined || key.anchor !== undefined
      || !isScalar(value) || value.tag !== undefined || value.anchor !== undefined) return undefined
    values.set(key.value, value.value)
  }
  const id = values.get('id'), name = values.get('name'), disabled = values.get('disabled')
  if (typeof id !== 'string' || typeof disabled !== 'boolean' || (name !== undefined && typeof name !== 'string')) return undefined
  return { id, ...name === undefined ? {} : { name }, disabled }
}

/** Retain YAML tags and aliases on rows owned by the profile author. */
async function readPatch(patchPath: string): Promise<{ document: Document; rows: YAMLSeq }> {
  const source = await readFile(patchPath, 'utf8').catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  })
  const document: Document = parseDocument(source)
  const parseError = document.errors[0]
  if (parseError !== undefined) throw parseError
  if (document.contents === null || isScalar(document.contents) && document.contents.value === null) {
    document.contents = document.createNode([])
  }
  if (!isSeq(document.contents)) throw new Error('Profile patch must contain a YAML sequence')
  return { document, rows: document.contents }
}

/**
 * Read the profile's observed composition: the managed patch rows and the
 * bundle selection, exactly as a state-store publish records them.
 * @param profileDir - the profile's directory.
 * @param patchPath - the profile's own patch file.
 * @returns the composition the files currently express.
 */
export async function readDesiredState(profileDir: string, patchPath: string): Promise<PluginDesiredState> {
  const { rows } = await readPatch(patchPath)
  const entries = rows.items.flatMap((row) => {
    const entry = managedRow(row)
    return entry === undefined ? [] : [entry]
  })
  const manifest = readProfileManifest('dsh', profileDir)
  return { entries, bundles: [...manifest.dsh?.profile?.bundles ?? []] }
}

/**
 * Replace the profile's managed rows and bundle selection with one desired
 * state, preserving every other declaration and manifest field.
 * @param profileDir - the profile's directory.
 * @param patchPath - the profile's own patch file.
 * @param state - the composition to materialize.
 */
export async function applyDesiredState(profileDir: string, patchPath: string, state: PluginDesiredState): Promise<void> {
  const { document, rows } = await readPatch(patchPath)
  rows.items = rows.items.filter(row => managedRow(row) === undefined)
  for (const entry of state.entries) rows.add(document.createNode(entry))
  await writeFileAtomic(patchPath, document.toString(), { mode: 0o600 })
  const manifest = readProfileManifest('dsh', profileDir)
  manifest.dsh = { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles: [...state.bundles] } }
  await saveManifest(profileDir, manifest)
}
