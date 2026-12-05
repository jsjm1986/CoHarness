/** Group-writable project creation under Gateway's private process umask. */
import { execFile, execFileSync } from 'node:child_process'
import { mkdirSync, statSync } from 'node:fs'
import { mkdir, stat } from 'node:fs/promises'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const mode = 0o770

// A child owns this mask. The kernel applies the parent's group and default ACL
// at mkdir, so a subsequent pathname replacement never receives a chmod.
const mkdirCommand = ['--input-type=commonjs', '-e', `
const { mkdirSync, statSync } = require('node:fs')
const { dirname } = require('node:path')
const [path, kind] = process.argv.slice(1)
try {
  if (kind === 'parents') mkdirSync(dirname(path), { recursive: true, mode: 0o770 })
  process.umask(0o007)
  try { mkdirSync(path, { mode: 0o770 }) } catch (error) {
    if (kind !== 'parents' || error.code !== 'EEXIST' || !statSync(path).isDirectory()) throw error
  }
} catch (error) {
  if (typeof error.code !== 'string') throw error
  process.stdout.write(error.code)
}
`, '--']

function requiresProjectUmask(): boolean {
  return process.platform !== 'win32' && (process.umask() & mode) !== 0
}

function checkMkdir(code: string, path: string): void {
  if (code) throw Object.assign(new Error('mkdir failed for project directory: ' + code), { code, path, syscall: 'mkdir' })
}

/** Create project directories with group access inherited from the managed root.
 * @param path - managed project path.
 * @param recursive - create missing parents and accept an existing directory.
 */
export function mkdirSharedProjectSync(path: string, recursive: boolean): void {
  if (!requiresProjectUmask()) {
    mkdirSync(path, { mode, recursive })
    return
  }
  if (recursive && statSync(path, { throwIfNoEntry: false })?.isDirectory()) return
  checkMkdir(execFileSync(process.execPath, [...mkdirCommand, path, recursive ? 'parents' : 'leaf'], { encoding: 'utf8', env: {} }), path)
}

/** Create project directories without blocking other Gateway requests.
 * @param path - managed project path.
 * @param recursive - create missing parents and accept an existing directory.
 */
export async function mkdirSharedProject(path: string, recursive: boolean): Promise<void> {
  if (!requiresProjectUmask()) {
    await mkdir(path, { mode, recursive })
    return
  }
  if (recursive) {
    try { if ((await stat(path)).isDirectory()) return } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  const { stdout } = await exec(process.execPath, [...mkdirCommand, path, recursive ? 'parents' : 'leaf'], { env: {} })
  checkMkdir(stdout, path)
}
