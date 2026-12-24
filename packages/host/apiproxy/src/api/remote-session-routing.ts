/** Session addresses shared by this application's Remote routing and Host authorization. */
import { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** A Remote operation's Session address, access check, and explicit execution attribution owner. */
export type RemoteSessionPolicy = {
  readonly path: readonly string[]
} & ({ readonly action: 'read' } | {
  readonly action: 'write' | 'approve'
  /** Request starts human execution; operation owns mixed commands/callbacks; none changes no execution origin. */
  readonly execution: 'request' | 'operation' | 'none'
})

/** Explicit application-owned Session operations; unlisted JSON is never inferred as a Session address. */
export const REMOTE_SESSION_POLICIES: Readonly<Record<string, RemoteSessionPolicy>> = Object.freeze({
  'commands/list': { action: 'read', path: ['agentId'] },
  'commands/execute': { action: 'write', path: ['agentId'], execution: 'operation' },
  'fileReferences/list': { action: 'read', path: ['agentId'] },
  'sessionReferenceResolver/candidates': { action: 'read', path: ['agentId'] },
  'compactionThreshold/budget': { action: 'read', path: ['agentId'] },
  'compactionThreshold/select': { action: 'write', path: ['agentId'], execution: 'none' },
  'goals/create': { action: 'write', path: ['agentId'], execution: 'request' },
  'goals/edit': { action: 'write', path: ['agentId'], execution: 'request' },
  'goals/pause': { action: 'write', path: ['agentId'], execution: 'none' },
  'goals/resume': { action: 'write', path: ['agentId'], execution: 'request' },
  'goals/complete': { action: 'write', path: ['agentId'], execution: 'none' },
  'goals/clear': { action: 'write', path: ['agentId'], execution: 'none' },
  'dynamicCordisRunner/runHostHalf': { action: 'approve', path: ['agentId'], execution: 'operation' },
  'dynamicCordisRunner/getClientCode': { action: 'read', path: ['agentId'] },
  'dynamicCordisRunner/settleUserRun': { action: 'write', path: ['agentId'], execution: 'operation' },
  'dynamicCordisRunner/stopFromPanel': { action: 'write', path: ['agentId'], execution: 'none' },
  'dynamicCordisRunner/undefineFromPanel': { action: 'write', path: ['agentId'], execution: 'none' },
  'dynamicCordisRunner/reportRenderFailure': { action: 'write', path: ['agentId'], execution: 'none' },
  'dynamicCordisRunner/reportClientGuardFailure': { action: 'write', path: ['agentId'], execution: 'none' },
  'dynamicCordisRunner/resolveInspectQuery': { action: 'write', path: ['agentId'], execution: 'none' },
  'speech/transcribeCloud': { action: 'read', path: ['request', 'sessionId'] },
  'speech/authorize': { action: 'read', path: ['request', 'sessionId'] },
  'readAloud/authorize': { action: 'read', path: ['request', 'sessionId'] },
  'readAloud/plan': { action: 'read', path: ['target', 'sessionId'] },
  'readAloud/synthesize': { action: 'read', path: ['request', 'sessionId'] },
  'goals/get': { action: 'read', path: ['agentId'] },
  'subagents/list': { action: 'read', path: ['parentSessionId'] },
  'subagents/prompt': { action: 'write', path: ['request', 'parentSessionId'], execution: 'request' },
  'subagents/interruptByParent': { action: 'write', path: ['parentSessionId'], execution: 'none' },
  'agentPresets/select': { action: 'write', path: ['agentId'], execution: 'none' },
  'schedule/list': { action: 'read', path: ['request', 'sessionId'] },
  'schedule/history': { action: 'read', path: ['request', 'sessionId'] },
  'schedule/delete': { action: 'write', path: ['request', 'sessionId'], execution: 'none' },
  'schedule/update': { action: 'write', path: ['request', 'sessionId'], execution: 'none' },
  'agentTeams/setEnabled': { action: 'write', path: ['agentId'], execution: 'none' },
  'claudeCodeMods/watchBand': { action: 'read', path: ['agentId'] },
  'claudeCodeMods/pressBand': { action: 'write', path: ['agentId'], execution: 'operation' },
  'userQuestions/answer': { action: 'write', path: ['agentId'], execution: 'operation' },
  'userQuestions/attachWait': { action: 'write', path: ['agentId'], execution: 'none' },
  // Uploads stage bytes under the receiving Session only; no execution origin.
  'fileUploads/upload': { action: 'write', path: ['agentId'], execution: 'none' },
  // Translation is a session-bound provider call when the Client supplies one; it starts no execution.
  'cotTranslation/translate': { action: 'write', path: ['request', 'sessionId'], execution: 'none' },
  'remoteDesktop/status': { action: 'read', path: ['agentId'] },
  'remoteDesktop/confirm': { action: 'write', path: ['agentId'], execution: 'request' },
  'remoteDesktop/attach': { action: 'write', path: ['agentId'], execution: 'request' },
  'remoteDesktop/listGrants': { action: 'read', path: ['agentId'] },
  'remoteDesktop/grant': { action: 'write', path: ['agentId'], execution: 'none' },
  'remoteDesktop/setLevel': { action: 'write', path: ['agentId'], execution: 'none' },
  'remoteDesktop/revoke': { action: 'write', path: ['agentId'], execution: 'none' },
  'remoteDesktop/audit': { action: 'read', path: ['agentId'] },
  // Forge panel reads resolve the Session's own checkout, bindings, and change-request views.
  'forgePanel/follow': { action: 'read', path: ['sessionId'] },
  'forgePanel/worktreeCleanup': { action: 'read', path: ['sessionId'] },
  'forgePanel/worktreeBases': { action: 'read', path: ['sessionId'] },
  'forgePanel/revisit': { action: 'read', path: ['sessionId'] },
  'forgePanel/changesLens': { action: 'read', path: ['sessionId'] },
  'forgePanel/setAutoMerge': { action: 'write', path: ['sessionId'], execution: 'none' },
  'forgePanel/diffBases': { action: 'read', path: ['sessionId'] },
  'forgePanel/localDiff': { action: 'read', path: ['sessionId'] },
  'forgePanel/localCommits': { action: 'read', path: ['sessionId'] },
  'forgePanel/localText': { action: 'read', path: ['sessionId'] },
  'forgePanel/changeRequestChecks': { action: 'read', path: ['sessionId'] },
  'forgePanel/changeRequestCommits': { action: 'read', path: ['sessionId'] },
  'forgePanel/changeRequestDiff': { action: 'read', path: ['sessionId'] },
  'forgePanel/changeRequestText': { action: 'read', path: ['sessionId'] },
  'forgePanel/changeRequestViewed': { action: 'read', path: ['sessionId'] },
  'forgePanel/changeRequestReview': { action: 'read', path: ['sessionId'] },
  'forgePanel/reviewerCandidates': { action: 'read', path: ['sessionId'] },
  // Forge panel writes mutate the Session's bindings, worktrees, or its change
  // request on the code host; none starts a model execution.
  'forgePanel/track': { action: 'write', path: ['sessionId'], execution: 'none' },
  'forgePanel/dismiss': { action: 'write', path: ['sessionId'], execution: 'none' },
  'forgePanel/refresh': { action: 'write', path: ['sessionId'], execution: 'none' },
  'forgePanel/setFileViewed': { action: 'write', path: ['sessionId'], execution: 'none' },
  'forgePanel/submitReview': { action: 'write', path: ['sessionId'], execution: 'none' },
  'forgePanel/changeRequestReviewWrite': { action: 'write', path: ['sessionId'], execution: 'none' },
  'forgePanel/markReady': { action: 'write', path: ['sessionId'], execution: 'none' },
  'forgePanel/merge': { action: 'write', path: ['sessionId'], execution: 'none' },
  'forgePanel/rerunChecks': { action: 'write', path: ['sessionId'], execution: 'none' },
  'forgePanel/requestReviews': { action: 'write', path: ['sessionId'], execution: 'none' },
  'forgePanel/updateBranch': { action: 'write', path: ['sessionId'], execution: 'none' },
  'forgePanel/requestWorktree': { action: 'write', path: ['sessionId'], execution: 'none' },
  'forgePanel/cancelWorktree': { action: 'write', path: ['sessionId'], execution: 'none' },
  'forgePanel/stopCreation': { action: 'write', path: ['sessionId'], execution: 'none' },
  'forgePanel/retryWorktree': { action: 'write', path: ['sessionId'], execution: 'none' },
  'forgePanel/restoreWorktree': { action: 'write', path: ['sessionId'], execution: 'none' },
  'forgePanel/continueInProject': { action: 'write', path: ['sessionId'], execution: 'none' },
})

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Session routing contributions owned by this Host or Client composition. */
    remoteSessionPolicies: Map<string, RemoteSessionPolicy>
  }
}

