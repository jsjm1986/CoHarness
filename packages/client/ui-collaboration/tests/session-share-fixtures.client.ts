/** Shared data builders for the session-share client specs. */
import { vi } from 'vitest'
import type { SessionId, SessionRuntimeTarget } from '@deepseek-ai/dsh-client-runtime/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { CollaborationSnapshot } from '../src/client/collaboration-client.ts'
import type { SessionSharePolicy, SessionSharesSnapshot, SessionShareView } from '../src/client/session-shares-client.ts'
import { zh, type CollaborationKey } from '../src/client/locales.ts'

/** Translate against the shipped Chinese locale, substituting every `{param}` occurrence. */
export const t = ((key: CollaborationKey, params?: Record<string, string | number>): string => {
  let value: string = zh[key]
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      value = value.replaceAll(`{${k}}`, String(v))
    }
  }
  return value
}) as never as TranslateNS<'collaboration'>

/** Slot-host standard props these share tests never exercise, stubbed once and spread first so per-test props override them. */
export const standardPropStubs = {
  sessionId: undefined as never,
  useSessions: vi.fn() as never,
  useWorkspaces: vi.fn() as never,
  useRemoteAccess: vi.fn() as never,
  usePanelInfo: vi.fn() as never,
  useSession: vi.fn() as never,
  useProjection: vi.fn() as never,
  useInput: vi.fn() as never,
  inputActions: vi.fn() as never,
  session: undefined as never,
  input: undefined as never,
}

/** Reference epoch milliseconds shared by snapshots, grants, and fake clocks. */
export const NOW = 1_700_000_000_000
export const RUNTIME_ID = '11111111-1111-4111-8111-111111111111' as NonNullable<SessionRuntimeTarget['runtimeId']>
export const NODE_ID = '22222222-2222-4222-8222-222222222222' as NonNullable<SessionRuntimeTarget['nodeId']>
export const SHARE_ID = '33333333-3333-4333-8333-333333333333'
export const SESSION_ID = 'sess-shared' as SessionId

/** Organization policy with every share kind enabled, a one-day ceiling, and a one-hour default. */
export const policy: SessionSharePolicy = {
  enabled: true,
  allowGuestLinks: true,
  allowPersonalShares: true,
  allowRwShares: true,
  maxTtlSeconds: 86_400,
  defaultTtlSeconds: 3_600,
}

/** Verified personal-space context of the sharer on {@link RUNTIME_ID}. */
export const baseCollaboration: CollaborationSnapshot = {
  status: 'ready',
  contextVerified: true,
  context: {
    user: { id: 7, username: 'lin', displayName: '林工', role: 'member' },
    scope: { kind: 'personal' },
    environment: { id: RUNTIME_ID, nodeId: NODE_ID, nodeName: 'mac-mini' },
    projects: [],
  },
  stagedVisibility: 'project',
  scopeBusy: false,
  conversations: {},
}

/**
 * Build a store snapshot taken at {@link NOW} with one active `rw` guest share on {@link SESSION_ID}.
 * @param overrides - snapshot fields replacing the defaults.
 * @returns the store snapshot.
 */
export function shareSnapshot(overrides: Partial<SessionSharesSnapshot> = {}): SessionSharesSnapshot {
  return {
    isShareView: false,
    shareViewStatus: 'idle',
    policy,
    summaryLoaded: true,
    summaryBySession: {
      [SESSION_ID]: {
        count: 1,
        mode: 'rw',
        soonestExpiresAt: new Date(NOW + 45 * 60_000).toISOString(),
        latestExpiresAt: new Date(NOW + 45 * 60_000).toISOString(),
        hasGuest: true,
        canRevokeAll: true,
        hasNamedUser: false,
      },
    },
    incomingShares: [],
    incomingLoaded: true,
    dialogTarget: null,
    toast: null,
    now: NOW,
    ...overrides,
  }
}

/**
 * Build an active `rw` guest grant that expires 45 minutes after {@link NOW}.
 * @param overrides - grant fields replacing the defaults.
 * @returns the grant record.
 */
export function sampleShare(overrides: Partial<SessionShareView> = {}): SessionShareView {
  return {
    id: SHARE_ID,
    runtimeId: RUNTIME_ID,
    runtimeKind: 'user',
    nodeId: NODE_ID,
    nodeName: 'mac-mini',
    sessionId: SESSION_ID,
    sessionTitle: '线上故障排查',
    sharerUserId: 7,
    sharerUsername: 'lin',
    sharerDisplayName: '林工',
    audience: 'guest',
    mode: 'rw',
    tokenPrefix: 'dshs_test123',
    hasPasscode: false,
    expiresAt: new Date(NOW + 45 * 60_000).toISOString(),
    createdAt: new Date(NOW).toISOString(),
    accessCount: 2,
    lastAccessorLabel: '访客 A',
    active: true,
    canRevoke: true,
    ...overrides,
  }
}
