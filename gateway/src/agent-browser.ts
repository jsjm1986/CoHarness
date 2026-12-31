/** Lease-local agent-browser client. Only the Gateway sees the filtered CDP URL. */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { z } from 'zod'
import { BrowserProfileError } from './browser-profiles.ts'

const ref = z.string().regex(/^@?e[0-9]+$/u).transform(s => s.startsWith('@') ? s : '@' + s)
const tabId = z.string().regex(/^t[1-9][0-9]*$/u)
const url = z.url({ protocol: /^https?$/u }).max(8192)
/** Allowlisted operations. Only the Gateway resolves a tab handle to a Chrome target. */
export const browserActionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('tabs') }),
  z.strictObject({ action: z.literal('new_tab'), url: url.optional() }),
  z.strictObject({ action: z.literal('new_window'), url: url.optional() }),
  z.strictObject({ action: z.literal('switch_tab'), tabId }),
  z.strictObject({ action: z.literal('close_tab'), tabId }),
  z.strictObject({ action: z.literal('snapshot') }),
  z.strictObject({ action: z.literal('open'), url }),
  z.strictObject({ action: z.literal('click'), ref }),
  z.strictObject({ action: z.literal('fill'), ref, text: z.string().max(8192) }),
  z.strictObject({ action: z.literal('press'), text: z.enum(['Enter', 'Tab', 'Escape', 'ArrowDown', 'ArrowUp', 'Home', 'End', 'Space']) }),
  z.strictObject({ action: z.literal('select'), ref, text: z.string().max(1024) }),
])
export type BrowserAction = z.output<typeof browserActionSchema>
type Action = Exclude<BrowserAction, { action: 'tabs' | 'new_tab' | 'new_window' | 'switch_tab' | 'close_tab' }>

const responseSchema = z.object({
  isError: z.literal(false).optional(),
  content: z.array(z.object({ type: z.literal('text'), text: z.string() })).nonempty(),
})

let nativePath: string | undefined
async function executable(): Promise<string> {
  if (nativePath) return nativePath
  const root = dirname(fileURLToPath(import.meta.resolve('agent-browser/package.json')))
  // Use the pinned launcher's platform selection without running install scripts or searching PATH.
  const native = await import(import.meta.resolve('agent-browser/scripts/native.js')) as {
    nativeTarget(): unknown
    findNativeBinary(root: string, target: unknown): string | null
  }
  const target = native.nativeTarget()
  const binary = target && native.findNativeBinary(root, target)
  if (typeof binary !== 'string') {
    throw new BrowserProfileError(503, 'browser-driver-missing', 'Install the agent-browser native dependency for this Gateway node.')
  }
  nativePath = binary
  return binary
}

/** One private driver session for exactly one grant of control. Never retry a page mutation. */
export class AgentBrowser {
  private readonly dir = mkdtempSync(join(tmpdir(), 'hba-'))
  private readonly lifetime = new AbortController()
  private readonly env: NodeJS.ProcessEnv
  private active: Promise<string> | undefined
  private observed = false
  private bound: string | undefined

  /** Last target explicitly selected by the driver. */
  get targetId(): string | undefined { return this.bound }

  constructor(private readonly endpoint: string) {
    this.env = {
      ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: this.dir, USERPROFILE: this.dir, TMPDIR: this.dir, TEMP: this.dir, TMP: this.dir,
      AGENT_BROWSER_SESSION: randomBytes(10).toString('hex'),
      AGENT_BROWSER_SOCKET_DIR: this.dir,
      AGENT_BROWSER_IDLE_TIMEOUT_MS: '60000',
      AGENT_BROWSER_EXECUTABLE_PATH: join(this.dir, 'no-local-launch'),
      AGENT_BROWSER_DISABLE_UPDATE_CHECK: '1',
      AGENT_BROWSER_NO_TELEMETRY: '1',
    }
  }

  private async invoke(args: string[], input: object, signal: AbortSignal, closing = false): Promise<string> {
    const binary = await executable()
    signal.throwIfAborted()
    return new Promise((resolve, reject) => {
      const child = execFile(binary, args, {
        cwd: this.dir, env: closing ? this.env : { ...this.env, AGENT_BROWSER_CDP: this.endpoint },
        signal, windowsHide: true, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8',
      }, (error, stdout) => error ? reject(error) : resolve(stdout))
      child.stdin?.on('error', reject)
      child.stdin?.end(JSON.stringify(input))
    })
  }

  private async call(tool: string, args: object, signal: AbortSignal): Promise<string> {
    const raw = await this.invoke(['mcp', 'call', 'agent_browser_' + tool, '-'], args, signal)
    const result = responseSchema.parse(JSON.parse(raw))
    // structuredContent, diagnostics and stderr can all include the connection address.
    return result.content.map(c => c.text).join('\n')
  }

  private async perform(action: Action, target: string, signal: AbortSignal): Promise<string> {
    if (this.bound !== target) {
      // Select the real target before pinning. Switching clears the previous element refs.
      this.observed = false
      await this.invoke(['tab', target], {}, signal)
      await this.invoke(['--pin-tab', 'tab', 'list', '--json'], {}, signal)
      this.bound = target
    }
    switch (action.action) {
      case 'open': await this.call('open', { url: action.url }, signal); break
      case 'click': await this.call('click', { selector: action.ref }, signal); break
      case 'fill': await this.call('fill', { selector: action.ref, text: action.text }, signal); break
      case 'select': await this.call('select', { selector: action.ref, values: [action.text] }, signal); break
      case 'press': await this.call('press', { key: action.text }, signal); break
      case 'snapshot': break
      default: return assertNever(action)
    }
    const full = !this.observed || action.action === 'snapshot' || action.action === 'open'
    const snapshot = await this.call('snapshot', { interactive: false, compact: true, delta: true, full }, signal)
    this.observed = true
    return snapshot.length > 24000 ? snapshot.slice(0, 23960) + '\n[Page snapshot truncated]' : snapshot
  }

  /**
   * Run a single operation and return fresh accessibility text. A lost reply leaves the effect unknown.
   * @param action - parsed, allowlisted browser operation.
   * @param target - server-resolved target within the active lease.
   * @param signal - request disconnect or cancellation.
   * @returns page snapshot or change since the preceding snapshot.
   */
  async run(action: Action, target: string, signal: AbortSignal): Promise<string> {
    if (this.active) throw new BrowserProfileError(409, 'browser-action-busy', 'Wait for the current browser action to finish.')
    if ((!this.observed || this.bound !== target) && action.action !== 'open' && action.action !== 'snapshot') {
      throw new BrowserProfileError(409, 'browser-snapshot-required', 'Read a fresh browser snapshot before interacting.')
    }
    const stop = AbortSignal.any([signal, this.lifetime.signal])
    this.active = this.perform(action, target, stop)
    try {
      const page = await this.active
      stop.throwIfAborted()
      return page
    } catch (error) {
      this.bound = undefined
      this.observed = false
      if (error instanceof BrowserProfileError) throw error
      throw new BrowserProfileError(409, 'browser-action-unconfirmed', 'Action outcome unknown. Check control and read a fresh snapshot before deciding whether to retry.')
    } finally {
      this.active = undefined
    }
  }

  /** Abort pending work after the proxy has been revoked, then reclaim this session's local daemon. */
  async close(): Promise<void> {
    this.lifetime.abort()
    await this.active?.catch(() => undefined)
    // The native helper might already have exited on its own idle timer.
    await this.invoke(['close'], {}, AbortSignal.timeout(4000), true).catch(() => undefined)
    await rm(this.dir, { recursive: true, force: true, maxRetries: 3 })
  }
}
