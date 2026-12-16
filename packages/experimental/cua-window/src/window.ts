/** Bind each operation to a fresh native application handle and an explicitly selected window. */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import type { Application, Config } from './config.ts'
import { NativeClient, NativeError, type NativeChannelFactory } from './native-client.ts'

const key = z.string().min(1)
const target = { application: key, windowId: key }
const coordinate = z.number().int().min(0).max(999)
const location = { ...target, x: coordinate, y: coordinate }

/** Input remains targeted. There is no operation for an unpaired press or a foreground fallback. */
export const Action = z.discriminatedUnion('method', [
  z.strictObject({ method: z.literal('listWindows'), application: key }),
  z.strictObject({ method: z.literal('getState'), ...target }),
  z.strictObject({ method: z.literal('click'), ...location }),
  z.strictObject({ method: z.literal('scroll'), ...location, deltaLinesY: z.number().int().min(-10).max(10) }),
  z.strictObject({ method: z.literal('pressKey'), ...target, key }),
  z.strictObject({ method: z.literal('typeText'), ...target, text: key }),
])

const selected = z.object({ appHandle: key, running: z.literal(true), authorization: z.object({ id: key }) })
const windows = z.array(z.object({
  windowId: key, title: z.string(), isOnScreen: z.boolean(), onCurrentSpace: z.boolean().nullable(),
  bounds: z.object({ width: z.number().positive(), height: z.number().positive() }),
}))
const state = z.object({
  appHandle: key, windowId: key, tree: z.string(), truncated: z.boolean(), hasUnreadableElements: z.boolean().optional(),
})
const image = z.object({ windowId: key, mimeType: z.literal('image/png'), data: key })
const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

type WindowResult =
  | { windows: z.infer<typeof windows>; png?: never }
  | { windowId: string; tree: string; truncated: boolean; partial: boolean; png?: never }
  | { windowId: string; delivered: true; png?: never }
  | { png: string }

async function verifiedPath(config: Config, signal: AbortSignal): Promise<string> {
  const path = await realpath(config.helperPath)
  if (!(await stat(path)).isFile()) throw new Error('Expected a regular window helper executable.')
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(path, { signal })) {
    if (!Buffer.isBuffer(chunk)) throw new Error('Expected binary helper data.')
    digest.update(chunk)
  }
  if (digest.digest('hex') !== config.helperSha256) throw new Error('Window helper checksum mismatch.')
  return path
}

/** One operation owns its channel through native input release and close. */
export class WindowDriver {
  constructor(private readonly ctx: Context, private readonly config: Config,
    private readonly channel: NativeChannelFactory) {}

  /**
   * Resolve a configured application and submit one isolated operation.
   * @param application - server-selected alias, selector and expected native identity.
   * @param action - parsed tool input or internal preview request.
   * @param signal - lease and provider lifetime.
   * @returns window metadata, a sanitized observation, an acknowledgement or a private frame.
   */
  async run(application: Application, action: z.infer<typeof Action> | { method: 'frame'; windowId: string },
    signal: AbortSignal): Promise<WindowResult> {
    signal.throwIfAborted()
    const helperPath = await verifiedPath(this.config, signal)
    signal.throwIfAborted()
    const { ctx, config } = this
    const client = new NativeClient(ctx, {
      helperPath, cwd: dirname(helperPath),
      timeoutMs: config.timeoutMs, connectTimeoutMs: config.connectTimeoutMs,
      axTimeoutMs: config.axTimeoutMs, screenshotTimeoutMs: config.screenshotTimeoutMs,
      maxRequestBytes: config.maxRequestBytes, maxResponseBytes: config.maxResponseBytes,
      graceMs: config.graceMs, textEventIntervalMs: config.textEventIntervalMs, maxClickHoldMs: config.maxClickHoldMs,
    }, this.channel)
    let input = false
    client.registerCleanup(async (canRequest) => {
      if (!input) return
      if (!canRequest) throw new NativeError('INPUT_CLEANUP_UNCONFIRMED', 'Check the desktop before retrying.')
      z.array(z.unknown()).parse(await client.requestCleanup('releaseHeldInputs', {}))
    })
    try {
      const app = selected.parse(await client.request('getApp', { selector: application.selector }, signal))
      if (app.authorization.id !== application.identity) throw new Error('Application identity changed.')
      const appHandle = app.appHandle
      const available = windows.parse(await client.request('listWindows', { appHandle }, signal))
        .filter(row => row.isOnScreen && row.onCurrentSpace !== false)
      if (action.method === 'listWindows') return { windows: available }
      const { windowId } = action
      const [window, duplicate] = available.filter(row => row.windowId === windowId)
      if (!window || duplicate) throw new Error('Select one current, visible application window.')
      const address = { appHandle, windowId }
      if (action.method === 'frame') {
        const frame = image.parse(await client.request('screenshot', address, signal))
        const data = Buffer.from(frame.data, 'base64')
        if (frame.windowId !== windowId || data.length > this.config.maxFrameBytes
          || !data.subarray(0, pngMagic.length).equals(pngMagic) || data.toString('base64') !== frame.data) {
          throw new Error('Invalid window preview.')
        }
        return { png: frame.data }
      }
      if (action.method === 'getState') {
        const observation = state.parse(await client.request('getState', { ...address,
          maxDepth: this.config.maxDepth, maxElements: this.config.maxElements }, signal))
        if (observation.appHandle !== appHandle || observation.windowId !== windowId) throw new Error('Window changed during observation.')
        return { windowId, tree: observation.tree, truncated: observation.truncated, partial: !!observation.hasUnreadableElements }
      }
      const point = (fraction: number, size: number) => Math.min(fraction * size / 1000, Math.max(0, size - 1))
      const params = action.method === 'typeText' ? { ...address, text: action.text }
        : action.method === 'pressKey' ? { ...address, key: action.key }
          : { ...address, x: point(action.x, window.bounds.width), y: point(action.y, window.bounds.height),
            ...action.method === 'scroll' ? { deltaLinesX: 0, deltaLinesY: action.deltaLinesY } : {} }
      input = true
      await client.request(action.method, params, signal)
      return { windowId, delivered: true }
    } finally {
      await client.dispose()
    }
  }
}