/**
 * Declare one Session routing policy until the calling plugin unloads.
 * Register matching policies in the Host and Client compositions that carry the endpoint.
 * @param ctx - owning plugin context.
 * @param endpoint - exact `namespace/method` Remote endpoint.
 * @param policy - Session address path, access class, and execution attribution.
 * @returns the disposer withdrawing this declaration.
 */
export function registerRemoteSessionPolicy(ctx: Context, endpoint: string, policy: RemoteSessionPolicy): () => Promise<void> {
  const existing = ctx[Context.root].get('remoteSessionPolicies')
  if (Object.hasOwn(REMOTE_SESSION_POLICIES, endpoint) || existing?.has(endpoint) === true) {
    throw new Error(`remote-session-routing: ${endpoint} already has a Session policy`)
  }
  const policies = existing ?? new Map<string, RemoteSessionPolicy>()
  if (existing === undefined) ctx[Context.root].effect(() => ctx[Context.root].provide('remoteSessionPolicies', policies), 'Remote Session policies')
  return ctx.effect(() => {
    const owned = { ...policy, path: [...policy.path] }
    policies.set(endpoint, owned)
    return () => {
      if (policies.get(endpoint) === owned) policies.delete(endpoint)
    }
  }, `Remote Session policy: ${endpoint}`)
}

