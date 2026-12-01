/** Build the native Linux project Runtime supervisor for an operator to install. */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, rename, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

if (process.platform !== 'linux') throw new Error('The project Runtime supervisor requires Linux kernel headers.')
const root = resolve(import.meta.dirname, '..')
const output = join(root, 'libexec')
await mkdir(output, { recursive: true, mode: 0o755 })
const temporary = join(output, `.runtime-supervisor-${randomUUID()}`)
try {
  await promisify(execFile)('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', '-static',
    join(root, 'deploy/runtime-supervisor.c'), '-o', temporary])
  await chmod(temporary, 0o755)
  await rename(temporary, join(output, 'hgw-runtime-supervisor'))
} finally {
  await rm(temporary, { force: true })
}
