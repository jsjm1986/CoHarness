/**
 * Operator preview built from the window screenshots an Agent already requested.
 * A separate capture would replace the driver's latest window snapshot and invalidate
 * the coordinates that the Agent read from its own screenshot.
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { DesktopConfirmation, DesktopFrame, DesktopPreview, WindowPreview } from '@deepseek-ai/dsh-computer-use'
import { encodeDesktopFrame } from '@deepseek-ai/dsh-computer-use/frame'
import type {} from '@deepseek-ai/dsh-execution-authority'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { z } from 'zod'

/** Driver tool whose screenshot shows one window; full-display captures can contain unrelated applications. */
const WINDOW_TOOL = 'get_window_state'

/** Fields read from the external driver's result. */
const observation = z.object({
  isError: z.literal(false).optional(),
  content: z.array(z.object({ type: z.string(), data: z.string().min(1).optional() })),
  structuredContent: z.object({ app_name: z.string().optional(), window_title: z.string().optional() }).optional(),
})

interface Observed {
  readonly id: string
  readonly userId: number
  /** Encodes on the first read; undefined when the picture cannot be decoded. */
  readonly picture: () => Promise<DesktopFrame | undefined>
}

/** Keeps the latest observed window of each conversation in memory while that conversation holds the desktop. */
export class ObservedWindows implements WindowPreview {
  private readonly windows = new Map<SessionId, Observed>()

  /**
   * @param ctx - deployment policy and execution identity.
   * @param maxEdgePx - maximum width and height sent to the browser.
   */
  constructor(private readonly ctx: Context, private readonly maxEdgePx: number) {
    ctx.on('computer-use/activity', (sessionId) => {
      const agent = this.ctx.get('agents')?.get(sessionId), { userId } = this.windows.get(sessionId) ?? {}
      if (userId === undefined) return
      if (agent === undefined || this.ctx.get('computerUseAuthorization')?.activity?.(agent, userId)?.phase !== 'held') this.windows.delete(sessionId)
    })
  }

  private rootOf(agent: Agent): Agent {
    return this.ctx.get('computerUseAuthorization')?.root?.(agent) ?? agent
  }

  /**
   * Publish the window picture carried by an authorized driver result.
   * @param agent - caller of the driver tool.
   * @param tool - driver tool name.
   * @param result - raw driver result, validated here.
   */
  observe(agent: Agent | undefined, tool: string, result: unknown): void {
    if (agent === undefined || tool !== WINDOW_TOOL) return
    const scope = this.ctx.get('executionAuthority')?.capture(agent)
    if (scope?.primaryActorUserId === undefined || scope.unverifiedHistory) return
    const { data: observed } = observation.safeParse(result)
    const data = observed?.content.find(part => part.type === 'image')?.data
    if (data === undefined) return
    const { app_name: app, window_title: title } = observed?.structuredContent ?? {}
    const id = randomUUID(), facts = { id, capturedAt: Date.now(), ...(app ? { app } : {}), ...(title ? { title } : {}) }
    let encoded: Promise<DesktopFrame | undefined> | undefined
    const root = this.rootOf(agent)
    this.windows.set(root.id, { id, userId: scope.primaryActorUserId,
      picture: () => encoded ??= encodeDesktopFrame(Buffer.from(data, 'base64'), this.maxEdgePx).then(picture => ({ ...facts, ...picture }), (error: unknown) => {
        this.ctx.logger.warn('Desktop preview could not encode a driver screenshot: %s', String(error))
        return undefined
      }) })
    this.ctx.emit('computer-use/activity', root.id)
  }

  clear(agent: Agent, userId: number): void {
    const { id } = this.rootOf(agent)
    if (this.windows.get(id)?.userId === userId) this.windows.delete(id)
  }

  async read(agent: Agent, user: DesktopConfirmation, request: { after?: string } | undefined,
    signal: AbortSignal): Promise<DesktopPreview | undefined> {
    const policy = this.ctx.get('computerUseAuthorization')
    if (policy?.preview === undefined || !user.confirmed || !user.eligible) return undefined
    const observed = this.windows.get(this.rootOf(agent).id)
    if (request === undefined || observed === undefined) return {}
    // Only the account that started the task sees its windows, even when other participants applied too.
    if (observed.userId !== user.userId) return undefined
    if (observed.id === request.after) return {}
    const frame = await policy.preview(agent, user.userId, signal, observed.picture)
    return frame === undefined ? {} : { frame }
  }
}