/**
 * Resolve one endpoint's Session policy.
 * @param endpoint - exact Remote namespace and method.
 * @param ctx - optional Host or Client composition containing extension policies.
 * @returns the owning policy, or undefined when the endpoint is not Session-scoped.
 */
export function lookupRemoteSessionPolicy(endpoint: string, ctx?: Context): RemoteSessionPolicy | undefined {
  return Object.hasOwn(REMOTE_SESSION_POLICIES, endpoint)
    ? REMOTE_SESSION_POLICIES[endpoint] : ctx?.[Context.root].get('remoteSessionPolicies')?.get(endpoint)
}

/**
 * Read one declared Session address without interpreting arbitrary request content.
 * @param endpoint - exact Remote namespace and method.
 * @param args - wire arguments, which the Host still validates and authorizes.
 * @param ctx - optional composition containing extension policies.
 * @returns the primary Session identity, or absence for unscoped/invalid requests.
 */
export function remoteSessionId(endpoint: string, args: Readonly<Record<string, unknown>>, ctx?: Context): SessionId | undefined {
  const policy = lookupRemoteSessionPolicy(endpoint, ctx)
  if (policy === undefined) return undefined
  let value: unknown = args
  for (const field of policy.path) {
    if (value === null || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, field)) return undefined
    value = Reflect.get(value, field)
  }
  return typeof value === 'string' && value.length > 0 ? value as SessionId : undefined
}

/** Rewrite only declared Session address fields for a browser transport.
 * @param endpoint - mounted Remote method.
 * @param args - original arguments; content and unrelated strings remain untouched.
 * @param map - map each distinct Session address field to its wire identity once.
 * @param scopeWire - generated Agent lookup field, when this Remote is scoped.
 * @param ctx - optional Client composition containing extension policies.
 * @returns original object when no declared address changed, otherwise a detached path copy.
 */
export function mapRemoteSessionIds(
  endpoint: string,
  args: Readonly<Record<string, unknown>>,
  map: (id: SessionId) => SessionId,
  scopeWire?: string,
  ctx?: Context,
): Readonly<Record<string, unknown>> {
  const policy = lookupRemoteSessionPolicy(endpoint, ctx)
  const paths: readonly (readonly string[])[] = [
    ...(policy === undefined ? [] : [policy.path]),
    ...(scopeWire === undefined ? [] : [[scopeWire]]),
    ...(endpoint.startsWith('terminal/') ? [['sessionId']] : []),
    ...(endpoint === 'subagents/prompt' ? [['request', 'childSessionId']] : []),
    ...(endpoint === 'subagents/interruptByParent' ? [['childSessionId']] : []),
  ]
  let result = args
  for (const [index, path] of paths.entries()) {
    if (paths.some((other, earlier) => earlier < index && other.length === path.length
      && other.every((field, i) => field === path[i]))) continue
    const rewrite = (value: unknown, offset: number): unknown => {
      if (offset === path.length) return typeof value === 'string' ? map(value as SessionId) : value
      const field = path[offset] as string
      if (value === null || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, field)) return value
      const before: unknown = Reflect.get(value, field)
      const after = rewrite(before, offset + 1)
      return before === after ? value : { ...value, [field]: after }
    }
    result = rewrite(result, 0) as Readonly<Record<string, unknown>>
  }
  return result
}
