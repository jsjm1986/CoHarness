/** Select Session-owned changes without contacting the verification machine. @module */
import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { type Context, symbols } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { environmentForAgent } from '@deepseek-ai/dsh-agent-preset-registry'
import type { FileSystem, FsObservation, FsTargetKey } from '@deepseek-ai/dsh-fs'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-ssh'
import { ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace-changes'
import { z } from 'zod'

/** Administrator bounds on an approved, single-use transfer. */
export interface VerificationLimits {
  readonly maxFiles: number
  readonly maxFileBytes: number
  readonly maxTotalBytes: number
}

/** One immutable selection, bound to one helper's private workspace and one reviewed commit. */
export interface VerificationWorkspace {
  /** Inspect only the destination repository identity, before requesting transfer permission. */
  describe(remote: Context, signal: AbortSignal): Promise<{ manifest: string; directory: string }>
  /** Recheck the approved bytes before sending them to that same helper. */
  open(remote: Context, signal: AbortSignal): Promise<void>
  /** Retire the helper-owned workspace before disconnecting. */
  close(remote: Context): Promise<void>
}

interface Evidence {
  readonly observation: FsObservation
  readonly seq: number
}

type Change = { path: string; sha256: null } | { path: string; sha256: string; content: string }

const sources = new WeakMap<Context, WeakMap<Session, Map<FsTargetKey, Evidence>>>()

// Cordis may wrap the same service on every lookup. Keep using the caller-bound
// proxy for operations and compare only the underlying provider for continuity.
function provider(value: object | undefined): object | undefined {
  return (value as { [symbols.original]?: object } | undefined)?.[symbols.original] ?? value
}

const descriptor = z.object({
  commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  directory: z.string().min(1),
}).strict()

/**
 * Follow confirmed filesystem effects of this plugin's own Session tools and request immutable end-of-turn hashes.
 * @param ctx - active verification plugin. Its unload removes both registrations.
 */
export function installVerificationSources(ctx: Context): void {
  const live = new WeakMap<Session, Map<FsTargetKey, Evidence>>()
  ctx.effect(() => {
    sources.set(ctx, live)
    return () => { if (sources.get(ctx) === live) sources.delete(ctx) }
  }, 'verification source lifetime')
  const writers = new WeakMap<object, Session>()
  ctx.on('tools/pre-execute', (execution, next) => {
    if (execution.agent !== undefined && ['write', 'edit', 'apply_patch'].includes(execution.name)) {
      writers.set(execution, execution.agent.session)
    }
    return next()
  })
  ctx.on('fs/observed', (target, observation, actor) => {
    const session = actor === undefined ? undefined : writers.get(actor)
    if (session === undefined) return
    const records = live.get(session) ?? new Map<FsTargetKey, Evidence>()
    records.set(target.targetKey, { observation, seq: session.seq })
    live.set(session, records)
  })
  ctx.on('session/disposed', (session) => { live.delete(session) })
  ctx.inject(['workspaceChanges'], (scope) => {
    const enable = scope.workspaceChanges.enableVerification?.bind(scope.workspaceChanges)
    if (enable !== undefined) scope.effect(() => enable(), 'verification change fingerprints')
  })
}

function checkedPath(path: string): string {
  const forbidden = /^(?:\.git|\.ssh|\.gnupg|\.aws|\.config|\.kube|\.docker|\.npmrc|\.netrc|\.pypirc|\.env(?:\..*)?)$/iu
  const secret = /^(?:id_(?:rsa|dsa|ecdsa|ed25519).*|credentials(?:\..*)?|.*\.(?:p12|pfx|key|pem))$/iu
  if (Buffer.byteLength(path) > 1024 || /[\u0000-\u001f\u007f\\:\u202a-\u202e\u2066-\u2069]/u.test(path)
    || path.split('/').some(part => part === '' || part === '.' || part === '..' || forbidden.test(part) || secret.test(part))) {
    throw new ToolArgsError(['Select only non-sensitive project-relative file paths.'])
  }
  return path
}

function sourceFiles(ctx: Context, agent: Agent): FileSystem {
  const fs = agent.session.header.sshTarget === undefined ? ctx.get('fs') : environmentForAgent(ctx, agent, 'fs')
  if (fs === undefined) throw new ToolContextUnavailableError('The source Session filesystem is unavailable.')
  return fs
}

async function history(ctx: Context, session: Session, cwd: string, paths: readonly string[], signal: AbortSignal) {
  const service = ctx.get('workspaceChanges')
  const known = new Map<string, { seq: number; sha256: string | null | undefined }>()
  if (service?.verification === undefined) return known
  const log = session.readonlyView()
  const remaining = new Set(paths)
  for (const event of log.snapshotEvents(log.inheritedEventCount).toReversed()) {
    if (remaining.size === 0) break
    if (event.type !== 'workspace/changes') continue
    if (event.data.reviewId === undefined || event.data.incomplete === true) break
    const position = { createdAt: session.header.createdAt, seq: event.seq, time: event.time }
    const review = await service.verification(session.id, event.data.reviewId, position, signal)
    if (provider(service) !== provider(ctx.get('workspaceChanges'))) throw new Error('Workspace review service changed during selection.')
    if (review === undefined || review.cwd !== cwd) break
    for (const file of review.files) {
      if (remaining.delete(file.path)) known.set(file.path, { seq: event.seq, sha256: file.sha256 })
    }
  }
  return known
}

async function selectedChanges(
  ctx: Context, agent: Agent, paths: readonly string[], limits: VerificationLimits, signal: AbortSignal,
): Promise<Change[]> {
  const { session } = agent
  const { cwd } = session.header
  if (cwd === undefined) throw new ToolContextUnavailableError('Verification requires a Session project directory.')
  const currentDirectory = ctx.get('workingDirectory')?.get(session)
  if (currentDirectory !== undefined && currentDirectory !== cwd) {
    throw new ToolContextUnavailableError('Return to the Session project root before selecting changes for verification.')
  }
  const fs = sourceFiles(ctx, agent)
  const root = await fs.resolve('.', { cwd, signal })
  const known = await history(ctx, session, cwd, paths, signal)
  const result: Change[] = []
  let total = 0
  for (const path of paths) {
    signal.throwIfAborted()
    const literal = './' + path
    const target = await fs.resolve(literal, { cwd, signal })
    if (!fs.contains(root, target)) throw new ToolArgsError(['A selected file is outside the Session project.'])
    const prior = known.get(path)
    const observed = sources.get(ctx)?.get(session)?.get(target.targetKey)
    const current = observed !== undefined && observed.seq > (prior?.seq ?? -1) ? observed.observation : undefined
    const stale = () => new ToolArgsError([`No matching, current Session change for ${JSON.stringify(path)}. Review the change before sending it.`])
    if (current === undefined && prior?.sha256 === undefined) throw stale()
    await ctx.serial('fs/authorize-target', fs.processPath(target), 'read')
    const entry = await fs.inspectPath(target, literal, cwd, signal)
    if (entry.kind === 'missing') {
      if (current === undefined ? prior?.sha256 !== null : current.kind !== 'absent') throw stale()
      result.push({ path, sha256: null })
      continue
    }
    if (entry.kind !== 'found' || entry.info.type !== 'file') throw stale()
    if (current !== undefined && (current.kind !== 'present' || current.version !== entry.info.version)) throw stale()
    const cap = Math.min(limits.maxFileBytes, limits.maxTotalBytes - total)
    if (cap < 0 || entry.info.size === undefined || entry.info.size > cap) throw new ToolArgsError(['Verification transfer exceeds the configured byte limit.'])
    const bytes = Buffer.from(await fs.readBytes(target, signal, cap))
    if (bytes.length > cap || bytes.includes(0) || !Buffer.from(bytes.toString('utf8')).equals(bytes)) {
      throw new ToolArgsError(['Only bounded UTF-8 project text files may be transferred.'])
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (current === undefined && prior?.sha256 !== sha256) throw stale()
    const final = await fs.inspectPath(target, literal, cwd, signal)
    if (final.kind !== 'found' || final.info.version !== entry.info.version) throw stale()
    await ctx.serial('fs/authorize-target', fs.processPath(target), 'read')
    total += bytes.length
    result.push({ path, sha256, content: bytes.toString('base64') })
  }
  signal.throwIfAborted()
  return result
}

/**
 * Capture only named, independently attributable changes on A. No access to B occurs until describe().
 * @param ctx - verification plugin context with source providers.
 * @param agent - live Session owner.
 * @param files - literal project-relative paths chosen for this call.
 * @param root - administrator-registered repository on B.
 * @param signal - request and revocation lifetime.
 * @param limits - configured selection bounds.
 * @returns single-use operations that disclose bytes only after a stable, approved description.
 */
export async function prepareWorkspace(
  ctx: Context, agent: Agent, files: readonly string[], root: string, signal: AbortSignal, limits: VerificationLimits,
): Promise<VerificationWorkspace> {
  const paths = files.map(checkedPath)
  if (paths.length === 0 || paths.length > limits.maxFiles || new Set(paths).size !== paths.length) {
    throw new ToolArgsError(['Choose a nonempty, bounded list of distinct changed files.'])
  }
  const changes = await selectedChanges(ctx, agent, paths, limits, signal)
  let binding: { remote: Context; ssh: Context['ssh']; commit: string } | undefined
  let started = false
  let closed = false
  const stillBound = (remote: Context): boolean => !closed && provider(remote.get('ssh')) === provider(binding?.ssh)
  return {
    async describe(remote, stop) {
      if (binding !== undefined || closed) throw new Error('Verification workspace was already described.')
      const ssh = remote.ssh
      const hello = await ssh.ready
      stop.throwIfAborted()
      if (hello.verificationId === undefined || hello.workspace !== root) throw new Error('Unconfirmed verification repository.')
      const { directory, commit } = await ssh.request('verification.describe', {}, descriptor, stop)
      if (directory !== posix.join(hello.root, 'verification')) throw new Error('Unexpected verification directory.')
      binding = { remote, ssh, commit }
      const manifest = [
        `HEAD ${commit}`,
        ...changes.map(file => file.sha256 === null
          ? `DELETE ${JSON.stringify(file.path)}`
          : `WRITE ${JSON.stringify(file.path)} (${String(Buffer.byteLength(file.content, 'base64'))} bytes, SHA-256 ${file.sha256})`),
      ].join('\n')
      return { manifest, directory }
    },
    async open(remote, stop) {
      if (closed || binding?.remote !== remote || started) throw new Error('Verification workspace is not available for this call.')
      started = true
      const current = await selectedChanges(ctx, agent, paths, limits, stop)
      if (changes.some((file, index) => file.sha256 !== current[index]?.sha256)) {
        throw new Error('The selected files changed while confirmation was pending.')
      }
      stop.throwIfAborted()
      if (!stillBound(remote)) throw new Error('Verification connection changed during selection.')
      await binding.ssh.request('verification.open', { commit: binding.commit, changes }, z.null(), stop)
    },
    async close(remote) {
      if (closed || binding?.remote !== remote) return
      closed = true
      await binding.ssh.request('verification.close', {}, z.null())
    },
  }
}
