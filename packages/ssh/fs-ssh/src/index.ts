/** Filesystem provider preserving remote identities and helper-owned atomic mutations. */
import { posix } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { FS_ERROR_CODES, FileSystem, FsError } from '@deepseek-ai/dsh-fs'
import type { FsDeleteOutcome, FsMoveOutcome, FsDirEntry, FsEditOutcome, FsEditRequest, FsErrorCode, FsInfo, FsPathInfo, FsPathInspection, FsTarget, FsVersion, FsWriteIntent, FsWriteBytesOutcome, FsWriteOutcome } from '@deepseek-ai/dsh-fs'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-ssh'
import { RemoteOperationError } from '@deepseek-ai/dsh-ssh/protocol'
import { MAX_BYTE_WRITE_BYTES, writeBytesResultSchema, deleteResultSchema, moveResultSchema, editResultSchema, entriesSchema, infoSchema, pathInfoSchema, pathInspectionSchema, targetSchema, textStreamIdSchema, writeResultSchema } from '@deepseek-ai/dsh-ssh/schemas'
import type { SshTextStreamId } from '@deepseek-ai/dsh-ssh/schemas'
import { z } from 'zod'

const errorCodes = new Set<string>(FS_ERROR_CODES)

const utf8 = new TextEncoder()

/**
 * Serialize one remote absolute path into `file:` URI form. The execution
 * world is POSIX on every SSH target, so percent-encoding follows the URL
 * path rules Node's `pathToFileURL` applies on a POSIX host — never the
 * host's separator or drive-letter rules.
 */
function posixFileUrl(path: string): string {
  let out = 'file://'
  for (const char of path) {
    const code = char.codePointAt(0) as number
    if (code < 0x21 || code > 0x7a || '"#%<>?[\\]^`'.includes(char)) {
      for (const byte of utf8.encode(char)) out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
    } else {
      out += char
    }
  }
  return out
}

/** Remote filesystem paired with the SSH subprocess and sandbox providers. */
export class SshFileSystem extends FileSystem {
  static inject = ['ssh', 'sandboxPolicy']
  private readonly lifetime = new AbortController()
  private readonly active = new Map<SshTextStreamId, () => Promise<void>>()

  constructor(ctx: Context) {
    super(ctx)
    const release = ctx.ssh.retainConsumer(async () => {
      this.lifetime.abort(new Error('SSH filesystem provider is closing'))
      await Promise.allSettled([...this.active.values()].map(close => close()))
    })
    ctx.effect(() => release, 'SSH filesystem streams')
  }

  override get sandboxMode(): SandboxMode { return this.ctx.sandboxPolicy.defaultMode }

