/** Linux native containment decisions over injected host observations. */

import type { LiteralArgvOptions } from './linux-scope.ts'

/** Host observations behind each decision; the runtime supplies the real checks and tests script them. */
export interface LinuxScopeObservations {
  /** Run the deep transient-scope probe: literal-argv options when a scope can start, otherwise undefined. */
  probe(): LiteralArgvOptions | undefined
  /** Identify the process listening on the user manager's private socket, or undefined when none listens. */
  managerListener(): string | undefined
  /** Confirm the user manager before a launch under a positive verdict. */
  confirmManager(): boolean
  /** Identify the systemd-run binary scope launches resolve, or undefined when none resolves. */
  launcherIdentity(): string | undefined
}

/** Event that made the selector probe: the first selection or one that invalidated the previous verdict. */
export type LinuxProbeTrigger = 'first' | 'scope-not-started' | 'new-listener' | 'launcher-changed'

/** One containment decision and the branch that produced it. */
export type LinuxScopeDecision =
  | {
    readonly kind: 'scope'
    /** A probe found scope support, or a positive verdict confirmed the user manager. */
    readonly reason: 'probe-available' | 'manager-confirmed'
    readonly literalArgv: LiteralArgvOptions
    /** Probe count when the verdict was made; pass it to scopeNotStarted for a failed launch. */
    readonly generation: number
    readonly probe: LinuxProbeTrigger | undefined
  }
  | {
    readonly kind: 'fallback'
    /**
     * A probe found no scope support; a positive verdict failed to confirm the manager for this launch;
     * or a negative verdict saw no listener or an unchanged listener and launcher.
     */
    readonly reason: 'probe-unavailable' | 'manager-unconfirmed' | 'no-listener' | 'same-listener'
    readonly probe: LinuxProbeTrigger | undefined
  }

type LinuxScopeState =
  | { readonly kind: 'unprobed'; readonly trigger: LinuxProbeTrigger }
  | { readonly kind: 'available'; readonly literalArgv: LiteralArgvOptions; readonly launcher: string | undefined }
  | { readonly kind: 'unavailable'; readonly listener: string | undefined; readonly launcher: string | undefined }

/**
 * Probe on first use and after a scope launch fails to start its target. A positive verdict
 * checks the launcher identity and confirms the user manager on each selection. A negative
 * verdict retries when a new listener appears or the launcher changes under the same listener.
 * Without a listener, a negative verdict skips the launcher check.
 */
export class LinuxScopeSelector {
  private state: LinuxScopeState = { kind: 'unprobed', trigger: 'first' }
  private generation = 0

  /** @param observe - host checks consulted by each selection. */
  constructor(private readonly observe: LinuxScopeObservations) {}

  /**
   * Choose containment for one eligible launch.
   * @returns the decision and the branch that produced it.
   */
  select(): LinuxScopeDecision {
    const state = this.state
    if (state.kind === 'unprobed') return this.probe(state.trigger)
    if (state.kind === 'available') {
      if (this.observe.launcherIdentity() !== state.launcher) return this.probe('launcher-changed')
      return this.observe.confirmManager()
        ? { kind: 'scope', reason: 'manager-confirmed', literalArgv: state.literalArgv, generation: this.generation, probe: undefined }
        : { kind: 'fallback', reason: 'manager-unconfirmed', probe: undefined }
    }
    const listener = this.observe.managerListener()
    if (listener === undefined) return { kind: 'fallback', reason: 'no-listener', probe: undefined }
    if (listener !== state.listener) return this.probe('new-listener')
    if (this.observe.launcherIdentity() !== state.launcher) return this.probe('launcher-changed')
    return { kind: 'fallback', reason: 'same-listener', probe: undefined }
  }

  /**
   * Record that a scope launched under generation exited before its bootstrap started the target,
   * so the next selection probes again. Launches from a superseded probe are ignored.
   * @param generation - generation of the scope decision that launched it.
   */
  scopeNotStarted(generation: number): void {
    if (generation === this.generation) this.state = { kind: 'unprobed', trigger: 'scope-not-started' }
  }

  private probe(trigger: LinuxProbeTrigger): LinuxScopeDecision {
    this.generation += 1
    // Read before probing: a manager that starts during a failed probe then counts as a new listener.
    const listener = this.observe.managerListener()
    const launcher = this.observe.launcherIdentity()
    const literalArgv = this.observe.probe()
    if (literalArgv === undefined) {
      this.state = { kind: 'unavailable', listener, launcher }
      return { kind: 'fallback', reason: 'probe-unavailable', probe: trigger }
    }
    this.state = { kind: 'available', literalArgv, launcher }
    return { kind: 'scope', reason: 'probe-available', literalArgv, generation: this.generation, probe: trigger }
  }
}
