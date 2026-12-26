/**
 * The ONLY module that imports dsh-internal types. Concentrating the coupling
 * here means an upstream rename of the tool pipeline touches one file (see the
 * design doc's upstream-sync strategy). Everything else in this plugin is pure
 * Node logic.
 */
import { FsError } from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-host-apiproxy'
import type {} from '@deepseek-ai/dsh-working-directory'
import type { Context } from '@deepseek-ai/cordis'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import { classify } from './grants.ts'
import { decideDeny, type ResolveTarget } from './guard.ts'
import type { Grant } from './grants.ts'

/** A forwarded request may consult granted project files, but cannot start an unrestricted process or browse other sessions. */
function forwardedToolDenial(exec: ToolExecution): string | undefined {
  const prompt = exec.agent?.session.deriveMessages().findLast(message => message.role === 'user' && message.source.kind === 'user')
  const request = prompt && 'rpcId' in prompt.source ? prompt.source.rpcId : undefined
  if (!request?.startsWith('thread-message-')) return
  if (exec.name === 'read' || exec.name === 'read_image' || exec.name === 'grep' || exec.name === 'glob') return
  if (exec.name === 'str_replace_editor' && typeof exec.arguments === 'object' && exec.arguments !== null
    && 'command' in exec.arguments && exec.arguments.command === 'view') return
  if (exec.name === 'send_message' && typeof exec.arguments === 'object' && exec.arguments !== null
    && 'agent' in exec.arguments && typeof exec.arguments.agent === 'string' && exec.arguments.agent.startsWith('reply:')) return
  if (exec.name === 'wait_threads' && request.startsWith('thread-message-MESSAGE-')) return
  return 'This tool is unavailable for forwarded work. Use this chat or granted files. If a reply was refused, stop now.'
}

/**
 * Check directory grants before approval and at the shared tool dispatch guard. Denies fs tool calls that
 * resolve outside the caller's grants. Direct requests delegate tools without a known path
 * argument to the sandbox. Forwarded work permits project reads and signed replies only.
 * Relative paths use the Session working directory that the fs tools resolve
 * against, and every path is classified as `ctx.fs.processPath(await
 * ctx.fs.resolve(path, { cwd }))`, the canonical target the filesystem backend
 * itself opens.
 * @param ctx - host tool and filesystem services.
 * @param getGrants - latest directory permissions for this runtime.
 * @returns the listener disposer (also unwound automatically on plugin unload).
 */
export function registerGuard(ctx: Context, getGrants: () => readonly Grant[]): () => void {
  const check = (exec: ToolExecution) => {
    const denial = forwardedToolDenial(exec)
    if (denial !== undefined) return denial
    const cwd = () => exec.agent === undefined ? process.cwd() : ctx.workingDirectory.ensure(exec.agent, exec.signal)
    const resolveTarget: ResolveTarget = async (path, base) =>
      ctx.fs.processPath(await ctx.fs.resolve(path, { cwd: base, signal: exec.signal }))
    return decideDeny(exec, getGrants(), cwd, resolveTarget)
  }
  const stopTools = ctx.on(
    'tools/pre-execute',
    async (exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision> => {
      const reason = await check(exec)
      return reason === null ? next() : { kind: 'deny', reason }
    },
  )
  const stopDispatch = ctx.tools.guard(async exec => (await check(exec)) ?? undefined)
  const stopFiles = ctx.on('workspace-files/authorize', (_sessionId, path) => {
    if (classify(getGrants(), path) === 'none') throw new FsError('Workspace path is outside authorized directories', 'FS_PERMISSION_DENIED')
  })
  const stopTargets = ctx.on('fs/authorize-target', (path, access) => {
    const grant = classify(getGrants(), path)
    if (grant === 'none' || (access === 'write' && grant !== 'rw')) {
      throw new FsError('Tool path is outside the granted directories for this operation', 'FS_PERMISSION_DENIED')
    }
  })
  return () => { stopTools(); stopDispatch(); stopFiles(); stopTargets() }
}
