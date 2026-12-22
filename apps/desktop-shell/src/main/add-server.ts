/** The add-server decision: normalize, probe, and decide whether the launcher must
 *  ask for explicit confirmation. Pure apart from the injected probe; the IPC layer
 *  stays a thin shell over this module so the behavior is testable without Electron. */
import { normalizeServerUrl } from '../shared/server-url.js'
import { probeServer, type ProbeFetch } from '../shared/probe-contract.js'

export type AddEvaluation =
  | { readonly kind: 'invalid' }
  | {
    /** The probe could not confirm a CoHarness instance. Adding is still possible
       *  through explicit user confirmation, because every gateway deployed before
       *  the identity endpoint fails this probe and the shell must stay usable
       *  against them. The window guards are the actual security boundary;
       *  verification is a confidence signal, not a gate. */
    readonly kind: 'unverified'
    readonly reason: 'network' | 'http-status' | 'invalid-body' | 'not-coharness'
    readonly detail?: string
    readonly status?: number
  }
  | { readonly kind: 'add'; readonly origin: string; readonly secure: boolean; readonly label: string }

function hostLabel(origin: string): string {
  try {
    return new URL(origin).host
  } catch {
    return origin
  }
}

/**
 * Evaluate one server-addition request.
 * @param input - raw user input from the launcher form.
 * @param probeFetch - transport for the instance probe.
 * @param allowUnverified - explicit user confirmation to add despite a failed probe.
 * @param probeEnabled - false only for the dev escape hatch; packaged builds always probe.
 * @returns the decision the IPC layer enacts.
 */
export async function evaluateServerAdd(
  input: string,
  probeFetch: ProbeFetch,
  allowUnverified: boolean,
  probeEnabled: boolean,
): Promise<AddEvaluation> {
  const normalized = normalizeServerUrl(input)
  if (!normalized.ok) return { kind: 'invalid' }
  let label = hostLabel(normalized.origin)
  if (probeEnabled) {
    const probe = await probeServer(normalized.origin, probeFetch)
    if (!probe.ok) {
      if (!allowUnverified) {
        const failure = { kind: 'unverified' as const, reason: probe.reason }
        if (probe.reason === 'network') return { ...failure, detail: probe.detail }
        if (probe.reason === 'http-status') return { ...failure, status: probe.status }
        return failure
      }
    } else if (probe.identity.instanceName !== null && probe.identity.instanceName.trim() !== '') {
      label = probe.identity.instanceName.trim()
    }
  }
  return { kind: 'add', origin: normalized.origin, secure: normalized.secure, label }
}
