/**
 * Gateway-backed provider for `ctx.browserProfiles`.
 *
 * Routes managed browser profile discovery, exclusive lease acquisition,
 * human-agent handoff, and release through the authenticated Gateway loopback
 * `/internal/runtime/browser-profiles/*` endpoints. Rejects external shared
 * session principals fail-closed before leaving the Runtime.
 * @module @deepseek-ai/dsh-browser-profile-gateway
 */

import { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import {
  BrowserLeaseId,
  BrowserProfileError,
  BrowserProfileId,
  BrowserProfiles,
  type AuthorizedBrowserProfile,
  type BrowserControlOwner,
  type BrowserProfileAcquireResult,
  type BrowserProfileErrorCode,
  type BrowserProfileLease,
  type BrowserProfileReleaseResult,
} from '@deepseek-ai/dsh-browser-profile'
import { readGatewayResponseJson } from '@deepseek-ai/dsh-gateway-runtime'
import type {} from '@deepseek-ai/dsh-gateway-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

const PREFIX = '/internal/runtime/browser-profiles'

/** Configuration for the Gateway-backed managed browser profile provider. */
export interface Config {
  /** Maximum milliseconds allowed for one Gateway loopback request. */
  timeoutMs: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function mapStatusToCode(status: number): BrowserProfileErrorCode {
  if (status === 403) return 'BROWSER_PROFILE_FORBIDDEN'
  if (status === 404) return 'BROWSER_PROFILE_NOT_FOUND'
  if (status === 409) return 'BROWSER_PROFILE_CONFLICT'
  if (status === 400) return 'BROWSER_PROFILE_INVALID'
  if (status === 503) return 'BROWSER_PROFILE_UNAVAILABLE'
  return 'BROWSER_PROFILE_TRANSPORT'
}

function parseLease(raw: unknown): BrowserProfileLease {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.fencing !== 'number'
    || (raw.controlOwner !== 'human' && raw.controlOwner !== 'agent')) {
    throw new BrowserProfileError('Invalid lease response from Gateway', 'BROWSER_PROFILE_TRANSPORT')
  }
  return {
    id: BrowserLeaseId(raw.id),
    fencing: raw.fencing,
    controlOwner: raw.controlOwner,
    handoffReason: typeof raw.handoffReason === 'string' ? raw.handoffReason : null,
  }
}

function parseAuthorizedProfile(raw: unknown): AuthorizedBrowserProfile {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.displayName !== 'string'
    || (raw.scope !== 'system' && raw.scope !== 'user') || !Array.isArray(raw.siteTags)
    || !isRecord(raw.fingerprintSummary) || !isRecord(raw.fingerprintSummary.viewport)) {
    throw new BrowserProfileError('Invalid browser profile response from Gateway', 'BROWSER_PROFILE_TRANSPORT')
  }
  const fp = raw.fingerprintSummary
  const vp = fp.viewport as Record<string, unknown>
  const engineKind = raw.engineKind === 'chromium_lite' || raw.engineKind === 'chromium_headed_vnc'
    || raw.engineKind === 'camoucat_vnc' || raw.engineKind === 'fingerprint_chromium_vnc'
    ? raw.engineKind
    : undefined
  const lastExitRisk = raw.lastExitRisk === 'low_isp_or_residential' || raw.lastExitRisk === 'high_datacenter' || raw.lastExitRisk === 'unknown'
    ? raw.lastExitRisk
    : null
  const enforcementLevel = fp.enforcementLevel === 'basic_flags' || fp.enforcementLevel === 'native_headed' || fp.enforcementLevel === 'cpp_kernel'
    ? fp.enforcementLevel
    : undefined
  return {
    id: BrowserProfileId(raw.id),
    displayName: raw.displayName,
    scope: raw.scope,
    ...(engineKind === undefined ? {} : { engineKind }),
    siteTags: raw.siteTags.filter((tag): tag is string => typeof tag === 'string'),
    notes: typeof raw.notes === 'string' ? raw.notes : null,
    allowAgentUse: raw.allowAgentUse === true,
    callerHoldsLease: raw.callerHoldsLease === true,
    callerQueuePosition: typeof raw.callerQueuePosition === 'number' ? raw.callerQueuePosition : null,
    occupied: raw.occupied === true,
    controlOwner: raw.controlOwner === 'human' || raw.controlOwner === 'agent' ? raw.controlOwner : null,
    ...(lastExitRisk === null ? {} : { lastExitRisk }),
    fingerprintSummary: {
      platform: typeof fp.platform === 'string' ? fp.platform : 'unknown',
      locale: typeof fp.locale === 'string' ? fp.locale : 'unknown',
      timezoneId: typeof fp.timezoneId === 'string' ? fp.timezoneId : 'UTC',
      viewport: {
        width: typeof vp.width === 'number' ? vp.width : 1280,
        height: typeof vp.height === 'number' ? vp.height : 720,
        deviceScaleFactor: typeof vp.deviceScaleFactor === 'number' ? vp.deviceScaleFactor : 1,
      },
      collisionKey: typeof fp.collisionKey === 'string' ? fp.collisionKey : '',
      ...(enforcementLevel === undefined ? {} : { enforcementLevel }),
    },
  }
}

