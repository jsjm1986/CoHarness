/** Interactive execution-target consent, kept only while its Session and registration remain live. @module */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'

/** One execution target and directory to authorize for the calling Session. */
export interface TargetConfirmation {
  readonly agent: Agent
  readonly callId: ToolCallId
  readonly toolName: string
  /** Server-confirmed human recipient for managed runtimes. */
  readonly userId?: number
  /** Public identifier and display name. Never include a connection string or credential. */
  readonly target: string
  /** Absolute directory on the selected host, before any connection or bootstrap. */
  readonly directory: string
  /** Optional non-public identity of the selected configuration. */
  readonly generation?: string
  /** Cancellation of this operation. */
  readonly signal: AbortSignal
  /** Withdrawal of this target's registration or the caller's authority. */
  readonly lifetime: AbortSignal
}

interface Entry {
  readonly lifetime: AbortSignal
  readonly confirmed: Promise<void>
  approved: boolean
}

interface SessionEntries {
  readonly selections: Map<string, Entry>
  readonly lifetime: AbortController
}

function keyOf(request: Pick<TargetConfirmation, 'userId' | 'target' | 'directory' | 'generation'>): string {
  return JSON.stringify([request.userId, request.target, request.directory, request.generation])
}

function refused(): HarnessError {
  return new HarnessError('This Session requires explicit user confirmation of the verification host and directory.', 'HOST_APPROVAL_REQUIRED')
}

/**
 * Session-scoped consent for one host and directory. A decision grants target access only. Every write and
 * command remains subject to that action's own permissions and sandbox rules. Logged decisions cannot issue grants.
 */
export class TargetApprovals {
  private readonly sessions = new WeakMap<Session, SessionEntries>()
  private readonly owner = new AbortController()

  /** @param ctx - plugin owning this isolated set of grants. */
  constructor(private readonly ctx: Context) {
    ctx.effect(() => () => { this.owner.abort() }, 'target consent lifetime')
    ctx.on('session/disposed', (session) => {
      this.sessions.get(session)?.lifetime.abort()
      this.sessions.delete(session)
    })
  }

  /**
   * Check consent without contacting the target or issuing a prompt, for optional discovery after a tool call.
   * @param session - live Session owning the grant.
   * @param request - exact authenticated principal, target and directory.
   * @returns whether an approved grant remains live.
   */
  allows(session: Session, request: Pick<TargetConfirmation, 'userId' | 'target' | 'directory' | 'generation'>): boolean {
    const entry = this.sessions.get(session)?.selections.get(keyOf(request))
    return entry?.approved === true && !entry.lifetime.aborted && !this.owner.signal.aborted
  }

  /**
   * Obtain an interactive decision before using this target. Concurrent callers share the first pending prompt.
   * @param request - caller, operation cancellation, target, directory and revocation signal.
   * @returns after a current interactive approval or admission by this Session's still-live grant.
   * @throws HarnessError when interactive approval is unavailable or refused.
   */
  async confirm(request: TargetConfirmation): Promise<void> {
    const { agent, userId, target, directory, lifetime } = request
    const { session } = agent
    const approval = this.ctx.get('approval')
    if (approval === undefined || approval.effectivePolicy(session) !== 'ask') throw refused()
    let state = this.sessions.get(session)
    if (state === undefined) {
      state = { selections: new Map(), lifetime: new AbortController() }
      this.sessions.set(session, state)
    }
    const registration = AbortSignal.any([this.owner.signal, state.lifetime.signal, lifetime])
    const signal = AbortSignal.any([registration, request.signal])
    signal.throwIfAborted()
    const { selections } = state
    const key = keyOf(request)
    const previous = selections.get(key)
    if (previous !== undefined && !previous.lifetime.aborted) {
      if (previous.approved) return
      const wait = Promise.withResolvers<void>()
      const withdraw = (): void => { wait.reject(signal.reason) }
      signal.addEventListener('abort', withdraw, { once: true })
      try {
        await Promise.race([previous.confirmed, wait.promise])
        signal.throwIfAborted()
        previous.lifetime.throwIfAborted()
        return
      } finally {
        signal.removeEventListener('abort', withdraw)
      }
    }
    const reason = `Allow this Session to connect to verification host ${JSON.stringify(target)} in ${JSON.stringify(directory)}? This inspects the Git commit. Each file transfer and command still needs confirmation.`
    const entry: Entry = {
      lifetime: registration, approved: false,
      confirmed: Promise.resolve().then(async () => {
        signal.throwIfAborted()
        const outcome = await approval.request({
          agent, callId: request.callId, toolName: request.toolName,
          interactiveOnly: true, ...userId === undefined ? {} : { userId },
          reason, displayReason: {
            en: reason,
            'zh-CN': `允许本会话连接验证主机 ${JSON.stringify(target)} 并使用目录 ${JSON.stringify(directory)} 吗？连接后会核对 Git 提交版本。每次传输和执行命令仍需单独确认。`,
          }, signal,
        })
        signal.throwIfAborted()
        if (outcome !== 'allowed-once') throw refused()
        entry.approved = true
      }),
    }
    selections.set(key, entry)
    try {
      await entry.confirmed
    } finally {
      if (!entry.approved && selections.get(key) === entry) selections.delete(key)
    }
  }
}
