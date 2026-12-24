/**
 * Operator preview built from the window screenshots an Agent already requested.
 * A separate capture would replace the driver's latest window snapshot and invalidate
 * the coordinates that the Agent read from its own screenshot.
 */
import { randomUUID } from 'node:crypto'
import { constants, lstatSync, type BigIntStats } from 'node:fs'
import { open } from 'node:fs/promises'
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
  structuredContent: z.object({
    app_name: z.string().optional(),
    window_title: z.string().optional(),
    // A screenshot_out_file capture writes the same window snapshot to disk instead of
    // returning it inline; the driver reports the canonical path it actually wrote.
    screenshot_file_path: z.string().min(1).optional(),
    screenshot_frame_valid: z.boolean().optional(),
  }).optional(),
})

/**
 * Read one driver-reported capture file within the byte budget. The path crosses a wire
 * boundary, so the descriptor rejects symbolic links and non-regular files before reading.
 * @param path - canonical capture path reported by the driver.
 * @param maxBytes - inclusive byte cap on the capture file.
 * @param observed - file state recorded when the driver result arrived. The driver finished the
 * write before responding, so any difference means the file no longer holds the snapshot the
 * Agent grounded its coordinates on. File states are compared with each other, never with the
 * host clock, whose offset from file times varies by platform and after system sleep.
 * @param signal - operator request and lease lifetime.
 * @returns the file content.
 */
async function readCapture(path: string, maxBytes: number, observed: BigIntStats,
  signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted()
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isFile()) throw new Error('capture path is not a regular file')
    if (info.size > maxBytes) throw new Error(`capture file of ${info.size} bytes exceeds the ${maxBytes}-byte limit`)
    if (info.ino !== observed.ino || info.size !== observed.size || info.mtimeNs !== observed.mtimeNs) {
      throw new Error('capture file changed after the driver returned it')
    }
    return await handle.readFile()
  } finally {
    await handle.close()
  }
}

/** Record a driver-reported file's state; undefined when it is already missing or unreadable. */
function captureState(path: string): BigIntStats | undefined {
  try {
    return lstatSync(path, { bigint: true })
  } catch {
    // Any failure to stat this external path means there is no snapshot to show.
    return undefined
  }
}

interface Observed {
  readonly id: string
  readonly userId: number
  /** Reads and encodes on the first read; undefined when the picture cannot be read or decoded. */
  readonly picture: (signal: AbortSignal) => Promise<DesktopFrame | undefined>
}

/** Keeps the latest observed window of each conversation in memory while that conversation holds the desktop. */
export class ObservedWindows implements WindowPreview {
  private readonly windows = new Map<SessionId, Observed>()

  /**
   * @param ctx - deployment policy and execution identity.
   * @param maxEdgePx - maximum width and height sent to the browser.
   * @param maxFileBytes - inclusive byte cap on a driver-reported capture file.
   */
  constructor(private readonly ctx: Context, private readonly maxEdgePx: number, private readonly maxFileBytes: number) {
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
    const file = observed?.structuredContent?.screenshot_frame_valid === true
      ? observed.structuredContent.screenshot_file_path
      : undefined
    const capturedAt = Date.now()
    // Synchronous so that no later driver call can rewrite the file before its state is recorded.
    const state = data === undefined && file !== undefined ? captureState(file) : undefined
    const source: ((signal: AbortSignal) => Promise<Buffer>) | undefined = data !== undefined
      ? () => Promise.resolve(Buffer.from(data, 'base64'))
      // The file holds the same snapshot the Agent grounded its coordinates on; reading it
      // captures nothing new. A file changed or removed after this observation degrades to no
      // frame rather than republishing a picture the Agent never saw.
      : file !== undefined ? (signal) => {
        if (state === undefined) return Promise.reject(new Error('capture file was missing when the driver returned it'))
        return readCapture(file, this.maxFileBytes, state, signal)
      } : undefined
    if (source === undefined) return
    const { app_name: app, window_title: title } = observed?.structuredContent ?? {}
    const id = randomUUID(), facts = { id, capturedAt, ...(app ? { app } : {}), ...(title ? { title } : {}) }
    let encoded: Promise<DesktopFrame | undefined> | undefined
    const root = this.rootOf(agent)
    // The first read pins the promise, so every later poll shares one read; its signal is the
    // first poll's, and an aborted first read degrades this observation instead of retrying.
    const encode = async (signal: AbortSignal): Promise<DesktopFrame | undefined> => {
      try {
        const picture = await encodeDesktopFrame(await source(signal), this.maxEdgePx)
        return { ...facts, ...picture }
      } catch (error) {
        this.ctx.logger.warn('Desktop preview could not use a driver screenshot: %s', String(error))
        return undefined
      }
    }
    this.windows.set(root.id, { id, userId: scope.primaryActorUserId, picture: signal => encoded ??= encode(signal) })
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
