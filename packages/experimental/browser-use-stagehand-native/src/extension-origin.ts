/** Chromium origin of the unpacked runtime shipped with the pinned Stagehand SDK. */
import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'

/**
 * Chromium derives an unkeyed extension's ID from the native bytes of its absolute directory.
 * @param directory - canonical unpacked extension directory, without a trailing separator.
 * @param platform - platform running Chromium.
 * @returns the single browser origin for this extension installation.
 */
export function unpackedExtensionOrigin(directory: string, platform: NodeJS.Platform): string {
  const windows = platform === 'win32'
  const path = windows ? directory.replace(/^[a-z](?=:)/u, letter => letter.toUpperCase()) : directory
  const digest = createHash('sha256').update(path, windows ? 'utf16le' : 'utf8').digest('hex')
  const id = digest.slice(0, 32).replace(/[0-9a-f]/gu, digit => String.fromCharCode(97 + Number.parseInt(digit, 16)))
  return `chrome-extension://${id}`
}

/**
 * Resolve the unpacked runtime next to the SDK entry used by the isolated Worker.
 * @returns the browser origin admitted for this installation.
 */
export async function bundledStagehandOrigin(): Promise<string> {
  const directory = await realpath(new URL('./extension', import.meta.resolve('@browserbasehq/stagehand')))
  return unpackedExtensionOrigin(directory, process.platform)
}