/** Gateway-backed implementation of {@link BrowserProfiles}. */
export class GatewayBrowserProfiles extends BrowserProfiles {
  static inject = ['gatewayRuntime']
  static Config: Schema<Config> = Schema.object({
    timeoutMs: Schema.natural().min(1000).max(120_000).default(30_000),
  })

  private readonly timeoutMs: number

  constructor(ctx: Context, config: Config) {
    super(ctx)
    this.timeoutMs = config.timeoutMs
  }

  private async call(path: string, init: { method: 'GET' | 'POST'; body?: unknown; signal?: AbortSignal }): Promise<unknown> {
    const interactive = this.ctx.gatewayRuntime.interactive()
    // Fail-closed local check: external session-share principals never touch managed browser profiles.
    if (interactive?.claims.share !== undefined) {
      throw new BrowserProfileError(
        'External shared sessions are forbidden from accessing managed browser profiles',
        'BROWSER_PROFILE_FORBIDDEN',
      )
    }

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs)
    const signal = init.signal === undefined ? timeoutSignal : AbortSignal.any([init.signal, timeoutSignal])
    const response = await this.ctx.gatewayRuntime.request(path, {
      method: init.method,
      ...(init.body === undefined ? {} : {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(init.body),
      }),
      ...(interactive === undefined ? {} : { principal: interactive }),
      signal,
    })

