/**
 * @module @deepseek-ai/dsh-subprocess-local/tempdir
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * Create a private directory under the OS temporary location. `os.tmpdir()`
 * may be relative to the caller's working directory. Resolve it before
 * handing the path to another process. POSIX falls back to /tmp if the
 * configured directory is unusable. Windows reports the original error.
 * @param prefix - directory-name prefix identifying the owning feature.
 * @returns the created directory's absolute path.
 */
export function privateTemporaryDirectory(prefix: string): string {
  const root = resolve(tmpdir())
  try {
    return mkdtempSync(join(root, prefix))
  } catch (error) {
    if (process.platform === 'win32' || root === '/tmp') throw error
    return mkdtempSync(join('/tmp', prefix))
  }
}
