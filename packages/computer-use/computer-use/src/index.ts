/**
 * Exclusive named registration for the computer-use capability.
 * @module @deepseek-ai/dsh-computer-use
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ComputerUseUnavailableReason, DesktopActivity, DesktopConfirmation, DesktopPreview } from './types.ts'
export type {
  ComputerUseUnavailableReason, DesktopActivity, DesktopConfirmation, DesktopFrame, DesktopOccupancy, DesktopPreview, DesktopStatus,
} from './types.ts'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-execution-authority'
import type { ComputerUseProviderName } from './brand.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    computerUse: ComputerUseRegistry
    /** Deployment-owned desktop permission, confirmation and lease enforcement. */
    computerUseAuthorization: ComputerUseAuthorization
    /** Read-only deployment environment facts; does not reserve or authorize a driver. */
    computerUseEnvironment: ComputerUseEnvironment
  }
}

/** A known limitation used only while no desktop provider is registered. */
export interface ComputerUseEnvironment {
  /** Missing graphical session or no enabled desktop driver; neither grants OS access. */
  readonly unavailableReason: ComputerUseUnavailableReason
}

/**
 * Read desktop availability without loading or reserving a driver.
 * A registered provider determines its own availability, including an external desktop.
 * @param ctx - current deployment services.
 * @returns the provider's limitation, the environment fallback, or no known limitation.
 */
export function computerUseUnavailableReason(ctx: Context): ComputerUseUnavailableReason | undefined {
  const registry = ctx.get('computerUse')
  return registry?.providerName === undefined ? ctx.get('computerUseEnvironment')?.unavailableReason : registry.unavailableReason
}

/** The desktop policy owns authorization and the lease for the complete driver call. */
export interface ComputerUseAuthorization {
  /**
   * Deliver one frame while the conversation already holds the desktop. Viewing neither
   * requests nor extends the lease, and a failed or abandoned view leaves the workflow running.
   * @param agent - live member of the conversation being watched.
   * @param viewer - account whose viewing is recorded.
   * @param signal - lifetime of the authorized request.
   * @param operation - read one window; its signal also carries lease loss.
   * @returns the frame, or undefined when there is none or the conversation no longer holds the desktop.
   */
  preview?<T>(agent: Agent, viewer: number, signal: AbortSignal,
    operation: (signal: AbortSignal) => Promise<T | undefined>): Promise<T | undefined>
  /**
   * Resolve the conversation whose application and lease cover an Agent.
   * @param agent - live root or descendant.
   * @returns the root that owns desktop state.
   */
  root?(agent: Agent): Agent
  /**
   * Read the conversation's desktop phase without contacting the coordinator.
   * @param agent - live root or descendant.
   * @param userId - reading account; a request for an application is shown only to its participants.
   * @returns the phase, or undefined while the desktop is neither requested nor held.
   */
  activity?(agent: Agent, userId: number): DesktopActivity | undefined
  /** Optional interactive confirmation owner; tools cannot impersonate its user. */
  readonly confirmation?: DesktopConfirmationController | undefined
  /**
   * Verify the actual actor, then hold desktop authority until the call settles.
   * @param execution - exact tool execution, including its live Agent and cancellation.
   * @param operation - driver effect; the supplied signal also carries revocation and lease loss.
   * @returns the result only while the grant remains valid; cleanup is awaited on rejection.
   */
  run<T>(execution: ToolExecution, operation: (signal: AbortSignal) => Promise<T>): Promise<T>
}

/** User gestures remain distinct from model approval and execution authority. */
export interface DesktopConfirmationController {
  /**
   * Read current-user eligibility and confirmation for the caller's live root.
   * @param agent - exact active pane's Agent.
   * @param signal - request cancellation.
   * @returns the server's current root, desktop and personal confirmation.
   */
  read(agent: Agent, signal: AbortSignal): Promise<DesktopConfirmation>
  /**
   * Confirm or withdraw only the interactive user's decision for the displayed target.
   * @param agent - exact active pane's Agent.
   * @param expected - root, node and desktop displayed before the gesture.
   * @param confirmed - explicit user choice.
   * @param signal - request cancellation.
   * @returns the freshly read confirmation after saving.
   */
  set(agent: Agent, expected: Pick<DesktopConfirmation, 'rootSessionId' | 'nodeId' | 'desktop'>,
    confirmed: boolean, signal: AbortSignal): Promise<DesktopConfirmation>
}

