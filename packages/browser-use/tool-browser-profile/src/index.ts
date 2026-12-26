/**
 * Model-facing tools for Managed Browser Profiles:
 * `browser_profile_list`, `browser_profile_use`, and `browser_profile_handoff`.
 * @module @deepseek-ai/dsh-tool-browser-profile
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { BrowserProfileId } from '@deepseek-ai/dsh-browser-profile'
import type {} from '@deepseek-ai/dsh-browser-profile'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'tool-browser-profile'
export const inject = ['tools', 'browserProfiles']

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

function resolveRootSessionId(ctx: Context, agent: Agent | undefined): SessionId {
  if (agent === undefined) {
    throw new Error('browser_profile tools require an owning agent session')
  }
  let current = agent
  const seen = new Set<string>([String(current.id)])
  while (current.session.header.parentSession !== undefined) {
    const parentId = current.session.header.parentSession
    if (seen.has(String(parentId))) break
    seen.add(String(parentId))
    const parent = ctx.get('agents')?.get(parentId)
    if (parent === undefined) return parentId
    current = parent
  }
  return current.session.id
}

function parseProfileId(raw: string): BrowserProfileId {
  const trimmed = raw.trim()
  if (!UUID_RE.test(trimmed)) {
    throw new Error(`invalid profileId: expected UUID, got ${JSON.stringify(raw)}`)
  }
  return BrowserProfileId(trimmed)
}

/**
 * Register `browser_profile_list`, `browser_profile_use`, and `browser_profile_handoff` on `ctx.tools`.
 * @param ctx - registrant context carrying `tools` and `browserProfiles`.
 */
