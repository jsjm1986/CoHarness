/**
 * Gateway-backed provider for `ctx.browserProfiles`.
 *
 * Routes managed browser profile discovery, exclusive lease acquisition,
 * human-agent handoff, and release through the authenticated Gateway loopback
 * `/internal/runtime/browser-profiles/*` endpoints. Rejects external shared
 * session principals fail-closed before leaving the Runtime.
 * @module @deepseek-ai/dsh-browser-profile-gateway
 */

import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import Schema from '@deepseek-ai/schemastery'
import {
  BrowserLeaseId,
  BrowserProfileError,
  BrowserProfileId,
  BrowserProfiles,
  type AuthorizedBrowserProfile,
  type BrowserOperation,
  type BrowserProfileAcquireResult,
  type BrowserProfileErrorCode,
  type BrowserProfileLease,
  type BrowserProfileReleaseResult,
} from '@deepseek-ai/dsh-browser-profile'
import { readGatewayResponseJson } from '@deepseek-ai/dsh-gateway-runtime'
import type {} from '@deepseek-ai/dsh-gateway-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-user-questions'
import { continuedProfile, profilePicker, requestedProfile, resolveProfile, type ProfileName } from './selection.ts'

const PREFIX = '/internal/runtime/browser-profiles'

/** Configuration for the Gateway-backed managed browser profile provider. */
export interface Config {
  /** Maximum milliseconds allowed for one Gateway loopback request. */
  timeoutMs: number
  /** Poll only while a tool is waiting for its own queue entry or an explicit return. */
  waitIntervalMs: number
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu
const targetId = /^[a-f0-9]{32}$/iu

interface BrowserRequest {
  acquisition?: 'required' | 'pending' | 'stopped'
  readonly profileId: BrowserProfileId
  readonly scope?: 'browser' | 'page'
  view?: { readonly leaseId: BrowserLeaseId; readonly targetId: string }
}

interface NamedRequest extends ProfileName {
  readonly sidebar?: BrowserRequest
}

interface BlockedSelection {
  readonly error: BrowserProfileError
  readonly missing?: { name: ProfileName; profiles: readonly AuthorizedBrowserProfile[] }
}

interface Handback {
  readonly leaseId: BrowserLeaseId
  view?: BrowserRequest['view']
  readerId?: SessionId
  phase: 'unread' | 'ready' | 'stopped'
}

// A fresh snapshot cannot prove whether the user already submitted the form.
// One answer covers only this invocation. Neither page text nor a tool argument can authorize it.
async function confirmActivation(ctx: Context, sessionId: SessionId, click: boolean, signal?: AbortSignal): Promise<boolean> {
  const agent = ctx.get('agents')?.get(sessionId)
  const questions = ctx.get('userQuestions')
  if (!agent || !questions) return false
  const id = 'browser-after-return'
  const question = click
    ? { zh: '交还后，允许智能体点击一次吗？', en: 'Allow one click after handback?' }
    : { zh: '交还后，允许智能体按键一次吗？', en: 'Allow one keypress after handback?' }
  const detail = {
    zh: '此操作可能重复提交。请先核对浏览器页面。已提交或不确定时，请拒绝并结束本轮操作。',
    en: 'This could submit the form again. Check the browser first. If you already submitted or are unsure, decline to stop this turn.',
  }
  const approve = { zh: '仅允许这一次', en: 'Allow once' }
  const reject = '拒绝'
  const { answers } = await questions.ask({
    agent, ...(signal ? { signal } : {}),
    questions: [{
      id, question: question.zh, detail: detail.zh,
      options: [{ label: reject }, { label: approve.zh }],
      intent: { kind: 'approval', approve: approve.zh, reject, display: { question, detail, approve } },
    }],
  })
  signal?.throwIfAborted()
  const [answer] = answers
  return answers.length === 1 && answer?.id === id && answer.custom === undefined
    && answer.selected.length === 1 && answer.selected[0] === approve.zh
}

// The prompt receipt selects an existing view. It never grants access or control.
function sidebarRequest(id: string): BrowserRequest | undefined {
  if (!id.startsWith('browser-use.')) return undefined
  const parts = id.split('.').slice(1)
  // Older instructions had no scope. Keep their original single-tab restriction.
  const scope = parts.length === 4 ? 'page' : parts.shift()
  if (scope !== 'browser' && scope !== 'page') throw new BrowserProfileError('Invalid browser scope.', 'BROWSER_PROFILE_INVALID')
  const [profile, lease, target, nonce, extra] = parts
  if (nonce && /^[0-9a-f]{32}$/u.test(nonce) && extra === undefined && profile && (profile === 'temporary' || uuid.test(profile))) {
    const profileId = BrowserProfileId(profile)
    if (profile === 'temporary' && lease === 'new' && target === 'new') return { profileId, scope }
    if (lease && uuid.test(lease) && target && targetId.test(target)) {
      return { profileId, scope, view: { leaseId: BrowserLeaseId(lease), targetId: target } }
    }
  }
  throw new BrowserProfileError('Invalid browser selection. Select the page again.', 'BROWSER_PROFILE_INVALID')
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
    || (raw.scope !== 'system' && raw.scope !== 'user' && raw.scope !== 'temporary') || !Array.isArray(raw.siteTags)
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
    waitIntervalMs: Schema.natural().min(250).max(30_000).default(3000),
    timeoutMs: Schema.natural().min(1000).max(120_000).default(30_000),
  })

  private readonly timeoutMs: number
  private readonly waitIntervalMs: number
  private readonly selections = new Map<SessionId, BrowserRequest | NamedRequest | BlockedSelection>()
  private readonly listed = new Map<SessionId, readonly AuthorizedBrowserProfile[]>()
  private readonly returned = new Map<SessionId, Handback>()

  constructor(ctx: Context, config: Config) {
    super(ctx)
    this.timeoutMs = config.timeoutMs
    this.waitIntervalMs = config.waitIntervalMs
    ctx.on('agent/pre-step', async ({ agent, turn, step, messages }, next) => {
      const decision = await next()
      if (step === 1) {
        this.selections.delete(agent.id)
        this.listed.delete(agent.id)
        this.returned.delete(agent.id)
      }
      if (decision.kind === 'enter') {
        if (step === 1 && ctx.get('projectQuestionsGateway')) {
          const questions = ctx.get('userQuestions')
          if (!questions) throw new Error('Project questions require the user question service')
          const choice = continuedProfile(questions.projectWork(agent.session).values(), turn)
          if (choice) this.selections.set(agent.id, choice)
        }
        // Only a later model step can use the new snapshot. Calls in its batch were planned without it.
        for (const read of this.returned.values()) {
          if (read.phase === 'unread' && read.readerId === agent.id) read.phase = 'ready'
        }
        for (const { source, content } of messages) {
          const kind: string = source.kind
          if (kind !== 'user' && kind !== 'schedule') continue
          const sidebar = 'rpcId' in source && typeof source.rpcId === 'string' ? sidebarRequest(source.rpcId) : undefined
          const named = requestedProfile(content.filter(part => part.type === 'text').map(part => part.text).join('\n'))
          if (sidebar) this.selections.set(agent.id, named ? { ...named, sidebar } : sidebar)
          else if (named && !this.selections.has(agent.id)) this.selections.set(agent.id, named)
        }
      }
      return decision
    })
    ctx.on('project-questions/choices', ({ agent, questions }) => {
      const current = this.selections.get(agent.id)
      const missing = current && 'error' in current ? current.missing : undefined
      const profiles = missing?.profiles ?? (!current && this.listed.get(agent.id))
      return profiles ? profilePicker(missing?.name, profiles, questions)?.catalog : undefined
    })
    ctx.on('user-questions/request', async (request, next) => {
      const { agent, signal } = request
      const current = agent && this.selections.get(agent.id)
      if (!agent || !current || !('error' in current) || !current.missing || signal?.aborted) return next()
      const picker = profilePicker(current.missing.name, current.missing.profiles, request.questions)
      if (!picker) return next()
      request.questions = [picker.question]
      const answer = await next()
      const choice = picker.confirm(answer)
      if (choice && !signal?.aborted && this.selections.get(agent.id) === current) this.selections.set(agent.id, choice)
      return answer
    }, { prepend: true })
    // A stop listener can steer another step in the same turn. Keep the original scope through that step.
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'turn/end') return
      this.selections.delete(session.id)
      this.listed.delete(session.id)
      this.returned.delete(session.id)
    })
  }

  private async select(profileId: BrowserProfileId, sessionId: SessionId, signal?: AbortSignal): Promise<BrowserRequest> {
    let bound = this.selections.get(sessionId)
    if (bound && 'requestedName' in bound) {
      await this.list(sessionId, signal)
      bound = this.selections.get(sessionId)
      if (!bound || 'requestedName' in bound) {
        throw new BrowserProfileError('浏览器选择已变化。 Browser selection changed.', 'BROWSER_PROFILE_CONFLICT')
      }
    }
    if (bound && 'error' in bound) throw bound.error
    if (bound && profileId !== 'default' && profileId !== bound.profileId) {
      throw new BrowserProfileError('请使用指定的浏览器身份，省略 profileId。 Use the selected browser. Omit profileId.', 'BROWSER_PROFILE_CONFLICT')
    }
    return bound ?? { profileId }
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

    const payload = await readGatewayResponseJson(response, undefined, signal).catch(() => {
      signal.throwIfAborted()
      return undefined
    })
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
    const selection = this.selections.get(sessionId)
    const qs = new URLSearchParams({ sessionId: String(sessionId) })
    const payload = await this.call(`${PREFIX}?${qs.toString()}`, { method: 'GET', ...(signal ? { signal } : {}) })
    if (!isRecord(payload) || !Array.isArray(payload.items)) {
      throw new BrowserProfileError('Invalid browser profile list from Gateway', 'BROWSER_PROFILE_TRANSPORT')
    }
    const profiles = payload.items.map(parseAuthorizedProfile)
    if (!selection && this.ctx.get('projectQuestionsGateway') && !signal?.aborted) this.listed.set(sessionId, profiles)
    if (selection && 'requestedName' in selection && selection === this.selections.get(sessionId)) {
      const match = resolveProfile(selection, profiles)
      if (match instanceof BrowserProfileError) {
        const canClarify = match.code === 'BROWSER_PROFILE_NOT_FOUND' && !selection.sidebar && !selection.confirmedId
        this.selections.set(sessionId, canClarify ? { error: match, missing: { name: selection, profiles } } : { error: match })
      } else if (selection.sidebar && selection.sidebar.profileId !== match.id) {
        this.selections.set(sessionId, { error: new BrowserProfileError(
          '指令与侧栏的浏览器身份不一致，请核对后重试。 The named profile differs from the sidebar selection. Check the browser and retry.',
          'BROWSER_PROFILE_CONFLICT',
        ) })
      } else {
        this.selections.set(sessionId, selection.sidebar ?? {
          profileId: match.id, scope: 'browser', ...match.callerHoldsLease ? {} : { acquisition: 'required' },
        })
      }
    }
    return profiles
  }

  async acquire(
    profileId: BrowserProfileId,
    sessionId: SessionId,
    reason?: string,
    signal?: AbortSignal,
  ): Promise<BrowserProfileAcquireResult> {
    const selected = await this.select(profileId, sessionId, signal)
    const path = `${PREFIX}/${encodeURIComponent(String(selected.profileId))}`
    if (selected.acquisition === 'pending') {
      throw new BrowserProfileError('Browser acquisition is pending. Wait for the first request.', 'BROWSER_PROFILE_CONFLICT')
    }
    const named = selected.acquisition !== undefined
    if (named) selected.acquisition = 'pending'
    let queueId: string | undefined
    let created: string | undefined
    try {
      for (;;) {
        signal?.throwIfAborted()
        // Once posted, read the bounded receipt even on cancellation. Otherwise we could strand a new ticket.
        const payload = await this.call(path + '/lease/acquire', {
          method: 'POST', body: { sessionId, controlOwner: 'agent', reason, queueId, leaseId: selected.view?.leaseId },
        })
        const result = this.receipt(payload, selected.profileId)
        if (result.status === 'queued') {
          if (queueId && (result.queueId !== queueId || result.requestedControl !== 'agent' || result.reused === false)) {
            throw new BrowserProfileError('The original browser wait changed. Check the sidebar.', 'BROWSER_PROFILE_CONFLICT')
          }
          if (!queueId && result.reused === false) created = result.queueId
          signal?.throwIfAborted()
          if (result.requestedControl !== 'agent') return result
          queueId = result.queueId
        } else {
          if (signal?.aborted && !queueId && isRecord(payload) && payload.reused === false && result.lease.controlOwner === 'agent') {
            await this.call(path + '/lease/release', {
              method: 'POST', body: { sessionId, leaseId: result.lease.id, reason: 'wait-interrupted' },
            }).catch(() => { this.ctx.logger.warn('Browser release was not confirmed') })
          }
          signal?.throwIfAborted()
          if (named && result.lease.controlOwner === 'agent' && result.agentMode === 'cdp'
            && (!result.engineKind || result.engineKind === 'chromium_lite')) delete selected.acquisition
          return selected.scope ? { ...result, profileId: selected.profileId } : result
        }
        await delay(this.waitIntervalMs, undefined, { signal })
      }
    } catch (error) {
      // An interrupted tool withdraws only its own ticket, including promotion racing the abort.
      if (created) {
        await this.call(path + '/queue/cancel', { method: 'POST', body: { sessionId, queueId: created } })
          .catch(() => { this.ctx.logger.warn('Browser queue withdrawal was not confirmed') })
      }
      throw error
    } finally {
      if (selected.acquisition === 'pending') selected.acquisition = 'stopped'
    }
  }

  private receipt(payload: unknown, profileId: BrowserProfileId): BrowserProfileAcquireResult {
    if (!isRecord(payload)) {
      throw new BrowserProfileError('Invalid lease acquire response from Gateway', 'BROWSER_PROFILE_TRANSPORT')
    }
    if (payload.status === 'queued') {
      if (typeof payload.queueId !== 'string' || !payload.queueId || typeof payload.position !== 'number'
        || typeof payload.aheadCount !== 'number' || payload.reused !== undefined && typeof payload.reused !== 'boolean'
        || payload.requestedControl !== undefined && payload.requestedControl !== 'human' && payload.requestedControl !== 'agent') {
        throw new BrowserProfileError('Invalid queue response from Gateway', 'BROWSER_PROFILE_TRANSPORT')
      }
      return {
        status: 'queued',
        profileId: profileId === 'default' ? BrowserProfileId('temporary') : profileId,
        queueId: payload.queueId,
        ...(payload.requestedControl === undefined ? {} : { requestedControl: payload.requestedControl }),
        ...(payload.reused === undefined ? {} : { reused: payload.reused }),
        position: payload.position,
        aheadCount: payload.aheadCount,
        holderUsername: typeof payload.holderUsername === 'string' ? payload.holderUsername : null,
      }
    }
    if (payload.status === 'acquired') {
      type Acquired = Extract<BrowserProfileAcquireResult, { status: 'acquired' }>
      const engineKind: Acquired['engineKind'] = payload.engineKind === 'chromium_lite' || payload.engineKind === 'chromium_headed_vnc'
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
        }
      }
      if (payload.agentMode === 'cdp') {
        return {
          status: 'acquired',
          lease: parseLease(payload.lease),
          reused: payload.reused === true,
          ...(engineKind === undefined ? {} : { engineKind }),
          agentMode: 'cdp',
        }
      }
    }
    throw new BrowserProfileError('Unexpected lease acquire status from Gateway', 'BROWSER_PROFILE_TRANSPORT')
  }

  private requireFreshView(sessionId: SessionId): void {
    const handback = this.returned.get(sessionId)
    if (handback && handback.phase !== 'ready') {
      throw new BrowserProfileError(
        'Control returned. Read a fresh snapshot first and check for completed submissions. 已交还控制权，请先读取页面，核对是否已提交。',
        'BROWSER_PROFILE_CONFLICT',
      )
    }
  }

  async act(profileId: BrowserProfileId, sessionId: SessionId, operation: BrowserOperation, signal?: AbortSignal, readerId: SessionId = sessionId): Promise<string | { readonly kind: 'returned' | 'stopped' }> {
    const selected = await this.select(profileId, sessionId, signal)
    const returned = this.returned.get(sessionId)
    if (operation.action !== 'snapshot' && operation.action !== 'switch_tab' && operation.action !== 'tabs') {
      this.requireFreshView(sessionId)
    }
    if (selected.acquisition === 'required' && ['open', 'new_tab', 'new_window', 'snapshot', 'tabs'].includes(operation.action)) {
      await this.acquire(selected.profileId, sessionId, undefined, signal)
      if (this.selections.get(sessionId) !== selected) {
        throw new BrowserProfileError('Browser selection changed.', 'BROWSER_PROFILE_CONFLICT')
      }
    }
    if (selected.acquisition) {
      throw new BrowserProfileError(
        'No agent lease. Check the browser sidebar with the user. The action did not run.', 'BROWSER_PROFILE_CONFLICT',
      )
    }
    let view = selected.view
    const click = operation.action === 'click'
    if (returned && (click || (operation.action === 'press' && (operation.text === 'Enter' || operation.text === 'Space')))) {
      // Fail closed on cancellation, a second call in this batch or a change of tab while the user decides.
      returned.phase = 'stopped'
      view = returned.view
      if (!view || !await confirmActivation(this.ctx, sessionId, click, signal)
        || this.returned.get(sessionId) !== returned || returned.view !== view) {
        return { kind: 'stopped' }
      }
      returned.phase = 'unread'
      delete returned.readerId
    }
    const payload = await this.call(`${PREFIX}/${encodeURIComponent(String(selected.profileId))}/action`, {
      method: 'POST', body: { sessionId, operation, scope: selected.scope, view }, ...(signal ? { signal } : {}),
    })
    if (isRecord(payload) && typeof payload.pausedLeaseId === 'string') {
      if (view && view.leaseId !== payload.pausedLeaseId) {
        throw new BrowserProfileError('Browser control changed.', 'BROWSER_PROFILE_CONFLICT')
      }
      await this.waitForReturn(selected.profileId, sessionId, BrowserLeaseId(payload.pausedLeaseId), signal)
      return { kind: 'returned' }
    }
    if (!isRecord(payload) || typeof payload.page !== 'string') {
      throw new BrowserProfileError('Invalid browser page response from Gateway', 'BROWSER_PROFILE_TRANSPORT')
    }
    if (returned && (!isRecord(payload.view) || payload.view.leaseId !== returned.leaseId)) {
      throw new BrowserProfileError('Browser control changed.', 'BROWSER_PROFILE_CONFLICT')
    }
    if (returned || (selected.scope && (payload.view !== undefined || !selected.view))) {
      const current = payload.view
      if (!isRecord(current) || typeof current.leaseId !== 'string' || typeof current.targetId !== 'string'
        || !uuid.test(current.leaseId)
        || !targetId.test(current.targetId)
        || (selected.view && (current.leaseId !== selected.view.leaseId
          || (selected.scope === 'page' && current.targetId !== selected.view.targetId)))) {
        throw new BrowserProfileError('The selected browser changed. Select the page again.', 'BROWSER_PROFILE_CONFLICT')
      }
      selected.view = { leaseId: BrowserLeaseId(current.leaseId), targetId: current.targetId }
      if (returned && operation.action !== 'tabs') {
        returned.view = selected.view
        returned.readerId = readerId
      }
    }
    return payload.page
  }

  async handoff(
    profileId: BrowserProfileId,
    sessionId: SessionId,
    reason?: string,
    signal?: AbortSignal,
  ): Promise<BrowserProfileLease> {
    const selected = await this.select(profileId, sessionId, signal)
    this.requireFreshView(sessionId)
    const payload = await this.call(`${PREFIX}/${encodeURIComponent(String(selected.profileId))}/lease/handoff`, {
      method: 'POST',
      body: {
        sessionId: String(sessionId),
        leaseId: selected.view?.leaseId,
        controlOwner: 'human',
        ...(reason === undefined ? {} : { reason }),
      },
      ...(signal ? { signal } : {}),
    })
    if (!isRecord(payload)) {
      throw new BrowserProfileError('Invalid lease handoff response from Gateway', 'BROWSER_PROFILE_TRANSPORT')
    }
    const lease = parseLease(payload.lease)
    if (selected.view && selected.view.leaseId !== lease.id) {
      throw new BrowserProfileError('Browser control changed.', 'BROWSER_PROFILE_CONFLICT')
    }
    return lease.controlOwner === 'human' ? this.waitForReturn(selected.profileId, sessionId, lease.id, signal) : lease
  }

  private async waitForReturn(
    profileId: BrowserProfileId, sessionId: SessionId, leaseId: BrowserLeaseId, signal?: AbortSignal,
  ): Promise<BrowserProfileLease> {
    for (;;) {
      await delay(this.waitIntervalMs, undefined, { signal })
      const payload = await this.call(`${PREFIX}/${encodeURIComponent(profileId)}/lease/status`, {
        method: 'POST', body: { sessionId, leaseId }, ...(signal ? { signal } : {}),
      })
      const lease = parseLease(isRecord(payload) ? payload.lease : undefined)
      if (lease.id !== leaseId) throw new BrowserProfileError('Browser control changed.', 'BROWSER_PROFILE_CONFLICT')
      if (lease.controlOwner === 'agent') {
        signal?.throwIfAborted()
        this.returned.set(sessionId, { leaseId, phase: 'unread' })
        return lease
      }
    }
  }

  async release(
    profileId: BrowserProfileId,
    sessionId: SessionId,
    reason?: string,
    signal?: AbortSignal,
  ): Promise<BrowserProfileReleaseResult> {
    const selected = await this.select(profileId, sessionId, signal)
    if (selected.scope === 'page') {
      throw new BrowserProfileError('Current page only. Releasing would close all tabs.', 'BROWSER_PROFILE_FORBIDDEN')
    }
    const payload = await this.call(`${PREFIX}/${encodeURIComponent(String(selected.profileId))}/lease/release`, {
      method: 'POST',
      body: {
        sessionId: String(sessionId),
        leaseId: selected.view?.leaseId,
        ...(reason === undefined ? {} : { reason }),
      },
      ...(signal ? { signal } : {}),
    })
    if (!isRecord(payload)) {
      throw new BrowserProfileError('Invalid lease release response from Gateway', 'BROWSER_PROFILE_TRANSPORT')
    }
    if (payload.releasedLeaseId === this.returned.get(sessionId)?.leaseId) this.returned.delete(sessionId)
    return {
      releasedLeaseId: typeof payload.releasedLeaseId === 'string' ? BrowserLeaseId(payload.releasedLeaseId) : null,
      promotedNext: payload.promotedNext === true,
    }
  }

  async cancelQueue(profileId: BrowserProfileId, sessionId: SessionId, signal?: AbortSignal): Promise<boolean> {
    const selected = await this.select(profileId, sessionId, signal)
    const payload = await this.call(`${PREFIX}/${encodeURIComponent(String(selected.profileId))}/queue/cancel`, {
      method: 'POST',
      body: { sessionId: String(sessionId) },
      ...(signal ? { signal } : {}),
    })
    return isRecord(payload) && payload.cancelled === true
  }
}

export default GatewayBrowserProfiles
