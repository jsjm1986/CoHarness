/**
 * The probe contract between shells and the CoHarness Gateway instance
 * identity endpoint. Pure module: no Electron imports.
 * The gateway serves `GET /.well-known/coharness` unauthenticated.
 */

export const WELL_KNOWN_PATH = '/.well-known/coharness'

/** Body of a successful instance-identity response. Unknown extra fields are ignored for forward compatibility. */
export interface InstanceIdentity {
  readonly product: string
  readonly version: string | null
  readonly release: string | null
  readonly instanceName: string | null
}

export type ProbeFailure =
  | { readonly ok: false; readonly reason: 'network'; readonly detail: string }
  | { readonly ok: false; readonly reason: 'http-status'; readonly status: number }
  | { readonly ok: false; readonly reason: 'invalid-body' }
  | { readonly ok: false; readonly reason: 'not-coharness' }

export type ProbeResult = { readonly ok: true; readonly identity: InstanceIdentity } | ProbeFailure

/** Validate a decoded JSON body as the instance identity contract. */
export function parseInstanceIdentity(body: unknown): InstanceIdentity | null {
  if (typeof body !== 'object' || body === null) return null
  const record = body as Record<string, unknown>
  if (typeof record.product !== 'string') return null
  const nullable = (value: unknown): string | null | undefined =>
    value === null || typeof value === 'string' ? value : undefined
  const version = nullable(record.version)
  const release = nullable(record.release)
  const instanceName = nullable(record.instanceName)
  if (version === undefined || release === undefined || instanceName === undefined) return null
  return { product: record.product, version, release, instanceName }
}

/** Fetch-like subset the probe needs; Electron's net.fetch in production, node fetch or a mock in tests. */
export type ProbeFetch = (url: string, init: {
  readonly method: string
  readonly headers: Record<string, string>
  readonly redirect: 'manual'
  readonly signal: AbortSignal
}) => Promise<{ readonly status: number; json(): Promise<unknown> }>

/**
 * Probe one origin for the CoHarness instance identity.
 * @param origin - canonical server origin from normalizeServerUrl.
 * @param fetchImpl - Production uses Electron net.fetch so enterprise proxies apply.
 * @param timeoutMs - Total time allowed for the request and identity body, in milliseconds.
 * @returns The verified identity or a failure. A timeout aborts the request and reports a network failure.
 */
export async function probeServer(origin: string, fetchImpl: ProbeFetch, timeoutMs = 8000): Promise<ProbeResult> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error('probe timed out')
      // Settle the deadline even if the transport ignores cancellation or rejects with a different error.
      reject(error)
      controller.abort(error)
    }, timeoutMs)
  })
  try {
    return await Promise.race([readIdentity(origin, fetchImpl, controller.signal), deadline])
  } catch (error) {
    return { ok: false, reason: 'network', detail: error instanceof Error ? error.message : String(error) }
  } finally {
    clearTimeout(timer)
  }
}

async function readIdentity(origin: string, fetchImpl: ProbeFetch, signal: AbortSignal): Promise<ProbeResult> {
  const response = await fetchImpl(`${origin}${WELL_KNOWN_PATH}`, {
    method: 'GET',
    headers: { accept: 'application/json' },
    redirect: 'manual',
    signal,
  })
  signal.throwIfAborted()
  if (response.status !== 200) return { ok: false, reason: 'http-status', status: response.status }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return { ok: false, reason: 'invalid-body' }
  }
  signal.throwIfAborted()
  const identity = parseInstanceIdentity(body)
  if (identity === null) return { ok: false, reason: 'invalid-body' }
  if (identity.product !== 'coharness') return { ok: false, reason: 'not-coharness' }
  return { ok: true, identity }
}