export function apply(ctx: Context): void {
  ctx.tools.register(defineTool({
    name: 'browser_profile_list',
    description:
      'List persistent authenticated browser profiles authorized for this environment (personal and granted organization profiles). '
      + 'Returns metadata, active occupancy, whether this conversation already holds a profile, and plaintext fingerprint summaries.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          profiles: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                displayName: { type: 'string', required: true },
                scope: { type: 'string', required: true },
                siteTags: { type: 'array', required: true, items: { type: 'string' } },
                notes: { type: 'string' },
                allowAgentUse: { type: 'boolean', required: true },
                callerHoldsLease: { type: 'boolean', required: true },
                callerQueuePosition: { type: 'integer' },
                occupied: { type: 'boolean', required: true },
                controlOwner: { type: 'string' },
                fingerprintSummary: {
                  type: 'object',
                  required: true,
                  additionalProperties: false,
                  properties: {
                    platform: { type: 'string', required: true },
                    locale: { type: 'string', required: true },
                    timezoneId: { type: 'string', required: true },
                    collisionKey: { type: 'string', required: true },
                  },
                },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        if (value.profiles.length === 0) {
          return [{ type: 'text', text: 'No managed browser profiles are authorized for this environment.' }]
        }
        const lines = value.profiles.map((p) => {
          const state = p.callerHoldsLease
            ? `held-by-this-session (control: ${p.controlOwner ?? 'human'})`
            : p.callerQueuePosition !== undefined
              ? `queued (#${p.callerQueuePosition})`
              : p.occupied
                ? 'occupied'
                : 'idle'
          const tags = p.siteTags.length > 0 ? ` [${p.siteTags.join(', ')}]` : ''
          const agentFlag = p.allowAgentUse ? 'agent-allowed' : 'human-only'
          return `- ${p.displayName} (${p.id}, ${p.scope}, ${state}, ${agentFlag})${tags}${p.notes ? `: ${p.notes}` : ''}`
        })
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(_args, exec) {
      const sessionId = resolveRootSessionId(ctx, exec.agent)
      const list = await ctx.browserProfiles.list(sessionId, exec.signal)
      return {
        profiles: list.map(p => ({
          id: String(p.id),
          displayName: p.displayName,
          scope: p.scope,
          siteTags: [...p.siteTags],
          ...(p.notes === null ? {} : { notes: p.notes }),
          allowAgentUse: p.allowAgentUse,
          callerHoldsLease: p.callerHoldsLease,
          ...(p.callerQueuePosition === null ? {} : { callerQueuePosition: p.callerQueuePosition }),
          occupied: p.occupied,
          ...(p.controlOwner === null ? {} : { controlOwner: p.controlOwner }),
          fingerprintSummary: {
            platform: p.fingerprintSummary.platform,
            locale: p.fingerprintSummary.locale,
            timezoneId: p.fingerprintSummary.timezoneId,
            collisionKey: p.fingerprintSummary.collisionKey,
          },
        })),
      }
    },
    presentCall: () => ({ card: 'generic', title: 'List managed browser profiles', kind: 'read' }),
  }))

  ctx.tools.register(defineTool({
    name: 'browser_profile_use',
    description:
      'Acquire or reuse the exclusive lease for one authorized browser profile and obtain its lease-gated Filtered CDP endpoint. '
      + 'If another session currently uses the profile, joins the FIFO queue and returns your queue position.',
    parameters: {
      profileId: {
        type: 'string',
        required: true,
        description: 'UUID of the target browser profile from browser_profile_list.',
      },
      reason: {
        type: 'string',
        description: 'Short description of the task requiring this browser profile.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string', required: true, enum: ['acquired', 'queued'] },
          profileId: { type: 'string', required: true },
          reused: { type: 'boolean' },
          leaseId: { type: 'string' },
          controlOwner: { type: 'string' },
          engineKind: { type: 'string' },
          agentMode: { type: 'string' },
          cdpHttpEndpoint: { type: 'string' },
          cdpWsEndpoint: { type: 'string' },
          queuePosition: { type: 'integer' },
          aheadCount: { type: 'integer' },
          holderUsername: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value.status === 'queued') {
          return [{
            type: 'text',
            text: `Profile ${value.profileId} is currently occupied${value.holderUsername ? ` by ${value.holderUsername}` : ''}. Queued at position #${value.queuePosition ?? 1} (${value.aheadCount ?? 0} ahead).`,
          }]
        }
        if (value.agentMode === 'vnc_headed') {
          return [{
            type: 'text',
            text: `Acquired zero-CDP headed profile ${value.profileId} (${value.engineKind ?? 'vnc'}, control: ${value.controlOwner}). Use GUI/human-in-the-loop interaction or call browser_profile_handoff(handoff_human) for login/2FA without attaching CDP.`,
          }]
        }
        return [{
          type: 'text',
          text: `Acquired profile ${value.profileId} (${value.reused ? 'reused session lease' : 'new lease'}, control: ${value.controlOwner}). Filtered CDP HTTP: ${value.cdpHttpEndpoint} | WS: ${value.cdpWsEndpoint}`,
        }]
      },
    },
    async execute(args, exec) {
      const sessionId = resolveRootSessionId(ctx, exec.agent)
      const profileId = parseProfileId(args.profileId)
      const result = await ctx.browserProfiles.acquire(profileId, sessionId, args.reason, exec.signal)
      if (result.status === 'queued') {
        return {
          status: 'queued' as const,
          profileId: String(profileId),
          queuePosition: result.position,
          aheadCount: result.aheadCount,
          ...(result.holderUsername === null ? {} : { holderUsername: result.holderUsername }),
        }
      }
      return {
        status: 'acquired' as const,
        profileId: String(profileId),
        reused: result.reused,
        leaseId: String(result.lease.id),
        controlOwner: result.lease.controlOwner,
        ...(result.engineKind === undefined ? {} : { engineKind: result.engineKind }),
        ...(result.agentMode === undefined ? {} : { agentMode: result.agentMode }),
        ...(result.cdpHttpEndpoint === null ? {} : { cdpHttpEndpoint: result.cdpHttpEndpoint }),
        ...(result.cdpWsEndpoint === null ? {} : { cdpWsEndpoint: result.cdpWsEndpoint }),
      }
    },
    presentCall: args => ({ card: 'generic', title: 'Attach managed browser profile', kind: 'other', rawInput: args }),
  }))

  ctx.tools.register(defineTool({
    name: 'browser_profile_handoff',
    description:
      'Hand control of a held managed browser profile to the human user (for login, 2FA, CAPTCHA, or sensitive approval), '
      + 'reclaim agent control, release the lease when finished, or cancel a queued wait.',
    parameters: {
      profileId: {
        type: 'string',
        required: true,
        description: 'UUID of the target browser profile.',
      },
      action: {
        type: 'string',
        required: true,
        enum: ['handoff_human', 'handoff_agent', 'release', 'cancel_queue'],
        description: 'handoff_human pauses automation for the user; handoff_agent resumes automation; release frees the profile; cancel_queue leaves the wait queue.',
      },
      reason: {
        type: 'string',
        description: 'Plain-language reason shown in the right-sidebar browser banner (required context when asking the user to complete login/2FA/CAPTCHA).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          profileId: { type: 'string', required: true },
          action: { type: 'string', required: true },
          controlOwner: { type: 'string' },
          released: { type: 'boolean' },
          cancelled: { type: 'boolean' },
        },
      },
      render: (_args, value) => {
        if (value.action === 'handoff_human') {
          return [{ type: 'text', text: `Handed browser profile ${value.profileId} to human control in the right-sidebar browser.` }]
        }
        if (value.action === 'handoff_agent') {
          return [{ type: 'text', text: `Resumed agent control on browser profile ${value.profileId}.` }]
        }
        if (value.action === 'release') {
          return [{ type: 'text', text: `Released browser profile ${value.profileId} lease.` }]
        }
        return [{ type: 'text', text: value.cancelled ? `Cancelled queue wait for browser profile ${value.profileId}.` : `No active queue entry for ${value.profileId}.` }]
      },
    },
    async execute(args, exec) {
      const sessionId = resolveRootSessionId(ctx, exec.agent)
      const profileId = parseProfileId(args.profileId)
      if (args.action === 'handoff_human' || args.action === 'handoff_agent') {
        const owner = args.action === 'handoff_human' ? 'human' : 'agent'
        const lease = await ctx.browserProfiles.handoff(profileId, sessionId, owner, args.reason, exec.signal)
        return {
          profileId: String(profileId),
          action: args.action,
          controlOwner: lease.controlOwner,
        }
      }
      if (args.action === 'release') {
        const res = await ctx.browserProfiles.release(profileId, sessionId, args.reason, exec.signal)
        return {
          profileId: String(profileId),
          action: args.action,
          released: res.releasedLeaseId !== null,
        }
      }
      const cancelled = await ctx.browserProfiles.cancelQueue(profileId, sessionId, exec.signal)
      return {
        profileId: String(profileId),
        action: args.action,
        cancelled,
      }
    },
    presentCall: args => ({ card: 'generic', title: 'Browser profile handoff', kind: 'other', rawInput: args }),
  }))
}
