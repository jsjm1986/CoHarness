/** Export committed Git objects without checkout hooks, worktrees, filters or credential lookups. */
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { dirname, join, normalize, relative } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
// Bounded protocol for materializing an untrusted repository snapshot in a private helper process.
const MAX_TREE_BYTES = 16 * 1024 * 1024
const MAX_BLOB_BYTES = 32 * 1024 * 1024
const MAX_TREE_CONTENT = 512 * 1024 * 1024
const MAX_ENTRIES = 100_000

interface Entry {
  readonly id: string
  readonly path: string
  readonly size: number
  readonly executable: boolean
  readonly link: boolean
}

/**
 * Permit POSIX relative paths which cannot select Git internals or alias another normalized path.
 * @param path - manifest or Git path.
 * @returns Whether materialization can consider this relative name.
 */
export function safeVerificationPath(path: string): boolean {
  return Buffer.byteLength(path) <= 1024 && !/[\u0000-\u001f\u007f\\:\u202a-\u202e\u2066-\u2069]/u.test(path)
    && !path.split('/').some(part => part === '' || part === '.' || part === '..' || part.toLowerCase() === '.git')
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
}

function treeEntries(tree: Buffer): Entry[] {
  const rows = decode(tree).split('\0')
  if (rows.pop() !== '' || rows.length > MAX_ENTRIES) throw new Error('Unsupported verification tree')
  let size = 0
  return rows.map((row) => {
    const tab = row.indexOf('\t')
    const path = row.slice(tab + 1)
    const [mode, kind, id, length, extra] = row.slice(0, tab).split(/ +/u)
    const bytes = Number(length)
    if (tab < 0 || !safeVerificationPath(path) || kind !== 'blob' || extra !== undefined
      || id === undefined || !oid.test(id) || (mode !== '100644' && mode !== '100755' && mode !== '120000')
      || length === undefined || !/^\d+$/u.test(length)
      || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_BLOB_BYTES || (size += bytes) > MAX_TREE_CONTENT) {
      throw new Error('Unsupported verification tree entry or size')
    }
    return { path, size: bytes, id, executable: mode === '100755', link: mode === '120000' }
  })
}

/** Immutable committed contents of the administrator's prepared repository. */
export class VerificationRepository {
  constructor(private readonly ctx: Context, private readonly workspace: string) {}

  private async git(args: string[], maxBytes: number, signal: AbortSignal, input?: string): Promise<Buffer> {
    signal.throwIfAborted()
    const git = await this.ctx.subprocess.resolveExecutable('git', undefined, signal)
    const processEnv = Object.fromEntries(Object.keys(process.env).filter(key => key.startsWith('GIT_')).map(key => [key, undefined]))
    const child = await this.ctx.subprocess.spawn({
      argv: [git, '--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
        '--git-dir=' + join(this.workspace, '.git'), '--work-tree=' + this.workspace, ...args],
      cwd: this.workspace, signal, resourceOrigin: 'infrastructure', graceMs: 1000,
      env: {
        ...processEnv, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
        GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
      },
      stdio: { stdin: input === undefined ? 'ignore' : { data: input }, stdout: 'pipe', stderr: { maxBytes: 4096 } },
    })
    // The provider can report a startup failure before its stdout iterator settles.
    void child.done.catch(() => {})
    try {
      if (child.stdout === undefined) throw new Error('Verification Git output unavailable')
      const chunks: Buffer[] = []
      let total = 0
      for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
        signal.throwIfAborted()
        total += chunk.byteLength
        if (total > maxBytes) throw new Error('Verification repository output exceeds its limit')
        chunks.push(chunk)
      }
      if ((await child.done).exitCode !== 0) throw new Error('Cannot read the prepared verification repository')
      signal.throwIfAborted()
      return Buffer.concat(chunks)
    } finally {
      child.terminate()
      await child.waitForExit()
    }
  }

  /**
   * Resolve the prepared repository HEAD without reading dirty working files.
   * @param signal - request and helper lifetime.
   * @returns current immutable commit ID.
   */
  async head(signal: AbortSignal): Promise<string> {
    const head = decode(await this.git(['rev-parse', '--verify', 'HEAD^{commit}'], 65, signal)).trimEnd()
    if (!oid.test(head)) throw new Error('Invalid verification HEAD')
    return head
  }

  /**
   * Write a new tree, never changing the source index or repository.
   * @param directory - empty, private, per-connection root.
   * @param commit - immutable object id matching the reviewed HEAD.
   * @param changes - selected UTF-8 bytes or explicit deletions.
   * @param signal - helper lifetime and request cancellation.
   */
  async materialize(directory: string, commit: string, changes: ReadonlyMap<string, Buffer | null>, signal: AbortSignal): Promise<void> {
    const entries = treeEntries(await this.git(['ls-tree', '-rlz', commit], MAX_TREE_BYTES, signal))
    const files = new Set<string>()
    const links = new Map<string, string>()
    const write = async (path: string, data: Buffer, executable: boolean) => {
      signal.throwIfAborted()
      const output = join(directory, path)
      await mkdir(dirname(output), { recursive: true, mode: 0o700 })
      await writeFile(output, data, { flag: 'wx', mode: executable ? 0o700 : 0o600, signal })
      files.add(path)
    }
    const executable = new Set(entries.filter(entry => entry.executable).map(entry => entry.path))
    for (const [path, data] of changes) if (data !== null) await write(path, data, executable.has(path))
    let batch: Entry[] = []
    let size = 0
    const emit = async () => {
      const input = batch.map(entry => entry.id + '\n').join('')
      const data = await this.git(['cat-file', '--batch'], size + batch.length * 96, signal, input)
      let offset = 0
      for (const entry of batch) {
        const header = entry.id + ' blob ' + String(entry.size) + '\n'
        if (data.toString('utf8', offset, offset + header.length) !== header) throw new Error('Unexpected Git object')
        offset += header.length
        const bytes = data.subarray(offset, offset + entry.size)
        offset += entry.size
        if (data[offset++] !== 10) throw new Error('Incomplete Git object')
        if (entry.link) links.set(entry.path, decode(bytes))
        else await write(entry.path, bytes, entry.executable)
      }
      if (offset !== data.length) throw new Error('Unexpected Git object data')
      size = 0
      batch = []
    }
    for (const entry of entries) {
      if (changes.has(entry.path)) continue
      if (batch.length >= 1024 || size + entry.size > MAX_BLOB_BYTES) await emit()
      size += entry.size
      batch.push(entry)
    }
    if (batch.length !== 0) await emit()
    // Links are last, and may refer only to an already materialized, regular file.
    for (const [path, target] of links) {
      signal.throwIfAborted()
      const destination = normalize(join(dirname(path), target))
      if (target.startsWith('/') || target.includes('\0') || !files.has(destination)) throw new Error('Unsupported verification symlink')
      const output = join(directory, path)
      await mkdir(dirname(output), { recursive: true, mode: 0o700 })
      await symlink(relative(dirname(path), destination), output)
    }
  }
}
