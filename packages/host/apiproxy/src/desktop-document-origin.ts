/** Preserve desktop download-origin restrictions when the Host creates a private document copy. */
import { execFile } from 'node:child_process'
import { open, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { nativeFileManager, type PathOpenerInternals } from './native-path-opener.ts'

const execute = promisify(execFile)
const quarantine = 'com.apple.quarantine'
const maxOriginBytes = 64 * 1024

/**
 * Transfer the source's desktop origin marker before its verified revision is checked again.
 * @param path - verified workspace document.
 * @param copy - new file in the Host's private directory.
 * @param signal - request and Host lifetime.
 * @param desktop - platform and kernel facts used to identify the receiving desktop.
 * @returns when a marked document has equivalent OS protection or an unmarked document is confirmed.
 */
export async function preserveDesktopDocumentOrigin(path: string, copy: string, signal: AbortSignal,
  desktop: Pick<PathOpenerInternals, 'platform' | 'env' | 'osRelease'> = {}): Promise<void> {
  const platform = desktop.platform ?? process.platform
  if (platform === 'darwin') {
    const options = { signal, maxBuffer: 4 * maxOriginBytes, env: { LC_ALL: 'C' } }
    let hex: string
    try {
      const result = await execute('/usr/bin/xattr', ['-px', quarantine, path], options)
      hex = result.stdout.replace(/\s+/g, '')
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 1 && 'stderr' in error
        && String(error.stderr).trimEnd().endsWith(`: No such xattr: ${quarantine}`)) return
      throw error
    }
    await execute('/usr/bin/xattr', ['-wx', quarantine, hex, copy], options)
    return
  }
  if (nativeFileManager(desktop) !== 'explorer') return
  let marker
  try { marker = await open(`${path}:Zone.Identifier`, 'r') } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
    throw error
  }
  await using input = marker
  if (platform !== 'win32') throw new Error('Reveal the original in the file manager to preserve its Windows download protection.')
  const buffer = Buffer.alloc(maxOriginBytes + 1)
  let length = 0
  while (length < buffer.length) {
    signal.throwIfAborted()
    const { bytesRead } = await input.read(buffer, length, buffer.length - length)
    if (bytesRead === 0) break
    length += bytesRead
  }
  if (length > maxOriginBytes) throw new Error('The document origin marker exceeds the desktop copy limit.')
  await writeFile(`${copy}:Zone.Identifier`, buffer.subarray(0, length), { signal })
}