  override async resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    return await this.call('fs.resolve', { path, cwd: opts?.cwd }, targetSchema, opts?.signal) as FsTarget
  }

  override processPath(target: FsTarget): string { return String(target.targetKey) }

  override fileUrl(target: FsTarget): string {
    return posixFileUrl(this.processPath(target))
  }

  override contains(parent: FsTarget, child: FsTarget): boolean {
    const path = posix.relative(this.processPath(parent), this.processPath(child))
    return path === '' || (!path.startsWith('../') && path !== '..' && !posix.isAbsolute(path))
  }

  override async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    return await this.call('fs.stat', { target }, infoSchema.nullable(), signal) as FsInfo | null ?? undefined
  }

  override async lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
    return await this.call('fs.lstat', { path, cwd: opts?.cwd }, pathInfoSchema.nullable(), signal) as FsPathInfo | null ?? undefined
  }

  override async inspectPath(target: FsTarget, path: string, cwd: string, signal?: AbortSignal): Promise<FsPathInspection> {
    return await this.call('fs.inspectPath', { target, path, cwd }, pathInspectionSchema, signal) as FsPathInspection
  }

  override readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    return this.call('fs.readText', { target }, z.string(), signal)
  }

  /** Reserve the remote iterator on first pull; unread iterables retain no helper handle. */
  override streamText(target: FsTarget, signal?: AbortSignal, expectedVersion?: FsVersion): Promise<AsyncIterable<string>> {
    const call = this.call.bind(this)
    const active = this.active
    const lifetime = signal === undefined ? this.lifetime.signal : AbortSignal.any([signal, this.lifetime.signal])
    return Promise.resolve((async function* () {
      lifetime.throwIfAborted()
      const id = await call('fs.stream', { target, ...(expectedVersion === undefined ? {} : { expectedVersion }) }, textStreamIdSchema, lifetime)
      let closing: Promise<void> | undefined
      const close = (): Promise<void> => closing ??= call('fs.streamClose', { id }, z.null()).then(() => undefined, () => {
        // The helper may already have closed the iterator on a cancelled read.
      }).finally(() => { active.delete(id) })
      active.set(id, close)
      let ended = false
      try {
        while (!ended) {
          lifetime.throwIfAborted()
          const next = await call('fs.next', { id }, z.object({ done: z.boolean(), value: z.string() }).strict(), lifetime)
          ended = next.done
          if (ended) active.delete(id)
          if (next.value.length > 0) yield next.value
        }
      } finally {
        if (!ended) await close()
      }
    })())
  }

  override async readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    return Buffer.from(await this.call('fs.readBytes', { target, maxBytes }, z.base64(), signal), 'base64')
  }

  override async readByteRange(
    target: FsTarget, range: { offset: number; length: number; expectedVersion?: FsVersion }, signal?: AbortSignal,
  ): Promise<Uint8Array> {
    return Buffer.from(await this.call('fs.readRange', { target, ...range }, z.base64(), signal), 'base64')
  }

  override async listDir(target: FsTarget, signal?: AbortSignal, maxEntries?: number): Promise<FsDirEntry[]> {
    return await this.call('fs.list', { target, ...(maxEntries === undefined ? {} : { maxEntries }) }, entriesSchema, signal) as FsDirEntry[]
  }

  override async writeText(
    target: FsTarget, content: string, expected?: FsWriteIntent, signal?: AbortSignal, sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteOutcome> {
    const policy = sandboxPolicy ?? this.ctx.sandboxPolicy.resolve()
    return await this.call('fs.write', { target, content, expected, policy }, writeResultSchema, signal) as FsWriteOutcome
  }

  override async writeBytes(
    target: FsTarget, data: Uint8Array, expected?: FsWriteIntent, signal?: AbortSignal, sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteBytesOutcome> {
    // Checked before encoding: an oversized payload would otherwise fail at the transport frame as FS_IO_ERROR.
    if (data.byteLength > MAX_BYTE_WRITE_BYTES) throw new FsError('SSH byte write exceeds the 8 MiB limit', 'FS_TOO_LARGE')
    const policy = sandboxPolicy ?? this.ctx.sandboxPolicy.resolve()
    const content = Buffer.from(data).toString('base64')
    return await this.call('fs.writeBytes', { target, data: content, expected, policy }, writeBytesResultSchema, signal) as FsWriteBytesOutcome
  }

  override async editText(
    target: FsTarget, edit: FsEditRequest, expected?: { version: FsVersion },
    signal?: AbortSignal, sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    const policy = sandboxPolicy ?? this.ctx.sandboxPolicy.resolve()
    return await this.call('fs.edit', { target, edit, expected, policy }, editResultSchema, signal) as FsEditOutcome
  }

  override async patchText(
    target: FsTarget, hunks: Parameters<FileSystem['patchText']>[1], expected?: { version: FsVersion },
    signal?: AbortSignal, sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    const policy = sandboxPolicy ?? this.ctx.sandboxPolicy.resolve()
    return await this.call('fs.patch', { target, hunks, expected, policy }, editResultSchema, signal) as FsEditOutcome
  }

  override async deleteFile(
    target: FsTarget, expected?: { version: FsVersion }, signal?: AbortSignal, sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsDeleteOutcome> {
    const policy = sandboxPolicy ?? this.ctx.sandboxPolicy.resolve()
    return this.call('fs.delete', { target, expected, policy }, deleteResultSchema, signal)
  }

  override async moveFile(
    source: FsTarget, destination: FsTarget, options: Parameters<FileSystem['moveFile']>[2],
    signal?: AbortSignal, sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsMoveOutcome> {
    const policy = sandboxPolicy ?? this.ctx.sandboxPolicy.resolve()
    return await this.call('fs.move', { source, destination, options, policy }, moveResultSchema, signal) as FsMoveOutcome
  }

  private async call<T>(method: string, params: unknown, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
    try { return await this.ctx.ssh.request(method, params, schema, signal) } catch (error) {
      if (error instanceof RemoteOperationError && error.code !== undefined && errorCodes.has(error.code)) {
        throw new FsError(error.message, error.code as FsErrorCode, { cause: error })
      }
      throw new FsError(error instanceof Error ? error.message : String(error), signal?.aborted ? 'FS_ABORTED' : 'FS_IO_ERROR', { cause: error })
    }
  }
}

export default SshFileSystem