    const payload = await readGatewayResponseJson(response, undefined, signal).catch(() => undefined)
    if (!response.ok) {
      const message = isRecord(payload) && typeof payload.message === 'string'
        ? payload.message
        : isRecord(payload) && typeof payload.error === 'string'
          ? payload.error
          : `Gateway browser profile request failed (${response.status})`
      throw new BrowserProfileError(message, mapStatusToCode(response.status))
    }
    return payload
  }

  async list(sessionId: SessionId, signal?: AbortSignal): Promise<readonly AuthorizedBrowserProfile[]> {
    const qs = new URLSearchParams({ sessionId: String(sessionId) })
    const payload = await this.call(`${PREFIX}?${qs.toString()}`, { method: 'GET', ...(signal ? { signal } : {}) })
    if (!isRecord(payload) || !Array.isArray(payload.items)) {
      throw new BrowserProfileError('Invalid browser profile list from Gateway', 'BROWSER_PROFILE_TRANSPORT')
    }
    return payload.items.map(parseAuthorizedProfile)
  }

  async acquire(
    profileId: BrowserProfileId,
    sessionId: SessionId,
    reason?: string,
    signal?: AbortSignal,
  ): Promise<BrowserProfileAcquireResult> {
    const payload = await this.call(`${PREFIX}/${encodeURIComponent(String(profileId))}/lease/acquire`, {
      method: 'POST',
      body: {
        sessionId: String(sessionId),
        controlOwner: 'agent',
        ...(reason === undefined ? {} : { reason }),
      },
      ...(signal ? { signal } : {}),
    })
    if (!isRecord(payload)) {
      throw new BrowserProfileError('Invalid lease acquire response from Gateway', 'BROWSER_PROFILE_TRANSPORT')
    }
    if (payload.status === 'queued') {
      if (typeof payload.queueId !== 'string' || typeof payload.position !== 'number' || typeof payload.aheadCount !== 'number') {
        throw new BrowserProfileError('Invalid queue response from Gateway', 'BROWSER_PROFILE_TRANSPORT')
      }
      return {
        status: 'queued',
        queueId: payload.queueId,
        position: payload.position,
        aheadCount: payload.aheadCount,
        holderUsername: typeof payload.holderUsername === 'string' ? payload.holderUsername : null,
      }
    }
    if (payload.status === 'acquired') {
      const engineKind = payload.engineKind === 'chromium_lite' || payload.engineKind === 'chromium_headed_vnc'
        || payload.engineKind === 'camoucat_vnc' || payload.engineKind === 'fingerprint_chromium_vnc'
        ? payload.engineKind
        : undefined
      if (payload.agentMode === 'vnc_headed') {
        return {
          status: 'acquired',
          lease: parseLease(payload.lease),
          reused: payload.reused === true,
          ...(engineKind === undefined ? {} : { engineKind }),
          agentMode: 'vnc_headed',
          ...(typeof payload.vncBackend === 'string' ? { vncBackend: payload.vncBackend } : {}),
          cdpHttpEndpoint: null,
          cdpWsEndpoint: null,
        }
      }
      if (typeof payload.cdpHttpEndpoint === 'string' && typeof payload.cdpWsEndpoint === 'string') {
        return {
          status: 'acquired',
          lease: parseLease(payload.lease),
          reused: payload.reused === true,
          ...(engineKind === undefined ? {} : { engineKind }),
          agentMode: 'cdp',
          cdpHttpEndpoint: payload.cdpHttpEndpoint,
          cdpWsEndpoint: payload.cdpWsEndpoint,
        }
      }
    }
    throw new BrowserProfileError('Unexpected lease acquire status from Gateway', 'BROWSER_PROFILE_TRANSPORT')
  }

  async handoff(
    profileId: BrowserProfileId,
    sessionId: SessionId,
    controlOwner: BrowserControlOwner,
    reason?: string,
    signal?: AbortSignal,
  ): Promise<BrowserProfileLease> {
    const payload = await this.call(`${PREFIX}/${encodeURIComponent(String(profileId))}/lease/handoff`, {
      method: 'POST',
      body: {
        sessionId: String(sessionId),
        controlOwner,
        ...(reason === undefined ? {} : { reason }),
      },
      ...(signal ? { signal } : {}),
    })
    if (!isRecord(payload)) {
      throw new BrowserProfileError('Invalid lease handoff response from Gateway', 'BROWSER_PROFILE_TRANSPORT')
    }
    return parseLease(payload.lease)
  }

  async release(
    profileId: BrowserProfileId,
    sessionId: SessionId,
    reason?: string,
    signal?: AbortSignal,
  ): Promise<BrowserProfileReleaseResult> {
    const payload = await this.call(`${PREFIX}/${encodeURIComponent(String(profileId))}/lease/release`, {
      method: 'POST',
      body: {
        sessionId: String(sessionId),
        ...(reason === undefined ? {} : { reason }),
      },
      ...(signal ? { signal } : {}),
    })
    if (!isRecord(payload)) {
      throw new BrowserProfileError('Invalid lease release response from Gateway', 'BROWSER_PROFILE_TRANSPORT')
    }
    return {
      releasedLeaseId: typeof payload.releasedLeaseId === 'string' ? BrowserLeaseId(payload.releasedLeaseId) : null,
      promotedNext: payload.promotedLease !== null && payload.promotedLease !== undefined,
    }
  }

  async cancelQueue(profileId: BrowserProfileId, sessionId: SessionId, signal?: AbortSignal): Promise<boolean> {
    const payload = await this.call(`${PREFIX}/${encodeURIComponent(String(profileId))}/queue/cancel`, {
      method: 'POST',
      body: { sessionId: String(sessionId) },
      ...(signal ? { signal } : {}),
    })
    return isRecord(payload) && payload.cancelled === true
  }
}

export default GatewayBrowserProfiles
