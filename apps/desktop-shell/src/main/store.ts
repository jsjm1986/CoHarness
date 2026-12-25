/** Atomic JSON-file persistence helpers for shell-level state. */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/**
 * Read a JSON state file, returning the fallback when absent or malformed.
 * A corrupt file is preserved at a `.broken` path instead of being overwritten silently.
 * @param path - absolute state file path.
 * @param validate - narrow decoded JSON to the expected shape; return undefined to reject.
 * @returns the validated state or undefined when no usable state exists.
 */
export async function readJsonFile<T>(path: string, validate: (value: unknown) => T | undefined): Promise<T | undefined> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return undefined
  }
  try {
    return validate(JSON.parse(text))
  } catch {
    await rename(path, `${path}.broken`).catch(() => undefined)
    return undefined
  }
}

/**
 * Write state atomically: a temporary sibling is written and renamed over the target,
 * so a crash mid-write never leaves a truncated state file.
 * @param path - absolute state file path.
 * @param value - serializable state; written with two-space indentation for diffability.
 */
export async function writeJsonFile(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = join(dirname(path), `.${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}.tmp`)
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(temporary, path)
}
