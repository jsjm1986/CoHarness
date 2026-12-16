/** Private POSIX SSH helper; filesystem and process effects use the installed local providers. */
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import type { Readable, Writable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { FsError, type FsTarget, type FsWriteIntent, type FsVersion } from '@deepseek-ai/dsh-fs'
import { SandboxedFileSystem } from '@deepseek-ai/dsh-fs-sandbox'
import type {} from '@deepseek-ai/dsh-subprocess'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import type { SandboxExecutionPolicy, SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import { z } from 'zod'
import { SshRpcPeer, RemoteOperationError, SSH_MAX_PROCESS_HANDLES, SSH_MAX_TEXT_STREAMS, SSH_PROTOCOL_VERSION } from './protocol.ts'
import { VerificationCheckout } from './verification.ts'
import { readVerificationIdentity } from './verification-identity.ts'
import { RemoteProcesses } from './helper-processes.ts'
import { MAX_BYTE_WRITE_BYTES, hunkSchema, moveOptionsSchema, versionGuardSchema, editSchema, environmentSchema, intentSchema, pathInspectionRequestSchema, policySchema, processIdSchema, remotePath, targetSchema, textStreamIdSchema } from './schemas.ts'
import type { SshTextStreamId } from './schemas.ts'

const MAX_FRAME_BYTES = 64 * 1024 * 1024
const MAX_TEXT_BYTES = 8 * 1024 * 1024
const object = z.object({}).strict()
const processIdRequest = z.object({ id: processIdSchema }).strict()
const textStreamIdRequest = z.object({ id: textStreamIdSchema }).strict()

async function services() {
  const ctx = new Context()
  const fibers = [await ctx.plugin(SessionProjectionRegistry)]
  fibers.push(await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: process.cwd() }))
  fibers.push(await ctx.plugin(SandboxedFileSystem, { cwd: process.cwd() }))
  fibers.push(await ctx.plugin(LocalSubprocessRuntime))
  fibers.push(await ctx.plugin(LocalSandboxProvider))
  return { ctx, close: async () => { for (const fiber of fibers.reverse()) await fiber.dispose() } }
}

/** The private helper's authenticated transport and process lifetime. */
export interface HelperTransport {
  /** Authenticated request bytes from OpenSSH. */
  input: Readable
  /** Responses carried only by OpenSSH exec stdout. */
  output: Writable
  /** Installed entry whose digest is compared by the client. */
  entryPath: string
  /** Whether the installed entry includes its own Node and worker runtime. */
  kind: 'node-script' | 'executable'
  /** Process termination joins the same cleanup as transport loss. */
  signal: AbortSignal
}

interface TextIterator {
  iterator: AsyncIterator<string>
  controller: AbortController
  claim?: NodeJS.Timeout
  closing?: Promise<void>
}

/**
 * Run a helper until its channel closes or its client lease expires.
 * @param transport - private process streams, entry identity, and cancellation.
 * @returns Completion after text streams settle, processes stop, providers dispose and the private root is removed.
 * @throws On cleanup failure; unconfirmed process cleanup retains its providers and private evidence.
 */
