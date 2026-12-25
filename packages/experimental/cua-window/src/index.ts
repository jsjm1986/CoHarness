/** Administrator-gated pilot. Loading the package alone does not grant desktop access. */
import { randomUUID } from 'node:crypto'
import { platform } from 'node:os'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { DesktopConfirmation, DesktopPreview, WindowPreview } from '@deepseek-ai/dsh-computer-use'
import { ComputerUseProviderName } from '@deepseek-ai/dsh-computer-use/brand'
import type { ExecutionInheritance } from '@deepseek-ai/dsh-execution-authority'
import { z } from 'zod'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { Config, type Application } from './config.ts'
import { WindowsNativeRuntime } from './native-runtime.ts'
import { createSharedNativeChannel } from './shared-native.ts'
import { Action, WindowDriver } from './window.ts'

export { Config }

/** Loader identity of the isolated single-window provider. */
export const name = 'experimental-cua-window'
/** Native process management and the deployment's exclusive driver registry. */
export const inject = ['computerUse', 'tools', 'systemPrompt', 'subprocess']

interface Selection {
  scope: ExecutionInheritance
  application: Application
  windowId: string
  until: number
  next: number
  abort: AbortController
  busy: boolean
}

/** No frame cache. Only the most recently addressed live window may be requested. */
class Preview implements WindowPreview {
  private readonly targets = new WeakMap<Agent, Selection>()

  constructor(private readonly ctx: Context, private readonly config: Config, private readonly driver: WindowDriver,
    private readonly lifetime: AbortSignal) {}

  select(agent: Agent, application: Application, windowId: string | undefined): void {
    this.forget(agent)
    const scope = this.ctx.get('executionAuthority')?.capture(agent)
    if (!windowId || !scope?.scopeId || !scope.primaryActorUserId || scope.unverifiedHistory) return
    this.targets.set(agent, { scope, application, windowId, until: Date.now() + this.config.windowTtlMs,
      next: 0, abort: new AbortController(), busy: false })
  }

  private forget(agent: Agent): void {
    this.targets.get(agent)?.abort.abort()
    this.targets.delete(agent)
  }

  clear(agent: Agent, userId: number): void {
    if (this.targets.get(agent)?.scope.primaryActorUserId === userId) this.forget(agent)
  }

  async read(agent: Agent, user: DesktopConfirmation, request: { after?: string } | undefined,
    signal: AbortSignal): Promise<DesktopPreview | undefined> {
    const target = this.targets.get(agent)
    const policies = this.ctx.get('computerUseAuthorization')
    const capturePreview = policies?.preview?.bind(policies)
    const execution = this.ctx.get('executionAuthority')
    if (!execution || !capturePreview || !user.confirmed || !user.eligible || !target
      || target.scope.primaryActorUserId !== user.userId) return
    const active = AbortSignal.any([signal, this.lifetime, target.abort.signal])
    const current = async () => {
      active.throwIfAborted()
      const scope = await execution.captureSession(agent.id)
      active.throwIfAborted()
      return this.ctx.get('executionAuthority') === execution && this.ctx.get('computerUseAuthorization') === policies
        && scope.primaryActorUserId === user.userId && scope.scopeId === target.scope.scopeId
        && !scope.unverifiedHistory && Date.now() < target.until
    }
    if (!await current()) { this.forget(agent); return }
    const intervalMs = this.config.frameIntervalMs
    if (request === undefined || target.busy || Date.now() < target.next) return { intervalMs }
    target.busy = true
    target.next = Date.now() + intervalMs
    try {
      const png = await execution.runCaptured(agent, target.scope, () => capturePreview(agent, user.userId, active, async (lease) => {
        if (!await current()) throw new Error('Window preview expired.')
        return (await this.driver.run(target.application, { method: 'frame', windowId: target.windowId }, AbortSignal.any([lease, active]))).png
      }))
      if (!await current() || !png) return
      return { intervalMs, frame: { id: randomUUID(), mediaType: 'image/png', data: png, capturedAt: Date.now(), app: target.application.alias } }
    } finally {
      target.busy = false
    }
  }
}

/**
 * Reserve one desktop provider and register a tool only after explicit configuration.
 * @param ctx - provider lifetime and deployment services.
 * @param config - application and executable pins, capture policy and native bounds.
 */
export function apply(ctx: Context, config: Config): void {
  if (!config.enabled) return
  const sha = /^[a-f0-9]{64}$/u
  if (!isAbsolute(config.helperPath) || !sha.test(config.helperSha256)) throw new Error('Configure an absolute helperPath and its SHA-256 digest.')
  const apps = new Map(config.applications.map(app => [app.alias, app]))
  if (!apps.size || apps.size !== config.applications.length || config.applications.some(app =>
    !/^[a-zA-Z0-9_-]+$/u.test(app.alias) || !app.selector.trim() || !sha.test(app.identity))) {
    throw new Error('Configure unique application aliases, selectors and pinned CUA identities.')
  }
  const life = new AbortController()
  const pending = new Set<Promise<unknown>>()
  const windows = platform() === 'win32' ? new WindowsNativeRuntime(ctx, config.pollIntervalMs) : undefined
  const driver = new WindowDriver(ctx, config, (owner, settings) => windows
    ? windows.connect({ ...settings, inputGap: config.inputGap, recentActivityWindowMs: 'off' })
    : createSharedNativeChannel(owner, settings, config))
  const preview = config.preview ? new Preview(ctx, config, driver, life.signal) : undefined
  async function track<T>(operation: Promise<T>): Promise<T> {
    pending.add(operation)
    try { return await operation } finally { pending.delete(operation) }
  }
  ctx.effect(function* () {
    yield ctx.computerUse.register(ComputerUseProviderName('cua-window'), preview ? { preview: {
      read: (...args) => track(preview.read(...args)), clear: (agent, id) => { preview.clear(agent, id) },
    } } : {})
    yield async () => {
      life.abort()
      await Promise.allSettled(pending)
      await windows?.dispose()
    }
    yield ctx.tools.register({
      name: 'cua_window',
      description: 'List visible windows of an allowed running application, inspect one window or send targeted input. Select windowId from listWindows. Coordinates are thousandths of the window (0–999). Verify the result with getState.',
      parameters: { ...z.toJSONSchema(Action), type: 'object' },
      output: { schema: {}, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args, execution) {
        const action = Action.parse(args)
        const application = apps.get(action.application)
        if (!application) throw new Error('This application is not enabled for window control.')
        if (platform() !== 'darwin' && platform() !== 'win32') {
          throw new Error('The native window provider supports macOS and Windows.')
        }
        const signal = AbortSignal.any([execution.signal, life.signal])
        signal.throwIfAborted()
        const agent = execution.agent
        return track(ctx.computerUse.run({ ...execution, signal }, async (lease) => {
          if (agent) preview?.select(agent, application, undefined)
          const result = await driver.run(application, action, lease)
          lease.throwIfAborted()
          if (agent && 'windowId' in action) preview?.select(agent, application, action.windowId)
          return result
        }))
      },
    })
    yield ctx.systemPrompt.section({
      name: 'computer-use:cua-window', order: ctx.systemPrompt.getSectionOrder('TOOL_COMPUTER_USE'),
      text: 'Use cua_window only for the following application aliases: ' + [...apps.keys()].join(', ')
        + '. Inspect the intended window first. Do not retry refused input via another route.',
    })
  }, 'cua-window.provider')
}