/** A known environment limitation, reported before invoking a desktop driver. */
export class ComputerUseUnavailableError extends Error {
  /** @param reason - missing graphical session or explicit provider configuration. */
  constructor(readonly reason: ComputerUseUnavailableReason) {
    super(reason === 'headless'
      ? 'This server has no detected graphical desktop. Native Computer Use is unavailable; headless browser automation is separate.'
      : 'Native Computer Use is disabled in this provider configuration.')
    this.name = 'ComputerUseUnavailableError'
  }
}

/** Private Web preview belonging to an explicitly installed provider. */
export interface WindowPreview {
  /**
   * Read capabilities or one frame under the operator's current authority.
   * @param agent - exact live pane owner.
   * @param user - current interactive confirmation from the deployment.
   * @param request - frame request with the frame the browser already shows; undefined checks availability only.
   * @param signal - principal and request lifetime.
   * @returns preview data for this operator only.
   */
  read(agent: Agent, user: DesktopConfirmation, request: { after?: string } | undefined,
    signal: AbortSignal): Promise<DesktopPreview | undefined>
  /**
   * Forget the user's last selected window and cancel any pending capture.
   * @param agent - exact live pane owner.
   * @param userId - withdrawing operator.
   */
  clear(agent: Agent, userId: number): void
}

/** Owns one optional provider registration in the shared computer-use service. */
export class ComputerUseRegistry extends Service {
  private registration: ComputerUseProviderName | undefined
  private unavailable: ComputerUseUnavailableReason | undefined
  private managed = false
  private windowPreview: WindowPreview | undefined

  /** Authenticated single-window preview, only while its provider is active. */
  get preview(): WindowPreview | undefined { return this.windowPreview }

  constructor(ctx: Context) {
    super(ctx, 'computerUse')
    const observeAuthority = (): void => {
      this.managed ||= ctx.get('executionAuthorityRequired') === true || ctx.get('executionAuthority') !== undefined
    }
    observeAuthority()
    ctx.on('internal/service', observeAuthority)
  }

  /**
   * Execute a driver call under the deployment's desktop policy.
   * Managed runtimes never recover local desktop authority when their policy unloads.
   * @param execution - actual tool caller and cancellation.
   * @param operation - native or MCP operation after authorization.
   * @returns the authorized driver result.
   */
  async run<T>(execution: ToolExecution, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    execution.signal.throwIfAborted()
    const unavailable = this.unavailableReason
    if (unavailable !== undefined) throw new ComputerUseUnavailableError(unavailable)
    this.managed ||= this.ctx.get('executionAuthorityRequired') === true || this.ctx.get('executionAuthority') !== undefined
    const authorization = this.ctx.get('computerUseAuthorization')
    if (this.managed && (authorization === undefined || execution.agent === undefined)) {
      throw new Error('Managed desktop access requires an authorized Session and an active desktop policy.')
    }
    const invoke = async (signal: AbortSignal): Promise<T> => {
      const combined = AbortSignal.any([execution.signal, signal])
      combined.throwIfAborted()
      const result = await operation(combined)
      combined.throwIfAborted()
      return result
    }
    return authorization === undefined ? invoke(execution.signal) : authorization.run(execution, invoke)
  }

  /** Name of the registered provider, including while its resources are closing. */
  get providerName(): ComputerUseProviderName | undefined {
    return this.registration
  }

  /** Registered provider's limitation, or the environment fallback without a provider; never OS authorization. */
  get unavailableReason(): ComputerUseUnavailableReason | undefined {
    return this.registration === undefined ? this.ctx.get('computerUseEnvironment')?.unavailableReason : this.unavailable
  }

  /**
   * Reserve the sole provider slot until the contribution is disposed.
   * A second registration fails even when it repeats the current name. Providers
   * must stop their tools and await owned work before releasing this registration.
   * @param name - provider-owned name used in registration diagnostics.
   * @param options - provider limitation or optional authenticated window preview.
   * @returns the effect disposer for this exact registration.
   */
  register(name: ComputerUseProviderName,
    options?: { unavailableReason?: ComputerUseUnavailableReason; preview?: WindowPreview }): () => Promise<void> {
    if (this.registration !== undefined) {
      throw new Error(`computer use provider "${this.registration}" is already registered`)
    }
    return this.ctx.effect(() => {
      this.registration = name
      this.unavailable = options?.unavailableReason
      this.windowPreview = options?.preview
      return () => {
        this.registration = undefined
        this.windowPreview = undefined
        this.unavailable = undefined
      }
    }, 'computerUse.register()')
  }
}

export default ComputerUseRegistry
