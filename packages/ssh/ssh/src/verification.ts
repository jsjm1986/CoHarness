/** Single-use checkout and command admission for a dedicated verification helper. */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ConfinedArgv } from '@deepseek-ai/dsh-sandbox'
import { z } from 'zod'
import { MAX_BYTE_WRITE_BYTES, policySchema, spawnSchema } from './schemas.ts'
import { readVerificationIdentity } from './verification-identity.ts'
import { safeVerificationPath, VerificationRepository } from './verification-repository.ts'

const path = z.string().refine(safeVerificationPath)
const openSchema = z.object({
  commit: z.string(),
  changes: z.array(z.union([
    z.object({ path, sha256: z.null() }).strict(),
    z.object({ path, sha256: z.string().regex(/^[a-f0-9]{64}$/u), content: z.base64() }).strict(),
  ])).min(1).max(1024),
}).strict()
const empty = z.object({}).strict()

function verifiedContents(changes: z.infer<typeof openSchema>['changes']): Map<string, Buffer | null> {
  const files = new Map<string, Buffer | null>()
  let total = 0
  for (const change of changes) {
    if (files.has(change.path)) throw new Error('Duplicate verification path')
    if (change.sha256 === null) {
      files.set(change.path, null)
      continue
    }
    const bytes = Buffer.from(change.content, 'base64')
    total += bytes.byteLength
    if (total > MAX_BYTE_WRITE_BYTES || bytes.includes(0) || !Buffer.from(bytes.toString('utf8')).equals(bytes)
      || createHash('sha256').update(bytes).digest('hex') !== change.sha256) throw new Error('Invalid verification contents')
    files.set(change.path, bytes)
  }
  return files
}

/** One verification helper accepts one inspected commit, one upload and one fully confined process. */
export class VerificationCheckout {
  private readonly directory: string
  private readonly repository: VerificationRepository
  private pending: Promise<unknown> | undefined
  private commit: string | undefined
  private state: 'initial' | 'described' | 'opened' | 'wrapping' | 'wrapped' | 'consumed' | 'closed' = 'initial'
  private argv: readonly string[] | undefined
  private home: string | undefined

  constructor(
    private readonly ctx: Context, private readonly root: string, workspace: string, private readonly identity: string,
  ) {
    this.directory = join(root, 'verification')
    this.repository = new VerificationRepository(ctx, workspace)
  }

  private async prepare(method: string, raw: unknown, signal: AbortSignal) {
    if (method === 'verification.describe' && this.state === 'initial') {
      empty.parse(raw)
      // Select and probe the provider before accepting a byte. confine() wraps, but does not run, its input.
      const probe = await this.ctx.sandbox.confine(['true'], { mode: 'workspace-write', workspaceRoot: this.root }, signal)
      if (probe.enforcement !== 'full') throw new Error('Verification requires full sandbox enforcement')
      const commit = await this.repository.head(signal)
      this.commit = commit
      this.state = 'described'
      return { directory: this.directory, commit }
    }
    if (method !== 'verification.open' || this.state !== 'described') throw new Error('Unexpected verification operation')
    this.state = 'consumed'
    const { commit, changes } = openSchema.parse(raw)
    if (commit !== this.commit || await this.repository.head(signal) !== commit) throw new Error('Verification HEAD changed')
    const files = verifiedContents(changes)
    signal.throwIfAborted()
    await mkdir(this.directory, { mode: 0o700 })
    try {
      await this.repository.materialize(this.directory, commit, files, signal)
      this.home = await mkdtemp(join(this.directory, '.verification-home-'))
      signal.throwIfAborted()
      this.state = 'opened'
    } catch (error) {
      await rm(this.directory, { recursive: true, force: true })
      throw error
    }
    return null
  }

  /**
   * Reject unrelated SSH services and commands outside the exact verified process.
   * @param method - requested RPC.
   * @param raw - untrusted RPC arguments.
   * @param signal - helper lifetime and request cancellation.
   * @returns A handled reply, or undefined for admitted sandbox and process calls.
   */
  async admit(method: string, raw: unknown, signal: AbortSignal): Promise<unknown> {
    if (method === 'process.terminate' || method === 'process.done' || method === 'process.wait') return undefined
    if (await readVerificationIdentity() !== this.identity) throw new Error('SSH verification identity changed')
    signal.throwIfAborted()
    if (this.pending !== undefined || this.state === 'closed') throw new Error('Verification workspace unavailable')
    if (method === 'verification.describe' || method === 'verification.open') {
      this.pending = this.prepare(method, raw, signal)
      try { return await this.pending } finally { this.pending = undefined }
    }
    if (method === 'sandbox' && this.state === 'opened') {
      const { policy } = z.object({ policy: policySchema }).parse(raw)
      if (policy.mode !== 'workspace-write' || policy.workspaceRoot !== this.directory
        || policy.additionalWritableRoots !== undefined || policy.sessionId !== undefined) throw new Error('Unexpected verification policy')
      this.state = 'wrapping'
      return undefined
    }
    if (this.state === 'wrapped' && method === 'process.prepare') return undefined
    if (this.state === 'consumed' && method === 'process.start') return undefined
    throw new Error('Operation unavailable on a dedicated verification host')
  }

  /**
   * Match the exact sandbox-generated argv and keep the task's home and scratch files in this checkout.
   * @param raw - untrusted process admission request.
   * @returns one admitted invocation with helper-owned environment overrides.
   */
  command(raw: unknown): z.infer<typeof spawnSchema> {
    const request = spawnSchema.parse(raw)
    const { argv, cwd, env, stdio } = request
    const approved = this.argv
    const home = this.home
    if (this.state !== 'wrapped' || home === undefined || approved === undefined
      || approved.length !== argv.length || !approved.every((arg, index) => arg === argv[index])
      || cwd !== this.directory || env !== undefined || stdio?.stdin !== 'ignore' || stdio.control !== undefined
      || typeof stdio.stdout !== 'object' || typeof stdio.stderr !== 'object'
      || stdio.stdout.spill !== undefined || stdio.stderr.spill !== undefined) throw new Error('Unexpected verification command')
    this.state = 'consumed'
    const hidden = Object.fromEntries(Object.keys(process.env)
      .filter(name => /^(?:GIT_|SSH_|XDG_|NPM_CONFIG_|NODE_OPTIONS|PYTHONPATH)/iu.test(name)).map(name => [name, null]))
    return { ...request, env: { ...hidden, HOME: home, TMPDIR: home, TMP: home, TEMP: home } }
  }

  /**
   * Pin provider-generated command arguments after full sandbox admission.
   * @param facts - sandbox provider response.
   */
  confined(facts: ConfinedArgv): void {
    if (facts.enforcement !== 'full' || this.state !== 'wrapping') throw new Error('Verification requires full sandbox enforcement')
    this.argv = facts.argv
    this.state = 'wrapped'
  }

  /** Await pending file operations before removing the helper-owned directory. */
  async close(): Promise<void> {
    this.state = 'closed'
    await Promise.allSettled([this.pending])
    this.state = 'closed'
    await rm(this.directory, { recursive: true, force: true })
  }
}