export async function runSshHelper(transport: HelperTransport): Promise<void> {
  if (process.platform !== 'linux' && process.platform !== 'darwin') throw new Error('SSH helper requires a POSIX host')
  transport.signal.throwIfAborted()
  const runtime = await services()
  const { ctx } = runtime
  const root = await mkdtemp('/tmp/dsh-ssh-')
  const processes = new RemoteProcesses(ctx, root, SSH_MAX_PROCESS_HANDLES, 30_000)
  const lifetime = new AbortController()
  const iterators = new Map<SshTextStreamId, TextIterator>()
  const textStreamWork = new Set<Promise<unknown>>()
  function trackTextStreamWork<T>(operation: () => Promise<T>): Promise<T> {
    const task = Promise.resolve().then(operation)
    textStreamWork.add(task)
    const settled = (): void => { textStreamWork.delete(task) }
    void task.then(settled, settled)
    return task
  }
  function closeIterator(id: SshTextStreamId, record: TextIterator, reason: unknown): Promise<void> {
    record.closing ??= trackTextStreamWork(async () => {
      clearTimeout(record.claim)
      record.controller.abort(reason)
      try { await record.iterator.return?.() }
      finally { iterators.delete(id) }
    })
    return record.closing
  }
  let lease: NodeJS.Timeout | undefined
  let leaseMs = 30_000
  let initialized = false
  let initializing = false
  let verification: VerificationCheckout | undefined
  let workspace = process.cwd()
  let streamTransport: 'tcp' | undefined
  let cleanup: Promise<void> | undefined
  const close = (): Promise<void> => {
    if (cleanup !== undefined) return cleanup
    cleanup = Promise.resolve().then(async () => {
      for (const [id, record] of iterators) void closeIterator(id, record, lifetime.signal.reason)
      await Promise.allSettled(textStreamWork)
      await processes.close()
      await verification?.close()
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    }).catch((error: unknown) => { cleanup = undefined; throw error })
    if (lease !== undefined) clearTimeout(lease)
    lifetime.abort(new Error('SSH helper is closing'))
    return cleanup
  }
  const touchLease = (): void => {
    if (lease !== undefined) clearTimeout(lease)
    lease = setTimeout(() => { peer.close(new Error('SSH helper client lease expired')) }, leaseMs)
  }
  const policy = async (raw: unknown, signal: AbortSignal): Promise<SandboxExecutionPolicy> => {
    const parsed = policySchema.parse(raw)
    const { sessionId, additionalWritableRoots: additional, ...fields } = parsed
    const target = await ctx.fs.resolve(parsed.workspaceRoot, { signal })
    return {
      ...fields,
      workspaceRoot: ctx.fs.processPath(target),
      ...additional === undefined ? {} : { additionalWritableRoots: additional },
      ...sessionId === undefined ? {} : { sessionId: brandString<NonNullable<SandboxExecutionPolicy['sessionId']>>(sessionId) },
    }
  }
  const asTarget = (raw: unknown): FsTarget => targetSchema.parse(raw) as FsTarget
  const peer = new SshRpcPeer(transport.input, transport.output, MAX_FRAME_BYTES, 128, async (method, raw, requestSignal) => {
    const signal = AbortSignal.any([requestSignal, lifetime.signal])
    if (method === 'hello') {
      if (initialized || initializing) throw new Error('SSH helper handshake already completed')
      const input = z.object({
        protocol: z.literal(SSH_PROTOCOL_VERSION), workspace: remotePath, leaseMs: z.number().int().min(3000).max(600_000),
        bootstrapPath: remotePath.optional(), verificationId: z.uuid().optional(),
        streamTransport: z.literal('tcp').optional(),
      }).strict().parse(raw)
      if (transport.kind === 'executable' && input.bootstrapPath !== undefined) throw new Error('Executable SSH helper uses its embedded PTC bootstrap')
      initializing = true
      try {
        const marker = await readVerificationIdentity()
        if (marker !== input.verificationId) throw new Error('SSH verification machine identity was not confirmed')
        workspace = ctx.fs.processPath(await ctx.fs.resolve(input.workspace, { signal }))
        signal.throwIfAborted()
        if (marker !== undefined) verification = new VerificationCheckout(ctx, root, workspace, marker)
      } finally { initializing = false }
      leaseMs = input.leaseMs
      streamTransport = input.streamTransport
      initialized = true
      touchLease()
      return {
        protocol: SSH_PROTOCOL_VERSION, hash: createHash('sha256').update(readFileSync(transport.entryPath)).digest('hex'),
        ...streamTransport === undefined ? {} : { streamTransport },
        ...input.verificationId === undefined ? {} : { verificationId: input.verificationId },
        kind: transport.kind, platform: process.platform, nodeVersion: process.version, executable: process.execPath, root, workspace,
        ...(input.bootstrapPath === undefined ? {} : { bootstrapHash: createHash('sha256').update(readFileSync(input.bootstrapPath)).digest('hex') }),
      }
    }
    if (!initialized) throw new Error('SSH helper is not accepting operations')
    if (method === 'close') { object.parse(raw); await close(); return null }
    if (lifetime.signal.aborted) throw new Error('SSH helper is not accepting operations')
    if (method === 'heartbeat') { object.parse(raw); touchLease(); return null }
    if (verification !== undefined) {
      if (method === 'verification.close') {
        object.parse(raw)
        await processes.close()
        await verification.close()
        return null
      }
      const response = await verification.admit(method, raw, signal)
      if (response !== undefined) return response
    }
    if (method === 'process.prepare') return processes.prepare(verification === undefined ? raw : verification.command(raw), streamTransport)
    if (method === 'process.start') return processes.start(processIdRequest.parse(raw).id, signal)
    if (method === 'process.done') return processes.done(processIdRequest.parse(raw).id)
    if (method === 'process.wait') return processes.wait(processIdRequest.parse(raw).id, signal)
    if (method === 'process.terminate') { await processes.terminate(processIdRequest.parse(raw).id); return null }
    if (method === 'terminal.environment') { object.parse(raw); return ctx.subprocess.terminalEnvironment(signal) }
    if (method === 'terminal.resize') {
      const input = z.object({
        id: processIdSchema, cols: z.number().int().positive(), rows: z.number().int().positive(),
      }).strict().parse(raw)
      await processes.resizeTerminal(input.id, input.cols, input.rows)
      return null
    }
    if (method === 'terminal.write' || method === 'terminal.inspect' || method === 'terminal.activity' || method === 'terminal.signal') {
      const input = z.object({ id: processIdSchema, value: z.string().optional() }).strict().parse(raw)
      return processes.terminal(input.id, method === 'terminal.write' ? 'write' : method === 'terminal.inspect' ? 'inspect' : method === 'terminal.activity' ? 'activity' : 'signal', input.value)
    }
    if (method === 'executable') {
      const input = z.object({ command: z.string(), env: environmentSchema.optional() }).strict().parse(raw)
      const env = input.env === undefined ? undefined : Object.fromEntries(
        Object.entries(input.env).filter((entry): entry is [string, string] => entry[1] !== null),
      )
      try {
        return await ctx.subprocess.resolveExecutable(input.command, env, signal)
      } catch (error) {
        if (typeof error === 'object' && error !== null
          && 'name' in error && error.name === 'SubprocessExecutableNotFoundError'
          && 'message' in error && typeof error.message === 'string') {
          throw new RemoteOperationError(error.message, 'SUBPROCESS_EXECUTABLE_NOT_FOUND')
        }
        throw error
      }
    }
    if (method === 'sandbox') {
      const input = z.object({ argv: z.array(z.string()).min(1), policy: policySchema }).strict().parse(raw)
      const resolved = await policy(input.policy, signal)
      if (resolved.mode === 'danger-full-access') throw new Error('Unconfined argv does not need a sandbox wrapper')
      const facts = await ctx.sandbox.confine(input.argv, resolved as SandboxPolicy, signal)
      verification?.confined(facts)
      return facts
    }
    if (method === 'fs.resolve' || method === 'fs.lstat') {
      const input = z.object({ path: z.string(), cwd: remotePath.optional() }).strict().parse(raw)
      return method === 'fs.resolve' ? ctx.fs.resolve(input.path, { cwd: input.cwd ?? workspace, signal }) : await ctx.fs.lstat(input.path, { cwd: input.cwd ?? workspace }, signal) ?? null
    }
    if (method === 'fs.list') {
      const input = z.object({ target: targetSchema, maxEntries: z.number().int().nonnegative().optional() }).strict().parse(raw)
      return ctx.fs.listDir(asTarget(input.target), signal, input.maxEntries)
    }
    if (method === 'fs.inspectPath') {
      const { target, path, cwd } = pathInspectionRequestSchema.parse(raw)
      return ctx.fs.inspectPath(target as FsTarget, path, cwd, signal)
    }
    if (method === 'fs.stat' || method === 'fs.readText' || method === 'fs.stream') {
      const input = z.object({ target: targetSchema, ...(method === 'fs.stream' ? { expectedVersion: z.string().optional() } : {}) }).strict().parse(raw)
      const target = asTarget(input.target)
      if (method === 'fs.stat') return await ctx.fs.stat(target, signal) ?? null
      if (method === 'fs.stream') return trackTextStreamWork(async () => {
        signal.throwIfAborted()
        if (iterators.size >= SSH_MAX_TEXT_STREAMS) throw new Error('SSH text stream limit reached')
        const controller = new AbortController()
        const stream = await ctx.fs.streamText(
          target, AbortSignal.any([signal, controller.signal]), input.expectedVersion as FsVersion | undefined,
        )
        const iterator = stream[Symbol.asyncIterator]()
        try {
          signal.throwIfAborted()
          if (iterators.size >= SSH_MAX_TEXT_STREAMS) throw new Error('SSH text stream limit reached')
          const id = randomUUID() as SshTextStreamId
          const record: TextIterator = { iterator, controller }
          record.claim = setTimeout(() => {
            void closeIterator(id, record, new Error('SSH text stream was not claimed')).catch(() => {
              // The claim expired without a caller to receive the provider's close error.
            })
          }, leaseMs).unref()
          iterators.set(id, record)
          return id
        } catch (error) {
          controller.abort(error)
          await iterator.return?.()
          throw error
        }
      })
      return trackTextStreamWork(async () => {
        signal.throwIfAborted()
        const stream = await ctx.fs.streamText(target, signal)
        let text = ''
        let bytes = 0
        for await (const chunk of stream) {
          signal.throwIfAborted()
          bytes += Buffer.byteLength(chunk)
          if (bytes > MAX_TEXT_BYTES) throw new FsError('SSH whole-text transfer exceeds its bounded frame budget; use streaming', 'FS_TOO_LARGE')
          text += chunk
        }
        return text
      })
    }
    if (method === 'fs.next' || method === 'fs.streamClose') {
      const { id } = textStreamIdRequest.parse(raw)
      const record = iterators.get(id)
      if (record === undefined) throw new Error('Unknown SSH text stream')
      if (method === 'fs.streamClose') {
        await closeIterator(id, record, new Error('SSH text stream closed'))
        return null
      }
      return trackTextStreamWork(async () => {
        if (record.closing !== undefined) throw new Error('Unknown SSH text stream')
        clearTimeout(record.claim)
        const abort = (): void => { record.controller.abort(signal.reason) }
        signal.addEventListener('abort', abort, { once: true })
        try {
          signal.throwIfAborted()
          const next = await record.iterator.next()
          if (next.done && iterators.get(id)?.closing === undefined) {
            record.closing = Promise.resolve()
            iterators.delete(id)
          }
          return { done: next.done ?? false, value: next.done ? '' : next.value }
        } catch (error) {
          await closeIterator(id, record, error)
          throw error
        } finally { signal.removeEventListener('abort', abort) }
      })
    }
    if (method === 'fs.readBytes' || method === 'fs.readRange') {
      const input = z.object({
        target: targetSchema, maxBytes: z.number().int().nonnegative().optional(),
        offset: z.number().int().nonnegative().optional(), length: z.number().int().nonnegative().optional(),
        ...(method === 'fs.readRange' ? { expectedVersion: z.string().optional() } : {}),
      }).strict().parse(raw)
      const target = asTarget(input.target)
      const bytes = method === 'fs.readBytes'
        ? await ctx.fs.readBytes(target, signal, Math.min(z.number().int().nonnegative().parse(input.maxBytes), MAX_TEXT_BYTES))
        : await ctx.fs.readByteRange(target, {
          offset: z.number().int().nonnegative().parse(input.offset),
          ...(input.expectedVersion === undefined ? {} : { expectedVersion: input.expectedVersion as FsVersion }),
          length: z.number().int().nonnegative().max(MAX_TEXT_BYTES).parse(input.length),
        }, signal)
      return Buffer.from(bytes).toString('base64')
    }
    if (method === 'fs.writeBytes') {
      const input = z.object({
        target: targetSchema, data: z.base64(), expected: intentSchema.optional(), policy: policySchema,
      }).strict().parse(raw)
      const bytes = Buffer.from(input.data, 'base64')
      if (bytes.byteLength > MAX_BYTE_WRITE_BYTES) {
        throw new FsError('SSH byte write exceeds the 8 MiB limit', 'FS_TOO_LARGE')
      }
      const resolved = await policy(input.policy, signal)
      return await ctx.fs.writeBytes(
        asTarget(input.target), bytes,
        input.expected === undefined ? undefined : intentSchema.parse(input.expected) as FsWriteIntent, signal, resolved,
      )
    }
    if (method === 'fs.write' || method === 'fs.edit') {
      const input = z.object({
        target: targetSchema, content: z.string().optional(), edit: editSchema.optional(),
        expected: z.union([intentSchema, z.object({ version: z.string() }).strict()]).optional(), policy: policySchema,
      }).strict().parse(raw)
      const target = asTarget(input.target)
      const resolved = await policy(input.policy, signal)
      if (method === 'fs.write') return ctx.fs.writeText(
        target, z.string().parse(input.content),
        input.expected === undefined ? undefined : intentSchema.parse(input.expected) as FsWriteIntent, signal, resolved,
      )
      return ctx.fs.editText(
        target, editSchema.parse(input.edit),
        input.expected === undefined
          ? undefined : z.object({ version: z.string() }).strict().parse(input.expected) as { version: FsVersion },
        signal, resolved,
      )
    }
    if (method === 'fs.patch' || method === 'fs.delete') {
      const schema = z.object({ target: targetSchema, expected: versionGuardSchema.optional(), policy: policySchema }).strict()
      if (method === 'fs.patch') {
        const input = schema.extend({ hunks: z.array(hunkSchema) }).parse(raw)
        return ctx.fs.patchText(asTarget(input.target), input.hunks,
          input.expected as { version: FsVersion } | undefined, signal, await policy(input.policy, signal))
      }
      const input = schema.parse(raw)
      return ctx.fs.deleteFile(asTarget(input.target), input.expected as { version: FsVersion } | undefined,
        signal, await policy(input.policy, signal))
    }
    if (method === 'fs.move') {
      const input = z.object({
        source: targetSchema, destination: targetSchema, options: moveOptionsSchema, policy: policySchema,
      }).strict().parse(raw)
      const { hunks, expectedSource, expectedDestination } = input.options
      return ctx.fs.moveFile(asTarget(input.source), asTarget(input.destination), {
        ...(hunks === undefined ? {} : { hunks }),
        ...(expectedSource === undefined ? {} : { expectedSource: { version: expectedSource.version as FsVersion } }),
        ...(expectedDestination === undefined ? {} : { expectedDestination: expectedDestination as FsWriteIntent }),
      }, signal, await policy(input.policy, signal))
    }
    throw new Error(`Unknown SSH helper operation: ${method}`)
  })
  const closed = Promise.withResolvers<undefined>()
  peer.once('closed', () => {
    void close().catch(() => {})
    closed.resolve(undefined)
  })
  const onAbort = (): void => { peer.close(new Error('SSH helper transport was terminated')) }
  transport.signal.addEventListener('abort', onAbort, { once: true })
  if (transport.signal.aborted) onAbort()
  else touchLease()
  try { await closed.promise; await close() }
  finally { transport.signal.removeEventListener('abort', onAbort) }

}
