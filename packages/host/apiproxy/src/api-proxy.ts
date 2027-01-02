/**
 * Host-side ApiProxy implementation. Signature discipline: unary takes the
 * narrow RpcRequest<P> and echoes request.rpcId on the RpcResponse<T>.
 */

import packageManifest from '@deepseek-ai/dsh-host-apiproxy/package.json' with { type: 'json' }
import { lookupRemoteSessionPolicy, remoteSessionId } from './api/remote-session-routing.ts'
import { hostSessionLifecycle } from './session-lifecycle.ts'
import type {} from '@deepseek-ai/dsh-plugin-manager'
import type {} from '@deepseek-ai/dsh-plugin-market'
import { randomUUID } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { createDesktopApi } from './desktop.ts'
import { verifyDesktopPath } from './desktop-file.ts'
import { DEFAULT_DESKTOP_COPY_MAX_BYTES, DEFAULT_DESKTOP_COPY_MAX_FILES, DesktopCopyRefreshError, DesktopDocumentCopies, DesktopDocumentRefusal, sameDesktopDocument } from './desktop-document-copies.ts'
import { computerUseUnavailableReason } from '@deepseek-ai/dsh-computer-use'
import { createWorkspaceChangesApi } from './workspace-changes.ts'
import { createWorkspaceFilesApi, subscribeWorkspaceFileChanges, DEFAULT_WORKSPACE_FILE_MAX_BYTES, DEFAULT_WORKSPACE_FILE_MAX_LINES, DEFAULT_WORKSPACE_FILE_MAX_ENTRIES, DEFAULT_WORKSPACE_FILE_MAX_RESOURCES, DEFAULT_WORKSPACE_FILE_UPLOAD_MAX_BYTES } from './workspace-files.ts'
import { mkdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { z as zod } from 'zod'
import { symbols, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-terminal-controller'
import { executionAuthorityOf, sameExecutionAuthority, type ExecutionInheritance } from '@deepseek-ai/dsh-execution-authority'
import { AgentExecutionRestrictedError, installModelSelection } from '@deepseek-ai/dsh-agent'
import { isConsultation, threadMessageKind } from './api/thread-message.ts'
import { consultationCutoff, initializeConsultation, protectConsultations } from './consultation.ts'
import type { Agent, AgentSetup, ModelSelection, ModelSelectionRef, AgentOptions, AgentStatus } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry/types'
import { AttachmentError, admitEncodedImages } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import {
  DOCUMENT_STORE_UNAVAILABLE_CODE,
  UserDocError,
  type UserDocPromptAttachment,
} from '@deepseek-ai/dsh-userdoc'
import { prepareUserDocAttachments, renderUserDocAttachment } from '@deepseek-ai/dsh-userdoc-context'
import { contentHasImage, createUserMessage, freezeMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { errorChain } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, MessageSource } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-model-access'
import type {} from '@deepseek-ai/dsh-model-provider-config'
import { foldRequestHeader, interruptedTurnClosers, isAppendSurfaceEvent, isJsonValue, materializesSession, SessionId as brandSessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { admittedPrompts, hasConversationContent as hasSessionConversationContent } from '@deepseek-ai/dsh-session/surface'
import type {
  JsonValue,
  Session,
  SessionEvent,
  SessionHeader,
  SessionId,
  SessionLogOffset as SessionLogOffsetType,
  UserMessage,
} from '@deepseek-ai/dsh-session'
import {
  DEFAULT_SESSION_PAGE_MAX_BYTES,
  DEFAULT_SESSION_PAGE_MAX_EVENTS,
  DEFAULT_SESSION_PAGE_MAX_GROUPS,
  DEFAULT_SESSION_HISTORY_INDEX_MAX_ITEMS,
  default as SessionPersistenceDefinition,
  SessionPersistenceNotFoundError,
  SessionPersistenceRevision,
  SessionPersistenceReadError,
} from '@deepseek-ai/dsh-session-persistence'
import type {
  ReservedProjectDraft,
  SessionDraftModelSelection,
  SessionPersistence,
  SessionPersistencePage,
  SessionPersistencePageRequest,
  SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import { isDeepStrictEqual } from 'node:util'
import { openPersonalSessionCatalog, readCatalogSnapshots, type CatalogSnapshot, type SessionCatalogSelection } from './personal-session-catalog.ts'
import {
  ColdSummaryCache, DEFAULT_COLD_SUMMARY_CACHE_MAX_BYTES, DEFAULT_COLD_SUMMARY_CACHE_MAX_ENTRIES,
} from './cold-summary-cache.ts'
import type { ColdSessionSummary } from './cold-summary-cache.ts'
import { ensureSshRealm, SshExecutionError, sshRealmKey } from './ssh-execution.ts'
// Type-only: resolves the optional permission-default owner notified after
// the browser confirms and the Host verifies a Workspace blank reuse target.
import type {} from '@deepseek-ai/dsh-permission-presets'
import { SessionQueryError, type SessionSearchCursor } from '@deepseek-ai/dsh-session-query'
import { SubagentError } from '@deepseek-ai/dsh-subagent'
import type { SubagentListEntry as CatalogSubagentListEntry } from '@deepseek-ai/dsh-subagent'
import type SkillRegistry from '@deepseek-ai/dsh-skill'
import { isUserInvocable, type SkillViewOptions } from '@deepseek-ai/dsh-skill'
import { canonicalClientTimeZone } from '@deepseek-ai/dsh-util-time'
import type { Workspace, WorkspaceRecord } from '@deepseek-ai/dsh-workspace'
import {
  workspaceDomainState, workspaceRecord, WorkspaceId as brandWorkspaceId,
  WorkspaceActiveSessionError, WorkspaceArchivedSessionPinError,
  WorkspaceMoveInvalidError, WorkspaceOrderInvalidError, WorkspaceUnknownSessionError,
} from '@deepseek-ai/dsh-workspace'
// Type-only: brings the `ctx.tools` Context merge into this program (viewFor reads presenters).
import {
  InvalidPresetIdError, PresetExistsError, PresetMountError,
  PresetNotWritableError, resolveSessionPreset,
  UnknownPresetError,
} from '@deepseek-ai/dsh-agent-preset-registry'
import type { PresetBearingSession } from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-tools'
import type {
  ApiProxy, ConfigurableProviderView, CredentialView, DiscoveredModelView, HistoryDetail, HistoryEntry, HistoryOmittedSpan,
  HostFrame,
  ModelCatalogFailure, ModelProviderGroup, ModelSelectionProjectionState,
  ModelReasoning, MuxFrame, PromptContentPart, QuestionResponsePayload, SessionAssistantStreamBaseline, SessionHistoryIndex,
  SessionListMetadata,
  SessionProjectionsBlock, SessionSearchItem,
  QueuedInboxItem, SessionSummary, SettingsNamespaceView, SubagentAddress, JobView, ToolEventView,
  WorkspaceId, WorkspaceView,
} from './api/index.ts'
import {
  DEFAULT_SESSION_LOG_COMPRESSION_LEVEL,
  flushLiveSessionLog,
  sessionLogExportDeps,
  sessionLogZipFilename,
  streamSessionLogZip,
  type SessionLogExportReady,
  type SessionLogCompressionLevel,
} from './session-export.ts'
import { applyHistoryDetail } from './fetch/history-detail.ts'
import { withHistoryContext } from './history-context.ts'
import { AssistantStreamRegistry, streamDurableCursor, wireStreamFrame } from './assistant-stream.ts'
import { expandAssistantStream } from '@deepseek-ai/dsh-llm/assistant-stream'
import type { AssistantStreamRecord } from '@deepseek-ai/dsh-llm/assistant-stream'
import type { SessionRawArtifact } from '@deepseek-ai/dsh-session-persistence'
import { historyIndexFromEvents } from './history-index.ts'
import { toolHistoryTurn } from './fetch/tool-history.ts'
import {
  SESSION_SEARCH_RESULT_LIMIT,
  SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS,
  truncateUnicodeCodePoints,
} from './api/session-search.ts'
// Type-only: resolves `ctx.get('sessionProjections')` to the projection registry.
import type { ProjectionSnapshot } from '@deepseek-ai/dsh-session-projection'
// Type-only: resolves `ctx.get('tasks')` to the background job registry.
import type {} from '@deepseek-ai/dsh-jobs'
import type { JobView as RegistryJobView } from '@deepseek-ai/dsh-jobs'
// Type-only: resolves `ctx.get('sessionProjectionCache')` (the cold listing column).
import type {} from '@deepseek-ai/dsh-session-projection-cache'
// Type-only edges: resolve the command-change stream and `ctx.get('skills')`.
import { parseCommand } from '@deepseek-ai/dsh-commands'
import {
  CollaborationError,
  collaborationCapabilities,
  collaborationOf,
  collaborationRefusal,
  isCollaborationRequired,
  type CollaborationAccess,
  type CollaborationAction,
  type CollaborationAuthority,
  type CollaborationParticipant,
  type CollaborationShareGrant,
  type CollaborationVisibility,
} from '@deepseek-ai/dsh-collaboration'
import {
  remoteErrorOf,
  TypertLookupFailure,
  type TypertGatewayAuthorizationRequest,
} from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-skill'
// Type-only: the dynamic-package runner's forwarded-event declarations. Its
// client-safe `./types` subpath deliberately, not the package root — the root
// merges `ctx.dynamicCordisRunner`, a service the proxy does not consume.
import type {} from '@deepseek-ai/dsh-cordis-host-runner/types'
// The settings/credentials seams: brand guards run at this wire boundary; the
// service reads stay optional (`ctx.get`) so a composition without either
// provider still serves every other domain.
import { SettingsConflictError, settingsNamespace } from '@deepseek-ai/dsh-settings'
import type { SettingsDescriptor, SettingsNamespace, SettingsPathOp } from '@deepseek-ai/dsh-settings'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
// Value edge: the rename impl narrows the title service's validation failure; the import also resolves `ctx.get('sessionTitle')`.
import { SessionTitleInvalidError } from '@deepseek-ai/dsh-session-title'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { scopeOf, type ScopeKey } from '@deepseek-ai/dsh-scope'
import type { ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import type { ApprovalOutcome, ApprovalRequestId } from '@deepseek-ai/dsh-user-approval'
// Side-effect type import: resolves the `approval/request` waterfall and
// `ctx.get('approval')` without a value dependency on the seam (optional composition).
import type {} from '@deepseek-ai/dsh-user-approval'
// Type-only: resolves the `memory/changed` forward event and `ctx.get('memory')`.
import type {} from '@deepseek-ai/dsh-memory/client'
// Type-only: resolves the `schedule/changed` forward event and `ctx.get('schedule')`.
import type {} from '@deepseek-ai/dsh-schedule/client'
// Type-only: resolves the `goal/activation-changed` forward event.
import type {} from '@deepseek-ai/dsh-goal'
// Type-only: resolves `ctx.get('workingDirectory')` — optional in host compositions.
import type {} from '@deepseek-ai/dsh-working-directory'
import { approvalResponsePayloadSchema } from './api/approvals.schema.ts'
import { isPromptRequestId, promptInputJson, promptProofJson } from './api/prompt-wire.ts'
import type { ResponseValue } from './api/rpc-map.ts'
import { PromptWatches } from './prompt-watches.ts'
import { promptFingerprint, promptReceipt, promptReceiptKey, promptReceiptProjection, unenteredGatewayClaim } from './prompt-receipts.ts'
import { inboxProjectionDefinition } from './inbox-projection.ts'
import { modelSelectionProjectionDefinition } from './model-selection-projection.ts'
import { imageLimitsProjectionSchema, sessionListMetadataProjectionSchema } from './api/sessions.schema.ts'
import type { PromptAdmissionObserver, PromptAdmissionPhase } from './api/sessions.ts'
import { questionResponsePayloadSchema } from './api/questions.schema.ts'
import type { ClientResponse, RpcError, RpcReceipt, RpcRequest, RpcResponse } from './api/rpc.ts'
import { RpcId } from './api/rpc.ts'
import { snapshotQueuedFrame } from './queued-frame.ts'
import { requestInteractions } from './api/request-scope.ts'
import type { ConnectionInteractions } from './api/interactions.ts'
import type {
  AskUserQuestionAnswer, AskUserQuestionItem,
} from '@deepseek-ai/dsh-user-questions'
import { UserQuestionError } from '@deepseek-ai/dsh-user-questions'
import { DirectoryPickerError } from '@deepseek-ai/dsh-host-directory-picker'
import {
  ApiRemoteSessionNotFound as SessionNotFound,
  ApiRemoteSubagentSessionOwnership as SubagentSessionOwnership,
  API_REMOTE_FORWARDED_EVENTS,
  apiRemoteSubagentOwnershipError,
  createApiRemoteAgentResolver,
  hasApiRemoteSubagentOwner,
  inspectApiRemoteSession,
} from '@deepseek-ai/dsh-api-remotes'
import {
  canOpenNativePath, nativeFileApplications, nativeFileManager, openNativeFileApplication,
  openNativePath,
  openNativeDirectory, openNativeTextFile, revealNativePath,
  type NativeFileApplication,
} from './native-path-opener.ts'

/** Page size when history is called without maxMessages. */
const DEFAULT_MAX_MESSAGES = 50
/** Total detached history bytes materialized for one request before failing closed. */
const MAX_HISTORY_MATERIALIZED_BYTES = 512 * 1024 * 1024
/** Keep one public history operation well below the carrier body ceiling. */
const MAX_HISTORY_WINDOW_BYTES = 4 * 1024 * 1024
/** Prevent a malformed cursor provider from creating an unbounded page walk. */
const MAX_HISTORY_PAGE_FETCHES = 1_024
/** Prefix budget used only to recover a blank-session preset selection for presenters. */
const MAX_HISTORY_PRESET_PREFIX_BYTES = 2 * 1024 * 1024
/** Prevent a malformed indexed provider from making presenter lookup scan forever. */
const MAX_HISTORY_PRESET_PREFIX_PAGES = 128

/** Provider work budget: at most 100 calls and 2,000 inspected hits. */
const SESSION_SEARCH_PROVIDER_CALL_LIMIT = 100

/** Bound cold-log stat fan-out and settle each started batch before cancellation returns. */
const COLD_SUMMARY_BATCH_SIZE = 16
/** Default byte limit for optional blankness probes of ordinary cold Sessions. */
export const DEFAULT_COLD_BLANK_PROBE_MAX_BYTES = 1024



/**
 * Project-scope Remote methods that expose read-only process-wide runtime state
 * with no Session identity. Project membership is already verified when the
 * request principal is captured, so every member (ro or rw) may call them; the
 * owning service filters rows that carry Session-scoped metadata itself.
 */
export const PROJECT_TYPERT_PROCESS_WIDE_READS: ReadonlySet<string> = new Set([
  // Host-wide read whose payload the invoke seam narrows back to the
  // participant's readable Sessions — the task store is global, visibility is not.
  'schedule/catalog',
  // Lens registration metadata contains no checkout, Session or code-host account data.
  'forgePanel/extensions',
  // Project memory is member-wide readable; the scope catalog's `writable`
  // flag is computed per captured participant inside the service.
  'memory/scopes',
  'memory/list',
  'memory/read',
  'pluginInventory/list',
  'pluginMarket/listIndexes',
  'pluginMarket/search',
  'dynamicCordisRunner/inventory',
  'llm/listProviders',
  'llm/listConfigurableProviders',
  // Lists only models the runtime's access policy allows; carries no credentials.
  'imageGeneration/models',
  'permissionPresets/catalog',
  'pluginRegistryProbe/fastest',
  'speech/catalog',
  'speech/follow',
  'readAloud/follow',
  // Streams read-only MCP server runtime status views (no credentials).
  'mcpManager/watch',
  // Streams the caller's own access grants — the service scopes rows to the
  // calling principal itself.
  'remoteAccess/follow',
  // Session rows are filtered inside the stream by the remoteAccess grant map.
  'forgePanel/changeRequestStates',
])

/**
 * Project-scope Remote operations with no Session identity that every
 * participant may invoke — per-client voice capture prepares the shared
 * provider and transcribes its own recordings; none carries another
 * participant's data. Provider selection stays manager-only below.
 */
export const PROJECT_TYPERT_PROCESS_WIDE_OPERATIONS: ReadonlySet<string> = new Set([
  'speech/prepare',
  'speech/cancelPreparation',
  'speech/transcribe',
  'readAloud/sample',
  'readAloud/authorizeSample',
])

/** Qualify the terminal creator for the requested Session before resolving any Agent or retained process. */
export const USER_TERMINAL_ENDPOINTS: ReadonlySet<string> = new Set([
  'environment', 'shells', 'list', 'create', 'retain', 'follow', 'write', 'resize', 'rename', 'close',
  'agentTerminals', 'agentOutput', 'agentInput', 'handBack',
].map(method => `terminal/${method}`))

/** Administrative terminal operations; the controller's own grant check runs inside the handler. */
export const ADMIN_TERMINAL_ENDPOINTS: ReadonlySet<string> = new Set(['terminal/adminList', 'terminal/adminClose'])
const TERMINAL_REQUEST_SIGNAL = new AbortController().signal

/** Registry-inspection endpoints every project participant may call (read-only plugin/preset introspection). */
export const PROJECT_TYPERT_REGISTRY_AUTHORIZED: ReadonlySet<string> = new Set([
  // The set admits the call after principal capture; the memory service
  // captures the participant itself and requires `rw` project membership.
  'memory/save',
  'memory/delete',
  // The Gateway authorizes the source, recipient and account switches on each request.
  'threadMessages/request',
  'dynamicCordisRunner/resolveRequestRun',
  'dynamicCordisRunner/invoke',
  'dynamicCordisRunner/syncInspectManifest',
  'agentPresets/list',
  'pluginManager/access',
  'pluginManager/catalog',
  'pluginManager/listPlugins',
  'pluginManager/listBundles',
  'pluginManager/listVersionExemptions',
  'pluginManager/registries',
  'pluginManager/waitForInstall',
  'pluginManager/inspect',
  'pluginManager/setPluginEnabled',
  'pluginManager/describePluginConfig',
  'pluginManager/setPluginConfig',
  'pluginManager/setBundleEnabled',
  'pluginManager/setVersionExemption',
  'pluginManager/installBundle',
  'pluginManager/installBundleStream',
  'pluginManager/cancelInstall',
  'pluginManager/removeBundle',
])

/**
 * Project-scope Remote methods that write personal configuration but remain
 * available to project managers, matching the RPC personal-configuration path.
 * A non-manager project member is refused before lookup.
 */
export const PROJECT_TYPERT_MANAGER_CONFIGURATION: ReadonlySet<string> = new Set([
  'agentPresets/read',
  'agentPresets/copy',
  'agentPresets/deletePreset',
  // Index sources are shared mutable state persisted through Settings;
  // participants without manage rights must not reconfigure them.
  'pluginMarket/setIndexes',
  'pluginMarket/indexOptions',
  // Speech provider selection is shared mutable state; participants without
  // manage rights must not reconfigure the voice path for other members.
  'speech/configure',
  'readAloud/configure',
  // MCP servers are shared Host configuration: probing exercises a configured
  // server's credentials and endpoint, restart remounts it for every member.
  'mcpManager/probe',
  'mcpManager/restart',
])

/**
 * Remote methods reserved for personal configuration and Host account operations. Every
 * project member (ro, rw, or manager) is refused before lookup.
 */
export const PROJECT_TYPERT_PERSONAL_CONFIGURATION: ReadonlySet<string> = new Set([
  // Recovery markers and decisions belong to an independent local Host.
  'sessionAutoResume/watch',
  'sessionAutoResume/decide',
  // One shared runtime cannot hold a personal default for each member.
  'compactionThreshold/saveDefault',
  'llm/discoverModels',
  // Translation limits disclose personal provider preferences and availability.
  'cotTranslation/limits',
  // Host-wide reviews use the Host's signed-in account. A project role cannot grant its approvals or direct checkout writes.
  'forgePanel/localWrite',
  'forgePanel/writeConfirmations',
  'forgePanel/answerWrite',
  'forgePanel/providerHosts',
  'forgePanel/hostReadiness',
  'forgePanel/reviewLists',
  'forgePanel/reviewCount',
  'forgePanel/reviewChangeRequest',
  'forgePanel/reviewDescription',
  'forgePanel/reviewActivity',
  'forgePanel/reviewComment',
  'forgePanel/reviewChecks',
  'forgePanel/reviewThreads',
  'forgePanel/reviewThreadWrite',
  'forgePanel/reviewSubmit',
  'forgePanel/reviewDiff',
  'forgePanel/reviewCommits',
  'forgePanel/reviewText',
  'forgePanel/reviewViewed',
  'forgePanel/reviewSetViewed',
  'forgePanel/reviewMarkReady',
  'forgePanel/reviewChangeState',
  'forgePanel/reviewMerge',
  'forgePanel/reviewSetAutoMerge',
  'forgePanel/reviewRerunChecks',
  'forgePanel/reviewRequestReviews',
  'forgePanel/reviewReviewerCandidates',
  'forgePanel/reviewUpdateBranch',
])

/** Brand one validated non-empty wire string as a Session identity. */
function typertSessionId(value: unknown): SessionId | undefined {
  return typeof value === 'string' && value.length > 0 ? brandSessionId(value) : undefined
}

/** Reject a Typert call through the carrier's existing collaboration error branch. */
function rejectTypertCollaboration(error: unknown, action: CollaborationAction, sessionId?: SessionId): never {
  throw new TypertLookupFailure<RpcError>(collaborationRefusal(error, action, sessionId))
}

/** Explicit Typert Remote read endpoints allowed under a time-bounded single-session share. */
const SHARE_TYPERT_READ_ENDPOINTS: ReadonlySet<string> = new Set([
  'subagents/list',
  'subagents/listChildren',
  'subagents/history',
  'commands/list',
  'permissionPresets/catalog',
  'plan/get',
  'plan/read',
  'deliverables/list',
  'deliverables/read',
  'deliverables/diff',
  'todo/list',
  'todo/get',
])

/** Explicit Typert Remote write endpoints allowed under a `rw` time-bounded single-session share. */
export const SHARE_TYPERT_WRITE_ENDPOINTS: ReadonlySet<string> = new Set([
  'commands/execute',
  'subagents/prompt',
  'subagents/interruptByParent',
])

/**
 * Commands refused under any share: the sharer keeps the Session's sandbox and
 * approval settings, like the model selection refused by `session.selectModel`.
 */
const SHARE_REFUSED_COMMANDS: ReadonlySet<string> = new Set(['permission'])

/** Gateway request metadata needed by the proxy, independent of its HTTP transport implementation. */
interface GatewayRequestPrincipalView {
  readonly claims: {
    readonly purpose?: string
    readonly user?: {
      readonly id: number
      readonly username: string
      readonly displayName: string
      readonly role: 'admin' | 'user'
    }
    readonly scope?:
      | { readonly kind: 'personal' }
      | { readonly kind: 'project'; readonly projectId: number; readonly projectName: string; readonly mode: 'ro' | 'rw'; readonly canManage?: boolean }
    readonly expiresAt?: number
    readonly share?: {
      readonly shareId: string
      readonly sessionId: string
      readonly mode: 'ro' | 'rw'
      readonly expiresAt: number
      readonly audience: 'guest' | 'user'
      readonly actorDisplayName: string
      readonly actorUserId?: number
    }
  }
  readonly signal?: AbortSignal
}

interface GatewayRequestReader {
  /** @returns the verified request principal, or undefined outside an authenticated operation. */
  current(): GatewayRequestPrincipalView | undefined
}

const SHARE_LINEAGE_MAX_DEPTH = 16

/**
 * Synthesize a single-session authority from the verified Gateway share assertion
 * when a personal Runtime does not mount `@deepseek-ai/dsh-collaboration-gateway`.
 */
function createPersonalShareAuthority(ctx: Context, principal: GatewayRequestPrincipalView): CollaborationAuthority | undefined {
  const rawShare = principal.claims.share
  const user = principal.claims.user
  const scope = principal.claims.scope
  if (rawShare === undefined || user === undefined || scope === undefined) return undefined
  const share: CollaborationShareGrant = {
    shareId: rawShare.shareId,
    sessionId: brandSessionId(rawShare.sessionId),
    mode: rawShare.mode,
    expiresAt: rawShare.expiresAt,
    audience: rawShare.audience,
    actorDisplayName: rawShare.actorDisplayName,
    ...(rawShare.actorUserId === undefined ? {} : { actorUserId: rawShare.actorUserId }),
  }
  const participant: CollaborationParticipant = {
    userId: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    scope: scope.kind === 'personal'
      ? { kind: 'personal' }
      : {
        kind: 'project',
        projectId: scope.projectId,
        projectName: scope.projectName,
        mode: share.mode,
      },
    share,
  }
  const signal = principal.signal ?? new AbortController().signal
  const isAllowedSession = async (sessionId: SessionId): Promise<boolean> => {
    if (sessionId === share.sessionId) return true
    let current: SessionId | undefined = sessionId
    const visited = new Set<string>()
    for (let depth = 0; depth < SHARE_LINEAGE_MAX_DEPTH && current !== undefined; depth += 1) {
      if (visited.has(current)) return false
      visited.add(current)
      let parent: SessionId | undefined = ctx.sessions.get(current)?.header.parentSession
      if (parent === undefined) {
        const persistence = ctx.get('sessionPersistence')
        const header: SessionHeader | undefined = await persistence?.readHeader(current)
        parent = header?.parentSession
      }
      if (parent === share.sessionId) return true
      current = parent
    }
    return false
  }
  return {
    participant,
    get expiresAt() {
      const claimExpiry = principal.claims.expiresAt ?? share.expiresAt
      return Math.min(claimExpiry, share.expiresAt)
    },
    signal,
    capabilities: () => collaborationCapabilities(participant),
    async authorize(sessionId, action) {
      if (signal.aborted || Date.now() >= share.expiresAt) throw new CollaborationError('forbidden')
      if (action === 'manage') throw new CollaborationError('forbidden')
      if (share.mode === 'ro' && action !== 'read') throw new CollaborationError('forbidden')
      if (!await isAllowedSession(sessionId)) throw new CollaborationError('forbidden')
      return {
        sessionId,
        rootSessionId: share.sessionId,
        mode: share.mode,
        canRead: true,
        canWrite: share.mode === 'rw',
        canManage: false,
      }
    },
    async readableSessionIds(sessionIds) {
      if (signal.aborted || Date.now() >= share.expiresAt) return new Set()
      const allowed = new Set<SessionId>()
      for (const id of sessionIds) {
        if (await isAllowedSession(id)) allowed.add(id)
      }
      return allowed
    },
    async readableSessions(sessionIds) {
      const allowed = await this.readableSessionIds(sessionIds)
      return new Map([...allowed].map(id => [id, {}] as const))
    },
    async claimInteraction(sessionId) {
      if (signal.aborted || Date.now() >= share.expiresAt || share.mode !== 'rw') {
        throw new CollaborationError('forbidden')
      }
      if (!await isAllowedSession(sessionId)) throw new CollaborationError('forbidden')
      return true
    },
  }
}

/** Capture collaboration authority, falling back to verified personal share claims when mounted without collaboration-gateway. */
function captureRuntimeAuthority(ctx: Context): CollaborationAuthority | undefined {
  const collaboration = collaborationOf(ctx)
  if (collaboration !== undefined) return collaboration.capture()
  const runtime = ctx.get('gatewayRuntime') as GatewayRequestReader | undefined
  const current = runtime?.current()
  return current?.claims.share === undefined ? undefined : createPersonalShareAuthority(ctx, current)
}

/** The runtime-identity slice of the managed `gatewayRuntime` service. */
interface GatewayRuntimeIdentityReader {
  /** Runtime identity bound into the launch credential. */
  readonly identity: { readonly kind: 'user' | 'project'; readonly id: number; readonly runtimeId?: import('./api/client-session.ts').ClientRuntimeId }
  /** Registered computer of the process, when supplied by its launcher. */
  readonly nodeId?: import('./api/client-session.ts').ClientComputerId
}

function pluginAdministration(ctx: Context): boolean {
  const runtime = ctx.get('gatewayRuntime') as GatewayRequestReader | undefined
  return runtime?.current()?.claims.purpose === 'plugin-admin'
}

/**
 * Bind a live human request after its Agent lookup has completed.
 * @param ctx - Host Context with the managed authority provider.
 * @param payload - already authorized and decoded Remote invocation.
 * @param next - resolved business method.
 * @returns its result under the current initiator's verified identity.
 */
export async function invokeTypertRemote(ctx: Context, payload: TypertGatewayAuthorizationRequest,
  next: () => Promise<unknown>): Promise<unknown> {
  const invoke = (): Promise<unknown> => {
    if (payload.endpoint !== 'schedule/catalog') return next()
    // The task store is Host-wide; a project-scoped caller receives only the
    // entries bound to Sessions that participant may read.
    let authority: CollaborationAuthority | undefined
    try {
      authority = collaborationOf(ctx)?.capture()
    } catch (error: unknown) {
      rejectTypertCollaboration(error, 'read')
    }
    if (authority === undefined || authority.participant.scope.kind === 'personal') return next()
    return next().then(async (result: unknown) => {
      if (!Array.isArray(result)) return result
      const rows: readonly unknown[] = result
      const ids = [...new Set(rows
        .map(entry => (entry as { sessionId?: unknown }).sessionId)
        .filter((id): id is string => typeof id === 'string'))] as SessionId[]
      const readable = await authority.readableSessionIds(ids)
      return rows.filter(entry => readable.has((entry as { sessionId: SessionId }).sessionId))
    })
  }
  const rule = lookupRemoteSessionPolicy(payload.endpoint, ctx)
  if (rule === undefined || rule.action === 'read' || rule.execution !== 'request') return invoke()
  const id = remoteSessionId(payload.endpoint, payload.args, ctx)
  const agent = id === undefined ? undefined : ctx.agents.get(brandSessionId(id))
  const authority = executionAuthorityOf(ctx)
  return agent === undefined || authority === undefined ? invoke()
    : authority.runRequest(agent, { endpoint: payload.endpoint, args: payload.args }, invoke)
}

/**
 * Apply project collaboration ACLs to a validated Typert Remote request.
 * Personal requests and independent applications retain ordinary behavior.
 * @param ctx - Host Context carrying the optional collaboration provider.
 * @param payload - decoded Remote request emitted before lookup resolution.
 * @returns after the request is authorized or does not use project scope.
 */
export async function authorizeTypertRemote(
  ctx: Context,
  payload: TypertGatewayAuthorizationRequest,
): Promise<void> {
  if (pluginAdministration(ctx)) {
    if (!payload.endpoint.startsWith('pluginManager/') && payload.endpoint !== 'pluginInventory/list') {
      throw new Error('Plugin management assertions cannot invoke another service')
    }
    const manager = ctx.get('pluginManager')
    if (manager === undefined) throw new Error('Plugin management is unavailable')
    await manager.authorize()
    return
  }
  if (ADMIN_TERMINAL_ENDPOINTS.has(payload.endpoint)) return
  if (USER_TERMINAL_ENDPOINTS.has(payload.endpoint)) {
    // Retained output uses the controller's revocable creator grant, not an expired browser assertion.
    if (payload.phase === 'stream-item') return
    const runtime = ctx.get('gatewayRuntime') as GatewayRequestReader | undefined
    if (runtime?.current()?.claims.share !== undefined) {
      rejectTypertCollaboration(new CollaborationError('forbidden'), 'write')
    }
    const sessionId = typertSessionId(payload.args.agentId ?? payload.args.sessionId)
    const controller = ctx.get('terminalController')
    if (sessionId === undefined || controller === undefined) throw new Error('Terminal Session authorization is unavailable')
    await controller.authorizeSession(sessionId, payload.signal ?? TERMINAL_REQUEST_SIGNAL)
    return
  }
  const policy = lookupRemoteSessionPolicy(payload.endpoint, ctx)
  if (payload.mode === 'stream' && policy !== undefined && policy.action !== 'read' && policy.execution === 'request') {
    throw new Error('Stream endpoints must own execution authorization throughout iteration')
  }
  const action = policy?.action ?? 'manage'
  let authority: CollaborationAuthority | undefined
  try {
    authority = captureRuntimeAuthority(ctx)
  } catch (error: unknown) {
    rejectTypertCollaboration(error, action)
  }
  if (authority === undefined) return
  if (authority.participant.share !== undefined) {
    const share = authority.participant.share
    const isWrite = SHARE_TYPERT_WRITE_ENDPOINTS.has(payload.endpoint)
    const allowed = SHARE_TYPERT_READ_ENDPOINTS.has(payload.endpoint) || (share.mode === 'rw' && isWrite)
    if (!allowed) rejectTypertCollaboration(new CollaborationError('forbidden'), action)
    if (payload.endpoint === 'commands/execute') {
      const command = typeof payload.args.line === 'string' ? parseCommand(payload.args.line) : undefined
      if (command !== undefined && SHARE_REFUSED_COMMANDS.has(command.name)) {
        rejectTypertCollaboration(new CollaborationError('forbidden'), 'write')
      }
    }
    if (payload.endpoint === 'permissionPresets/catalog') return
    const reqArgs = typeof payload.args.request === 'object' && payload.args.request !== null && !Array.isArray(payload.args.request)
      ? payload.args.request as Record<string, unknown>
      : undefined
    const sessionId = remoteSessionId(payload.endpoint, payload.args, ctx)
      ?? typertSessionId(payload.args.sessionId ?? payload.args.agentId ?? payload.args.parentSessionId)
      ?? typertSessionId(reqArgs?.sessionId ?? reqArgs?.parentSessionId)
    if (sessionId === undefined) {
      rejectTypertCollaboration(new CollaborationError('forbidden'), isWrite ? 'write' : 'read')
    }
    try {
      await authority.authorize(sessionId, isWrite ? 'write' : 'read')
    } catch (error: unknown) {
      rejectTypertCollaboration(error, isWrite ? 'write' : 'read', sessionId)
    }
    return
  }
  if (authority.participant.scope.kind === 'personal') return
  if (PROJECT_TYPERT_PROCESS_WIDE_READS.has(payload.endpoint)) return
  if (PROJECT_TYPERT_PROCESS_WIDE_OPERATIONS.has(payload.endpoint)) return
  if (PROJECT_TYPERT_REGISTRY_AUTHORIZED.has(payload.endpoint)) return
  if (PROJECT_TYPERT_MANAGER_CONFIGURATION.has(payload.endpoint)) {
    if (authority.participant.scope.canManage === true) return
    rejectTypertCollaboration(new CollaborationError('forbidden'), 'write')
  }
  if (PROJECT_TYPERT_PERSONAL_CONFIGURATION.has(payload.endpoint)) {
    rejectTypertCollaboration(new CollaborationError('forbidden'), 'write')
  }
  if (policy === undefined) {
    rejectTypertCollaboration(new CollaborationError('forbidden'), action)
  }
  const sessionId = remoteSessionId(payload.endpoint, payload.args, ctx)
  if (sessionId === undefined) {
    rejectTypertCollaboration(new Error('Remote authorization did not receive a Session identity'), action)
  }
  try {
    await authority.authorize(sessionId, action)
  } catch (error: unknown) {
    rejectTypertCollaboration(error, action, sessionId)
  }
}

/** Conversation message event types (the pagination counting unit). */
const MESSAGE_TYPES = new Set(['user/message', 'assistant/message'])

/** Read the document admitted for one prompt part. */
function admittedDocumentAt(
  documents: readonly UserDocPromptAttachment[],
  index: number,
): UserDocPromptAttachment {
  const document = documents[index]
  if (document === undefined) throw new Error('document admission count changed during prompt assembly')
  return document
}

/** Validate one prompt as a batch before publishing any durable image object. */
async function durablePromptContent(
  ctx: Context,
  content: readonly PromptContentPart[],
): Promise<{ blocks: ContentBlock[]; documents: UserDocPromptAttachment[] }> {
  const imageParts = content.filter((part): part is Extract<PromptContentPart, { type: 'image' }> =>
    part.type === 'image')
  const documentParts = content.filter((part): part is Extract<PromptContentPart, { type: 'document' }> =>
    part.type === 'document')
  let documents: UserDocPromptAttachment[] = []
  if (documentParts.length > 0) {
    const store = ctx.get('userDocs')
    if (store === undefined) {
      throw new UserDocError('Document storage is unavailable.', DOCUMENT_STORE_UNAVAILABLE_CODE)
    }
    documents = await prepareUserDocAttachments(store, documentParts.map(part => part.docId))
  }
  const refs = imageParts.length === 0
    ? []
    : await admitEncodedImages(ctx.attachments, imageParts)
  let documentIndex = 0
  let imageIndex = 0
  return {
    blocks: content.map((part) => {
      if (part.type === 'text') return { type: 'text', text: part.text }
      if (part.type === 'document') {
        return { type: 'text', text: renderUserDocAttachment(admittedDocumentAt(documents, documentIndex++)) }
      }
      // admitEncodedImages returns one reference per image part in order.
      return { type: 'image', attachment: refs[imageIndex++] as ImageAttachmentRef }
    }),
    documents,
  }
}

/** Search one declared content array for a direct image block. */
function imageBlockIn(content: unknown, match: (ref: ImageAttachmentRef) => boolean): ImageAttachmentRef | undefined {
  if (!Array.isArray(content)) return undefined
  for (const value of content) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const block = value as { type?: unknown; attachment?: unknown }
    if (block.type === 'image' && typeof block.attachment === 'object' && block.attachment !== null) {
      const ref = block.attachment as ImageAttachmentRef
      if (match(ref)) return ref
    }
  }
  return undefined
}

/** Read only first-party declared content fields; unknown event payloads stay opaque. */
function imageInEvent(event: SessionEvent, match: (ref: ImageAttachmentRef) => boolean): ImageAttachmentRef | undefined {
  const data = event.data as {
    content?: unknown
    message?: { content?: unknown }
    inserted?: unknown
    summary?: unknown
    rawOutput?: unknown
  }
  // First-party event payloads can be present without their producer plugin mounted.
  const type: string = event.type
  switch (type) {
    case 'user/message':
    case 'tool/ptc-dispatch':
      return imageBlockIn(data.content, match)
    case 'system/message':
    case 'developer/message':
    case 'tool/result':
    case 'team/message/queued':
      return imageBlockIn(data.message?.content, match)
    case 'agent/inbox/spliced': {
      const messages = data.inserted
      if (!Array.isArray(messages)) return undefined
      for (const message of messages as readonly unknown[]) {
        if (typeof message !== 'object' || message === null || Array.isArray(message)) continue
        const found = imageBlockIn((message as { readonly content?: unknown }).content, match)
        if (found !== undefined) return found
      }
      return undefined
    }
    case 'compaction/summary':
      return imageBlockIn(data.summary, match) ?? imageBlockIn(data.rawOutput, match)
    case 'assistant/message': {
      const found = imageBlockIn(data.message?.content, match)
      if (found !== undefined) return found
      break
    }
    case 'assistant/attempt': break
    default: return undefined
  }
  const stream = (event.data as { stream?: readonly AssistantStreamRecord[] }).stream
  if (stream !== undefined) {
    for (const timed of expandAssistantStream(stream)) {
      if (timed.chunk.type === 'block-end') {
        const found = imageBlockIn([timed.chunk.block], match)
        if (found !== undefined) return found
      }
    }
  }
  return undefined
}

/** True when the current model-visible surface contains an image. */
function messagesHaveImage(messages: readonly { content: readonly ContentBlock[] }[]): boolean {
  return messages.some(message => contentHasImage(message.content))
}

/** Reject prompts that carry no model-visible text or attachment. */
function hasPromptContent(content: readonly { type: string; text?: string }[]): boolean {
  return content.some(part => part.type !== 'text' || (typeof part.text === 'string' && part.text.trim().length > 0))
}

/** Resolve the first reference matching one opaque id. */
function referencedImage(events: readonly SessionEvent[], attachmentId: string): ImageAttachmentRef | undefined {
  for (const event of events) {
    const found = imageInEvent(event, ref => String(ref.attachmentId) === attachmentId)
    if (found !== undefined) return found
  }
  return undefined
}

/** Read live abort state across awaits without treating it as synchronously immutable. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

// Both an attached log and a detached persistence slice are in ascending
// sequence order. A detached slice need not start at event zero.
function historyOffset(events: readonly SessionEvent[], seq: number): number {
  let low = 0
  let high = events.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if ((events[mid] as SessionEvent).seq < seq) low = mid + 1
    else high = mid
  }
  return low
}

/**
 * Message-boundary pagination: count maxMessages append-origin messages
 * backwards from the window tail. Replacement copies never entered the
 * conversation a reader sees — they restate a shadowed range for the model
 * alone — so they consume no quota; the page stays one contiguous raw range,
 * which keeps a compaction's log-only `compaction/summary` record on the same page as its
 * replacement. The cut is the starting seq of the oldest message group —
 * never mid-message. The tail page naturally
 * includes the in-progress partial.
 */
function paginate(
  events: readonly SessionEvent[],
  beforeSeq: number | undefined,
  maxMessages: number,
): { events: SessionEvent[]; hasMore: boolean } {
  const end = beforeSeq === undefined ? events.length : historyOffset(events, beforeSeq)
  let count = 0
  let cut = 0
  for (let i = end - 1; i >= 0; i--) {
    const event = events[i] as SessionEvent
    if (!MESSAGE_TYPES.has(event.type) || !isAppendSurfaceEvent(event)) continue
    count++
    const sources = (event as { sourceEventSeqs?: number[] }).sourceEventSeqs
    let groupStart: number = event.seq
    if (sources !== undefined) {
      for (const source of sources) {
        if (source < groupStart) groupStart = source
      }
    } else if (event.type === 'assistant/message') {
      // assistant/message groups with its same-step frame: step/start,
      // retries, and superseded attempts stay on the message's page.
      for (let j = i - 1; j >= 0; j -= 1) {
        const prior = events[j] as SessionEvent
        const data = prior.data as { turn?: number; step?: number }
        if (data.turn !== event.data.turn || data.step !== event.data.step) break
        groupStart = prior.seq
      }
    }
    if (count >= maxMessages) {
      cut = groupStart
      break
    }
  }
  const page = events.slice(cut === 0 ? 0 : historyOffset(events, cut), end)
  return { events: page, hasMore: cut > 0 }
}

/** Count append-origin conversation messages in one ordered event range. */
function appendOriginMessageCount(events: readonly SessionEvent[]): number {
  let count = 0
  for (const event of events) {
    if (MESSAGE_TYPES.has(event.type) && isAppendSurfaceEvent(event)) count++
  }
  return count
}

/** Whether a returned surface event still cites raw events older than its page. */
function historyNeedsEarlierSources(events: readonly SessionEvent[]): boolean {
  const first = events[0]?.seq
  if (first === undefined) return false
  return events.some((event) => {
    const sources = event.sourceEventSeqs
    return sources?.some(seq => seq < first) === true
  })
}

/** Reject an indexed page whose metadata could make the host return corrupt ranges. */
function validateHistoryPersistencePage(
  sessionId: SessionId,
  page: SessionPersistencePage,
): void {
  if (page.meta.id !== sessionId
    || typeof page.revision !== 'string' || page.revision === ''
    || !Number.isSafeInteger(page.uncompressedBytes) || page.uncompressedBytes < 0
    || page.uncompressedBytes > MAX_HISTORY_MATERIALIZED_BYTES
    || (page.hasMore && page.nextCursor === undefined)
    || (!page.hasMore && page.nextCursor !== undefined)) {
    throw new SessionPersistenceReadError('protocol', 'session persistence returned invalid history page metadata')
  }
  const first = page.events[0]
  const last = page.events.at(-1)
  if ((first === undefined && (page.startSeq !== null || page.endSeq !== null))
    || (last === undefined && (page.startSeq !== null || page.endSeq !== null))
    || (first !== undefined && (page.startSeq !== first.seq || page.endSeq !== last?.seq))) {
    throw new SessionPersistenceReadError('protocol', 'session persistence history page sequence bounds are invalid')
  }
  let previous = -1
  let encodedBytes = 0
  for (const event of page.events) {
    if (!Number.isSafeInteger(event.seq) || event.seq < 0 || event.seq <= previous
      || (previous >= 0 && event.seq !== previous + 1)) {
      throw new SessionPersistenceReadError('protocol', 'session persistence history page is not strictly ordered')
    }
    const encoded: unknown = JSON.stringify(event)
    if (typeof encoded !== 'string') {
      throw new SessionPersistenceReadError('protocol', 'session persistence history page contains a non-serializable event')
    }
    encodedBytes += Buffer.byteLength(encoded, 'utf8')
    previous = event.seq
  }
  // A provider may include a small codec/envelope allowance, but it must not
  // under-report the bytes that the Host will materialize and encode.
  if (page.uncompressedBytes < encodedBytes) {
    throw new SessionPersistenceReadError('protocol', 'session persistence history page under-reported its byte count')
  }
}

/** Wrap an ok result echoing the request's rpcId. */
function ok<T>(request: RpcRequest<unknown>, value: T): RpcResponse<T> {
  return { rpcId: request.rpcId, result: { ok: true, value } }
}

/**
 * Build the provider/model catalog over every registered route. Shared by the
 * session-scoped `session.models` and host-scoped `llm.models`. Catalog
 * membership stays advisory: an unlisted session selection remains valid for
 * provider dispatch, but is not injected back into the selector after its
 * owning catalog stops advertising it. Per-provider failures ride `failures`
 * without failing the sound groups; groups that advertise nothing are dropped.
 */
async function buildModelCatalog(ctx: Context): Promise<{
  groups: ModelProviderGroup[]
  failures: ModelCatalogFailure[]
}> {
  const catalog = await Promise.all(ctx.llm.listProviders().map(async (provider) => {
    try {
      const policy = ctx.get('modelAccess')
      const models = (await ctx.llm.listModels(provider.id)).filter(model =>
        policy?.decide({ provider: provider.id, model: model.id }).allowed !== false)
      const entries = await Promise.all(models.map(async (model) => {
        const resolved = await ctx.llm.resolveModelInfo(provider.id, model.id)
        const reasoning: ModelReasoning | undefined = resolved.reasoning === undefined
          ? undefined
          : {
            efforts: resolved.reasoning.efforts.map(effort => ({
              id: effort.id,
              name: effort.name,
              ...effort.description === undefined
                ? {}
                : { description: effort.description },
            })),
            ...resolved.reasoning.defaultEffort === undefined
              ? {}
              : { defaultEffort: resolved.reasoning.defaultEffort },
          }
        return {
          id: model.id,
          name: model.name,
          ...model.description === undefined ? {} : { description: model.description },
          ...model.inputModalities === undefined
            ? {}
            : { inputModalities: [...model.inputModalities] },
          ...reasoning === undefined ? {} : { reasoning },
        }
      }))
      const group: ModelProviderGroup = {
        id: provider.id,
        name: provider.name,
        models: entries,
      }
      return { kind: 'group' as const, group }
    } catch (error: unknown) {
      const failure: ModelCatalogFailure = {
        id: provider.id,
        name: provider.name,
        message: error instanceof Error ? error.message : String(error),
      }
      return { kind: 'failure' as const, failure }
    }
  }))
  return {
    groups: catalog.flatMap(item => item.kind === 'group' ? [item.group] : []).filter(group => group.models.length > 0),
    failures: catalog.flatMap(item => item.kind === 'failure' ? [item.failure] : []),
  }
}

/** Wrap an error result echoing the request's rpcId. */
function err<T>(request: RpcRequest<unknown>, error: RpcError): RpcResponse<T> {
  return { rpcId: request.rpcId, result: { ok: false, error } }
}

/**
 * The RPC refusal a preset failure becomes, or undefined when the failure is
 * about something else.
 *
 * Both the session-create path and the switch path can be handed the same two
 * failures, and a client that has to branch on the code needs them worded the
 * same from either.
 * @param request - the request being answered.
 * @param error - the thrown value.
 * @returns the refusal, or undefined when the caller should keep handling.
 */
function presetFailure(request: RpcRequest<unknown>, error: unknown): RpcResponse<never> | undefined {
  if (error instanceof UnknownPresetError) {
    return err(request, {
      code: 'agent-preset-not-found',
      message: error.message,
      details: { agentPreset: error.presetId, available: [...error.available] },
    })
  }
  if (error instanceof PresetMountError) {
    return err(request, {
      code: 'agent-preset-invalid',
      message: error.message,
      details: { agentPreset: error.presetId, reason: error.reason },
    })
  }
  return undefined
}

/** Bounded async queue with optional replacement of an unread whole-value snapshot.
 *  A replacement takes its newest publication position. Byte accounting uses
 *  the same `serverRequestJson` memo as the carrier. */
class FrameQueue<F extends RpcRequest<{ type: string }>> {
  // A single session event may legitimately carry a tool result close to the
  // carrier's 8 MiB SSE frame budget. Keep enough room for that frame plus a
  // burst of control/event envelopes without allowing an unbounded backlog.
  static readonly MAX_BYTES = 8 * 1024 * 1024
  static readonly MAX_ITEMS = 1024
  private readonly buffer = new Map<number | string, { item: F; bytes: number }>()
  private nextBufferKey = 0
  private bufferedBytes = 0
  private waiter: (() => void) | undefined
  private done = false

  constructor(private readonly overflow: () => F) {}

  push(item: F, replaceKey?: string): void {
    if (this.done) return
    const key = replaceKey ?? this.nextBufferKey++
    const previous = replaceKey === undefined ? undefined : this.buffer.get(key)
    const bytes = frameBytes(item)
    const nextBytes = this.bufferedBytes - (previous?.bytes ?? 0) + bytes
    if (bytes > FrameQueue.MAX_BYTES
      || (previous === undefined && this.buffer.size >= FrameQueue.MAX_ITEMS)
      || nextBytes > FrameQueue.MAX_BYTES) {
      this.fail(this.overflow())
      return
    }
    if (previous !== undefined) this.buffer.delete(key)
    this.buffer.set(key, { item, bytes })
    this.bufferedBytes = nextBytes
    this.waiter?.()
  }

  /** Publish one terminal frame even when normal buffering has overflowed. */
  fail(item: F): void {
    if (this.done) return
    const bytes = frameBytes(item)
    this.buffer.clear()
    this.buffer.set(0, { item, bytes })
    this.bufferedBytes = bytes
    this.done = true
    this.waiter?.()
  }

  end(): void {
    this.done = true
    this.waiter?.()
  }

  async *iterate(
    signal: AbortSignal,
    cleanup: () => void | Promise<void>,
    authorizeBatch?: (items: readonly F[]) => Promise<readonly F[]>,
  ): AsyncGenerator<F> {
    const onAbort = (): void => { this.end() }
    const isAborted = (): boolean => signal.aborted
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      while (true) {
        if (isAborted()) return
        if (this.buffer.size > 0) {
          const batch = Array.from(this.buffer.values(), entry => entry.item)
          this.buffer.clear()
          this.nextBufferKey = 0
          this.bufferedBytes = 0
          const allowed = authorizeBatch === undefined ? batch : await authorizeBatch(batch)
          for (const item of allowed) {
            if (isAborted()) return
            yield item
          }
          continue
        }
        if (this.done || isAborted()) return
        await new Promise<void>((resolve) => { this.waiter = resolve })
        this.waiter = undefined
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      await cleanup()
    }
  }
}

/** Wire envelope bytes of one frame; an unserializable payload counts as over budget. */
function frameBytes(frame: RpcRequest<{ type: string }>): number {
  try {
    return Buffer.byteLength(snapshotQueuedFrame(frame))
  } catch {
    return FrameQueue.MAX_BYTES + 1
  }
}

/** Start a single-consumer stream and return it even when no consumer pulls its first value. */
function openStream<F>(
  stream: AsyncGenerator<F, void, unknown>, signal: AbortSignal,
  stop: () => void, close: () => void,
): AsyncGenerator<F, void, unknown> {
  let finished = false
  let firstPending = true
  const finish = (): void => {
    if (finished) return
    finished = true
    signal.removeEventListener('abort', abort)
    stop()
    close()
  }
  const observe = (step: Promise<IteratorResult<F, void>>) => step.then((result) => {
    if (result.done) finish()
    return result
  }, (error: unknown) => {
    finish()
    throw error
  })
  const abort = (): void => {
    firstPending = false
    void stream.return().then(finish, finish)
  }
  const first = observe(stream.next())
  void first.catch(() => { /* The first reader receives its own stream failure. */ })
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  return {
    next(value?: unknown) {
      if (finished && signal.aborted) return Promise.resolve({ done: true, value: undefined })
      if (firstPending) {
        firstPending = false
        return first
      }
      return observe(stream.next(value))
    },
    return(value?: void) {
      firstPending = false
      stop()
      return observe(stream.return(value))
    },
    throw(error?: unknown) {
      firstPending = false
      stop()
      return observe(stream.throw(error))
    },
    [Symbol.asyncIterator]() {
      return this
    },
  }
}

function streamErrorFrame(error: RpcError): { type: 'stream/error'; error: RpcError } {
  return { type: 'stream/error', error }
}

function createReadStreamFailure<F extends { type: string }>(
  queue: FrameQueue<RpcRequest<F>>,
  render: (error: RpcError) => F,
): (error: unknown) => void {
  let failed = false
  return (error: unknown): void => {
    if (failed) return
    failed = true
    queue.fail(frame(render(collaborationRefusal(error, 'read'))))
  }
}

interface SessionReadTracker {
  readonly readable: Set<SessionId>
  readonly ensureReadable: (sessionId: SessionId, transient?: boolean) => Promise<boolean>
}

function createSessionReadTracker(
  authority: CollaborationAuthority | undefined,
  fail: (error: unknown) => void,
): SessionReadTracker {
  const readable = new Set<SessionId>()
  const pending = new Map<SessionId, Promise<boolean>>()
  const denied = new Map<SessionId, number>()
  const ensureReadable = (sessionId: SessionId, transient = false): Promise<boolean> => {
    if (transient && !readable.has(sessionId) && (denied.get(sessionId) ?? 0) > performance.now()) return Promise.resolve(false)
    if (authority === undefined) {
      readable.add(sessionId)
      return Promise.resolve(true)
    }
    const existing = pending.get(sessionId)
    if (existing !== undefined) return existing
    const check = authority.readableSessionIds([sessionId]).then((ids) => {
      const allowed = ids.has(sessionId)
      if (allowed) {
        readable.add(sessionId)
        denied.delete(sessionId)
      } else {
        readable.delete(sessionId)
        if (denied.size >= FrameQueue.MAX_ITEMS) {
          const oldest = denied.keys().next().value
          if (oldest !== undefined) denied.delete(oldest)
        }
        denied.set(sessionId, performance.now() + 500)
      }
      return allowed
    }, (error: unknown) => {
      fail(error)
      return false
    }).finally(() => {
      pending.delete(sessionId)
    })
    pending.set(sessionId, check)
    return check
  }
  return { readable, ensureReadable }
}

function remoteNotificationSession(event: string, args: readonly unknown[]): SessionId | 'invalid' | undefined {
  const entry = API_REMOTE_FORWARDED_EVENTS.find(item => item.event === event)
  if (entry === undefined || !('resources' in entry)) return undefined
  const session = entry.resources.session as (...values: readonly unknown[]) => unknown
  try {
    const value = session(...args)
    return typeof value === 'string' && value !== '' ? brandSessionId(value) : 'invalid'
  } catch {
    // A malformed notification can fail its declared resource reader.
    return 'invalid'
  }
}

/** Recheck the bounded publication batch, including frames queued before a revocation. */
function authorizeReadBatch<F extends MuxFrame | HostFrame>(
  authority: CollaborationAuthority | undefined,
  fail: (error: unknown) => void,
): ((items: readonly RpcRequest<F>[]) => Promise<readonly RpcRequest<F>[]>) | undefined {
  if (authority === undefined) return undefined
  return async (items) => {
    const sessionIds = new Set<SessionId>()
    for (const { payload } of items) {
      if ('sessionId' in payload) sessionIds.add(payload.sessionId)
      if (payload.type === 'host/workspace-changed') {
        for (const id of payload.workspace.sessionIds) sessionIds.add(id)
      }
      if (payload.type === 'host/archived-sessions-changed') {
        for (const id of payload.archivedSessionIds) sessionIds.add(id)
      }
      if (payload.type === 'host/pinned-sessions-changed') {
        for (const id of payload.pinnedSessionIds) sessionIds.add(id)
      }
      if (payload.type === 'host/remote-event') {
        const id = remoteNotificationSession(payload.event, payload.args)
        if (id !== undefined && id !== 'invalid') sessionIds.add(id)
      }
    }
    let allowed: ReadonlySet<SessionId>
    try {
      allowed = sessionIds.size === 0 ? new Set() : await authority.readableSessionIds([...sessionIds])
    } catch (error: unknown) {
      fail(error)
      return []
    }
    return items.flatMap((item): RpcRequest<F>[] => {
      const payload = item.payload
      if ('sessionId' in payload && !allowed.has(payload.sessionId)) return []
      if (payload.type === 'host/remote-event') {
        const id = remoteNotificationSession(payload.event, payload.args)
        if (id !== undefined && (id === 'invalid' || !allowed.has(id))) return []
      }
      if (payload.type === 'host/workspace-changed') {
        return [{ ...item, payload: { ...payload, workspace: {
          ...payload.workspace, sessionIds: payload.workspace.sessionIds.filter(id => allowed.has(id)),
        } } }]
      }
      if (payload.type === 'host/archived-sessions-changed') {
        return [{ ...item, payload: { ...payload, archivedSessionIds: payload.archivedSessionIds.filter(id => allowed.has(id)) } }]
      }
      if (payload.type === 'host/pinned-sessions-changed') {
        return [{ ...item, payload: { ...payload, pinnedSessionIds: payload.pinnedSessionIds.filter(id => allowed.has(id)) } }]
      }
      return [item]
    })
  }
}

/**
 * Server-side frame mint: pure pushes get a fresh rpcId per frame (answerable
 * frames — approval/question requested — mint their stable id in their
 * pending registries instead).
 */
function frame<F>(payload: F): RpcRequest<F> {
  return { rpcId: RpcId(randomUUID()), payload }
}

/**
 * Narrow one allowlisted host event's argument list to the JSON values the
 * wrapper frame carries. A rejected argument is an allowlist mistake (the
 * forwarded path applies no projection), not hostile input, so it throws rather
 * than degrading to a lossy frame. The throw surfaces where the forwarding
 * listener runs, so the emitter's own listener containment logs it and drops
 * that frame — loud in the Host log, not at load or at the emit. Exported for
 * the test that owns this decision: every currently allowlisted event has a
 * statically JSON-safe payload, so a type-legal `ctx.emit` cannot reach the
 * rejection branch.
 * @param event - forwarded host event name, named in the failure.
 * @param args - the emitter's argument list.
 * @returns the same arguments typed as JSON values.
 */
export function assertJsonArgs(event: string, args: readonly unknown[]): JsonValue[] {
  for (const [index, arg] of args.entries()) {
    if (!isJsonValue(arg)) {
      throw new Error(`forwarded host event "${event}" argument ${index} is not lossless JSON data`)
    }
  }
  return args as JsonValue[]
}

/** Queue the subscription baseline frame at the caller's captured log position. */
function subscribeSession(
  queue: FrameQueue<RpcRequest<MuxFrame>>,
  session: Session,
  lastSeq: number = session.seq - 1,
  assistantStream?: SessionAssistantStreamBaseline,
  serverNow?: number,
): void {
  queue.push(frame({
    type: 'session/subscribed',
    sessionId: session.id,
    lastSeq,
    ...serverNow === undefined ? {} : { serverNow },
    ...assistantStream === undefined ? {} : { assistantStream },
  }))
}

/**
 * Project registry snapshots onto the wire view, dropping the internal fields
 * {@link JobView} documents as absent.
 */
function jobView(job: RegistryJobView): JobView {
  return {
    id: job.id,
    kind: job.kind,
    label: job.label,
    status: job.status,
    ...job.progress === undefined ? {} : { progress: job.progress },
    ...job.detail === undefined ? {} : { detail: job.detail },
    startedAt: job.startedAt,
    ...job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt },
    output: {
      total: job.output.total,
      earliest: job.output.earliest,
      ...job.output.spillPaths === undefined ? {} : { spillPaths: [...job.output.spillPaths] },
    },
  }
}

function jobViews(snapshots: readonly RegistryJobView[]): JobView[] {
  return snapshots.map(jobView)
}

/**
 * Whether one event contributes visible conversation content. Turn and step
 * boundaries can be committed for an empty or rejected input, so they do not
 * make a session a chat record by themselves.
 * @param event - persisted session event.
 * @returns whether the event contains conversation content.
 */
function isConversationContentEvent(event: SessionEvent): boolean {
  return hasSessionConversationContent(event)
}

/**
 * Whether the session has no visible conversation content. Standalone plugin
 * events and empty turns keep a fresh session blank, so the list can hide and
 * reuse it instead of presenting an empty history row.
 * @param session - live session to inspect.
 * @returns true while no visible conversation event has been recorded.
 */
function sessionBlank(session: Session): boolean {
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  return !session.snapshotEvents().some(isConversationContentEvent)
}

/** Advance the Session-list hint projection by one committed event. */
function applySessionListMetadata(state: SessionListMetadata, event: SessionEvent): SessionListMetadata {
  const blank = state.blank && !isConversationContentEvent(event)
  const visibleContentSeq = isConversationContentEvent(event) ? event.seq : state.visibleContentSeq
  const lastPromptAt = event.type === 'user/message' && event.data.source.kind === 'user'
    ? event.time
    : state.lastPromptAt
  return blank === state.blank
    && visibleContentSeq === state.visibleContentSeq
    && lastPromptAt === state.lastPromptAt
    ? state
    : { blank, visibleContentSeq, lastPromptAt }
}

/** Fold exact list metadata for an attached Session. */
function sessionListMetadata(events: readonly SessionEvent[]): SessionListMetadata {
  let state: SessionListMetadata = { blank: true, visibleContentSeq: null, lastPromptAt: null }
  for (const event of events) state = applySessionListMetadata(state, event)
  return state
}

/** Sort by creation or latest human prompt, whichever is newer. */
function sessionListUpdatedAt(header: SessionHeader, metadata: SessionListMetadata | undefined): number {
  return Math.max(header.createdAt, metadata?.lastPromptAt ?? 0)
}

/** Shared Session-header projection for list baselines and creation frames. */
function sessionListFields(header: SessionHeader, events: readonly SessionEvent[] = []): {
  parentSessionId?: SessionId
  origin?: 'subagent'
  cwd?: string
  agentPreset?: string
  sshTarget?: number
} {
  // The preset comes from the log, not the header: a session that switched
  // while blank ran its turns under the newer composition, and a picker
  // showing the creation-time value would contradict what the model saw.
  const agentPreset = resolveSessionPreset({ header, events })
  const origin = header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0 ? 'subagent' : undefined
  return {
    ...header.parentSession === undefined ? {} : { parentSessionId: header.parentSession },
    ...origin === undefined ? {} : { origin },
    ...header.cwd === undefined ? {} : { cwd: header.cwd },
    ...agentPreset === undefined ? {} : { agentPreset },
    ...header.sshTarget === undefined ? {} : { sshTarget: header.sshTarget },
  }
}

/** SessionSummary projection for attached (in-memory) sessions. */
function summarize(session: Session, running: boolean): SessionSummary {
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  const metadata = sessionListMetadata(session.snapshotEvents())
  return {
    sessionId: session.id,
    updatedAt: sessionListUpdatedAt(session.header, metadata),
    running,
    blank: metadata.blank,
    ...(metadata.visibleContentSeq === null ? {} : { visibleContentSeq: metadata.visibleContentSeq }),
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    ...sessionListFields(session.header, session.snapshotEvents()),
  }
}

/** Whether the catalog records a source revision a provider can verify. */
function hasListedRevision(snapshot: CatalogSnapshot): snapshot is SessionPersistenceSnapshot {
  return snapshot.revision !== undefined
}

/**
 * Ordinary logs have a size ceiling and stay visible on a probe miss. A draft
 * header can predate the first visible message. Without authoritative content
 * metadata the stored events decide whether to publish that row.
 */
async function probeColdSessionMetadata(
  ctx: Context,
  persistence: SessionPersistence,
  snapshot: CatalogSnapshot,
  maxBytes: number,
  signal?: AbortSignal,
  retry?: Set<SessionId>,
): Promise<{ header: SessionHeader; metadata: SessionListMetadata; events: readonly SessionEvent[] } | undefined> {
  if (maxBytes === 0) return undefined
  signal?.throwIfAborted()
  const meta = snapshot.header
  const location = persistence.locate(meta)
  if (location === undefined) return undefined
  try {
    const limit = meta.draft === true && snapshot.sizeBytes !== undefined ? Math.max(maxBytes, snapshot.sizeBytes) : maxBytes
    let prefix = hasListedRevision(snapshot) && snapshot.sizeBytes !== undefined && snapshot.sizeBytes <= limit
      ? await persistence.readListedPrefix?.(snapshot, limit, signal) : undefined
    if (prefix === undefined) {
      signal?.throwIfAborted()
      let size: number
      try {
        size = (await stat(location.path)).size
      } catch {
        signal?.throwIfAborted()
        retry?.add(meta.id)
        return undefined
      }
      if (size > maxBytes && meta.draft !== true) return undefined
      prefix = await persistence.readFrom(meta.id, SessionLogOffset(0), signal)
    }
    signal?.throwIfAborted()
    return { header: prefix.meta, metadata: sessionListMetadata(prefix.events), events: prefix.events }
  } catch (error) {
    signal?.throwIfAborted()
    retry?.add(meta.id)
    ctx.logger.warn(`session.list: blank probe for "${meta.id}" failed: ${String(error)}`)
    return undefined
  }
}

/** SessionSummary projection for a cold persisted Session. */
async function summarizeCold(
  ctx: Context,
  persistence: SessionPersistence,
  snapshot: CatalogSnapshot,
  metadata: SessionListMetadata | undefined,
  blankProbeMaxBytes: number,
  signal?: AbortSignal,
  retry?: Set<SessionId>,
): Promise<{ summary: ColdSessionSummary; verifiedHeader: SessionHeader | undefined }> {
  const meta = snapshot.header
  const probed = metadata?.blank === false
    ? undefined
    : await probeColdSessionMetadata(ctx, persistence, snapshot, blankProbeMaxBytes, signal, retry)
  const resolvedMetadata = probed?.metadata ?? metadata
  const summary: ColdSessionSummary = {
    sessionId: meta.id,
    updatedAt: sessionListUpdatedAt(meta, resolvedMetadata),
    running: false,
    // A still-draft artifact is an implementation detail until its content is
    // proven. Unknown or unreadable draft metadata stays hidden; ordinary
    // durable sessions remain conservatively visible on an optimization miss.
    blank: meta.draft === true
      ? resolvedMetadata?.blank ?? true
      : probed?.metadata.blank ?? false,
    ...(resolvedMetadata?.visibleContentSeq === null || resolvedMetadata?.visibleContentSeq === undefined
      ? {}
      : { visibleContentSeq: resolvedMetadata.visibleContentSeq }),
    // A probed artifact already paid the log read, so its preset resolves from
    // the events — the same folded truth a live `summarize()` serves for a
    // blank-window switch. An unprobed row stays header-only: reading a large
    // log for that switch would defeat the index read.
    ...sessionListFields(meta, probed?.events ?? []),
  }
  return { summary, verifiedHeader: probed?.header }
}

/** Map a browse-primitive failure onto the wire error vocabulary (unknown throws stay internal). */
function directoryError(error: unknown): RpcError {
  if (error instanceof DirectoryPickerError) {
    return { code: error.code, message: error.message, details: { path: error.path } }
  }
  return { code: 'internal', message: error instanceof Error ? error.message : String(error), details: {} }
}

/** Default maximum Host time to scan archived input receipts. */
export const DEFAULT_PROMPT_RECEIPT_LOOKUP_TIMEOUT_MS = 30_000

/** Resolved Agent model and project-directory defaults consumed by the API implementation. */
export interface ApiProxyDefaults {
  /**
   * The model selection a session starts from when its own log names none. Read on
   * every access rather than captured, so a default saved during this process
   * reaches the sessions that have not run a turn yet.
   */
  defaultModelSelection: () => ModelSelection
  /**
   * Record a selection as the new default. Either absent, or a closure that
   * may itself decline — the gateway plugin always passes one, and it no-ops
   * when the deployment mounts no settings provider or when the write races
   * service teardown. A switch then stays process-local. A rejection is
   * reported and swallowed: the switch already applies to its own session,
   * and undoing it because storage failed would be the worse outcome.
   */
  saveDefaultModelSelection?: (selection: ModelSelection) => Promise<void>
  /** Default project directory for new sessions whose create request carries no cwd. */
  cwd: string
  /** Native open-with-default-application; injectable for carrier tests. */
  openPath?: (path: string, signal: AbortSignal) => Promise<void>
  /** Open a verified directory in the file manager; injectable for carrier tests. */
  openDirectory?: (path: string, signal: AbortSignal) => Promise<void>
  /** Native reveal-in-file-manager; injectable for carrier tests. */
  revealPath?: (path: string, signal: AbortSignal) => Promise<void>
  /** Native open-with-chosen-application; injectable for carrier tests. */
  openFileApplication?: (path: string, application: string, signal: AbortSignal) => Promise<void>
  /** OS file-association query; injectable for carrier tests. */
  fileApplications?: (path: string, signal: AbortSignal) => Promise<readonly NativeFileApplication[]>
  /** Native text-editor handoff; injectable for settings-document tests. */
  openTextFile?: (path: string, signal: AbortSignal) => Promise<void>
  /** Maximum Host time to check an archived input receipt. */
  promptReceiptLookupTimeoutMs?: number
  /** Persist ordinary prompt submissions that carry a stable client request ID. */
  durablePromptIds?: boolean
  /** Validated DEFLATE level for session-log ZIP entries; defaults to 6. */
  sessionExportCompressionLevel?: SessionLogCompressionLevel
  /** Byte limit for ordinary cold probes. Zero disables all probes, including draft verification. */
  coldBlankProbeMaxBytes?: number
  /** Maximum verified cold summaries retained per ApiProxy; zero disables reuse. */
  coldSummaryCacheMaxEntries?: number
  /** Maximum encoded source-identity and summary bytes retained; zero disables reuse. */
  coldSummaryCacheMaxBytes?: number
  /**
   * Whether handing a path to the native opener can work at all — the
   * `hasDocument` capability the preset roster reports, and the switch
   * between opening a preset directory and answering its path as text.
   * Absent, an injected `openPath` counts as openable and everything else
   * falls back to platform detection ({@link canOpenNativePath}).
   */
  canOpenPath?: () => boolean
  /** Maximum UTF-8 bytes returned by one Workspace page or byte window. */
  workspaceFileMaxBytes?: number
  /** Total disk reservation for desktop document copies. */
  desktopCopyMaxBytes?: number
  /** Maximum number of active and retained desktop copies. */
  desktopCopyMaxFiles?: number
  /** Minimum time before quota pressure may retire an unchanged copy. */
  desktopCopyMinRetentionMs?: number
  /** Maximum lines in a Workspace text page. */
  workspaceFileMaxLines?: number
  /** Maximum direct directory entries processed in a Workspace listing. */
  workspaceFileMaxEntries?: number
  /** Maximum concurrent metadata reads for one directory listing. */
  workspaceFileStatConcurrency?: number
  /** Maximum Client metadata records retained per runtime. */
  workspaceFileMaxResources?: number
  /** Maximum bytes accepted by one Workspace file upload. */
  workspaceFileUploadMaxBytes?: number
}

/** The tool/call payload fields the presenter path reads. */
interface ToolCallData { callId: string; name: string; arguments: string }
/**
 * One outstanding approval question: the stable server-request id, the frame
 * material replayed to late mux subscribers, and the resolver that settles the
 * answerer's promise back into `ctx.approval`.
 */
interface PendingApproval {
  readonly userId?: number
  rpcId: RpcId
  sessionId: SessionId
  approvalId: ApprovalRequestId
  toolName: string
  callId?: ToolCallId
  reason?: string
  displayReason?: { readonly en: string; readonly [locale: string]: string }
  resolve(outcome: ApprovalOutcome): void
}

/** One mux stream's principal-aware publication entry point. */
interface MuxSubscription {
  publish(envelope: RpcRequest<MuxFrame>): void
  publishAssistant(session: Session, packet: RpcRequest<Extract<MuxFrame, { type: 'session/assistant-stream' }>>, ordinal: number): void
}

/**
 * Interaction frames a 'none' subscriber must never see: the answerable
 * requested frames and their resolved echoes. Prefix matching keeps any
 * future approval/question frame inside the same interaction family rather
 * than leaking it to connections that cannot participate.
 */
function isInteractionFrame(frame: MuxFrame): boolean {
  return frame.type.startsWith('approval/') || frame.type.startsWith('question/')
}

/** Project a pending entry into its answerable mux frame (initial push and mux-open replay share it). */
function requestedFrame(pending: PendingApproval): RpcRequest<MuxFrame> {
  return {
    rpcId: pending.rpcId,
    payload: {
      type: 'approval/requested',
      sessionId: pending.sessionId,
      approvalId: pending.approvalId,
      toolName: pending.toolName,
      ...pending.callId === undefined ? {} : { callId: pending.callId },
      ...pending.reason === undefined ? {} : { reason: pending.reason },
      ...pending.displayReason === undefined ? {} : { displayReason: pending.displayReason },
    },
  }
}

/** One host-owned question wait, addressed by the stable server-request id. */
interface PendingQuestion {
  executionScope: ExecutionInheritance | undefined
  rpcId: RpcId
  sessionId: SessionId
  questions: AskUserQuestionItem[]
  /** Host-named wait identity: the Client card key and its timed flag, replayed verbatim. */
  wait?: { callId: ToolCallId; timed?: boolean }
  resolve: (answer: AskUserQuestionAnswer) => void
  reject: (error: UserQuestionError) => void
  signal?: AbortSignal
  onAbort?: () => void
}

/** Validate one answer batch against the exact question request it resolves. */
function matchesQuestions(payload: QuestionResponsePayload, pending: PendingQuestion): boolean {
  if (payload.sessionId !== pending.sessionId) return false
  const answers = payload.answer.answers
  if (answers.length !== pending.questions.length) return false
  return answers.every((answer, index) => {
    const question = pending.questions[index] as AskUserQuestionItem
    if (answer.id !== question.id) return false
    if (new Set(answer.selected).size !== answer.selected.length) return false
    const custom = answer.custom?.trim()
    if (custom !== undefined && custom === '') return false
    if (question.multiSelect !== true) {
      if (custom !== undefined && answer.selected.length > 0) return false
      if (answer.selected.length > 1) return false
    }
    const labels = new Set(question.options?.map(option => option.label) ?? [])
    return answer.selected.every(label => labels.has(label))
  })
}

/**
 * Compute the render intent for a tool/call or tool/result event through the
 * presenters registered at this moment; every other event type gets none. A
 * result's presenter needs its call's parsed args — `argsFor` supplies them
 * (live: the per-session call table; history: an in-page backscan), returning
 * undefined when the pairing is unavailable (e.g. the call fell off the page),
 * which soft-falls to no view. Presenter or JSON.parse throws also soft-fall:
 * the client's documented default (generic JSON card) covers every miss.
 */
function viewFor(
  ctx: Context,
  event: SessionEvent,
  argsFor: (callId: string) => unknown,
  // Presenters live with the definitions, and definitions live in the scope
  // chain: a preset registers its tools into its standing layer. A live agent
  // is a scope whose chain passes through its preset; a cold read passes the
  // preset's standing key directly — no agent, no resume. An undefined scope
  // sees only the global layer, which is the pre-preset deployment shape.
  scope?: ScopeKey,
): ToolEventView | undefined {
  try {
    if (event.type === 'tool/call') {
      const { name, arguments: raw } = event.data as ToolCallData
      const view = ctx.tools.getBinding(name, scope)?.presentCall?.(JSON.parse(raw))
      return view === undefined ? undefined : { for: 'call', view }
    }
    if (event.type === 'tool/result') {
      const { message, meta } = event.data
      const callId = message.toolCallId
      const call = argsFor(callId) as { name: string; args: unknown } | undefined
      if (call === undefined) return undefined
      const view = ctx.tools.getBinding(call.name, scope)?.presentResult?.(call.args, {
        content: [...message.content],
        isError: message.isError === true,
        ...meta === undefined ? {} : { meta },
      })
      return view === undefined ? undefined : { for: 'result', view }
    }
  } catch (error: unknown) {
    // A throwing presenter (or unparseable arguments) must not break delivery;
    // the event still ships, just without a view. Route through ctx.logger
    // so host log aggregation picks it up instead of going to raw stderr.
    ctx.logger.warn(`api-proxy: presenter failed for ${event.type}, falling back to generic: ${String(error)}`)
  }
  return undefined
}

/**
 * Resolve a tool/result's call pairing by scanning a window of events backwards
 * for the matching tool/call. Used by the history path (the page is the
 * window — a cross-page pairing soft-falls to no view) and by live-path table
 * misses after a reconnect-eviction.
 */
function backscanArgs(events: readonly SessionEvent[], callId: string): { name: string; args: unknown } | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i] as SessionEvent
    if (event.type !== 'tool/call') continue
    const data = event.data as ToolCallData
    if (data.callId !== callId) continue
    try {
      return { name: data.name, args: JSON.parse(data.arguments) }
    } catch {
      // Unparseable stored arguments: same soft-fall as a live parse failure.
      return undefined
    }
  }
  return undefined
}

/** Render one detached history page through the same presenter path as ordinary history. */
function historyPage(
  ctx: Context,
  events: readonly SessionEvent[],
  beforeSeq: number | undefined,
  maxMessages: number | undefined,
  scope?: ScopeKey,
): { events: HistoryEntry[]; hasMore: boolean } {
  const page = paginate(events, beforeSeq, maxMessages ?? DEFAULT_MAX_MESSAGES)
  // Build the tool-call pairing table once for this bounded page. Re-scanning
  // the whole page for every result is quadratic on tool-heavy transcripts.
  const calls = new Map<string, { name: string; args: unknown }>()
  for (const event of page.events) {
    if (event.type !== 'tool/call') continue
    const data = event.data as ToolCallData
    try {
      calls.set(data.callId, { name: data.name, args: JSON.parse(data.arguments) })
    } catch {
      // Keep the same fail-soft behavior as backscanArgs for malformed calls.
    }
  }
  return {
    events: page.events.map((event) => {
      const view = viewFor(ctx, event, callId => calls.get(callId), scope)
      return { event, ...view === undefined ? {} : { view } }
    }),
    hasMore: page.hasMore,
  }
}

/**
 * Apply the requested history download gear after pagination. Missing
 * `detail` is `'full'`: every event stays, and `omittedSpans` is absent.
 */
function historyValue(
  page: { events: HistoryEntry[]; hasMore: boolean },
  detail: HistoryDetail | undefined,
  projections?: SessionProjectionsBlock,
): {
  events: HistoryEntry[]
  hasMore: boolean
  projections?: SessionProjectionsBlock
  omittedSpans?: readonly HistoryOmittedSpan[]
} {
  const split = applyHistoryDetail(page.events, detail)
  return {
    events: split.events,
    hasMore: page.hasMore,
    ...projections === undefined ? {} : { projections },
    ...split.omittedSpans === undefined ? {} : { omittedSpans: split.omittedSpans },
  }
}

/**
 * The projection baseline for one history tail page: the registry's
 * watermark-cache snapshot — one fully synchronous read (no await between the
 * page slice and this), so all values and `asOfSeq` form a single consistent
 * cut and `asOfSeq` equals the window tail event seq. The carrier holds zero
 * domain knowledge (each value passed its unit's own schema inside the
 * registry). An absent registry means the deployment has no projection seam:
 * the whole block is absent and clients treat every key as capability-absent.
 */
/**
 * Which session a transcript read is served from. An attached session is the
 * live object and keeps appending, so its events and projection baseline are
 * read together in one synchronous step; a detached one is already a frozen
 * inspection.
 */
type HistorySource =
  | { readonly kind: 'attached'; readonly session: Session }
  | {
    readonly kind: 'detached'
    readonly header: SessionHeader
    /** Exact fork-inherited prefix length; known only for a complete inspection. */
    readonly inheritedEventCount?: SessionLogOffsetType
    /** The bounded raw range returned by the indexed persistence provider. */
    readonly events: SessionEvent[]
    /** Small indexed prefix facts needed to restore the recorded presenter scope. */
    readonly presenterEvents?: SessionEvent[]
    /** Persistence has an older/newer range outside this host page. */
    readonly hasMore: boolean
    /** Revision binds the range to one immutable detached read. */
    readonly revision: SessionPersistenceRevision
    /** Whether `events` is a bounded range rather than a complete inspection. */
    readonly bounded: boolean
  }

/** One immutable tail response retained for a repeated Web scope reload. */
interface HistoryTailCacheEntry {
  /** Whether the response came from a live Session or a detached log read. */
  readonly sourceKind: HistorySource['kind']
  /** Opaque durable revision used to validate a detached source without loading its log. */
  readonly sourceRevision: SessionPersistenceRevision | undefined
  /** Event-count/last-seq identity of the source used to build the response. */
  readonly sourceSignature: string
  /** Projection registration-set revision used for the response block. */
  readonly projectionRevision: number | undefined
  /** Normalized message count requested by the client. */
  readonly maxMessages: number
  /** The cache only covers the compact Web conversation detail. */
  readonly value: HistoryValue
  /** Approximate retained JSON bytes used by the bounded LRU. */
  readonly bytes: number
}

/** The value returned by one successful history implementation before carrier encoding. */
interface HistoryValue {
  executionRestriction?: 'recovery-read-only'
  restoredSelection?: SessionSummary
  events: HistoryEntry[]
  hasMore: boolean
  projections?: SessionProjectionsBlock
  omittedSpans?: readonly HistoryOmittedSpan[]
}

/** Stamp the response outside the immutable history cache, including on hits during long tool calls. */
function sampleTurnClock(page: HistoryValue): HistoryValue {
  const timing = page.projections?.values.turnBoundary
  if (page.projections === undefined || timing == null || timing.endedAt !== undefined) return page
  return { ...page, projections: { ...page.projections, serverNow: Date.now() } }
}

/** Safe user-facing message for one typed persistence history failure. */
function historyPersistenceMessage(prefix: string, code: SessionPersistenceReadError['code']): string {
  switch (code) {
    case 'too-large': return `${prefix} page is too large; request a smaller page`
    case 'timeout': return `${prefix} read timed out; retry later`
    case 'dependency': return `${prefix} storage is temporarily unavailable; retry later`
    case 'protocol': return `${prefix} page request was invalid`
    case 'aborted': return `${prefix} read was cancelled`
  }
}

/** Narrow persistence failures across independently bundled package copies. */
function asHistoryPersistenceError(error: unknown): SessionPersistenceReadError | undefined {
  if (error instanceof SessionPersistenceReadError) return error
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { code?: unknown }).code
  if (code !== 'too-large' && code !== 'aborted' && code !== 'timeout'
    && code !== 'dependency' && code !== 'protocol') return undefined
  const message = (error as { message?: unknown }).message
  return new SessionPersistenceReadError(code, typeof message === 'string' ? message : 'session persistence read failed')
}

/** Fixed memory-safety bounds keep a cache from growing with project count. */
const HISTORY_TAIL_CACHE_MAX_ENTRIES = 16
const HISTORY_TAIL_CACHE_MAX_BYTES = 2 * 1024 * 1024

function historySourceEvents(source: HistorySource): readonly SessionEvent[] {
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  return source.kind === 'attached' ? source.session.snapshotEvents() : source.events
}

/** Stable append-log identity; a new event or replacement invalidates the tail entry. */
function historySourceSignature(source: HistorySource): string {
  const events = historySourceEvents(source)
  const last = events.at(-1)
  const revision = source.kind === 'detached' ? String(source.revision) : ''
  return `${revision}:${String(events.length)}:${String(last?.seq ?? -1)}:${String(last?.time ?? -1)}`
}

function projectionRevisionOf(ctx: Context): number | undefined {
  return ctx.get('sessionProjections')?.revision
}

/** Only complete wire values may cross the Host API. Errors and per-key progress belong to the host. */
function projectionBlock(snapshot: ProjectionSnapshot): SessionProjectionsBlock {
  const { asOfSeq, values, meta } = snapshot
  if (!Object.hasOwn(snapshot, 'error')) return { asOfSeq, values }
  return {
    asOfSeq,
    values: Object.fromEntries(Object.entries(values).filter(([key]) => !meta[key]?.error)),
  }
}

function projectionsFor(
  ctx: Context, session: Session, events: readonly SessionEvent[], detail: HistoryDetail | undefined,
): SessionProjectionsBlock | undefined {
  const registry = ctx.get('sessionProjections')
  if (registry === undefined) return undefined
  const block = projectionBlock(registry.snapshot(session))
  const timing = block.values.turnBoundary
  if (detail !== 'conversation' || timing == null || timing.endedAt !== undefined) return block
  return withHistoryContext(block, events, registry.stateOf(session, 'turnBoundary'))
}

/**
 * The projection baseline of one session.list row, fail-soft: attached
 * sessions cut the registry's live watermark cache; cold sessions view the
 * persisted projection cache's identity-checked stored rows (zero log loads
 * either way — the listing use case the cache exists for). The block shape
 * (values + asOfSeq) matches the history tail's, so a client seeds its
 * value store under the same higher-seq-wins rule. Any failure — and an
 * empty value set — yields an absent block: a listing without projections
 * is degraded, never broken.
 */
function listProjectionsFor(
  ctx: Context, meta: SessionHeader, session: Session | undefined, includeInbox = false, retry?: Set<SessionId>,
): SessionProjectionsBlock | undefined {
  try {
    // A seeded header lacks its exact inherited cut, so its cache identity
    // cannot be formed from the listing alone; opening the session refreshes it.
    const block = session !== undefined
      ? ctx.get('sessionProjections')?.snapshot(session)
      : meta.isSeeded
        ? undefined
        : ctx.get('sessionProjectionCache')?.cachedSnapshot(meta, SessionLogOffset(0))
          ?? ctx.get('sessionProjectionCache')?.cachedPredecessorTitle(meta, SessionLogOffset(0))
    if (block === undefined) return undefined
    const visible = projectionBlock(block)
    if (includeInbox) return visible
    const { queuedInbox: _queuedInbox, turnBoundary: _turnBoundary, ...values } = visible.values
    return Object.keys(values).length > 0 ? { asOfSeq: visible.asOfSeq, values } : undefined
  } catch (error) {
    retry?.add(meta.id)
    ctx.logger.warn(`session.list: projection column for "${meta.id}" failed (serving the row without it): ${String(error)}`)
    return undefined
  }
}

/** Fold a complete compatibility inspection for a detached history baseline. */
function detachedProjectionsFor(
  ctx: Context,
  header: SessionHeader,
  inheritedEventCount: SessionLogOffsetType | undefined,
  events: readonly SessionEvent[],
): SessionProjectionsBlock | undefined {
  const registry = ctx.get('sessionProjections')
  // Unit initialization needs the exact inherited cut; a source without it
  // (a bounded page) cannot fold a whole-log projection.
  if (registry === undefined || inheritedEventCount === undefined) return undefined
  return projectionBlock(registry.restore({}, events, SessionLogOffset(0), header, inheritedEventCount).snapshot)
}

/**
 * Best-effort projections for one subagent history page, fail-soft like
 * {@link listProjectionsFor}: a registered unit throwing on a corrupt payload
 * never blocks transcript reading — the page is served without the block.
 * @param ctx - context carrying the logger for the degradation warning.
 * @param childSessionId - the child whose page is being decorated.
 * @param compute - the arm-specific fold (live watermark or detached restore).
 * @returns the projections block, or undefined when the fold failed.
 */
function subagentHistoryProjections(
  ctx: Context,
  childSessionId: SessionId,
  compute: () => SessionProjectionsBlock | undefined,
): SessionProjectionsBlock | undefined {
  try {
    return compute()
  } catch (error) {
    ctx.logger.warn(`subagent.history: projections for "${childSessionId}" failed (serving the page without them): ${String(error)}`)
    return undefined
  }
}

/** Stable RPC face of the missing projections capability, shared by every catalog read path. */
function projectionsUnavailableError(): RpcError {
  return {
    code: 'internal',
    message: 'subagent catalog is unavailable: this deployment does not mount the sessionProjections registry (load @deepseek-ai/dsh-session-projection)',
    details: {},
  }
}

/** Verify one address and mode against the complete direct-child catalog. */
async function catalogChild(
  ctx: Context,
  address: SubagentAddress,
  signal?: AbortSignal,
): Promise<{
  entry?: Extract<CatalogSubagentListEntry, { kind: 'child' }>
  error?: RpcError
}> {
  const { parentSessionId, childSessionId, mode } = address
  try {
    const entries = await ctx.subagents.listChildren(parentSessionId, signal)
    const entry = entries.find(candidate => candidate.id === childSessionId)
    if (entry === undefined || (entry.kind === 'child' && entry.mode !== mode)) {
      return {
        error: {
          code: 'subagent-not-found',
          message: `session "${childSessionId}" is not a ${mode} direct child of "${parentSessionId}"`,
          details: { parentSessionId, childSessionId },
        },
      }
    }
    if (entry.kind === 'diagnostic') {
      return {
        error: {
          code: 'subagent-catalog-diagnostic',
          message: `subagent "${childSessionId}" is ${entry.reason}`,
          details: { parentSessionId, childSessionId, reason: entry.reason },
        },
      }
    }
    return { entry }
  } catch (error: unknown) {
    if (signal?.aborted || (error instanceof SubagentError && error.code === 'CANCELLED')) {
      return { error: { code: 'cancelled', message: 'subagent catalog read was cancelled', details: {} } }
    }
    if (error instanceof SubagentError && error.code === 'SUBAGENT_CONTROL_PROJECTIONS_UNAVAILABLE') {
      return { error: projectionsUnavailableError() }
    }
    return { error: { code: 'internal', message: 'subagent catalog read failed', details: {} } }
  }
}

/**
 * The requested preset differs from the one this session already runs.
 *
 * A session's composition is fixed at creation: its history was produced under
 * that preset's tools, so adopting the identity under a different one would
 * replay tool calls the rebuilt agent cannot make. Naming a different preset
 * is therefore a caller error rather than a switch.
 */
/** The roster is absent: this deployment composes no agent presets at all. */
function noRoster(agentPreset: string): RpcError {
  return {
    code: 'agent-preset-not-found',
    message: 'this deployment composes no agent presets',
    details: { agentPreset, available: [] },
  }
}

/** Map one authoring/roster failure onto its wire code. */
function presetError(agentPreset: string, error: unknown): RpcError {
  if (error instanceof UnknownPresetError) {
    return {
      code: 'agent-preset-not-found',
      message: error.message,
      details: { agentPreset: error.presetId, available: [...error.available] },
    }
  }
  if (error instanceof PresetNotWritableError) {
    return { code: 'agent-preset-read-only', message: error.message, details: { agentPreset, reason: error.message } }
  }
  if (error instanceof InvalidPresetIdError || error instanceof PresetExistsError) {
    return { code: 'agent-preset-invalid', message: error.message, details: { agentPreset, reason: error.message } }
  }
  return { code: 'internal', message: `agent preset "${agentPreset}": ${String(error)}`, details: {} }
}

class AgentPresetConflict extends Error {
  constructor(
    readonly sessionId: SessionId,
    readonly requestedPreset: string,
    readonly existingPreset: string | undefined,
  ) {
    super(
      existingPreset === undefined
        ? `session "${sessionId}" records no agent preset, so it cannot be adopted under one; `
        + 'a deployment composing no roster records none on any session — '
        : `session "${sessionId}" already runs agent preset ${JSON.stringify(existingPreset)}; `
      + `requested ${JSON.stringify(requestedPreset)}. A session's preset is fixed at creation.`,
    )
  }
}

/** The named reuse candidate failed placement, blankness, or writer checks; the caller mints a fresh identity. */
class BlankReuseDeclined extends Error {}

/** Requested identity already belongs to a session with another project cwd. */
class SessionCwdConflict extends Error {
  constructor(
    readonly sessionId: SessionId,
    readonly requestedCwd: string,
    readonly existingCwd: string | undefined,
  ) {
    super(
      `session "${sessionId}" already exists with cwd ${JSON.stringify(existingCwd)}; `
      + `requested ${JSON.stringify(requestedCwd)}`,
    )
  }
}

/** Requested identity already belongs to a session bound to another SSH target. */
class SshExecutionUnavailable extends Error {}

class SessionSshTargetConflict extends Error {
  constructor(
    readonly sessionId: SessionId,
    readonly requestedTarget: number,
    readonly existingTarget: number | undefined,
  ) {
    super(
      `session "${sessionId}" already exists bound to SSH target ${String(existingTarget)}; `
      + `requested ${String(requestedTarget)}. A session's execution target is fixed at creation.`,
    )
  }
}

/** An explicit Host naming operation would duplicate another Workspace title. */
class WorkspaceNameConflictError extends Error {
  constructor(readonly workspaceName: string) {
    super(`workspace name '${workspaceName}' is already in use`)
    this.name = 'WorkspaceNameConflictError'
  }
}

/** Shared workspace-not-found error response of the workspace.* mutation rows. */
function workspaceNotFound<T>(request: RpcRequest<unknown>, workspaceId: string): RpcResponse<T> {
  return err(request, {
    code: 'workspace-not-found',
    message: `workspace "${workspaceId}" not found`,
    details: { workspaceId },
  })
}

/** Wire projection of one workspace entity (the workspace.* value row). */
function workspaceView(workspace: Workspace, sessionIds: readonly SessionId[] = workspace.sessionIds): WorkspaceView {
  return {
    workspaceId: workspace.id,
    path: workspace.path,
    title: workspace.title,
    sessionIds: [...sessionIds],
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt,
  }
}

/** Wire projection of the durable record carried by `domain/changed`. */
function changedWorkspaceView(workspaceId: string, value: unknown): WorkspaceView {
  const record: WorkspaceRecord = workspaceRecord.parse(value)
  return {
    workspaceId: workspaceId as WorkspaceId,
    path: record.path,
    title: record.title,
    sessionIds: [...record.sessionIds],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

/**
 * Implement ApiProxy over a composed host context.
 * @param ctx - a context with the Host spine and Workspace registry mounted.
 * @param defaults - host routing and project-directory defaults.
 * @returns the ApiProxy implementation.
 */
export function createApiProxy(ctx: Context, defaults: ApiProxyDefaults): ApiProxy & Required<Pick<ApiProxy, 'openPersonalSessionCatalog'>> {
  const sessionExportCompressionLevel = defaults.sessionExportCompressionLevel
    ?? DEFAULT_SESSION_LOG_COMPRESSION_LEVEL
  const coldBlankProbeMaxBytes = defaults.coldBlankProbeMaxBytes
    ?? DEFAULT_COLD_BLANK_PROBE_MAX_BYTES
  const coldSummaryCacheMaxEntries = defaults.coldSummaryCacheMaxEntries ?? DEFAULT_COLD_SUMMARY_CACHE_MAX_ENTRIES
  const coldSummaryCacheMaxBytes = defaults.coldSummaryCacheMaxBytes ?? DEFAULT_COLD_SUMMARY_CACHE_MAX_BYTES
  const coldSummaries = new ColdSummaryCache(coldSummaryCacheMaxEntries, coldSummaryCacheMaxBytes)
  /** One bounded marker list per proxy, without retaining its Session or any authorization. */
  let residentIndex: { source: WeakRef<Session>; maxItems: number; value: SessionHistoryIndex } | undefined
  const desktopCopies = new DesktopDocumentCopies(defaults.desktopCopyMaxBytes ?? DEFAULT_DESKTOP_COPY_MAX_BYTES,
    defaults.desktopCopyMaxFiles ?? DEFAULT_DESKTOP_COPY_MAX_FILES, defaults.desktopCopyMinRetentionMs)
  const catalogLifetime = new AbortController()
  const activeEventStreams = new Set<Promise<void>>()
  const backgroundWork = new Set<Promise<unknown>>()
  function trackBackground<T>(task: Promise<T>): Promise<T> {
    backgroundWork.add(task)
    const complete = (): void => { backgroundWork.delete(task) }
    void task.then(complete, complete)
    return task
  }
  let snapshotListing: {
    provider: SessionPersistence
    read: ReturnType<SessionPersistence['openSnapshotListing']>
    busy: boolean
  } | undefined
  ctx.effect(() => async () => {
    catalogLifetime.abort()
    residentIndex = undefined
    await Promise.allSettled([...activeEventStreams, ...backgroundWork])
    snapshotListing = undefined
    coldSummaries.close()
    await desktopCopies.dispose()
  }, 'api-proxy: Session listings and publications')

  /** Reuse storage-qualified metadata while keeping overlapping requests independent. */
  async function readSessionSnapshots(persistence: SessionPersistence, signal?: AbortSignal) {
    if (catalogLifetime.signal.aborted || typeof persistence.openSnapshotListing !== 'function') {
      return readCatalogSnapshots(persistence, signal)
    }
    const provider = (persistence as SessionPersistence & { [symbols.original]?: SessionPersistence })[symbols.original] ?? persistence
    if (snapshotListing?.provider !== provider) {
      snapshotListing = { provider, read: persistence.openSnapshotListing(), busy: false }
    }
    const listing = snapshotListing
    if (listing.busy) return readCatalogSnapshots(persistence, signal)
    listing.busy = true
    try { return await listing.read(signal) }
    finally { listing.busy = false }
  }
  /** The seed model each create/resume declares; re-read so it never goes stale. */
  const agentOptions = (): AgentOptions => {
    const { provider, model } = defaults.defaultModelSelection()
    return { provider, model }
  }
  type WebModelSelectionRef = ModelSelectionRef & {
    current: ModelSelection
    consume(provider: string, model: string, reasoningEffort: string | undefined): boolean
  }
  const selections = new WeakMap<Agent, WebModelSelectionRef>()
  /** Client-chosen identity creation/resume, deduplicated across concurrent retries. */
  const sessionCreations = new Map<SessionId, Promise<Agent>>()
  const sessionOwner = hostSessionLifecycle(ctx)
  /** Draft workspace attachments are published only after durable content lands. */
  const draftSessions = new Map<SessionId, {
    workspace: Workspace
    draftId: string
    materialized: boolean
    attachPromise?: Promise<void>
  }>()
  /** Serializes path ownership and explicit title checks with Workspace mutations. */
  let workspaceCreationChain = Promise.resolve()
  const pendingQuestions = new Map<RpcId, PendingQuestion>()
  /** Open `events.mux` consumer count — the liveness signal for page-dispatched requests. */
  let liveEventClients = 0
  const pendingApprovals = new Map<RpcId, PendingApproval>()
  const promptWatches = new PromptWatches(pendingApprovals, pendingQuestions, catalogLifetime.signal)
  const muxQueues = new Set<MuxSubscription>()
  const assistantStreams = new AssistantStreamRegistry()
  const imageAdmissionChains = new WeakMap<Agent, Promise<void>>()
  /** Conversation-detail tail pages reused while a project runtime stays warm. */
  const historyTailCache = new Map<SessionId, HistoryTailCacheEntry>()
  let historyTailCacheBytes = 0
  let canonicalProjectRoot: Promise<string> | undefined

  const clearHistoryTail = (sessionId: SessionId): void => {
    const entry = historyTailCache.get(sessionId)
    if (entry === undefined) return
    historyTailCache.delete(sessionId)
    historyTailCacheBytes -= entry.bytes
  }

  /** Read a detached log's cheap durable identity; a cache miss keeps the normal history path. */
  const detachedHistoryRevision = async (
    sessionId: SessionId,
    signal?: AbortSignal,
  ): Promise<SessionPersistenceRevision | undefined> => {
    const persistence = ctx.get('sessionPersistence')
    if (persistence === undefined) return undefined
    try {
      signal?.throwIfAborted()
      return await (typeof persistence.readRevision === 'function'
        ? persistence.readRevision(sessionId, signal)
        : persistence.revision(sessionId, signal))
    } catch {
      signal?.throwIfAborted()
      // The optimization must not turn a persistence identity probe failure into a history failure.
      return undefined
    }
  }

  const readHistoryTailCache = (
    sessionId: SessionId,
    sourceKind: HistorySource['kind'],
    sourceSignature: string | undefined,
    maxMessages: number,
    projectionRevision: number | undefined,
    sourceRevision: SessionPersistenceRevision | undefined,
  ): HistoryValue | undefined => {
    const entry = historyTailCache.get(sessionId)
    if (entry === undefined
      || entry.sourceKind !== sourceKind
      || entry.maxMessages !== maxMessages
      || entry.projectionRevision !== projectionRevision
      || (sourceKind === 'detached'
        ? sourceRevision === undefined || entry.sourceRevision !== sourceRevision
        : entry.sourceRevision !== undefined)
      || (sourceSignature !== undefined && entry.sourceSignature !== sourceSignature)) return undefined
    // Touch the entry in insertion order so the oldest untouched page leaves
    // first when a runtime serves more than the bounded cache capacity.
    historyTailCache.delete(sessionId)
    historyTailCache.set(sessionId, entry)
    try {
      return structuredClone(entry.value)
    } catch {
      clearHistoryTail(sessionId)
      return undefined
    }
  }

  const writeHistoryTailCache = (
    sessionId: SessionId,
    sourceKind: HistorySource['kind'],
    sourceSignature: string,
    maxMessages: number,
    projectionRevision: number | undefined,
    sourceRevision: SessionPersistenceRevision | undefined,
    value: HistoryValue,
  ): void => {
    if (sourceKind === 'detached' && sourceRevision === undefined) return
    let bytes: number
    try {
      bytes = Buffer.byteLength(JSON.stringify(value))
    } catch {
      return
    }
    if (bytes > HISTORY_TAIL_CACHE_MAX_BYTES) return
    clearHistoryTail(sessionId)
    while (historyTailCache.size >= HISTORY_TAIL_CACHE_MAX_ENTRIES
      || historyTailCacheBytes + bytes > HISTORY_TAIL_CACHE_MAX_BYTES) {
      const oldest = historyTailCache.keys().next().value
      if (oldest === undefined) break
      clearHistoryTail(oldest)
    }
    let retained: HistoryValue
    try {
      retained = structuredClone(value)
    } catch {
      return
    }
    const entry: HistoryTailCacheEntry = {
      sourceKind,
      sourceRevision,
      sourceSignature,
      projectionRevision,
      maxMessages,
      value: retained,
      bytes,
    }
    historyTailCache.set(sessionId, entry)
    historyTailCacheBytes += bytes
  }

  const attachDraftSession = async (
    sessionId: SessionId,
    draft: { workspace: Workspace; draftId: string; materialized: boolean; attachPromise?: Promise<void> },
  ): Promise<void> => {
    if (draft.attachPromise !== undefined) return draft.attachPromise
    catalogLifetime.signal.throwIfAborted()
    const operation = trackBackground((async () => {
      await draft.workspace.attachSession(sessionId)
      if (draftSessions.get(sessionId) === draft) draftSessions.delete(sessionId)
    })())
    draft.attachPromise = operation
    try {
      await operation
    } catch (error: unknown) {
      draft.materialized = true
      throw error
    } finally {
      if (draft.attachPromise === operation) delete draft.attachPromise
    }
  }

  // HMR does not replay session/created. Recover live draft attachments from
  // the authoritative cwd/workspace registries before the next event arrives.
  for (const session of ctx.sessions.list()) {
    if (session.header.draft !== true || session.header.cwd === undefined) continue
    const workspace = ctx.workspaceRegistry.list().find(candidate => candidate.path === session.header.cwd)
    if (workspace !== undefined && !workspace.sessionIds.includes(session.id)) {
      const draft = { workspace, draftId: String(session.id), materialized: !sessionBlank(session) }
      draftSessions.set(session.id, draft)
      if (draft.materialized) void attachDraftSession(session.id, draft).catch((error: unknown) => {
        ctx.logger.warn(`api-proxy: draft "${draft.draftId}" workspace attach failed: ${String(error)}`)
      })
    }
  }

  ctx.on('session/event', (session, event) => {
    clearHistoryTail(session.id)
    promptWatches.accept(session, event)
    // An abort between claim and user/message leaves no running task to finish.
    if (event.type === 'agent/inbox/spliced' && event.data.outcome === 'canceled'
      || event.type === 'turn/end' && event.data.reason.kind === 'aborted') {
      const queued = ctx.get('sessionProjections')?.stateOf(session, 'queuedInbox')
      if (queued) promptWatches.cancelMissing(session, queued.items)
    }
    if (event.type === 'session/title') assistantStreams.recordTitle(session.id, event)
    const draft = draftSessions.get(session.id)
    if (draft === undefined || !materializesSession(event)) return
    draft.materialized = true
    void attachDraftSession(session.id, draft).catch((error: unknown) => {
      ctx.logger.warn(`api-proxy: draft "${draft.draftId}" workspace attach failed: ${String(error)}`)
    })
  })
  ctx.on('session/disposed', (session) => {
    draftSessions.delete(session.id)
    promptWatches.remove(session)
    clearHistoryTail(session.id)
    if (residentIndex?.source.deref() === session) residentIndex = undefined
    assistantStreams.forget(session.id)
  })
  ctx.on('agent/assistant-stream', ({ agent, frame: streamFrame }) => {
    const ordinal = assistantStreams.accept(agent, streamFrame)
    if (muxQueues.size === 0) return
    const session = agent.session
    const packet = {
      rpcId: assistantStreams.pushId(session.id),
      payload: {
        type: 'session/assistant-stream' as const,
        sessionId: session.id,
        frame: wireStreamFrame(streamFrame, streamDurableCursor(session)),
      },
    }
    for (const subscriber of muxQueues) subscriber.publishAssistant(session, packet, ordinal)
  })
  // Presenter registrations are part of a history response. A hot composition
  // change must not leave a cached page carrying views from the old registry.
  ctx.on('tools/change', () => {
    historyTailCache.clear()
    historyTailCacheBytes = 0
  })

  type AuthorizedSession = {
    authority: CollaborationAuthority | undefined
    access: CollaborationAccess | undefined
  }

  /**
   * Capture the interaction mode the admitted connection declared for this
   * request. Unbound dispatch reports 'answer', so only a Connection scope
   * bound to 'none' narrows interaction traffic below.
   */
  function captureInteractions(): ConnectionInteractions {
    return requestInteractions(ctx)
  }

  /** Capture the request principal when collaboration or a time-bounded share is active. */
  function captureCollaboration(
    action: CollaborationAction,
  ): { authority: CollaborationAuthority | undefined } | { error: RpcError } {
    try {
      return { authority: captureRuntimeAuthority(ctx) }
    } catch (error: unknown) {
      return { error: collaborationRefusal(error, action) }
    }
  }

  /** Reject host-wide or session-lifecycle mutations for single-session external shares. */
  function rejectShared(
    authority: CollaborationAuthority | undefined,
    action: CollaborationAction = 'write',
    sessionId?: SessionId,
  ): RpcError | undefined {
    if (authority?.participant.share === undefined) return undefined
    return collaborationRefusal(new CollaborationError('forbidden'), action, sessionId)
  }

  /** Capture and apply the optional collaboration authority for one session operation. */
  async function authorizeSession(
    sessionId: SessionId,
    action: CollaborationAction,
    captured?: CollaborationAuthority,
  ): Promise<AuthorizedSession | { error: RpcError }> {
    try {
      const authority = captured ?? captureRuntimeAuthority(ctx)
      if (authority === undefined) return { authority: undefined, access: undefined }
      return { authority, access: await authority.authorize(sessionId, action) }
    } catch (error: unknown) {
      return { error: collaborationRefusal(error, action, sessionId) }
    }
  }

  function missingConversation(error: RpcError): boolean {
    return error.code === 'collaboration-forbidden' && error.details.reason === 'conversation-not-found'
  }

  /** Capture project membership and reject writes from a read-only project scope or external share. */
  function authorizeScopeWrite():
  { authority: CollaborationAuthority | undefined } | { error: RpcError } {
    const captured = captureCollaboration('write')
    if ('error' in captured) return captured
    const { authority } = captured
    if (authority?.participant.share !== undefined) {
      return { error: collaborationRefusal(new CollaborationError('forbidden'), 'write') }
    }
    if (authority?.participant.scope.kind === 'project' && authority.participant.scope.mode !== 'rw') {
      return { error: collaborationRefusal(new CollaborationError('forbidden'), 'write') }
    }
    return { authority }
  }

  /** Keep shared project configuration on the owner/admin authorization path. */
  function authorizePersonalConfiguration(allowProjectManager = false): { error?: RpcError } {
    const captured = captureCollaboration('write')
    if ('error' in captured) return captured
    if (captured.authority?.participant.share !== undefined) {
      return { error: collaborationRefusal(new CollaborationError('forbidden'), 'write') }
    }
    if (captured.authority?.participant.scope.kind === 'project'
      && (!allowProjectManager || captured.authority.participant.scope.canManage !== true)) {
      return { error: collaborationRefusal(new CollaborationError('forbidden'), 'write') }
    }
    return {}
  }

  /** Authorize a project manager for one namespace explicitly marked manager-writable. */
  function authorizeSettingsNamespace(ns: string, settings: NonNullable<ReturnType<typeof ctx.get<'settings'>>>): { error?: RpcError } {
    const captured = captureCollaboration('write')
    if ('error' in captured) return captured
    const participant = captured.authority?.participant
    if (participant?.scope.kind !== 'project') return {}
    if (participant.scope.canManage !== true) {
      return { error: collaborationRefusal(new CollaborationError('forbidden'), 'write') }
    }
    const descriptor = settings.describe().find(candidate => String(candidate.ns) === ns)
    if (descriptor?.owner !== 'project' || descriptor.projectWrite !== 'manager') {
      const reason = descriptor?.owner === 'account' || descriptor?.owner === 'organization'
        || descriptor?.owner === 'deployment' ? descriptor.owner : 'project'
      const ownerLabel = reason === 'account' ? 'the account' : reason === 'organization'
        ? 'the organization' : reason === 'deployment' ? 'the deployment' : 'the project'
      return {
        error: {
          code: 'settings-rejected',
          message: `settings namespace "${ns}" is managed by ${ownerLabel} in project scope`,
          details: { ns, reason },
        },
      }
    }
    return {}
  }

  /** Return the authenticated project participant recorded on a human message. */
  function projectParticipant(authority: CollaborationAuthority | undefined): CollaborationParticipant | undefined {
    return authority?.participant.scope.kind === 'project' ? authority.participant : undefined
  }

  /**
   * Return the participant recorded on a human message: every project member,
   * plus share recipients in personal scope, whose input is not the owner's.
   */
  function messageParticipant(authority: CollaborationAuthority | undefined): CollaborationParticipant | undefined {
    return authority?.participant.share === undefined ? projectParticipant(authority) : authority.participant
  }

  async function timeAdmission<T>(observe: PromptAdmissionObserver | undefined, phase: PromptAdmissionPhase,
    work: () => Promise<T>): Promise<T> {
    if (observe === undefined) return work()
    const started = performance.now()
    try { return await work() } finally { observe(phase, performance.now() - started) }
  }

  /** Verify the committed inbox insertion while later events may still be appending to the same log. */
  async function confirmPromptReceipt(session: Session, key: string, signal?: AbortSignal,
    observe?: PromptAdmissionObserver): Promise<boolean> {
    const marker = promptReceipt(ctx.get('sessionProjections')?.stateOf(session, 'acceptedPromptReceipts'), key)
    const persistence = ctx.get('sessionPersistence')
    if (marker === undefined || persistence === undefined
      || !await timeAdmission(observe, 'flushReceipt', () => ctx.sessions.flush(session))) return false
    return timeAdmission(observe, 'readReceipt', async () => {
      const event = await persistence.readCommittedEvent(session.id, SessionLogOffset(marker.seq), signal)
      return event?.seq === marker.seq && admittedPrompts(event).some(item => item.key === key && item.digest === marker.digest)
    })
  }


  /** Resolve a possibly new absolute path through its nearest existing ancestor. */
  async function canonicalPath(path: string): Promise<string> {
    let current = resolve(path)
    const suffix: string[] = []
    for (;;) {
      try {
        return resolve(await realpath(current), ...suffix)
      } catch (error: unknown) {
        if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'ENOENT') throw error
        const parent = dirname(current)
        if (parent === current) throw error
        suffix.unshift(basename(current))
        current = parent
      }
    }
  }

  /** True when one canonical path is the root itself or one of its descendants. */
  function containedPath(root: string, path: string): boolean {
    const rel = relative(root, path)
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  }

  /** Keep every project-runtime path inside the runtime's configured project root. */
  async function resolveProjectPath(
    path: string,
    authority: CollaborationAuthority | undefined,
  ): Promise<string> {
    if (authority?.participant.scope.kind !== 'project') return path
    if (!isAbsolute(path)) throw new CollaborationError('forbidden')
    const fs = ctx.get('fs')
    if (fs !== undefined && fs.processPathFromHostPath(defaults.cwd) === undefined) {
      const [root, target] = await Promise.all([fs.resolve(defaults.cwd), fs.resolve(path)])
      if (!fs.contains(root, target)) throw new CollaborationError('forbidden')
      return fs.processPath(target)
    }
    canonicalProjectRoot ??= realpath(resolve(defaults.cwd)).catch((error: unknown) => {
      canonicalProjectRoot = undefined
      throw error
    })
    const [root, target] = await Promise.all([canonicalProjectRoot, canonicalPath(path)])
    if (!containedPath(root, target)) throw new CollaborationError('forbidden')
    return target
  }

  /** Run a new root-session operation under the requested project visibility. */
  function withSessionCreation<T>(
    visibility: CollaborationVisibility | 'personal',
    operation: () => Promise<T>,
  ): Promise<T> {
    const collaboration = collaborationOf(ctx)
    return visibility === 'personal' || collaboration === undefined
      ? operation()
      : collaboration.withSessionCreation({ visibility }, operation)
  }

  /** Filter workspace-owned session references through one captured principal. */
  async function readableWorkspaceView(
    workspace: WorkspaceView,
    authority: CollaborationAuthority | undefined,
  ): Promise<WorkspaceView | undefined> {
    try {
      await resolveProjectPath(workspace.path, authority)
    } catch (error: unknown) {
      if (error instanceof CollaborationError && error.code === 'forbidden') return undefined
      throw error
    }
    if (authority === undefined) return workspace
    if (workspace.sessionIds.length === 0) {
      return authority.participant.share === undefined ? workspace : undefined
    }
    const readable = await authority.readableSessionIds(workspace.sessionIds)
    const sessionIds = workspace.sessionIds.filter(sessionId => readable.has(sessionId))
    if (authority.participant.share !== undefined && sessionIds.length === 0) return undefined
    return { ...workspace, sessionIds }
  }

  /** Filter an arbitrary session-id list through one captured principal. */
  async function readableSessionList(
    sessionIds: readonly SessionId[],
    authority: CollaborationAuthority | undefined,
  ): Promise<SessionId[]> {
    if (authority === undefined || sessionIds.length === 0) return [...sessionIds]
    const readable = await authority.readableSessionIds(sessionIds)
    return sessionIds.filter(sessionId => readable.has(sessionId))
  }

  /**
   * Filter the archived set and its revision as one snapshot captured before
   * the authorization await: the emitted revision describes exactly the id
   * set it is paired with, even when the registry changes mid-filter.
   */
  async function readableArchivedSessionSet(
    authority: CollaborationAuthority | undefined,
  ): Promise<{ archivedSessionIds: SessionId[]; archiveRevision: number }> {
    const snapshot = ctx.workspaceRegistry.archiveSnapshot()
    return {
      archivedSessionIds: await readableSessionList(snapshot.archivedSessionIds, authority),
      archiveRevision: snapshot.revision,
    }
  }

  /**
   * The archived-input refusal, or undefined when the session is writable.
   * Minimal compositions without a Workspace Registry have no archive set.
   */
  function archivedInputError(sessionId: SessionId):
    { code: 'session-archived'; message: string; details: { sessionId: SessionId } } | undefined {
    if (ctx.get('workspaceRegistry')?.archivedSessionIds.includes(sessionId) !== true) return undefined
    return {
      code: 'session-archived',
      message: `session ${sessionId} is archived; unarchive it before sending input`,
      details: { sessionId },
    }
  }

  /** Filter a workspace order to paths owned by the captured project runtime or active share. */
  async function readableWorkspaceOrder(
    workspaceIds: readonly WorkspaceId[],
    authority: CollaborationAuthority | undefined,
  ): Promise<WorkspaceId[]> {
    if (authority?.participant.share !== undefined) {
      const items = await Promise.all(workspaceIds.map(async (workspaceId): Promise<WorkspaceId | undefined> => {
        const workspace = ctx.workspaceRegistry.get(workspaceId)
        if (workspace === undefined) return undefined
        const visible = await readableWorkspaceView(workspaceView(workspace), authority)
        return visible === undefined ? undefined : workspaceId
      }))
      return items.filter((workspaceId): workspaceId is WorkspaceId => workspaceId !== undefined)
    }
    if (authority?.participant.scope.kind !== 'project') return [...workspaceIds]
    const items = await Promise.all(workspaceIds.map(async (workspaceId): Promise<WorkspaceId | undefined> => {
      const workspace = ctx.workspaceRegistry.get(workspaceId)
      if (workspace === undefined) {
        throw new Error(`committed workspace registry references missing workspace "${workspaceId}"`)
      }
      try {
        await resolveProjectPath(workspace.path, authority)
        return workspaceId
      } catch (error: unknown) {
        if (error instanceof CollaborationError && error.code === 'forbidden') return undefined
        throw error
      }
    }))
    return items.filter((workspaceId): workspaceId is WorkspaceId => workspaceId !== undefined)
  }

  /** Enforce the current signed deadline, including verified connection renewals. */
  function principalSignal(
    signal: AbortSignal,
    authority: CollaborationAuthority | undefined,
  ): AbortSignal {
    if (authority === undefined) return signal
    const expiry = new AbortController()
    const combined = AbortSignal.any([signal, authority.signal, expiry.signal])
    let timer: ReturnType<typeof setTimeout> | undefined
    const check = (): void => {
      if (combined.aborted) return
      const remaining = authority.expiresAt - Date.now()
      if (remaining <= 0) expiry.abort()
      else {
        timer = setTimeout(check, remaining)
        timer.unref()
      }
    }
    combined.addEventListener('abort', () => { clearTimeout(timer) }, { once: true })
    check()
    return combined
  }

  /** Serialize image admission with model selection for one agent. */
  function serializeImageAdmission<T>(agent: Agent, operation: () => Promise<T>): Promise<T> {
    const result = (imageAdmissionChains.get(agent) ?? Promise.resolve()).then(operation)
    imageAdmissionChains.set(agent, result.then(() => undefined, () => undefined))
    return result
  }

  // Subagent prompts admit uploads through the same per-agent serialization as
  // direct session prompts; deployments without an attachment store defer to
  // the Remote service's own admission error.
  ctx.on('subagent/prompt-admission', (agent, content) => {
    const attachments = ctx.get('attachments')
    if (attachments === undefined) return undefined
    return serializeImageAdmission(agent, () => attachments.admitPromptContent(content))
  })

  /**
   * Install or return the session-local model selection that prompt assembly snapshots.
   *
   * Precedence, resolved on EVERY read rather than seeded once: a selection
   * made in this process or restored from the durable `model/selection`
   * projection, else the session's own latest logged request/header, else the
   * live Agent default. Re-reading keeps the tiers exact in both directions: a
   * session with a recorded request derives its selection from its log, while a
   * blank session (New Session reuses one rather than minting another) reads any
   * default saved after it was created. There is no create-time per-session
   * override tier on this wire — if one returns (a create-options
   * contribution), it must fold in between the selection and the log.
   */
  function selectionFor(agent: Agent): WebModelSelectionRef {
    const installed = selections.get(agent)
    if (installed !== undefined) return installed
    // A pending durable selection outranks the last request header: it was
    // logged after that header and is consumed by the next matching one.
    const pending = ctx.get('sessionProjections')
      ?.stateOf(agent.session, 'modelSelection')?.pending ?? null
    let picked: ModelSelection | undefined = pending === null
      ? undefined
      : {
        provider: pending.provider,
        model: pending.model,
        ...pending.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: ReasoningEffortId(pending.reasoningEffort) },
      }
    const selection: WebModelSelectionRef = {
      get current(): ModelSelection {
        if (picked !== undefined) return picked
        // Incrementally folded by the session, so a per-step read costs
        // O(new events) rather than a rescan.
        const loggedHeader = agent.session.requestHeader()
        if (loggedHeader === undefined) return defaults.defaultModelSelection()
        const logged = loggedHeader.config
        return {
          provider: logged.provider,
          model: logged.model,
          // An effort the adapter defaulted is not a conversation choice:
          // restoring it as one would make an unchanged default read as a
          // request change.
          ...logged.reasoningEffort === undefined
            || loggedHeader.adapterDefaults?.reasoningEffort === true
            ? {}
            : { reasoningEffort: logged.reasoningEffort },
        }
      },
      set current(next: ModelSelection) {
        picked = next
      },
      consume(provider: string, model: string, reasoningEffort: string | undefined): boolean {
        if (picked?.provider !== provider
          || picked.model !== model
          || picked.reasoningEffort !== reasoningEffort) return false
        picked = undefined
        return true
      },
      assembled: undefined,
    }
    installModelSelection(agent.ctx, selection)
    selections.set(agent, selection)
    return selection
  }

  /**
   * Derive the same pending/header selection tiers as {@link selectionFor}
   * from a durable log alone, so a cold or agent-less session's directory
   * read does not resume an Agent to render the picker.
   * @param events - the session's complete durable event log.
   * @returns the effective selection, or undefined to use the default tier.
   */
  function detachedSelection(events: readonly SessionEvent[]): ModelSelection | undefined {
    let state: ModelSelectionProjectionState = modelSelectionProjectionDefinition.init()
    for (const event of events) state = modelSelectionProjectionDefinition.apply(state, event)
    if (state.pending !== null) {
      return {
        provider: state.pending.provider,
        model: state.pending.model,
        ...state.pending.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: ReasoningEffortId(state.pending.reasoningEffort) },
      }
    }
    const header = foldRequestHeader(events)
    if (header === undefined) return undefined
    const logged = header.config
    return {
      provider: logged.provider,
      model: logged.model,
      // An effort the adapter defaulted is not a conversation choice: see selectionFor.
      ...logged.reasoningEffort === undefined || header.adapterDefaults?.reasoningEffort === true
        ? {}
        : { reasoningEffort: logged.reasoningEffort },
    }
  }

  /**
   * Record one validated selection durably and apply it to prompt assembly.
   * @param agent - live Agent that owns the selection.
   * @param selection - validated selection to log and apply.
   */
  function selectForNextRequest(agent: Agent, selection: ModelSelection): void {
    agent.session.append('model/selection', selection)
    selectionFor(agent).current = selection
  }

  function draftModelSelection({ provider, model, reasoningEffort }: SessionDraftModelSelection): ModelSelection {
    return { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(reasoningEffort) }) }
  }

  /**
   * Let a matching durable request header retire a pending selection.
   * @param agent - live Agent whose request was recorded.
   * @param provider - provider route used by the request.
   * @param model - provider-owned model used by the request.
   * @param reasoningEffort - adapter-owned effort used by the request.
   * @returns whether the pending selection was consumed.
   */
  function consumeSelection(
    agent: Agent,
    provider: string,
    model: string,
    reasoningEffort: string | undefined,
  ): boolean {
    return selections.get(agent)?.consume(provider, model, reasoningEffort) ?? false
  }

  /** Pre-publication setup used by both fresh and resumed Web agents. */
  function installSelection(_agentCtx: Context, agent: Agent): void {
    selectionFor(agent)
  }

  /**
   * Reject an attempt to run an existing session under a different preset.
   *
   * A caller that names no preset always adopts the session as it is, so the
   * common paths — reconnecting, resuming, retrying a create — are unaffected.
   * @param sessionId - the identity being adopted.
   * @param requested - the preset the request named, if any.
   * @param existing - the preset the session RUNS, if any; both callers resolve
   * it from the log, which differs from the creation header once a blank
   * session has switched.
   * @throws when both are present and differ.
   */
  function assertPresetUnchanged(
    sessionId: SessionId,
    requested: string | undefined,
    existing: string | undefined,
  ): void {
    if (requested === undefined || requested === existing) return
    throw new AgentPresetConflict(sessionId, requested, existing)
  }

  /**
   * The persisted SSH binding wins over anything the request names for the same
   * reason as the preset: replaying a session on a different host would strand
   * the filesystem state its history already produced.
   * @throws when both are present and differ.
   */
  function assertSshTargetUnchanged(
    sessionId: SessionId,
    requested: number | undefined,
    existing: number | undefined,
  ): void {
    if (requested === undefined || requested === existing) return
    throw new SessionSshTargetConflict(sessionId, requested, existing)
  }

  /** Map SSH authorization, availability, and connection failures to wire RPC errors with diagnostics. */
  function sshRpcError(error: unknown, operation: string): RpcError | undefined {
    const remote = remoteErrorOf(error)
    if (remote !== undefined && remote.code === 'ssh/forbidden') {
      return { code: 'ssh/forbidden', message: remote.message, details: {} }
    }
    if (error instanceof SshExecutionUnavailable) {
      ctx.logger.warn(`SSH execution unavailable during ${operation}: ${error.message}`)
      return { code: 'internal', message: error.message, details: {} }
    }
    if (error instanceof SshExecutionError) {
      ctx.logger.warn(`SSH target ${error.targetId} ${error.stage} failed during ${operation}: ${error.message}`, error)
      return {
        code: 'internal',
        message: `SSH target ${error.targetId} ${error.stage} failed: ${error.message}`,
        details: {},
      }
    }
    return undefined
  }

  /**
   * Re-resolve the caller's SSH qualification before a live bound Agent is
   * handed over. The realm mount was authorized by the FIRST joiner's grant;
   * adoption, a shared creation awaited by another caller, and every generic
   * agent lookup must qualify the caller reaching it now — mount-time
   * admission alone cannot.
   * @param agent - the live Agent about to be served.
   * @throws the authorization service's `ssh/forbidden` refusal when the
   *   caller is not currently qualified for the session's bound target.
   */
  async function assertLiveSshAdmission(agent: Agent): Promise<void> {
    const sshTarget = agent.session.header.sshTarget
    if (sshTarget === undefined) return
    const authorization = ctx.get('sshAuthorization')
    if (authorization === undefined) {
      throw new SshExecutionUnavailable('session sshTarget requires a managed runtime providing sshAuthorization')
    }
    // Check-only resolution: the join keeps riding the mount's own grant, so
    // the admission grant is released rather than accumulated per call.
    const admission = await authorization.resolve(sshTarget)
    admission.release?.()
  }

  const sshRealms = new Map<string, { dispose: () => void; users: number }>()
  ctx.effect(() => () => {
    for (const entry of sshRealms.values()) entry.dispose()
    sshRealms.clear()
  }, 'apiproxy: SSH realm registrations')

  /**
   * Resolve the preset an agent will be composed from, and the setup that
   * installs it.
   *
   * The id is resolved BEFORE the session exists because the session boundary
   * snapshots `meta` before asynchronous setup begins — a preset discovered
   * during setup could never reach the header. Mounting still happens in
   * setup, where a failure rolls the whole creation back rather than leaving a
   * published session whose capabilities are half-installed.
   *
   * A deployment with no preset roster composes nothing and every session
   * shares the host composition, which is the behavior before presets existed.
   * @param presetId - the requested preset, or `undefined` for the default.
   * @returns the id to record on the header (absent without a roster) and the setup callback.
   * @throws when the roster supplies no such preset.
   */
  async function composeAgent(presetId: string | undefined, sshTarget?: number): Promise<{
    agentPreset?: string
    setup: AgentSetup
  }> {
    const presets = ctx.get('agentPresets')
    if (presets === undefined) {
      // Rosterless hosts compose tools in the host realm, where a session
      // cannot shadow the execution providers — SSH binding is only
      // meaningful through a realm'd standing mount.
      if (sshTarget !== undefined) {
        throw new SshExecutionUnavailable('session sshTarget requires an agent-preset roster to mount the remote execution realm')
      }
      return {
        setup: (agentCtx: Context, agent: Agent) => {
          installSelection(agentCtx, agent)
        },
      }
    }
    const resolvedId = (await presets.resolve(presetId)).id
    return {
      agentPreset: resolvedId,
      setup: async (agentCtx: Context, agent: Agent) => {
        installSelection(agentCtx, agent)
        if (sshTarget === undefined) {
          await presets.mount(agentCtx, resolvedId)
          return
        }
        // The per-join resolve is the caller's own admission check: the
        // standing mount is cached across calls, so joining it must not
        // inherit an earlier caller's authorization. The grant's subject also
        // keys the realm, confining one caller's revocation to its own mounts.
        const joined = await agentCtx.get('sshAuthorization')?.resolve(sshTarget)
        if (joined === undefined) {
          throw new SshExecutionUnavailable('session sshTarget requires a managed runtime providing sshAuthorization')
        }
        let released = false
        const release = (): void => {
          if (released) return
          released = true
          joined.release?.()
        }
        try {
          joined.signal.throwIfAborted()
          agentCtx.effect(() => release, 'SSH join admission')
          const runtime = agentCtx.get('gatewayRuntime') as GatewayRuntimeIdentityReader | undefined
          const projectId = runtime?.identity.kind === 'project' ? runtime.identity.id : undefined
          const realm = sshRealmKey(sshTarget, joined.userId, projectId)
          catalogLifetime.signal.throwIfAborted()
          const entry = sshRealms.get(realm) ?? { dispose: ensureSshRealm(presets, realm, sshTarget), users: 0 }
          sshRealms.set(realm, entry)
          entry.users += 1
          const leave = (): void => {
            entry.users -= 1
            if (entry.users !== 0 || sshRealms.get(realm) !== entry) return
            sshRealms.delete(realm)
            entry.dispose()
          }
          try { agentCtx.effect(() => leave, 'SSH realm registration') }
          catch (error: unknown) { leave(); throw error }
          await presets.mount(agentCtx, resolvedId, realm)
          return { commit: () => { try { joined.signal.throwIfAborted() } finally { release() } } }
        } catch (error: unknown) {
          release()
          throw error
        }
      },
    }
  }

  const hasSubagentOwner = (
    session: Pick<Session, 'header'>,
    agent: Agent | undefined,
  ): boolean => hasApiRemoteSubagentOwner(ctx, session, agent)
  const subagentOwnershipError = (sessionId: SessionId): RpcError =>
    apiRemoteSubagentOwnershipError(sessionId)
  const inspectServable = (
    sessionId: SessionId,
    signal?: AbortSignal,
  ): Promise<{
    meta: SessionHeader
    inheritedEventCount: SessionLogOffsetType
    persistedEventCount?: SessionLogOffsetType
    events: SessionEvent[]
  }> =>
    signal === undefined
      ? inspectApiRemoteSession(ctx, sessionId)
      : inspectApiRemoteSession(ctx, sessionId, signal)
  // Cold resume composes the preset the session recorded, for the same reason
  // `session.create` does: its history was produced under that composition.
  // Every generic entry point — prompt, models, commands — arrives here, so
  // leaving it out meant a session opened after a restart ran on host tools
  // and the deployment persona. Resolved from the LOG, not the header: a
  // session that switched while blank ran its turns under the newer
  // composition, and the header is written once at creation. Reading the
  // header here would silently undo the switch on the next restart and
  // restore that history under the old tool set.
  const { agentFor, pendingResume } = createApiRemoteAgentResolver(ctx, {
    agentOptions,
    onResumed: (handle) => { sessionOwner.own(handle) },
    setup: async ({ meta, events }) =>
      (await composeAgent(resolveSessionPreset({ header: meta, events }), meta.sshTarget)).setup,
    liveAdmission: async (agent) => {
      try {
        await assertLiveSshAdmission(agent)
        return undefined
      } catch (error: unknown) {
        const remote = remoteErrorOf(error)
        if (remote !== undefined && remote.code === 'ssh/forbidden') {
          return { code: 'ssh/forbidden', message: remote.message, details: {} }
        }
        return {
          code: 'internal',
          message: error instanceof Error ? error.message : String(error),
          details: {},
        }
      }
    },
  })

  // Publish the shared Session-resolution surface non-session capabilities
  // inject (the Schedule service resolves a due task's original Session
  // through it). Same resolver instance: the cold-resume and ownership rules
  // cannot drift between entry points. The publish is idempotent because
  // the resolver derives from this ctx — a second proxy on the same ctx
  // contributes nothing.
  if (ctx.get('sessionController') === undefined) {
    ctx.provide('sessionController', { resolveAgent: agentFor })
  }

  /** Send one transient frame to every connected mux consumer. */
  function broadcast(payload: MuxFrame): void {
    broadcastEnvelope(frame(payload))
  }

  /** Send one already-correlated frame only to principals allowed to read its session. */
  function broadcastEnvelope(envelope: RpcRequest<MuxFrame>): void {
    const { payload } = envelope
    if (payload.type === 'approval/requested' || payload.type === 'question/requested') promptWatches.notify(payload.sessionId)
    for (const subscription of muxQueues) subscription.publish(envelope)
  }

  // Projection change feed → session/projection push frames. The carrier
  // mints the wire frame (the Service Definition package holds no wire vocabulary); the
  // child activates only when a projection registry is composed, and the
  // subscription unwinds with this gateway's fiber.
  const publishedInboxes = new WeakMap<Session, { seq: number; items: QueuedInboxItem[] }>()
  const projectionRegistrationListeners = new Set<() => void>()
  ctx.inject(['sessionProjections'], (projectionCtx) => {
    projectionCtx.sessionProjections.onChanged((session, key, value, seq) => {
      if (muxQueues.size === 0) return
      if (key === 'queuedInbox') {
        // This registry key's view has passed queuedInboxItemsSchema before publication.
        publishedInboxes.set(session, { seq, items: value as QueuedInboxItem[] })
      }
      broadcast({ type: 'session/projection', sessionId: session.id, key, value, seq })
    })
    projectionCtx.sessionProjections.onRegistrationChanged((_key, caller) => {
      // Transient preset scopes (e.g. cold-session presenter reads) mount and
      // release per-preset units without changing the Host-plane capability set.
      if (scopeOf(caller) !== undefined) return
      for (const listener of projectionRegistrationListeners) listener()
    })
  })

  // The cache supplies recency and a monotonic visible-content hint. A cached
  // `blank: true` remains only a prefix fact and is verified on the cold path.
  ctx.inject(['sessionProjections'], (projectionCtx) => {
    projectionCtx.sessionProjections.register<'sessionListMetadata', SessionListMetadata>({
      key: 'sessionListMetadata',
      stateSchema: sessionListMetadataProjectionSchema,
      init: () => ({ blank: true, visibleContentSeq: null, lastPromptAt: null }),
      apply: applySessionListMetadata,
      wire: { viewSchema: sessionListMetadataProjectionSchema, view: state => state },
      // Version 2 invalidates caches produced by the former turn/start-only
      // blank predicate; those rows must be folded again with visible content.
      stateVersion: 3,
    })
  })

  // The imageLimits projection unit: the attachments config this proxy
  // enforces at prompt admission, constant per host boot. `apply` keeps the
  // same state reference for every event, so no change frames are ever
  // pushed — baselines alone carry the value — and clients pre-check intake
  // and label upload affordances from it. Registered here, not in the
  // attachment Service Definition: dsh-llm depends on dsh-attachment, so the
  // seam package cannot reference the projection registry without a cycle,
  // and the per-message rules the value describes are this proxy's own
  // admission checks. The child activates only while both seams are composed.
  // `view` reading the live service instead of the (null) state is sanctioned
  // exactly for boot-constant units: the value cannot change within a process
  // lifetime, so the fold stays observationally pure, and a stale persisted
  // cache row re-viewing to the current config is the correct outcome.
  ctx.inject(['sessionProjections', 'attachments'], (projectionCtx) => {
    projectionCtx.sessionProjections.register<'imageLimits', null>({
      key: 'imageLimits',
      stateSchema: zod.null(),
      init: () => null,
      apply: state => state,
      wire: { viewSchema: imageLimitsProjectionSchema, view: () => projectionCtx.attachments.imageLimits },
      stateVersion: 1,
    })
  })

  ctx.inject(['sessionProjections'], (projectionCtx) => {
    projectionCtx.effect(() => projectionCtx.sessionProjections.register(promptReceiptProjection), 'apiproxy.promptReceiptProjection()')
    projectionCtx.effect(() => projectionCtx.sessionProjections.register(inboxProjectionDefinition), 'apiproxy.inboxProjection()')
  })

  ctx.inject(['sessionProjections'], (projectionCtx) => {
    projectionCtx.effect(
      () => projectionCtx.sessionProjections.register(modelSelectionProjectionDefinition),
      'apiproxy.modelSelectionProjection()',
    )
  })

  // A recorded request header retires the pending durable selection it used.
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'request/header') return
    const agent = ctx.agents.get(session.id)
    if (agent?.session !== session) return
    consumeSelection(
      agent,
      event.data.header.config.provider,
      event.data.header.config.model,
      event.data.header.config.reasoningEffort,
    )
  })

  /** Project both durable inbox lists. Reads land after the owning event's fold, so no splice is applied here. */
  const queueItems = (agent: Agent): QueuedInboxItem[] => {
    const project = (target: 'next-turn' | 'next-step'): readonly UserMessage[] =>
      target === 'next-turn' ? agent.inbox.nextTurn : agent.inbox.nextStep
    return [
      ...project('next-turn').map(message => ({
        id: message.id,
        ...(message.source.kind === 'user' && 'rpcId' in message.source
          ? { rpcId: message.source.rpcId }
          : {}),
        placement: 'queued' as const,
        message,
      })),
      ...project('next-step').map(message => ({
        id: message.id,
        ...(message.source.kind === 'user' && 'rpcId' in message.source
          ? { rpcId: message.source.rpcId }
          : {}),
        // Only user-origin messages are steering; injected context (approval
        // notices, task completion, attached snapshots) is not a user action
        // and must not render as a pending steering bubble.
        placement: message.source.kind === 'user' ? 'steering' as const : 'context' as const,
        message,
      })),
    ]
  }

  const promptAppends = new WeakMap<Agent, (messageId: UserMessage['id']) => void>()
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    promptAppends.get(agent)?.(message.id)
  }, { prepend: true })

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'agent/inbox/spliced' || muxQueues.size === 0) return
    const agent = ctx.agents.get(session.id)
    if (agent?.session !== session) return
    const published = publishedInboxes.get(session)
    publishedInboxes.delete(session)
    broadcast({ type: 'session/queue', sessionId: session.id,
      items: published?.seq === event.seq ? published.items : queueItems(agent) })
  })

  /** Remove a wait before settling it: synchronous deletion makes the first claimant win. */
  function claimQuestion(pending: PendingQuestion, outcome: 'answered' | 'cancelled' | 'pending'): void {
    pendingQuestions.delete(pending.rpcId)
    if (pending.signal !== undefined && pending.onAbort !== undefined) {
      pending.signal.removeEventListener('abort', pending.onAbort)
    }
    broadcast({
      type: 'question/resolved', sessionId: pending.sessionId,
      questionRpcId: pending.rpcId, outcome,
    })
  }

  const disposeProvider = ctx.on('user-questions/request', (request, _next) => {
    const sessionId = request.agent?.id
    if (sessionId === undefined) {
      return Promise.reject(new UserQuestionError(
        'web user interaction requires an agent-owned session', 'ASK_MISSING_AGENT'))
    }
    return new Promise<AskUserQuestionAnswer>((resolve, reject) => {
      const rpcId = RpcId(randomUUID())
      const pending: PendingQuestion = {
        rpcId, sessionId, questions: request.questions, resolve, reject,
        executionScope: request.agent === undefined ? undefined : executionAuthorityOf(ctx)?.capture(request.agent),
        ...(request.wait === undefined ? {} : { wait: request.wait }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      }
      const onAbort = (): void => {
        // A timed wait ends with the service's ASK_TIMED_OUT as the abort
        // reason: the frame outcome distinguishes a continued question (still
        // answerable from its tool call row) from a real cancellation, and the
        // rejection preserves the code so askTimed can map it to `pending`.
        const reason: unknown = request.signal?.reason
        const timedOut = reason instanceof UserQuestionError && reason.code === 'ASK_TIMED_OUT'
        claimQuestion(pending, timedOut ? 'pending' : 'cancelled')
        reject(reason instanceof Error
          ? reason
          : new UserQuestionError(
            'ask_user_question was aborted before the user answered', 'ASK_ABORTED'))
      }
      pending.onAbort = onAbort
      pendingQuestions.set(rpcId, pending)
      request.signal?.addEventListener('abort', onAbort, { once: true })
      if (request.signal?.aborted === true) {
        onAbort()
        return
      }
      const envelope: RpcRequest<MuxFrame> = {
        rpcId,
        payload: { type: 'question/requested', sessionId, questions: request.questions,
          ...(pending.wait === undefined ? {} : { wait: pending.wait }) },
      }
      broadcastEnvelope(envelope)
    })
  })
  ctx.effect(() => () => {
    disposeProvider()
    for (const pending of [...pendingQuestions.values()]) {
      claimQuestion(pending, 'cancelled')
      pending.reject(new UserQuestionError(
        'web user-questions provider was disposed', 'ASK_ABORTED'))
    }
  }, 'api-proxy: user-questions provider')

  // --- Approval pending registry ------------------------------------------
  // The proxy is the approval channel for every agent this host owns: an ask
  // through `ctx.approval` becomes an answerable server-request on the mux
  // stream (stable rpcId), settled by POST /api/respond. The entry survives
  // client disconnects — mux-open replays still-pending requested frames with
  // the same rpcId (the refresh-recovery baseline) — and withdraws on the
  // ask's own abort signal (turn cancel), pushing `cancelled` to subscribers.
  ctx.inject(['approval'], (scope) => {
    // Teardown parity with the question provider above: a gateway disposed
    // while approvals are pending settles every entry as 'cancelled' (the
    // service's fail-closed vocabulary), so no ask promise dangles past the
    // proxy's lifetime and subscribers see the withdrawal.
    scope.effect(() => () => {
      for (const pending of [...pendingApprovals.values()]) pending.resolve('cancelled')
    }, 'api-proxy: approval registry teardown')
    const askOperator = (req: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>) => {
      // Dispatch rides a microtask behind the service's own signal check: an
      // abort landing in that window would register the abort listener AFTER
      // the signal fired — never invoked, entry pending forever, zombie frame
      // on every mux replay. Settle synchronously instead of publishing.
      if (req.signal?.aborted === true) return Promise.resolve<ApprovalOutcome>('cancelled')
      // The audit pair `approval/asked` is already appended by the service
      // before dispatch, but dispatch rides a microtask: parallel tool calls
      // can append several asked events before any answerer runs. THIS
      // request's event is therefore the newest asked event that is still
      // undecided, unclaimed by another pending entry, and — when the ask
      // names a call — carries the same callId.
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const events = req.agent.session.snapshotEvents()
      const claimed = new Set<ApprovalRequestId>()
      for (const entry of pendingApprovals.values()) claimed.add(entry.approvalId)
      const decided = new Set<ApprovalRequestId>()
      let approvalId: ApprovalRequestId | undefined
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const event = events[i] as SessionEvent
        if (event.type === 'approval/decided') {
          decided.add(event.data.id)
        } else if (event.type === 'approval/asked') {
          if (decided.has(event.data.id) || claimed.has(event.data.id)) continue
          // Symmetric pairing: a callId-bearing ask only takes its own call's
          // record, and a callId-less ask only takes a callId-less record —
          // so neither shape can steal the other's audit id under parallel
          // asks. (Today every producer — the tool executor — passes callId;
          // the callId-less arm guards any future non-tool asker.)
          if ((req.callId ?? null) !== (event.data.callId ?? null)) continue
          approvalId = event.data.id
          break
        }
      }
      // No asked event means the request bypassed the service's audit path —
      // not this channel's question; delegate to the fail-closed default.
      if (approvalId === undefined) return next()
      const id = approvalId
      return new Promise<ApprovalOutcome>((resolve) => {
        const settle = (outcome: ApprovalOutcome): void => {
          /* v8 ignore next 3 -- defensive double-settle guard: respond() routes
             through the pending table (a settled id is not-pending before it can
             re-settle) and the first settle removes the abort listener, so no
             reachable path settles twice; kept against future settle callers. */
          if (!pendingApprovals.delete(pending.rpcId)) return
          req.signal?.removeEventListener('abort', onAbort)
          broadcast({ type: 'approval/resolved', sessionId: pending.sessionId, approvalId: id, outcome })
          // A cancelled ask was already settled by the service's own signal
          // race, which discards this late resolution; resolving is a no-op
          // there and keeps this promise from dangling forever.
          resolve(outcome)
        }
        const onAbort = (): void => { settle('cancelled') }
        const pending: PendingApproval = {
          ...req.userId === undefined ? {} : { userId: req.userId },
          rpcId: RpcId(randomUUID()),
          sessionId: req.agent.session.id,
          approvalId: id,
          toolName: req.toolName,
          ...req.callId === undefined ? {} : { callId: req.callId },
          ...req.reason === undefined ? {} : { reason: req.reason },
          ...req.displayReason === undefined ? {} : { displayReason: req.displayReason },
          resolve: settle,
        }
        pendingApprovals.set(pending.rpcId, pending)
        req.signal?.addEventListener('abort', onAbort, { once: true })
        if (req.signal?.aborted === true) {
          onAbort()
          return
        }
        broadcastEnvelope(requestedFrame(pending))
      })
    }
    scope.on('approval/request', askOperator)
    scope.on('approval/interactive-request', askOperator)
  })

  type SessionReadState = {
    persistedEventCount?: SessionLogOffsetType
    id: SessionId
    header: SessionHeader
    events: SessionEvent[]
  }

  /** Read one stable session prefix without acquiring an Agent owner. */
  async function readSessionState(sessionId: SessionId): Promise<SessionReadState> {
    const attached = ctx.sessions.get(sessionId)
    if (attached !== undefined) {
      return {
        id: attached.id,
        header: attached.header,
        events: [...attached.readonlyView().snapshotEvents()],
      }
    }
    const inspected = await inspectServable(sessionId)
    return {
      id: inspected.meta.id, header: inspected.meta, events: inspected.events,
      ...inspected.persistedEventCount === undefined ? {} : { persistedEventCount: inspected.persistedEventCount },
    }
  }

  /** Resolve the Workspace inherited by a fork without making ordinary loose lineage grouped. */
  async function forkWorkspace(source: Pick<Session, 'id' | 'header'>): Promise<Workspace | undefined> {
    const workspaces = ctx.workspaceRegistry.list()
    const direct = workspaces.find(workspace => workspace.sessionIds.includes(source.id))
    if (direct !== undefined || source.header.origin !== 'subagent') return direct

    const lineage = await ctx.sessionQuery.traceSession(source.id)
    for (const ancestor of lineage.ancestors) {
      const workspace = workspaces.find(candidate => candidate.sessionIds.includes(ancestor.header.id))
      if (workspace !== undefined) return workspace
    }
    return undefined
  }

  /**
   * Recover only the log facts needed to select a cold transcript's presenter.
   * Preset changes are legal only while the session is blank, so a forward
   * prefix walk can stop at the first visible conversation event. This keeps a
   * large detached history bounded while still honoring a logged preset switch
   * that predates the tail page. A failure here degrades to the header/global
   * presenter; it never turns a readable transcript into an unavailable one.
   * @param persistence - indexed persistence provider.
   * @param sessionId - transcript whose prefix is being inspected.
   * @param revision - revision captured for the tail read.
   * @param signal - request cancellation.
   * @returns selected-preset events, or undefined when the prefix is unavailable.
   */
  async function indexedPresenterEvents(
    persistence: SessionPersistence,
    sessionId: SessionId,
    revision: SessionPersistenceRevision,
    signal?: AbortSignal,
  ): Promise<SessionEvent[] | undefined> {
    if (ctx.get('agentPresets') === undefined) return undefined
    const selected: SessionEvent[] = []
    let request: SessionPersistencePageRequest = {
      direction: 'newer',
      fromSeq: 0,
      maxBytes: DEFAULT_SESSION_PAGE_MAX_BYTES,
      maxEvents: DEFAULT_SESSION_PAGE_MAX_EVENTS,
      maxGroups: DEFAULT_SESSION_PAGE_MAX_GROUPS,
    }
    let bytes = 0
    let previousEnd: number | undefined
    try {
      for (let pageCount = 0; pageCount < MAX_HISTORY_PRESET_PREFIX_PAGES; pageCount++) {
        signal?.throwIfAborted()
        const page = await persistence.readPage(sessionId, request, signal)
        validateHistoryPersistencePage(sessionId, page)
        if (String(page.revision) !== String(revision)) return undefined
        if (page.events.length > 0) {
          const first = page.events[0]
          const last = page.events.at(-1)
          if (first === undefined || last === undefined) return undefined
          if (previousEnd !== undefined && first.seq !== previousEnd + 1) return undefined
          previousEnd = last.seq
        } else if (page.hasMore) {
          return undefined
        }
        bytes += page.uncompressedBytes
        if (bytes > MAX_HISTORY_PRESET_PREFIX_BYTES) return undefined
        for (const event of page.events) {
          if (event.type === 'agent-preset/selected') selected.push(event)
          // The preset is locked once visible content exists. No later
          // selection can legally affect the presenter for this transcript.
          if (isConversationContentEvent(event)) return selected
        }
        if (!page.hasMore || page.nextCursor === undefined) return selected
        request = {
          cursor: page.nextCursor,
          maxBytes: DEFAULT_SESSION_PAGE_MAX_BYTES,
          maxEvents: DEFAULT_SESSION_PAGE_MAX_EVENTS,
          maxGroups: DEFAULT_SESSION_PAGE_MAX_GROUPS,
        }
      }
      return undefined
    } catch (error: unknown) {
      signal?.throwIfAborted()
      ctx.logger.warn(`session.history: presenter prefix unavailable for ${sessionId}: ${String(error)}`)
      return undefined
    }
  }

  /**
   * Resolve one history request without acquiring an Agent owner. Detached
   * reads use the persistence provider's bounded page primitive; the full-log
   * inspection remains only as a compatibility path for providers that do not
   * expose that primitive.
   * @param sessionId - the transcript being read.
   * @param request - the public backwards-page request.
   * @param signal - request cancellation propagated to persistence.
   * @returns the attached session or one bounded detached range.
   * @throws {@link ApiRemoteSessionNotFound} when no project-backed session has that identity.
   */
  async function historySourceFor(
    sessionId: SessionId,
    request: { beforeSeq?: number; maxMessages?: number },
    signal?: AbortSignal,
  ): Promise<HistorySource> {
    const attached = ctx.sessions.get(sessionId)
    if (attached !== undefined) return { kind: 'attached', session: attached }
    const persistence = ctx.get('sessionPersistence')
    const hasIndexedPage = persistence !== undefined
      && typeof persistence.readPage === 'function'
      && persistence.readPage !== SessionPersistenceDefinition.prototype.readPage
    if (hasIndexedPage) {
      try {
        return await boundedDetachedHistory(persistence, sessionId, request, signal)
      } catch (error: unknown) {
        if (!(error instanceof SessionPersistenceReadError) || error.code !== 'dependency') throw error
        // The revision moved under the page walk. Opening a session in the
        // browser attaches it concurrently with the first history read, and
        // the resume appends lifecycle events across its whole settle window —
        // an in-flight creation can still outlast one immediate retry — so an
        // announced creation or resolver resume is awaited to completion
        // before the resident-log check; any other writer gets one restart on
        // the new revision before the failure reaches the client.
        const pending = sessionCreations.get(sessionId) ?? pendingResume(sessionId)
        if (pending !== undefined) {
          // A rejected or disposed creation simply leaves the detached retry.
          await pending.then(() => undefined, () => undefined)
        }
        const nowAttached = ctx.sessions.get(sessionId)
        if (nowAttached !== undefined) return { kind: 'attached', session: nowAttached }
        return await boundedDetachedHistory(persistence, sessionId, request, signal)
      }
    }
    const inspected = await inspectServable(sessionId, signal)
    return {
      kind: 'detached',
      header: inspected.meta,
      inheritedEventCount: inspected.inheritedEventCount,
      events: inspected.events,
      hasMore: false,
      // Compatibility inspections have no independent page token. The
      // source signature still invalidates attached/cache races.
      revision: SessionPersistenceRevision(`inspection:${String(inspected.events.length)}:${String(inspected.events.at(-1)?.seq ?? -1)}`),
      bounded: false,
    }
  }

  /**
   * Walk the provider's revision-bound pages backwards from `beforeSeq` until
   * the requested message window is covered or the host window budget stops
   * the walk. Rejects with a `dependency` persistence error when the revision
   * moves between pages; {@link historySourceFor} owns the recovery.
   * @param persistence - provider with a real bounded page primitive.
   * @param sessionId - the transcript being read.
   * @param request - the public backwards-page request.
   * @param signal - request cancellation propagated to persistence.
   * @returns one bounded detached range.
   */
  async function boundedDetachedHistory(
    persistence: SessionPersistence,
    sessionId: SessionId,
    request: { beforeSeq?: number; maxMessages?: number },
    signal?: AbortSignal,
  ): Promise<HistorySource> {
    signal?.throwIfAborted()
    const maxGroups = Math.min(
      DEFAULT_SESSION_PAGE_MAX_GROUPS,
      Math.max(1, request.maxMessages ?? DEFAULT_MAX_MESSAGES),
    )
    const pageRequest: SessionPersistencePageRequest = {
      direction: 'older',
      maxBytes: DEFAULT_SESSION_PAGE_MAX_BYTES,
      maxEvents: DEFAULT_SESSION_PAGE_MAX_EVENTS,
      maxGroups,
      ...(request.beforeSeq === undefined ? {} : { beforeSeq: request.beforeSeq }),
    }
    let page = await persistence.readPage(sessionId, pageRequest, signal)
    signal?.throwIfAborted()
    validateHistoryPersistencePage(sessionId, page)
    if (page.uncompressedBytes > MAX_HISTORY_WINDOW_BYTES) {
      throw new SessionPersistenceReadError('too-large', 'session history page exceeds the host response budget')
    }
    // A persistence page is bounded by bytes/events/groups, not by the
    // public message quota. Follow its revision-bound cursor only until the
    // requested message window is covered. The aggregate remains bounded by
    // MAX_HISTORY_MATERIALIZED_BYTES and never falls back to a full inspect.
    const events = [...page.events]
    let bytes = page.uncompressedBytes
    let cursor = page.nextCursor
    let hasMore = page.hasMore
    const maxMessages = request.maxMessages ?? DEFAULT_MAX_MESSAGES
    let stoppedAtWindowBudget = false
    for (let guard = 0; hasMore && cursor !== undefined
      && (appendOriginMessageCount(events) < maxMessages || historyNeedsEarlierSources(events)); guard++) {
      if (guard >= MAX_HISTORY_PAGE_FETCHES || bytes >= MAX_HISTORY_MATERIALIZED_BYTES) {
        throw new SessionPersistenceReadError(
          'too-large',
          `session history materialization exceeded ${String(MAX_HISTORY_MATERIALIZED_BYTES)} bytes`,
        )
      }
      if (bytes >= MAX_HISTORY_WINDOW_BYTES) {
        stoppedAtWindowBudget = true
        break
      }
      const next = await persistence.readPage(sessionId, {
        cursor,
        maxBytes: DEFAULT_SESSION_PAGE_MAX_BYTES,
        maxEvents: DEFAULT_SESSION_PAGE_MAX_EVENTS,
        maxGroups,
      }, signal)
      signal?.throwIfAborted()
      validateHistoryPersistencePage(sessionId, next)
      if (String(next.revision) !== String(page.revision)) {
        throw new SessionPersistenceReadError('dependency', 'session persistence revision changed during history read')
      }
      if (next.events.length === 0 && next.hasMore) {
        throw new SessionPersistenceReadError('protocol', 'session persistence page cursor returned no progress')
      }
      if (next.nextCursor !== undefined && next.nextCursor === cursor) {
        throw new SessionPersistenceReadError('protocol', 'session persistence page cursor repeated')
      }
      const previousFirst = events[0]?.seq
      const nextLast = next.events.at(-1)?.seq
      if (previousFirst !== undefined && nextLast !== undefined && nextLast >= previousFirst) {
        throw new SessionPersistenceReadError('protocol', 'session persistence page cursor returned overlapping events')
      }
      if (previousFirst !== undefined && nextLast !== undefined && nextLast + 1 !== previousFirst) {
        throw new SessionPersistenceReadError('protocol', 'session persistence page cursor returned a sequence gap')
      }
      if (bytes + next.uncompressedBytes > MAX_HISTORY_WINDOW_BYTES) {
        // The page is still valid, but retaining it would turn a normal
        // bounded history request into a multi-megabyte response. The next
        // public beforeSeq request can continue from the current first seq.
        stoppedAtWindowBudget = true
        break
      }
      events.unshift(...next.events)
      bytes += next.uncompressedBytes
      if (bytes > MAX_HISTORY_MATERIALIZED_BYTES) {
        throw new SessionPersistenceReadError(
          'too-large',
          `session history materialization exceeded ${String(MAX_HISTORY_MATERIALIZED_BYTES)} bytes`,
        )
      }
      page = next
      hasMore = next.hasMore
      cursor = next.nextCursor
    }
    if (!hasMore && historyNeedsEarlierSources(events)) {
      throw new SessionPersistenceReadError('protocol', 'session history page ended before its cited source range')
    }
    const presenterEvents = await indexedPresenterEvents(persistence, sessionId, page.revision, signal)
    return {
      kind: 'detached',
      header: page.meta,
      events,
      ...(presenterEvents === undefined ? {} : { presenterEvents }),
      hasMore: hasMore || stoppedAtWindowBudget,
      revision: page.revision,
      bounded: true,
    }
  }

  /**
   * Resolve navigation metadata without using the detached full-log path.
   * Attached sessions can fold their resident events; cold sessions require a
   * provider-owned bounded index implementation.
   */
  async function historyIndexFor(
    sessionId: SessionId,
    maxItems: number,
    signal?: AbortSignal,
  ): Promise<SessionHistoryIndex | undefined> {
    const attached = ctx.sessions.get(sessionId)
    if (attached !== undefined) {
      const cached = residentIndex?.source.deref() === attached && residentIndex.maxItems === maxItems
        ? residentIndex.value : undefined
      const asOfSeq = attached.seq - 1
      let value = cached
      if (value?.asOfSeq !== asOfSeq) {
        // Each appended event can add at most one turn. Reuse earlier ranges
        // only if even this upper bound leaves the marker list unsampled.
        const prefix = cached !== undefined && cached.totalTurns + asOfSeq - cached.asOfSeq <= maxItems
          ? cached.items.slice(0, -1) : []
        const from = SessionLogOffset((prefix.at(-1)?.endSeq ?? -1) + 1)
        // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
        const events = attached.snapshotEvents(from)
        const index = historyIndexFromEvents(events, `attached:${String(asOfSeq)}`, maxItems,
          prefix.length === 0 ? cached : undefined)
        value = {
          asOfSeq,
          totalTurns: prefix.length + index.totalTurns,
          items: prefix.length === 0 ? index.items : prefix.concat(index.items),
          truncated: index.truncated,
        }
        if (!catalogLifetime.signal.aborted) residentIndex = { source: new WeakRef(attached), maxItems, value }
      }
      return { ...value, items: value.items.map(item => ({ ...item })) }
    }
    const persistence = ctx.get('sessionPersistence')
    const hasIndex = persistence !== undefined
      && typeof persistence.readHistoryIndex === 'function'
    if (!hasIndex) return undefined
    const index = await persistence.readHistoryIndex(sessionId, maxItems, signal)
    if (index === undefined) return undefined
    return {
      asOfSeq: index.asOfSeq,
      totalTurns: index.totalTurns,
      items: index.items.map(item => ({
        turn: item.turn,
        startSeq: item.startSeq,
        endSeq: item.endSeq,
        ...(item.prompt === undefined ? {} : { prompt: item.prompt }),
        ...(item.response === undefined || item.response.trimStart().startsWith('<') ? {} : { response: item.response }),
      })),
      truncated: index.truncated,
    }
  }

  /** Read an exact call without staging a chat window or activating an Agent. */
  async function callHistoryFor(
    sessionId: SessionId, callId: ToolCallId, signal?: AbortSignal, parentSessionId?: SessionId,
  ): Promise<{ events: HistoryEntry[]; hasMore: boolean }> {
    const query = ctx.get('sessionQuery')
    if (query === undefined) throw new Error('Tool history requires the Session query service')
    const observation = await query.observeSession(sessionId, { projectionMode: 'none', ...(signal === undefined ? {} : { signal }) })
    try {
      signal?.throwIfAborted()
      if (parentSessionId !== undefined && observation.header.parentSession !== parentSessionId) {
        throw new Error('Subagent parent changed during Tool history read')
      }
      const events = toolHistoryTurn(observation.events, callId)
      if (events.length === 0) return { events: [], hasMore: false }
      await using scope = await presenterScopeFor(sessionId, observation, { lookupLiveAgent: observation.source === 'live' })
      signal?.throwIfAborted()
      return { ...historyPage(ctx, events, undefined, Number.MAX_SAFE_INTEGER, scope?.key), hasMore: false }
    } finally {
      observation[Symbol.dispose]()
    }
  }

  /**
   * Match the request-owned page to its baseline. A cold observation closes an
   * interrupted turn in memory, leaving the durable revision unchanged.
   */
  async function coldHistoryBaseline(source: HistorySource, signal?: AbortSignal): Promise<SessionProjectionsBlock | undefined> {
    if (source.kind !== 'detached' || !source.bounded) return undefined
    const lastSeq = source.events.at(-1)?.seq ?? -1
    if (!source.hasMore && !source.header.isSeeded && source.events[0]?.seq === 0) {
      const boundary = source.events.findLastIndex(event => event.type === 'turn/start' || event.type === 'turn/end')
      if (source.events[boundary]?.type === 'turn/start') {
        for (const closer of interruptedTurnClosers(source.events.slice(boundary))) source.events.push(closer)
      }
      return detachedProjectionsFor(ctx, source.header, SessionLogOffset(0), source.events)
    }
    const cache = source.header.isSeeded ? undefined : ctx.get('sessionProjectionCache')
    const cached = cache?.cachedSnapshot(source.header, SessionLogOffset(0), undefined, lastSeq)
    if (cached !== undefined) {
      const visible = projectionBlock(cached)
      const timing = visible.values.turnBoundary
      if (timing == null || timing.endedAt !== undefined) return visible
    }
    const query = ctx.get('sessionQuery')
    if (query === undefined) return undefined
    // Refresh an obsolete checkpoint only for a durable, closed tail. An interrupted
    // observation may include synthetic closers and must stay in memory.
    const refresh = source.events.at(-1)?.type === 'turn/end' ? cache : undefined
    const observation = await query.observeSession(source.header.id, {
      ...signal === undefined ? {} : { signal },
      ...refresh === undefined ? {} : { projectionMode: 'none' },
    })
    try {
      if (refresh !== undefined) {
        if (observation.source !== 'prepared' || observation.revision !== source.revision || observation.cursor !== lastSeq) {
          throw new SessionPersistenceReadError('dependency', 'session persistence changed during projection read')
        }
        return projectionBlock(refresh.coldSnapshot(observation.header, observation.inheritedEventCount, observation.events))
      }
      if (observation.source === 'prepared' && observation.revision === source.revision && observation.cursor > lastSeq) {
        const last = observation.events.at(-1)
        if (last?.type === 'turn/end' && last.data.reason.kind === 'interrupted') {
          // The raw window can start mid-step. Only the complete observation
          // knows the pending calls. Copy its synthetic suffix, never the prefix.
          for (const closer of observation.events.slice(lastSeq + 1)) source.events.push(closer)
        }
      }
      if (observation.projections !== undefined && observation.cursor !== (source.events.at(-1)?.seq ?? -1)) {
        throw new SessionPersistenceReadError('dependency', 'session persistence changed during projection read')
      }
      return observation.projections === undefined ? undefined : projectionBlock(observation.projections)
    } finally {
      observation[Symbol.dispose]()
    }
  }

  /**
   * The header and events {@link presenterScopeFor} reads to decide which
   * composition a transcript ran under.
   * @param source - the live or detached session this read is served from.
   * @returns that session's creation header and its events.
   */
  function sourceSession(source: HistorySource): PresetBearingSession {
    if (source.kind === 'detached') {
      return { header: source.header, events: source.presenterEvents ?? source.events }
    }
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    return { header: source.session.header, events: source.session.snapshotEvents() }
  }

  /**
   * One transcript cut: the events and the projection baseline that describe
   * the SAME log position.
   *
   * Synchronous, and the two reads sit next to each other, because an attached
   * session keeps appending: an `await` between them would serve events cut at
   * N beside a baseline folded to N+1, which is one response describing two
   * moments. The caller does its awaiting before this call.
   * @param source - the live or detached session this read is served from.
   * @param includeProjections - whether the caller asked for the baseline (a tail page does).
   * @param detail - conversation reads include bounded excerpts for a running turn.
   * @param detachedBaseline - cached projection cut for a detached read, when available.
   * @returns the events and, when asked, the baseline for that same position.
   */
  function historyCutOf(
    source: HistorySource,
    includeProjections: boolean,
    detail: HistoryDetail | undefined,
    detachedBaseline?: SessionProjectionsBlock,
  ): { events: readonly SessionEvent[]; projections?: SessionProjectionsBlock } {
    if (source.kind === 'detached') {
      // A bounded detached range cannot reconstruct a whole-log projection.
      // Prefer the identity-checked persisted projection cache; compatibility
      // inspections still have the complete range and can fold it directly.
      const projections = includeProjections
        ? source.bounded
          ? detachedBaseline ?? listProjectionsFor(ctx, source.header, undefined, true)
          : detachedProjectionsFor(ctx, source.header, source.inheritedEventCount, source.events)
        : undefined
      return { events: source.events, ...projections === undefined ? {} : { projections } }
    }
    const events = historySourceEvents(source)
    const projections = includeProjections ? projectionsFor(ctx, source.session, events, detail) : undefined
    return { events, ...projections === undefined ? {} : { projections } }
  }

  /**
   * The registry view scope a transcript's presenters resolve in.
   *
   * A live agent is that scope itself (its chain passes through its preset's
   * standing layer). A cold session resolves its preset from the LOG, and the
   * preset's STANDING key serves without resuming anything — ensuring the
   * mount composes plugins but starts no agent, session, or turn. No roster,
   * no recorded preset, or a preset the roster no longer supplies all fall
   * back to the global layer: the transcript still serves, with the generic
   * cards a viewless entry renders.
   *
   * Reading the header alone would render a session that switched while blank
   * through the composition it was CREATED with. Every tool only the newer
   * preset registers resolves to no presenter there, and the transcript
   * silently degrades to generic cards for exactly the calls its history is
   * made of.
   * @param sessionId - the transcript being read.
   * @param session - that session's header and log (attached or inspected).
   * @param options - whether this read may inspect an already-attached Agent;
   * cold reads disable that lookup and use the recorded preset's standing key.
   * @returns the presenter scope retained for the read, or undefined for global.
   */
  async function presenterScopeFor(
    sessionId: SessionId,
    session: PresetBearingSession,
    options: { readonly lookupLiveAgent?: boolean } = {},
  ): Promise<(AsyncDisposable & { readonly key: ScopeKey }) | undefined> {
    if (ctx.get('agentExecutionAdmission')?.restriction(sessionId) !== undefined) return undefined
    const live = options.lookupLiveAgent === false ? undefined : ctx.get('agents')?.get(sessionId)
    if (live !== undefined) return { key: live, [Symbol.asyncDispose]: async () => {} }
    const presets = ctx.get('agentPresets')
    if (presets === undefined) return undefined
    try {
      // An unrecorded preset (a log from before the roster existed) renders
      // through the DEFAULT preset's standing layer: that is the composition
      // an unnamed session composes today, and presenters are pure display,
      // so the worst a mismatch produces is the generic card it had anyway.
      const lease = await presets.acquireScope(resolveSessionPreset(session))
      return { key: lease.key, [Symbol.asyncDispose]: lease.dispose }
    } catch {
      // Swallows only the unknown/unusable-preset rejection from the roster:
      // a deleted or broken preset must degrade this read, never fail it.
      return undefined
    }
  }

  /**
   * Resolve authorized skill reads without activating a cold session's Agent.
   * A preset-local registry takes precedence over the Host registry; cold
   * sessions read through their recorded preset's standing scope.
   */
  async function skillViewFor(sessionId: SessionId, signal?: AbortSignal): Promise<
    { registry: SkillRegistry; options: SkillViewOptions; lease: AsyncDisposable | undefined } | { error: RpcError }
  > {
    const authorized = await authorizeSession(sessionId, 'read')
    if ('error' in authorized) return authorized
    const attached = ctx.sessions.get(sessionId)
    let cwd: string | undefined
    let presetSession: PresetBearingSession
    if (attached !== undefined) {
      const workingDirectory = ctx.get('workingDirectory')
      cwd = workingDirectory === undefined ? attached.header.cwd : workingDirectory.get(attached)
      presetSession = attached
    } else {
      const persistence = ctx.get('sessionPersistence')
      let storedHeader: SessionHeader | undefined
      if (persistence !== undefined) {
        try {
          storedHeader = typeof persistence.readHeader === 'function'
            ? await persistence.readHeader(sessionId, signal)
            : (await persistence.listHeaders(signal)).find(header => header.id === sessionId)
        } catch (error: unknown) {
          if (signal?.aborted === true) {
            return { error: { code: 'cancelled', message: 'Skill listing was cancelled.', details: {} } }
          }
          if (error instanceof SessionPersistenceNotFoundError) {
            storedHeader = undefined
          } else {
            throw error
          }
        }
      }
      if (storedHeader === undefined) {
        return { error: {
          code: 'session-not-found',
          message: `session "${sessionId}" not found (not attached)`,
          details: { sessionId },
        } }
      }
      cwd = storedHeader.cwd
      presetSession = { header: storedHeader, events: [] }
    }
    if (cwd === undefined) {
      return { error: { code: 'internal', message: `session "${sessionId}" has no project cwd`, details: {} } }
    }
    const live = attached === undefined ? undefined : ctx.agents.get(sessionId)
    const scoped = live === undefined ? undefined : ctx.get('agentPresets')?.serviceFor(live, 'skills')
    const registry = scoped ?? ctx.get('skills')
    if (registry === undefined) {
      return { error: {
        code: 'internal',
        message: 'skill registry is absent: neither this session\'s agent preset nor the host composition mounts @deepseek-ai/dsh-skill',
        details: {},
      } }
    }
    const lease = await presenterScopeFor(sessionId, presetSession, { lookupLiveAgent: attached !== undefined })
    return { registry, lease, options: {
      cwd,
      scope: lease?.key,
      ...signal === undefined ? {} : { signal },
    } }
  }

  /**
   * Resolve one requested identity to a live agent, creating or resuming it once.
   * @param reuseBlank - treat the named Session as a blank-reuse candidate: it
   * runs the requested preset (or the configured default) rather than the one
   * its log recorded, and any candidate that has content, declines a preset
   * switch, or loses its writer is refused so the caller can mint a fresh one.
   * @param savedModel - original model choice applied only to a newly rebuilt draft.
   */
  async function ensureSession(
    sessionId: SessionId,
    cwd: string,
    checkPersistedIdentity: boolean,
    presetId?: string,
    draft = false,
    sshTarget?: number,
    reuseBlank = false,
    savedModel?: SessionDraftModelSelection,
  ): Promise<Agent> {
    using _admission = ctx.agents.reserveUse([sessionId])
    let creation = sessionCreations.get(sessionId)
    if (creation === undefined) {
      creation = (async () => {
        const attached = ctx.sessions.get(sessionId)
        const live = ctx.agents.get(sessionId)
        if (attached !== undefined && hasSubagentOwner(attached, live)) {
          throw new SubagentSessionOwnership(sessionId)
        }
        if (live !== undefined) {
          if (!reuseBlank) return live
          if (!sessionBlank(live.session)) throw new BlankReuseDeclined()
          const presets = ctx.get('agentPresets')
          if (presetId !== undefined && presets === undefined) {
            throw new AgentPresetConflict(sessionId, presetId, resolveSessionPreset(live.session))
          }
          if (presets !== undefined) {
            const target = (await presets.resolve(presetId)).id
            if (target !== resolveSessionPreset(live.session)) {
              try {
                await presets.select(live, target)
              } catch (error: unknown) {
                if (remoteErrorOf(error)?.code === 'agent-preset/locked') throw new BlankReuseDeclined()
                throw error
              }
            }
          }
          return live
        }

        const persistence = checkPersistedIdentity ? ctx.get('sessionPersistence') : undefined
        const stored = persistence === undefined
          ? undefined
          : typeof persistence.readHeader === 'function'
            ? await persistence.readHeader(sessionId)
            : (await persistence.listHeaders()).find(header => header.id === sessionId)
        if (persistence !== undefined && stored !== undefined) {
          // The indexed header is authoritative for ownership and cwd. These
          // checks must not trigger a full event-log read just to reject an
          // explicit-id adoption of a child or a project mismatch.
          if (hasSubagentOwner({ header: stored }, undefined)) {
            throw new SubagentSessionOwnership(sessionId)
          }
          if (stored.cwd !== cwd) {
            throw new SessionCwdConflict(sessionId, cwd, stored.cwd)
          }
          const inspected = await persistence.inspect(sessionId)
          // Ownership first: explicit-id adoption of a session-backed
          // subagent must answer `agent-busy` regardless of the requested
          // cwd (the api/commands.ts contract), not a cwd conflict.
          if (hasSubagentOwner({ header: inspected.meta }, undefined)) {
            throw new SubagentSessionOwnership(sessionId)
          }
          if (inspected.meta.cwd !== cwd) {
            throw new SessionCwdConflict(sessionId, cwd, inspected.meta.cwd)
          }
          // Resolved from the log, not the header: a session that switched
          // while blank ran every turn under the newer composition.
          const storedPreset = resolveSessionPreset({ header: inspected.meta, events: inspected.events })
          const reusable = reuseBlank || (draft && !inspected.events.some(isConversationContentEvent))
          if (reusable) {
            // A blank has no turns to replay, so nothing constrains it to the
            // recorded composition — including when that composition is no
            // longer declared. A reuse candidate runs the requested preset or
            // the deployment default; a draft keeps the recorded preset,
            // falling back to the default when it is undeclared.
            if (reuseBlank && inspected.events.some(isConversationContentEvent)) throw new BlankReuseDeclined()
            const requested = presetId ?? (draft ? storedPreset : undefined)
            if (presetId !== undefined && ctx.get('agentPresets') === undefined) {
              throw new AgentPresetConflict(sessionId, presetId, storedPreset)
            }
            let composition: Awaited<ReturnType<typeof composeAgent>>
            try {
              composition = await composeAgent(requested, inspected.meta.sshTarget)
            } catch (error: unknown) {
              const resolvable = error instanceof UnknownPresetError || error instanceof PresetMountError
              if (presetId !== undefined || !resolvable) throw error
              composition = await composeAgent(undefined, inspected.meta.sshTarget)
            }
            return sessionOwner.own(await ctx.agents.resume({
              resumeSessionId: sessionId,
              agentOptions: agentOptions(),
              setup: async (agentCtx, agent) => {
                // Re-check under the acquired writer: a turn may have started
                // since the cold inspection named this candidate.
                if (!sessionBlank(agent.session)) throw new BlankReuseDeclined()
                const commit = await composition.setup(agentCtx, agent)
                const target = composition.agentPreset
                if (target !== undefined && resolveSessionPreset(agent.session) !== target) {
                  // Resume persists the setup suffix through its writer before publishing
                  // the Session. The live flush service cannot accept an unpublished Session.
                  agent.session.append('agent-preset/selected', { agentPreset: target })
                }
                return commit
              },
            }))
          }
          assertPresetUnchanged(sessionId, presetId, storedPreset)
          assertSshTargetUnchanged(sessionId, sshTarget, inspected.meta.sshTarget)
          // The stored preset wins over anything the request names: a resumed
          // session's history was produced under that composition, and
          // rebuilding it differently would replay tool calls the model can no
          // longer make. The persisted SSH binding likewise re-mounts from the
          // header, re-resolved under the resuming caller's authority.
          return sessionOwner.own(await ctx.agents.resume({
            resumeSessionId: sessionId,
            agentOptions: agentOptions(),
            setup: (await composeAgent(storedPreset, inspected.meta.sshTarget)).setup,
          }))
        }

        if (sshTarget === undefined) {
          try {
            await mkdir(cwd, { recursive: true })
          } catch (error: unknown) {
            throw new Error(`failed to ensure project directory "${cwd}": ${String(error)}`, { cause: error })
          }
        }
        const composition = await composeAgent(presetId, sshTarget)
        return sessionOwner.own(await ctx.agents.create({
          sessionId,
          agentOptions: agentOptions(),
          meta: {
            cwd,
            ...(draft ? { draft: true } : {}),
            ...composition.agentPreset === undefined ? {} : { agentPreset: composition.agentPreset },
            ...sshTarget === undefined ? {} : { sshTarget },
          },
          setup: savedModel === undefined ? composition.setup : async (agentCtx, agent) => {
            const commit = await composition.setup(agentCtx, agent)
            selectForNextRequest(agent, draftModelSelection(savedModel))
            return commit
          },
        }))
      })().catch((error: unknown) => {
        // A decline is terminal: the recovery below exists for identities a
        // concurrent path created, and this candidate's own blankness verdict
        // is already in.
        if (error instanceof BlankReuseDeclined) throw error
        // Another Host entry path may have published the same identity while
        // this operation crossed an asynchronous persistence/filesystem step.
        const live = ctx.agents.get(sessionId)
        if (live !== undefined) {
          if (hasSubagentOwner(live.session, live)) throw new SubagentSessionOwnership(sessionId)
          // A reuse request never adopts a session it did not verify: the
          // concurrent winner keeps its identity and the caller mints fresh.
          if (reuseBlank) throw error
          return live
        }
        const attached = ctx.sessions.get(sessionId)
        if (attached !== undefined && hasSubagentOwner(attached, undefined)) {
          throw new SubagentSessionOwnership(sessionId)
        }
        throw error
      }).finally(() => {
        sessionCreations.delete(sessionId)
      })
      sessionCreations.set(sessionId, creation)
    }
    const agent = await creation
    if (hasSubagentOwner(agent.session, agent)) throw new SubagentSessionOwnership(sessionId)
    // Beside the cwd check for the same reason, and after the await so it
    // covers every path that yields a live agent — freshly created, adopted
    // live, resumed from disk, or recovered by the concurrent-creation catch.
    assertPresetUnchanged(sessionId, presetId, resolveSessionPreset(agent.session))
    assertSshTargetUnchanged(sessionId, sshTarget, agent.session.header.sshTarget)
    // Live reuse must not inherit the first joiner's SSH grant: a shared
    // creation also hands the agent to callers that never mounted it, so the
    // caller reaching it here re-resolves under its own qualification.
    await assertLiveSshAdmission(agent)
    if (agent.session.header.cwd !== cwd) {
      throw new SessionCwdConflict(sessionId, cwd, agent.session.header.cwd)
    }
    return agent
  }

  /** Resolve or create one path while holding the Host's workspace-create chain. */
  function ensureWorkspace(path: string): Promise<{ workspace: Workspace; created: boolean }> {
    const operation = workspaceCreationChain.then(async () => {
      const existing = await ctx.workspaceRegistry.resolveByPath(path)
      if (existing !== undefined) return { workspace: existing, created: false }
      return { workspace: await ctx.workspaceRegistry.create(path), created: true }
    })
    workspaceCreationChain = operation.then(() => undefined, () => undefined)
    return operation
  }

  /** Rebuild the current creator's reserved project draft without changing its identity. */
  async function restoreProjectDraft(draft: ReservedProjectDraft, authority: CollaborationAuthority): Promise<void> {
    const { sessionId, cwd, visibility, agentPreset, sshTarget, draftId } = draft.request
    if (await resolveProjectPath(cwd, authority) !== cwd) throw new CollaborationError('forbidden')
    const workspace = await ctx.workspaceRegistry.resolveByPath(cwd)
    const agent = await withSessionCreation(visibility,
      () => ensureSession(sessionId, cwd, true, agentPreset, true, sshTarget, false, draft.modelSelection))
    if (!sessionBlank(agent.session)) return
    draft.adopt()
    if (workspace !== undefined && !workspace.sessionIds.includes(sessionId) && !draftSessions.has(sessionId)) {
      draftSessions.set(sessionId, { workspace, draftId, materialized: false })
    }
  }

  async function authorizeReservedDraftWrite(sessionId: SessionId, refusal: RpcError): Promise<AuthorizedSession | { error: RpcError }> {
    const scope = authorizeScopeWrite()
    if ('error' in scope) return scope
    if (scope.authority?.participant.scope.kind !== 'project') return { error: refusal }
    const draft = await ctx.get('sessionPersistence')?.reservedProjectDraft(sessionId)
    if (draft !== undefined) {
      const archived = archivedInputError(sessionId)
      if (archived !== undefined) return { error: archived }
      await restoreProjectDraft(draft, scope.authority)
    }
    return authorizeSession(sessionId, 'write')
  }

  /**
   * Build the session.list baseline shared by listing and search visibility.
   * Attached sessions come from memory; servable cold sessions merge from
   * persistence, and the final order is newest-first.
   */
  async function listVisibleSessionSummaries(
    signal?: AbortSignal,
    authority?: CollaborationAuthority,
    selection?: SessionCatalogSelection,
  ): Promise<SessionSummary[]> {
    signal?.throwIfAborted()
    const summarizeAttached = (session: Session): SessionSummary => {
      const agent = ctx.agents.get(session.id)
      const projections = listProjectionsFor(ctx, session.header, session, false, selection?.retry)
      return {
        ...summarize(session, agent?.status === 'running'),
        ...projections === undefined ? {} : { projections },
      }
    }
    const items = (selection?.live ?? ctx.sessions.list())
      .filter(session => session.header.draft !== true || !sessionBlank(session))
      .map(summarizeAttached)
    signal?.throwIfAborted()
    const attached = selection?.attachedVisible ?? new Set<SessionId>()
    for (const item of items) attached.add(item.sessionId)
    const persistence = selection === undefined ? ctx.get('sessionPersistence') : selection.persistence
    if (persistence !== undefined) {
      const snapshots = selection?.snapshots ?? await readSessionSnapshots(persistence, signal)
      const cold = snapshots
        .filter(snapshot => !attached.has(snapshot.header.id)
          && snapshot.header.cwd !== undefined
          && (snapshot.header.draft !== true || snapshot.content?.blank !== true))
      signal?.throwIfAborted()
      const verified = new ColdSummaryCache(
        (selection?.retainVerifiedSummaries ?? true) && coldSummaries.enabled ? coldSummaryCacheMaxEntries : 0,
        coldSummaryCacheMaxBytes,
      )
      try {
        for (let offset = 0; offset < cold.length;) {
          signal?.throwIfAborted()
          const batch = cold.slice(offset, offset + COLD_SUMMARY_BATCH_SIZE)
          // A draft may need a full provider read. Isolate large or unsized
          // drafts so a single list cannot start a batch of full log reads.
          const largeDraft = batch.findIndex(row => row.header.draft === true && row.content === undefined
            && (row.sizeBytes === undefined || row.sizeBytes > coldBlankProbeMaxBytes))
          if (largeDraft >= 0) batch.length = Math.max(1, largeDraft)
          offset += batch.length
          const settled = await Promise.allSettled(
            batch.map(async (snapshot) => {
              const meta = snapshot.header
              // Only the provider's snapshot can certify a blank draft without reading its log.
              const projections = listProjectionsFor(ctx, meta, undefined, false, selection?.retry)
              const metadata = snapshot.content ?? projections?.values.sessionListMetadata
              let summary = metadata?.blank === false ? undefined : coldSummaries.get(snapshot)
              if (summary === undefined) {
                const resolved = await summarizeCold(ctx, persistence, snapshot, metadata, coldBlankProbeMaxBytes, signal, selection?.retry)
                summary = resolved.summary
                if (resolved.verifiedHeader !== undefined && snapshot.revision !== undefined) {
                  if (isDeepStrictEqual(resolved.verifiedHeader, meta)) {
                    selection?.verifiedBodies.add(meta.id)
                    if (verified.enabled) verified.set(snapshot, summary)
                  } else selection?.retry.add(meta.id)
                }
              }
              const attachedSession = ctx.sessions.get(meta.id)
              if (attachedSession !== undefined) return summarizeAttached(attachedSession)
              if (meta.draft === true && summary.blank) return undefined
              return {
                ...summary,
                ...projections === undefined ? {} : { projections },
              }
            }),
          )
          const summaries: SessionSummary[] = []
          let rejected = false
          let failure: unknown
          for (const result of settled) {
            if (result.status === 'fulfilled') {
              if (result.value !== undefined) summaries.push(result.value)
            } else if (!rejected) {
              rejected = true
              failure = result.reason
            }
          }
          if (rejected) throw failure
          signal?.throwIfAborted()
          items.push(...summaries)
        }
        if (verified.size > 0 && coldSummaries.enabled) {
          let current: typeof snapshots | undefined
          try {
            current = selection === undefined ? await readSessionSnapshots(persistence, signal) : await persistence.listSnapshots(signal)
          }
          catch (error: unknown) {
            // Failed optional source verification skips retention; the already completed listing remains usable.
            signal?.throwIfAborted()
            ctx.logger.warn('Cold Session summary reuse skipped: source verification failed; using freshly read summaries.', error)
          }
          signal?.throwIfAborted()
          for (const snapshot of current ?? []) {
            const summary = verified.get(snapshot)
            if (summary !== undefined) coldSummaries.set(snapshot, summary)
          }
          for (const [index, item] of items.entries()) {
            const session = ctx.sessions.get(item.sessionId)
            if (session !== undefined) items[index] = summarizeAttached(session)
          }
        }
      } finally { verified.close() }
    }
    items.sort((a, b) => b.updatedAt - a.updatedAt)
    const admission = ctx.get('agentExecutionAdmission')
    if (admission !== undefined) {
      for (const item of items) {
        const restriction = admission.restriction(item.sessionId)
        if (restriction !== undefined) item.executionRestriction = restriction.code
      }
    }
    const collaboration = collaborationOf(ctx)
    if (collaboration === undefined) return items
    const captured = authority ?? collaboration.capture()
    if (captured.readableSessions !== undefined) {
      const readableMeta = await captured.readableSessions(items.map(item => item.sessionId))
      const visible: SessionSummary[] = []
      for (const item of items) {
        const meta = readableMeta.get(item.sessionId)
        if (meta === undefined) continue
        if (meta.visibility !== undefined) item.visibility = meta.visibility
        if (meta.projectId !== undefined) item.projectId = meta.projectId
        visible.push(item)
      }
      return visible
    }
    const readable = await captured.readableSessionIds(items.map(item => item.sessionId))
    const visible = items.filter(item => readable.has(item.sessionId))
    // Enrich visible sessions with collaboration metadata (visibility, project
    // id) so the session list can display project context. A failed authorize
    // call for a personal-scope or stale session is silently dropped.
    await Promise.all(visible.map(async (item) => {
      try {
        const access = await captured.authorize(item.sessionId, 'read')
        if (access.visibility !== undefined) item.visibility = access.visibility
        if (access.projectId !== undefined) item.projectId = access.projectId
      } catch { /* personal scope or stale session; skip metadata */ }
    }))
    return visible
  }

  /** Recheck the captured participant after asynchronous projection and visibility reads. */
  async function listReadableSessionSummaries(
    signal: AbortSignal | undefined, authority: CollaborationAuthority | undefined, selection?: SessionCatalogSelection,
  ): Promise<SessionSummary[]> {
    const items = await listVisibleSessionSummaries(signal, authority, selection)
    if (authority === undefined || (selection === undefined && items.length === 0)) return items
    const readable = await authority.readableSessionIds(items.map(item => item.sessionId))
    return items.filter(item => readable.has(item.sessionId))
  }

  /**
   * Whether an adapter currently serves this provider, and therefore whether
   * a session selecting it can start a turn. Catalog membership cannot answer
   * it: an adapter may serve a model its own catalog stopped advertising, so
   * a provider missing from the groups is not the same as one nothing serves.
   * A composition with no llm registry at all cannot judge and says yes —
   * the dispatch it would have refused fails on its own terms.
   */
  function routeServed(provider: string): boolean {
    const llm = ctx.get('llm')
    return llm === undefined || llm.listProviders().some(entry => entry.id === provider)
  }

  /** Return the mounted deployment policy's refusal for one route, if any. */
  function modelRefusal(provider: string, model: string): RpcError | undefined {
    const decision = ctx.get('modelAccess')?.decide({ provider, model })
    if (decision === undefined || decision.allowed) return undefined
    return {
      code: 'model-forbidden',
      message: decision.reason,
      details: { provider, model },
    }
  }

  async function describeModelSelection(request: RpcRequest<unknown>, current: ModelSelection): Promise<RpcResponse<ResponseValue<'session.models'>>> {
    const { groups, failures } = await buildModelCatalog(ctx)
    const routable = routeServed(current.provider) && modelRefusal(current.provider, current.model) === undefined
    return ok(request, { current: { ...current }, routable, groups, failures })
  }

  /**
   * Resolve the addressed agent for a turn-starting method and refuse when no
   * adapter serves its current selection: a provider nothing serves cannot start a
   * turn, and letting it try spends the whole pre-step path to fail inside
   * the adapter with a message about registration. Refusing here names the
   * model the session is pointed at while the draft is still in the composer.
   * This is `session.prompt`'s enforcement boundary: a client that disables
   * its input is an affordance, and the method stays callable regardless.
   */
  async function turnAgentFor<T>(
    request: RpcRequest<unknown>, sessionId: SessionId,
  ): Promise<{ agent: Agent } | { refused: RpcResponse<T> }> {
    const found = await agentFor(sessionId)
    if ('error' in found) return { refused: err(request, found.error) }
    const agent = found.agent
    const selection = selectionFor(agent).current
    const forbidden = modelRefusal(selection.provider, selection.model)
    if (forbidden !== undefined) return { refused: err(request, forbidden) }
    if (!routeServed(selection.provider)) {
      return {
        refused: err(request, {
          code: 'model-unavailable',
          message: `no adapter serves provider "${selection.provider}"; select a model for this session`,
          details: { provider: selection.provider, model: selection.model },
        }),
      }
    }
    return { agent }
  }

  /** Missing-service report shared by the settings domain (skills-domain stance). */
  function settingsAbsent(): RpcError {
    return { code: 'internal', message: 'settings service is absent: this deployment does not mount a settings provider (e.g. @deepseek-ai/dsh-settings-file) in its composition', details: {} }
  }

  /** Open one Host-resolved target and map native failures onto the wire vocabulary. */
  function openTarget(
    request: RpcRequest<unknown>, path: string, caller: AbortSignal,
    open: (path: string, signal: AbortSignal) => Promise<void>,
  ): Promise<RpcResponse<{ opened: true; copyRecordWarning?: true }>> {
    const signal = AbortSignal.any([caller, catalogLifetime.signal])
    return trackBackground(Promise.resolve().then(run))

    async function run(): Promise<RpcResponse<{ opened: true; copyRecordWarning?: true }>> {
      try {
        signal.throwIfAborted()
        if (!canOpenPaths()) throw new Error('native path opening is disabled for this deployment')
        await open(path, signal)
        signal.throwIfAborted()
        return ok(request, { opened: true as const })
      } catch (error: unknown) {
        if (error instanceof DesktopCopyRefreshError) {
          ctx.logger.warn(error.message, error.cause)
          return ok(request, { opened: true as const, copyRecordWarning: true as const })
        }
        if (signal.aborted) {
          return err(request, {
            code: 'cancelled',
            message: 'path open was aborted',
            details: {},
          })
        }
        if (error instanceof DesktopDocumentRefusal) return err(request, { code: 'bad-request', message: error.message, details: { issues: [] } })
        return err(request, {
          code: 'internal',
          message: `path open failed: ${error instanceof Error ? error.message : String(error)}`,
          details: {},
        })
      }
    }
  }

  /**
   * Open one Host-resolved path: default application, an explicit
   * file-association id, or the file-manager reveal. `openNativeFileApplication`
   * re-checks the id against the file's current handlers, so a stale menu row
   * fails at the executor rather than silently opening the default.
   */
  function openPath(
    request: RpcRequest<unknown>, path: string, signal: AbortSignal,
    action: 'open' | 'reveal' | undefined, application: string | undefined, document?: BigIntStats,
  ): Promise<RpcResponse<{ opened: true; copyRecordWarning?: true }>> {
    const injected = defaults.openFileApplication
    const open = action === 'reveal'
      ? defaults.revealPath ?? ((target: string, openSignal: AbortSignal) => revealNativePath(target, openSignal))
      : application !== undefined
        ? injected !== undefined
          ? (target: string, openSignal: AbortSignal) => injected(target, application, openSignal)
          : (target: string, openSignal: AbortSignal) => openNativeFileApplication(target, application, openSignal)
        : defaults.openPath ?? ((target: string, openSignal: AbortSignal) => openNativePath(target, openSignal))
    if (document === undefined) return openTarget(request, path, signal, open)
    return openTarget(request, path, signal, async (_, control) => {
      await desktopCopies.open(path, document, control, async () => {
        const current = await verifyDesktopPath(ctx, defaults.cwd, path, false, control)
        if ('error' in current || current.document === undefined || !sameDesktopDocument(document, current.document)) {
          throw new DesktopDocumentRefusal('Workspace access or the selected document changed. Select it again.')
        }
      }, open)
    })
  }

  /** Open one Host-resolved text document in a native editor. */
  function openTextFile(
    request: RpcRequest<unknown>, path: string, signal: AbortSignal,
  ): Promise<RpcResponse<{ opened: true }>> {
    const open = defaults.openTextFile
      ?? ((target: string, openSignal: AbortSignal) => openNativeTextFile(target, openSignal))
    return openTarget(request, path, signal, open)
  }

  /** Whether this deployment can hand a path to a native opener at all. */
  function canOpenPaths(): boolean {
    if (isCollaborationRequired(ctx)) return false
    if (ctx.get('executionAuthorityRequired') === true) return false
    if (ctx.get('gatewayRuntime', false) !== undefined) return false
    if (defaults.canOpenPath !== undefined) return defaults.canOpenPath()
    // An injected opener is by definition usable; otherwise ask the platform.
    return defaults.openPath !== undefined || defaults.openTextFile !== undefined || canOpenNativePath()
  }

  /** Missing-service report shared by the credentials domain. */
  function credentialsAbsent(): RpcError {
    return { code: 'internal', message: 'credentials service is absent: this deployment does not mount a credential provider (e.g. @deepseek-ai/dsh-credentials-local) in its composition', details: {} }
  }

  /** Map one redacted settings descriptor to its wire view. */
  function namespaceView(
    descriptor: SettingsDescriptor,
    projectScope = false,
    projectManager = false,
    providerWritable = true,
  ): SettingsNamespaceView {
    const namespaceWritable = projectScope
      ? projectManager && descriptor.owner === 'project' && descriptor.projectWrite === 'manager' && providerWritable
      : providerWritable
    const writableReason = namespaceWritable
      ? undefined
      : !providerWritable
        ? 'provider' as const
        : projectScope && descriptor.owner === 'account'
          ? 'account' as const
          : projectScope
            ? 'project' as const
            : descriptor.owner === 'organization'
              ? 'organization' as const
              : 'provider' as const
    return {
      ns: String(descriptor.ns),
      schema: descriptor.schema,
      value: descriptor.value,
      ...descriptor.base === undefined ? {} : { base: descriptor.base },
      ...descriptor.user === undefined ? {} : { user: descriptor.user },
      applies: descriptor.applies,
      secrets: (descriptor.secrets ?? []).map(secret => ({ path: [...secret.path], set: secret.set })),
      revision: descriptor.revision,
      writable: namespaceWritable,
      owner: descriptor.owner,
      ...descriptor.label === undefined ? {} : { label: descriptor.label },
      ...writableReason === undefined ? {} : { writableReason },
      ...descriptor.projectWritePaths === undefined
        ? {}
        : { projectWritePaths: descriptor.projectWritePaths.map(path => [...path]) },
    }
  }

  /**
   * Select project-safe settings from the registrant's ownership metadata.
   * Account preferences remain visible as read-only context, while project
   * namespaces are visible only when their registrant explicitly opts into
   * project management. Provider adapters may add a project-owned namespace
   * without changing this Host package, so the policy does not depend on a
   * copy of the namespace list.
   * @param descriptors - settings registrations in this runtime.
   * @returns namespace names that may be inspected in project scope.
   */
  function projectVisibleNamespaces(descriptors: readonly SettingsDescriptor[]): Set<string> {
    const visible = new Set(descriptors
      .filter(descriptor => descriptor.owner === 'project' || descriptor.owner === 'account')
      .map(descriptor => String(descriptor.ns)))
    for (const entry of ctx.llm.listConfigurableProviders()) {
      if (entry.management === 'project' && entry.settingsNs !== '') visible.add(entry.settingsNs)
    }
    return visible
  }

  /** Whether a settings payload explicitly selects the unconfined permission preset. */
  function submitsUnconfinedPreset(ns: string, mode: 'update' | 'replace' | 'mutate', section: object): boolean {
    if (ns !== 'permission') return false
    const unconfinedDefault = (value: unknown): boolean =>
      value !== null && typeof value === 'object' && !Array.isArray(value)
      && (value as Record<string, unknown>).defaultPreset === 'danger-full-access'
    if (mode !== 'mutate') return unconfinedDefault(section)
    return Array.isArray(section) && section.some((candidate: unknown) => {
      if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) return false
      const row = candidate as Record<string, unknown>
      if (row.op !== 'set' || !Array.isArray(row.path)) return false
      if (row.path.length === 0) return unconfinedDefault(row.value)
      return row.path.length === 1 && row.path[0] === 'defaultPreset' && row.value === 'danger-full-access'
    })
  }

  /** Return whether a project-scope write would carry or delete a secret field. */
  function projectSecretWrite(
    descriptor: SettingsDescriptor,
    mode: 'update' | 'replace' | 'mutate',
    section: object,
  ): boolean {
    const secrets = descriptor.secrets ?? []
    if (secrets.length === 0) return false
    if (mode === 'replace') return true
    const overlaps = (left: readonly string[], right: readonly string[]): boolean => {
      const length = Math.min(left.length, right.length)
      return left.slice(0, length).every((segment, index) => segment === right[index])
    }
    if (mode === 'mutate') {
      if (!Array.isArray(section)) return false
      return section.some((candidate: unknown) => {
        if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) return false
        const operation = candidate as Record<string, unknown>
        return Array.isArray(operation.path) && secrets.some(secret =>
          overlaps(secret.path, operation.path as string[]) || overlaps(operation.path as string[], secret.path))
      })
    }
    for (const secret of secrets) {
      let current: unknown = section
      for (const segment of secret.path) {
        if (current === null || typeof current !== 'object' || Array.isArray(current)) return true
        if (!Object.hasOwn(current, segment)) {
          current = undefined
          break
        }
        current = (current as Record<string, unknown>)[segment]
      }
      if (current !== undefined) return true
    }
    return false
  }

  /** Whether one submitted path is below an allowed project path. */
  function projectPathAllowed(path: readonly string[], allowed: readonly (readonly string[])[]): boolean {
    return path.length > 0 && allowed.some(prefix => prefix.length <= path.length
      && prefix.every((segment, index) => segment === path[index]))
  }

  /** Enumerate leaf paths a merge patch can replace, including empty objects. */
  function mergePatchPaths(value: unknown, prefix: string[] = []): string[][] {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return [prefix]
    const entries = Object.entries(value as Record<string, unknown>)
    if (entries.length === 0) return [prefix]
    return entries.flatMap(([key, nested]) => mergePatchPaths(nested, [...prefix, key]))
  }

  /** Return a refusal message when a project manager targets a protected field. */
  function projectWritePathError(
    descriptor: SettingsDescriptor,
    mode: 'update' | 'replace' | 'mutate',
    section: object,
  ): string | undefined {
    const allowed = descriptor.projectWritePaths
    if (allowed === undefined) return undefined
    if (mode === 'replace') {
      return `settings namespace "${String(descriptor.ns)}" cannot be replaced wholesale in project scope; edit only its permitted fields`
    }
    const paths = mode === 'mutate'
      ? Array.isArray(section)
        ? section.flatMap((candidate: unknown) => {
          if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) return [[]]
          const path = (candidate as Record<string, unknown>).path
          return Array.isArray(path) && path.every((segment: unknown): segment is string => typeof segment === 'string')
            ? [path]
            : [[]]
        })
        : [[]]
      : mergePatchPaths(section)
    const rejected = paths.find(path => !projectPathAllowed(path, allowed))
    if (rejected === undefined) return undefined
    const rendered = rejected.length === 0 ? '<section>' : rejected.join('.')
    return `settings namespace "${String(descriptor.ns)}" does not allow project writes to ${rendered}`
  }

  /** Recheck the restricted administrator principal before any profile configuration access. */
  async function authorizePluginSettings(): Promise<{ administrator: boolean; error?: RpcError }> {
    if (!pluginAdministration(ctx)) return { administrator: false }
    const manager = ctx.get('pluginManager')
    try {
      if (manager === undefined) throw new Error('Plugin management is unavailable')
      await manager.authorize()
      return { administrator: true }
    } catch (_authorizationFailure) {
      return { administrator: false, error: {
        code: 'collaboration-forbidden', message: 'Administrator profile configuration permission is unavailable.',
        details: { action: 'write', reason: 'forbidden' },
      } }
    }
  }

  /**
   * Run one settings write (merge or wholesale replace) and acknowledge with
   * the namespace's new redacted view. Every seam refusal — unknown or invalid
   * namespace, read-only provider, schema validation, storage — becomes one
   * `settings-rejected` carrying the seam's own message.
   */
  async function settingsWrite(
    request: RpcRequest<unknown>,
    ns: string,
    mode: 'update' | 'replace' | 'mutate',
    section: object,
    expectedRevision?: number,
  ): Promise<RpcResponse<SettingsNamespaceView>> {
    // Capture collaboration before looking up the optional settings service so
    // a project member receives the authorization refusal even in a minimal
    // composition that does not mount settings at all.
    const management = await authorizePluginSettings()
    if (management.error !== undefined) return err(request, management.error)
    if (management.administrator && (mode !== 'mutate' || expectedRevision === undefined)) {
      return err(request, { code: 'bad-request', message: 'Administrator configuration requires a revision-fenced mutation.',
        details: { issues: [{ code: 'custom', path: [], message: 'Use settings.mutate with expectedRevision.' }] } })
    }
    const preAuthorized = management.administrator ? {} : authorizePersonalConfiguration(true)
    if (preAuthorized.error !== undefined) return err(request, preAuthorized.error)
    const captured = management.administrator ? { authority: undefined } : captureCollaboration('write')
    if ('error' in captured) return err(request, captured.error)
    if (captured.authority?.participant.scope.kind === 'project'
      && captured.authority.participant.role !== 'admin'
      && submitsUnconfinedPreset(ns, mode, section)) {
      return err(request, {
        code: 'settings-rejected',
        message: 'permission preset "danger-full-access" is administrator-only',
        details: { ns, reason: 'project' },
      })
    }
    const settings = ctx.get('settings')
    if (settings === undefined) return err(request, settingsAbsent())
    if (management.administrator && settings.describe().find(descriptor => String(descriptor.ns) === ns)?.owner === 'account') {
      return err(request, { code: 'settings-rejected', message: 'Account preferences belong to the account settings surface.', details: { ns, reason: 'account' } })
    }
    const authorized = management.administrator ? {} : authorizeSettingsNamespace(ns, settings)
    if (authorized.error !== undefined) return err(request, authorized.error)
    if (captured.authority?.participant.scope.kind === 'project') {
      const descriptor = settings.describe({ redactSecrets: true }).find(candidate => String(candidate.ns) === ns)
      if (descriptor !== undefined) {
        const pathError = projectWritePathError(descriptor, mode, section)
        if (pathError !== undefined) {
          return err(request, {
            code: 'settings-rejected', message: pathError, details: { ns, reason: 'project' },
          })
        }
        if (projectSecretWrite(descriptor, mode, section)) {
          return err(request, {
            code: 'settings-rejected',
            message: `settings namespace "${ns}" stores secrets through the credentials service in project scope`,
            details: { ns, reason: 'project' },
          })
        }
      }
    }
    const rejected = (error: unknown): RpcResponse<SettingsNamespaceView> => {
      // A stale writer is its own outcome, not a malformed request: the client
      // must re-read and re-apply rather than treat the write as invalid.
      if (error instanceof SettingsConflictError) {
        return err(request, {
          code: 'settings-conflict',
          message: error.message,
          details: { ns, expected: error.expected, actual: error.actual },
        })
      }
      return err(request, {
        code: 'settings-rejected',
        message: error instanceof Error ? error.message : String(error),
        details: { ns },
      })
    }
    let branded: SettingsNamespace
    try {
      branded = settingsNamespace(ns)
    } catch (error: unknown) {
      // A malformed name can address no registration, so it fails exactly as
      // an unregistered one does.
      return rejected(error)
    }
    try {
      if (mode === 'update') await settings.update(branded, section, expectedRevision)
      else if (mode === 'replace') await settings.replace(branded, section, expectedRevision)
      else await settings.mutate(branded, section as SettingsPathOp[], expectedRevision)
    } catch (error: unknown) {
      return rejected(error)
    }
    const descriptor = settings.describe({ redactSecrets: true }).find(candidate => candidate.ns === branded)
    if (descriptor === undefined) {
      // The write committed but the namespace vanished before this read: only
      // a concurrent registrant disposal can produce it.
      return err(request, { code: 'internal', message: `settings namespace "${ns}" was disposed after the ${mode}`, details: {} })
    }
    return ok(request, namespaceView(descriptor))
  }

  if (defaults.workspaceFileMaxResources !== undefined
    && (!Number.isSafeInteger(defaults.workspaceFileMaxResources) || defaults.workspaceFileMaxResources < 1)) {
    throw new RangeError('workspaceFileMaxResources must be a positive safe integer')
  }
  function startEventStream<F>(
    signal: AbortSignal, authority: CollaborationAuthority | undefined,
    subscribe: (signal: AbortSignal) => AsyncGenerator<F, void, unknown>, mux = false,
  ): AsyncGenerator<F, void, unknown> {
    const lifetime = new AbortController()
    const streamSignal = principalSignal(AbortSignal.any([signal, catalogLifetime.signal, lifetime.signal]), authority)
    const done = Promise.withResolvers<void>()
    activeEventStreams.add(done.promise)
    if (mux) liveEventClients += 1
    return openStream(subscribe(streamSignal), streamSignal, () => { lifetime.abort() }, () => {
      if (mux) liveEventClients -= 1
      activeEventStreams.delete(done.promise)
      done.resolve()
    })
  }

  const { readMedia, downloadFile, uploadFile, ...workspaceFiles } = createWorkspaceFilesApi(ctx, {
    maxBytes: defaults.workspaceFileMaxBytes,
    maxLines: defaults.workspaceFileMaxLines,
    maxEntries: defaults.workspaceFileMaxEntries,
    statConcurrency: defaults.workspaceFileStatConcurrency,
    maxUploadBytes: defaults.workspaceFileUploadMaxBytes ?? DEFAULT_WORKSPACE_FILE_UPLOAD_MAX_BYTES,
    authorize: (sessionId, mode = 'read') => authorizeSession(sessionId, mode),
    validateRoot: resolveProjectPath,
    principalSignal,
    agent: sessionId => agentFor(sessionId),
  })

  const workspaceChanges = createWorkspaceChangesApi(ctx, {
    authorize: sessionId => authorizeSession(sessionId, 'read'),
    validateRoot: resolveProjectPath,
    principalSignal,
    agent: sessionId => agentFor(sessionId),
  })

  protectConsultations(ctx)

  async function forkSession(
    request: Parameters<ApiProxy['sessions']['fork']>[0], consultation?: SessionId,
  ): ReturnType<ApiProxy['sessions']['fork']> {
    const { sessionId, atSeq } = request.payload
    const authorized = await authorizeSession(sessionId, 'write')
    if ('error' in authorized) return err(request, authorized.error)
    const sharedForkRefusal = rejectShared(authorized.authority, 'write', sessionId)
    if (sharedForkRefusal !== undefined) return err(request, sharedForkRefusal)
    const { forkPurpose } = request.payload
    const initialize = consultation ? initializeConsultation
      : forkPurpose === undefined ? undefined : ctx.bail('session/fork-setup', forkPurpose)
    if (isConsultation(sessionId) || (forkPurpose !== undefined || consultation) && (!initialize
      || ctx.get('workspaceRegistry')?.archivedSessionIds.includes(sessionId))) {
      return err(request, { code: 'fork-unavailable', message: 'This fork mode is unavailable.', details: { sessionId } })
    }
    let admission: Disposable
    try {
      admission = ctx.agents.reserveUse([sessionId])
    } catch (error: unknown) {
      if (error instanceof AgentExecutionRestrictedError) {
        return err(request, { code: error.code, message: error.message, details: { sessionId: error.sessionId } })
      }
      return err(request, { code: 'fork-unavailable', message: String(error), details: { sessionId } })
    }
    using _admission = admission
    let source: SessionReadState
    try {
      source = await readSessionState(sessionId)
    } catch (error: unknown) {
      if (error instanceof SessionNotFound) {
        return err(request, { code: 'session-not-found', message: error.message, details: { sessionId } })
      }
      ctx.logger.warn('The source Session is unavailable for forking.', error)
      return err(request, {
        code: 'internal',
        message: 'The source Session is unavailable for forking.',
        details: {},
      })
    }
    if (initialize && source.header.origin === 'subagent') {
      return err(request, { code: 'fork-unavailable', message: 'Unavailable for a delegated agent.', details: { sessionId } })
    }
    const authority = executionAuthorityOf(ctx)
    let executionScope: ExecutionInheritance | undefined
    try {
      executionScope = await authority?.captureSession(sessionId)
    } catch (error: unknown) {
      return err(request, collaborationRefusal(error, 'write', sessionId))
    }
    const events = source.events
    // An in-log anchor belongs to the turn containing it and must never
    // clip backward to an earlier completed turn. Omitted and past-end
    // anchors retain the last-completed-turn shortcut.
    const lastSeq = events.at(-1)?.seq ?? -1
    const anchoredBoundary = atSeq === undefined
      ? undefined
      : events.find(e => e.type === 'turn/end' && e.seq >= atSeq)
    const boundary = anchoredBoundary
      ?? (atSeq === undefined || atSeq > lastSeq
        ? events.findLast(e => e.type === 'turn/end')
        : undefined)
    if (boundary === undefined) {
      return err(request, {
        code: 'fork-unavailable',
        message: atSeq !== undefined && atSeq <= lastSeq
          ? `session "${sessionId}" has not completed the turn containing event ${String(atSeq)}`
          : `session "${sessionId}" has no completed turn to fork from`,
        details: { sessionId },
      })
    }
    // Extend the cut through trailing out-of-band appends (session/title,
    // injections) up to the next turn/start: they are standalone events, so
    // the seed stays balanced, and the child inherits a title generated
    // right after the boundary turn.
    let cut = boundary.seq + 1
    if (!consultation) while (cut < events.length && events[cut]?.type !== 'turn/start') cut++
    let workspace: Workspace | undefined
    try {
      workspace = await forkWorkspace(source)
    } catch (error: unknown) {
      ctx.logger.warn('Could not locate the source Workspace.', error)
      return err(request, {
        code: 'internal',
        message: 'Could not locate the source Workspace.',
        details: {},
      })
    }
    const childId = consultation ?? brandSessionId(`session-${randomUUID()}`)
    // The child inherits the parent's composition for the same reason a
    // resumed session keeps its own: the seeded history was produced under
    // those tools, and composing anything else would strand the tool calls
    // it already carries. Now that no model-facing row sits in the host
    // plane, composing nothing would leave the child with no tools at all.
    try {
      const forkComposition = await composeAgent(resolveSessionPreset(source), source.header.sshTarget)
      sessionOwner.own(await ctx.agents.create({
        sessionId: childId,
        seed: events.slice(0, cut),
        parentSource: { sessionId: source.id, endSeq: SessionLogOffset(Math.min(cut, source.persistedEventCount ?? cut)) },
        meta: {
          ...source.header.cwd === undefined ? {} : { cwd: source.header.cwd },
          parentSession: source.id,
          isSeeded: true,
          ...forkComposition.agentPreset === undefined
            ? {}
            : { agentPreset: forkComposition.agentPreset },
          ...source.header.sshTarget === undefined ? {} : { sshTarget: source.header.sshTarget },
        },
        inheritedEventCount: SessionLogOffset(cut),
        agentOptions: agentOptions(),
        setup: (agentCtx, agent) => {
          if (executionScope !== undefined && authority !== undefined) authority.inherit(agent.session, executionScope)
          const prepared = forkComposition.setup(agentCtx, agent)
          if (!initialize) return prepared
          return Promise.resolve(prepared).then(async (commit) => {
            const access = await authorized.authority?.authorize(sessionId, 'write')
            if ((access && !access.canWrite) || ctx.get('workspaceRegistry')?.archivedSessionIds.includes(sessionId)) {
              throw new Error('Session fork permission changed')
            }
            initialize(agent)
            return commit
          })
        },
      }))
    } catch (error: unknown) {
      const sshError = sshRpcError(error, 'session.fork')
      if (sshError !== undefined) return err(request, sshError)
      ctx.logger.warn('Could not fork the Session.', error)
      return err(request, {
        code: 'internal',
        message: 'Could not fork the Session.',
        details: {},
      })
    }
    const childSession = ctx.sessions.get(childId)
    if (authorized.authority !== undefined && childSession !== undefined) {
      // Under collaboration authority, follow-up reads such as opening a
      // side conversation check persisted conversation rows immediately;
      // flush the child header/seed before returning its identity.
      try {
        await ctx.sessions.flush(childSession)
      } catch (error: unknown) {
        ctx.logger.warn('Could not confirm forked Session persistence.', error)
      }
    }
    // An ordinary source keeps its direct Workspace. A subagent source is
    // not listed there, so its ordinary fork joins the nearest owning
    // ancestor instead. The child is already published if attach fails.
    if (workspace !== undefined) {
      try {
        await workspace.attachSession(childId)
      } catch (error: unknown) {
        return err(request, {
          code: 'workspace-attach-failed',
          message: `session "${childId}" was forked but could not attach to workspace "${workspace.id}": ${String(error)}`,
          details: { sessionId: childId, workspaceId: workspace.id },
        })
      }
    }
    const projections = childSession === undefined
      ? undefined
      : listProjectionsFor(ctx, childSession.header, childSession, false)
    return ok(request, { sessionId: childId, ...(projections === undefined ? {} : { projections }) })
  }

  return {
    openPersonalSessionCatalog: () => openPersonalSessionCatalog(ctx, catalogLifetime.signal, listReadableSessionSummaries),
    desktop: createDesktopApi(ctx, {
      authorize: async (id, authority) => {
        const authorized = await authorizeSession(id, 'write', authority)
        if ('error' in authorized) return authorized
        const sharedRefusal = rejectShared(authorized.authority, 'write', id)
        return sharedRefusal === undefined ? authorized : { error: sharedRefusal }
      },
      agent: agentFor,
      signal: principalSignal,
    }),
    workspaceChanges,
    workspaceFiles,
    sessions: {
      // Attached sessions summarize from memory; persisted-but-unattached (cold)
      // sessions merge in from the persistence store so history survives restarts.
      // Logs without a cwd are not served; every session records its project
      // at create time.
      async list(request) {
        const captured = captureCollaboration('read')
        if ('error' in captured) return err(request, captured.error)
        try {
          const { authority } = captured
          const items = await listReadableSessionSummaries(undefined, authority)
          return ok(request, { items })
        } catch (error: unknown) {
          if (error instanceof CollaborationError) {
            return err(request, collaborationRefusal(error, 'read'))
          }
          throw error
        }
      },

      async search(request, signal) {
        const cancelled = () => err<{ items: SessionSearchItem[]; hasMore: boolean }>(request, {
          code: 'cancelled',
          message: 'session search was aborted',
          details: {},
        })
        if (isAborted(signal)) return cancelled()
        const captured = captureCollaboration('read')
        if ('error' in captured) return err(request, captured.error)
        const sharedRefusal = rejectShared(captured.authority, 'read')
        if (sharedRefusal !== undefined) return err(request, sharedRefusal)
        const sessionQuery = ctx.get('sessionQuery')
        if (sessionQuery === undefined) {
          return err(request, {
            code: 'internal',
            message: 'session search is unavailable: this deployment does not mount @deepseek-ai/dsh-session-query',
            details: {},
          })
        }
        try {
          const visible = await listVisibleSessionSummaries(signal, captured.authority)
          if (isAborted(signal)) return cancelled()
          if (visible.length === 0) return ok(request, { items: [], hasMore: false })
          const { archived } = request.payload
          const archivedIds = archived === undefined ? undefined : new Set(ctx.get('workspaceRegistry')?.archivedSessionIds)
          const visibleIds = new Set(visible
            .filter(item => archivedIds === undefined || archivedIds.has(item.sessionId) === archived)
            .map(item => item.sessionId))
          let candidates: SessionSearchItem[] = []
          const acceptedIds = new Set<SessionId>()
          const seenCursors = new Set<SessionSearchCursor>()
          let cursor: SessionSearchCursor | undefined
          let providerCallCount = 0
          let providerPageLimit = SESSION_SEARCH_RESULT_LIMIT
          for (;;) {
            if (isAborted(signal)) return cancelled()
            if (providerCallCount >= SESSION_SEARCH_PROVIDER_CALL_LIMIT) {
              throw new Error(
                `session search provider exceeded the ${SESSION_SEARCH_PROVIDER_CALL_LIMIT}-call work budget`,
              )
            }
            providerCallCount++
            const requestedCursor = cursor
            const requestedPageLimit = providerPageLimit
            let page
            try {
              page = await sessionQuery.searchSessions({
                query: request.payload.query,
                eventFilters: [
                  { kind: 'type', values: ['user/message', 'assistant/message'] },
                  { kind: 'surface', values: ['current'] },
                ],
                limit: requestedPageLimit,
                ...requestedCursor === undefined ? {} : { cursor: requestedCursor },
              }, { signal })
            } catch (error: unknown) {
              if (isAborted(signal)) return cancelled()
              if (
                requestedCursor === undefined
                && error instanceof SessionQueryError
                && error.code === 'SESSION_QUERY_INVALID_LIMIT'
                && requestedPageLimit > 1
              ) {
                providerPageLimit = Math.max(1, Math.floor(requestedPageLimit / 2))
                continue
              }
              if (
                requestedCursor !== undefined
                && error instanceof SessionQueryError
                && error.code === 'SESSION_QUERY_STALE_CURSOR'
              ) {
                candidates.length = 0
                acceptedIds.clear()
                seenCursors.clear()
                cursor = undefined
                continue
              }
              throw error
            }
            if (isAborted(signal)) return cancelled()
            const providerItemCount = page.items.length
            if (providerItemCount > requestedPageLimit) {
              throw new Error(
                `session search provider returned ${providerItemCount} items; maximum is ${requestedPageLimit}`,
              )
            }
            for (const hit of page.items) {
              if (
                !visibleIds.has(hit.header.id)
                || hit.bestMatch.sessionId !== hit.header.id
                || hit.bestMatch.surface !== 'current'
                || !MESSAGE_TYPES.has(hit.bestMatch.type)
                || acceptedIds.has(hit.header.id)
              ) continue
              const snippet = truncateUnicodeCodePoints(
                hit.bestMatch.snippet,
                SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS,
              )
              acceptedIds.add(hit.header.id)
              candidates.push({
                sessionId: hit.header.id,
                snippet,
              })
            }
            const nextCursor = page.nextCursor
            if (nextCursor !== undefined) {
              if (seenCursors.has(nextCursor)) {
                throw new Error('session search provider repeated a continuation cursor')
              }
              seenCursors.add(nextCursor)
            }
            if (candidates.length > SESSION_SEARCH_RESULT_LIMIT || nextCursor === undefined) {
              if (captured.authority !== undefined && candidates.length > 0) {
                // Refill from this page or the next if access was withdrawn while the index searched.
                const readable = await captured.authority.readableSessionIds(candidates.map(item => item.sessionId))
                if (isAborted(signal)) return cancelled()
                candidates = candidates.filter(item => readable.has(item.sessionId))
              }
              if (candidates.length > SESSION_SEARCH_RESULT_LIMIT || nextCursor === undefined) break
            }
            cursor = nextCursor
          }
          return ok(request, {
            items: candidates.slice(0, SESSION_SEARCH_RESULT_LIMIT),
            hasMore: candidates.length > SESSION_SEARCH_RESULT_LIMIT,
          })
        } catch (error: unknown) {
          if (
            isAborted(signal)
            || (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_ABORTED')
          ) return cancelled()
          if (error instanceof CollaborationError) {
            return err(request, collaborationRefusal(error, 'read'))
          }
          if (captured.authority !== undefined) {
            ctx.logger.warn(`session.search: ${String(error)}`)
            return err(request, { code: 'internal', message: 'session search failed', details: {} })
          }
          return err(request, {
            code: 'internal',
            message: `session search failed: ${String(error)}`,
            details: {},
          })
        }
      },

      async create(request) {
        const scope = authorizeScopeWrite()
        if ('error' in scope) return err(request, scope.error)
        let sessionId = request.payload.sessionId ?? `session-${randomUUID()}` as SessionId
        let workspace: Workspace | undefined
        if (request.payload.workspaceId !== undefined) {
          workspace = ctx.workspaceRegistry.get(brandWorkspaceId(request.payload.workspaceId))
          if (workspace === undefined) {
            return err(request, {
              code: 'workspace-not-found',
              message: `workspace "${request.payload.workspaceId}" not found`,
              details: { workspaceId: request.payload.workspaceId },
            })
          }
        }
        let cwd = workspace?.path ?? request.payload.cwd ?? defaults.cwd
        try {
          cwd = await resolveProjectPath(cwd, scope.authority)
        } catch (error: unknown) {
          return err(request, collaborationRefusal(error, 'write', sessionId))
        }
        if (request.payload.defaultWorkspace === true) {
          try {
            workspace = (await ensureWorkspace(cwd)).workspace
          } catch (error: unknown) {
            return err(request, { code: 'workspace-invalid-path', message: String(error), details: { path: cwd } })
          }
        }
        const requestedPreset = request.payload.agentPreset
        const requestedSshTarget = request.payload.sshTarget
        const visibility = scope.authority?.participant.scope.kind === 'project'
          ? request.payload.visibility ?? 'project'
          : 'personal'
        const draftId = request.payload.draftId
        const draftRequested = draftId !== undefined
        let reservedDraft = false
        let savedModel: SessionDraftModelSelection | undefined
        if (draftId !== undefined) {
          try {
            const persistence = ctx.get('sessionPersistence')
            const reservation = await withSessionCreation(visibility, async () =>
              persistence === undefined ? undefined : await persistence.reserveDraft({
                draftId,
                sessionId,
                cwd,
                visibility,
                ...(requestedPreset === undefined ? {} : { agentPreset: requestedPreset }),
                ...(requestedSshTarget === undefined ? {} : { sshTarget: requestedSshTarget }),
              }))
            if (reservation !== undefined) {
              sessionId = reservation.sessionId
              reservedDraft = true
              savedModel = reservation.modelSelection
            }
          } catch (error: unknown) {
            if (error instanceof CollaborationError) return err(request, collaborationRefusal(error, 'write', sessionId))
            ctx.logger.warn('Could not reserve the Session draft.', error)
            return err(request, {
              code: 'internal',
              message: 'Could not reserve the Session draft.',
              details: { sessionId },
            })
          }
        }
        if ((request.payload.sessionId !== undefined || reservedDraft)
          && scope.authority?.participant.scope.kind === 'project') {
          try {
            await scope.authority.authorize(sessionId, 'write')
          } catch (error: unknown) {
            if (!(error instanceof CollaborationError && error.code === 'conversation-not-found')) {
              return err(request, collaborationRefusal(error, 'write', sessionId))
            }
          }
        }
        // A retry joins the first write's pending attachment or retries its failed commit.
        if (workspace !== undefined && draftRequested && !draftSessions.has(sessionId)) {
          draftSessions.set(sessionId, { workspace, draftId, materialized: false })
        }
        const reuseRequested = request.payload.reuseWorkspaceBlank === true
          && workspace !== undefined
          && workspace.sessionIds.includes(sessionId)
          && !ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)

        try {
          await withSessionCreation(
            visibility,
            () => ensureSession(
              sessionId,
              cwd,
              request.payload.sessionId !== undefined || reservedDraft,
              requestedPreset,
              draftRequested,
              requestedSshTarget,
              reuseRequested,
              savedModel,
            ).catch(async (error: unknown) => {
              // A declined reuse candidate is left untouched and replaced by a
              // fresh Session: the stale blank never blocks New Session, and
              // writer contention no longer surfaces to the client.
              const writerHeld = error instanceof Error && error.name === 'SessionAlreadyOwnedError'
              if (!reuseRequested || (!(error instanceof BlankReuseDeclined) && !writerHeld
                && !(error instanceof AgentExecutionRestrictedError))) throw error
              const minted = `session-${randomUUID()}` as SessionId
              const draft = draftSessions.get(sessionId)
              if (draft !== undefined) {
                draftSessions.delete(sessionId)
                draftSessions.set(minted, draft)
              }
              sessionId = minted
              return await ensureSession(
                sessionId, cwd, false, requestedPreset, draftRequested, requestedSshTarget,
              )
            }),
          )
        } catch (error: unknown) {
          if (draftRequested) draftSessions.delete(sessionId)
          if (error instanceof AgentExecutionRestrictedError) {
            return err(request, { code: error.code, message: error.message, details: { sessionId: error.sessionId } })
          }
          if (error instanceof CollaborationError) {
            return err(request, collaborationRefusal(error, 'write', sessionId))
          }
          if (error instanceof AgentPresetConflict) {
            return err(request, {
              code: 'agent-preset-conflict',
              message: error.message,
              details: {
                sessionId: error.sessionId,
                requestedPreset: error.requestedPreset,
                ...error.existingPreset === undefined ? {} : { existingPreset: error.existingPreset },
              },
            })
          }
          const refused = presetFailure(request, error)
          if (refused !== undefined) return refused
          if (error instanceof SessionCwdConflict) {
            return err(request, {
              code: 'session-conflict',
              message: error.message,
              details: {
                sessionId: error.sessionId,
                requestedCwd: error.requestedCwd,
                ...error.existingCwd === undefined ? {} : { existingCwd: error.existingCwd },
              },
            })
          }
          if (error instanceof SessionSshTargetConflict) {
            return err(request, {
              code: 'ssh-target-conflict',
              message: error.message,
              details: {
                sessionId: error.sessionId,
                requestedSshTarget: error.requestedTarget,
                ...error.existingTarget === undefined ? {} : { existingSshTarget: error.existingTarget },
              },
            })
          }
          const sshError = sshRpcError(error, 'session.create')
          if (sshError !== undefined) return err(request, sshError)
          if (error instanceof SubagentSessionOwnership) {
            return err(request, subagentOwnershipError(error.sessionId))
          }
          // Name check, not instanceof: the thrown class crosses provider
          // module copies, so identity by constructor is not guaranteed.
          if (error instanceof Error && error.name === 'SessionAlreadyOwnedError') {
            return err(request, { code: 'session-writer-held', message: error.message, details: { sessionId } })
          }
          ctx.logger.warn('Could not create the Session.', error)
          return err(request, {
            code: 'internal',
            message: 'Could not create the Session.',
            details: {},
          })
        }
        if (workspace !== undefined) {
          if (draftRequested) {
            const liveSession = ctx.sessions.get(sessionId)
            const draft = draftSessions.get(sessionId) ?? {
              workspace,
              draftId,
              materialized: liveSession !== undefined && !sessionBlank(liveSession),
            }
            draft.workspace = workspace
            draft.draftId = draftId
            if (draft.materialized) {
              try {
                await attachDraftSession(sessionId, draft)
              } catch (error: unknown) {
                return err(request, {
                  code: 'workspace-attach-failed',
                  message: `session "${sessionId}" was created but could not attach to workspace "${workspace.id}": ${String(error)}`,
                  details: { sessionId, workspaceId: workspace.id },
                })
              }
            } else {
              draftSessions.set(sessionId, draft)
            }
          } else {
            try {
              await workspace.attachSession(sessionId)
            } catch (error: unknown) {
              return err(request, {
                code: 'workspace-attach-failed',
                message: `session "${sessionId}" was created but could not attach to workspace "${workspace.id}": ${String(error)}`,
                details: { sessionId, workspaceId: workspace.id },
              })
            }
          }
        }
        if (reuseRequested && sessionId === request.payload.sessionId) {
          const adopted = ctx.agents.get(sessionId)
          if (adopted !== undefined && sessionBlank(adopted.session)) {
            ctx.get('permissionPresets')?.refreshDefaultForReuse(adopted.session)
          }
        }
        // Echo the composition the session RUNS so a client can label it
        // without waiting for the next list refresh — the create is the commit
        // point that knows it (a caller that named none gets the default).
        // Resolved from the log for the same reason `sessionListFields()` is:
        // this handler also adopts an already-live session, and one that
        // switched while blank runs a preset its header no longer names, so
        // echoing the header would contradict both the adoption this call just
        // allowed and the row `session.list` serves for the same session.
        const created = ctx.agents.get(sessionId)
        const createdPreset = created === undefined ? undefined : resolveSessionPreset(created.session)
        const createdSshTarget = created?.session.header.sshTarget
        return ok(request, {
          sessionId,
          ...createdPreset === undefined ? {} : { agentPreset: createdPreset },
          ...createdSshTarget === undefined ? {} : { sshTarget: createdSshTarget },
          ...(draftRequested ? { draft: true as const } : {}),
          ...(workspace !== undefined && (request.payload.defaultWorkspace === true || request.payload.includeWorkspace === true)
            ? { workspace: workspaceView(workspace, workspace.sessionIds.includes(sessionId) ? [sessionId] : []) }
            : {}),
        })
      },

      async history(request, signal) {
        const { sessionId, toolCallId, beforeSeq, maxMessages, detail } = request.payload
        const restoreSelection = request.payload.restoreSelection === true && request.payload.onlyActive === true
          && beforeSeq === undefined && toolCallId === undefined && detail === 'conversation'
        const reply = (value: HistoryValue): RpcResponse<HistoryValue> => {
          const restriction = ctx.get('agentExecutionAdmission')?.restriction(sessionId)
          const { restoredSelection, ...page } = sampleTurnClock(value)
          if (restorePersonal && restoredSelection !== undefined) {
            const archived = archivedInputError(sessionId)
            if (archived !== undefined) return err(request, archived)
          }
          return ok(request, { ...page,
            ...(restriction === undefined ? {} : { executionRestriction: restriction.code }),
            ...(restorePersonal && restoredSelection !== undefined ? { restoredSelection: {
              ...restoredSelection, running: ctx.agents.get(sessionId)?.status === 'running',
            } } : {}),
          })
        }
        if (signal?.aborted) {
          return err(request, { code: 'cancelled', message: 'history read was cancelled', details: {} })
        }
        const authorized = await authorizeSession(sessionId, 'read')
        if ('error' in authorized) return err(request, authorized.error)
        const restorePersonal = restoreSelection && authorized.authority?.participant.scope.kind !== 'project'
        if (request.payload.onlyActive === true) {
          const archived = archivedInputError(sessionId)
          if (archived !== undefined) return err(request, archived)
        }
        if (signal?.aborted) {
          return err(request, { code: 'cancelled', message: 'history read was cancelled', details: {} })
        }
        let detachedRevisionCheck: Promise<PromiseSettledResult<SessionPersistenceRevision | undefined>> | undefined
        try {
          signal?.throwIfAborted()
          if (toolCallId !== undefined) return reply(await callHistoryFor(sessionId, toolCallId, signal))
          const tailRequest = beforeSeq === undefined && detail === 'conversation'
          const normalizedMaxMessages = maxMessages ?? DEFAULT_MAX_MESSAGES
          const projectionRevision = projectionRevisionOf(ctx)
          let detachedRevisionBefore: SessionPersistenceRevision | undefined
          // A detached tail can be validated with the persistence revision
          // without loading its full event log again. Authorization remains
          // above this optimization, and an attach race is rechecked before a
          // detached response is reused.
          if (tailRequest && ctx.sessions.get(sessionId) === undefined) {
            const existing = historyTailCache.get(sessionId)
            if (existing?.sourceKind === 'detached'
              && existing.maxMessages === normalizedMaxMessages
              && existing.projectionRevision === projectionRevision
              && existing.sourceRevision !== undefined) {
              detachedRevisionBefore = await detachedHistoryRevision(sessionId, signal)
              if (ctx.sessions.get(sessionId) === undefined) {
                const cached = readHistoryTailCache(
                  sessionId, 'detached', undefined, normalizedMaxMessages, projectionRevision, detachedRevisionBefore,
                )
                if (cached !== undefined && projectionRevisionOf(ctx) === projectionRevision
                  && (!restorePersonal || cached.restoredSelection !== undefined)) {
                  return reply(cached)
                }
              }
            }
          }
          let source = await historySourceFor(sessionId, {
            ...(beforeSeq === undefined ? {} : { beforeSeq }),
            ...(maxMessages === undefined ? {} : { maxMessages }),
          }, signal)
          signal?.throwIfAborted()
          if (tailRequest && source.kind === 'detached' && detachedRevisionBefore === undefined) {
            // The page transaction already captured this revision. Use it as
            // the before-read identity on an indexed cache miss. A sequential
            // compatibility inspection has a synthetic identity, so retain
            // the backend's real revision for the cache race check.
            detachedRevisionBefore = source.bounded
              ? source.revision
              : await detachedHistoryRevision(sessionId, signal)
          }
          let sourceSignature = historySourceSignature(source)
          if (tailRequest && source.kind === 'attached') {
            const cached = readHistoryTailCache(
              sessionId, source.kind, sourceSignature, normalizedMaxMessages, projectionRevision, undefined,
            )
            if (cached !== undefined
              && (!restorePersonal || cached.restoredSelection !== undefined)
              && projectionRevisionOf(ctx) === projectionRevision
              && sourceSignature === historySourceSignature(source)) {
              return reply(cached)
            }
          }
          // The parallel probe is observed immediately and joined even when another read fails.
          detachedRevisionCheck = tailRequest && source.kind === 'detached'
            ? detachedHistoryRevision(sessionId, signal).then(
              value => ({ status: 'fulfilled' as const, value }),
              (reason: unknown) => ({ status: 'rejected' as const, reason }),
            )
            : undefined
          // Both awaits happen BEFORE the cut. Ensuring the recorded
          // composition's standing mount is what registers its projection
          // units, so a first cold read would otherwise serve a baseline
          // missing every preset-owned key; and an attached session keeps
          // appending, so awaiting between the two reads would pair events cut
          // at N with a baseline folded to N+1.
          await using scope = await presenterScopeFor(sessionId, sourceSession(source))
          let detachedBaseline: SessionProjectionsBlock | undefined
          if (beforeSeq === undefined) {
            try {
              detachedBaseline = await coldHistoryBaseline(source, signal)
              if (source.kind === 'detached') sourceSignature = historySourceSignature(source)
            } catch (error: unknown) {
              if (!(error instanceof SessionPersistenceReadError) || error.code !== 'dependency') throw error
              // The baseline fold can still race a resume that the page walk
              // escaped: lifecycle appends land between the detached cut and
              // the observation read, so the announced creation or resolver
              // resume is awaited to completion before the resident-log check,
              // mirroring historySourceFor's detached retry.
              const pending = sessionCreations.get(sessionId) ?? pendingResume(sessionId)
              if (pending !== undefined) await pending.then(() => undefined, () => undefined)
              const nowAttached = ctx.sessions.get(sessionId)
              if (nowAttached === undefined) throw error
              // The walk finished on the pre-attach revision and the resume's
              // lifecycle events landed before the baseline fold could match
              // the window's last seq. Serve the resident log instead — the
              // detached revision pair captured above no longer applies.
              source = { kind: 'attached', session: nowAttached }
              sourceSignature = historySourceSignature(source)
            }
          }
          const cut = historyCutOf(source, beforeSeq === undefined, detail, detachedBaseline)
          const page = historyPage(ctx, cut.events, beforeSeq, maxMessages, scope?.key)
          const value: HistoryValue = historyValue({
            events: page.events,
            hasMore: page.hasMore || (source.kind === 'detached' && source.hasMore),
          }, detail, cut.projections)
          const header = sourceSession(source).header
          if (restorePersonal && header.parentSession === undefined && header.origin === undefined && header.cwd !== undefined) {
            const metadata = sessionListMetadata(page.events.map(entry => entry.event))
            if (!metadata.blank) value.restoredSelection = {
              sessionId, updatedAt: sessionListUpdatedAt(header, metadata), running: false, blank: false, cwd: header.cwd,
            }
          }
          if (tailRequest
            && sourceSignature === historySourceSignature(source)
            && projectionRevision === projectionRevisionOf(ctx)) {
            const revisionCheck = source.kind === 'detached' ? await detachedRevisionCheck : undefined
            if (revisionCheck?.status === 'rejected') throw revisionCheck.reason
            const detachedRevisionAfter = revisionCheck?.value
            writeHistoryTailCache(
              sessionId, source.kind, sourceSignature, normalizedMaxMessages, projectionRevision,
              source.kind === 'detached'
                && detachedRevisionBefore !== undefined
                && detachedRevisionAfter === detachedRevisionBefore
                ? detachedRevisionBefore
                : undefined,
              value,
            )
          }
          return reply(value)
        } catch (error: unknown) {
          if (signal?.aborted) {
            return err(request, { code: 'cancelled', message: 'history read was cancelled', details: {} })
          }
          const persistenceError = asHistoryPersistenceError(error)
          if (persistenceError !== undefined) {
            const message = historyPersistenceMessage('history', persistenceError.code)
            if (persistenceError.code === 'aborted') {
              return err(request, { code: 'cancelled', message, details: {} })
            }
            // Keep the public error vocabulary stable until dedicated history
            // error codes are added to the shared RPC schema. The message is
            // safe and category-specific; backend details stay in diagnostics.
            ctx.logger.warn(`session.history: ${persistenceError.code} for ${sessionId}: ${persistenceError.message}`)
            return err(request, { code: 'internal', message, details: {} })
          }
          if (error instanceof SessionNotFound
            || error instanceof Error && error.name === 'SessionPersistenceNotFoundError') {
            return err(request, { code: 'session-not-found', message: `session "${sessionId}" not found`, details: { sessionId } })
          }
          if (error instanceof Error
            && (error.name === 'SessionFormatUnsupportedError' || error.name === 'SessionPersistenceCorruptionError')) {
            // Format and corruption diagnostics carry raw-log paths; they stay in the warn log.
            ctx.logger.warn(`session.history: ${error.name} for ${sessionId}: ${error.message}`)
            return err(request, {
              code: 'internal',
              message: error.name === 'SessionFormatUnsupportedError'
                ? `history for session "${sessionId}" uses a stored log this build cannot read`
                : `history for session "${sessionId}" failed stored-log validation`,
              details: {},
            })
          }
          ctx.logger.warn(`session.history: detached read failed for ${sessionId}: ${String(error)}`)
          return err(request, {
            code: 'internal',
            message: `history unavailable for session "${sessionId}"`,
            details: {},
          })
        } finally {
          if (detachedRevisionCheck !== undefined) await detachedRevisionCheck
        }
      },

      async historyIndex(request, signal) {
        const { sessionId, maxItems } = request.payload
        if (signal?.aborted) {
          return err(request, { code: 'cancelled', message: 'history index read was cancelled', details: {} })
        }
        const authorized = await authorizeSession(sessionId, 'read')
        if ('error' in authorized) return err(request, authorized.error)
        try {
          signal?.throwIfAborted()
          const index = await historyIndexFor(
            sessionId,
            maxItems ?? DEFAULT_SESSION_HISTORY_INDEX_MAX_ITEMS,
            signal,
          )
          signal?.throwIfAborted()
          if (index === undefined) {
            return err(request, {
              code: 'internal',
              message: 'history navigation index is unavailable; the conversation remains pageable',
              details: {},
            })
          }
          return ok(request, index)
        } catch (error: unknown) {
          if (signal?.aborted) {
            return err(request, { code: 'cancelled', message: 'history index read was cancelled', details: {} })
          }
          const persistenceError = asHistoryPersistenceError(error)
          if (persistenceError !== undefined) {
            ctx.logger.warn(`session.historyIndex: ${persistenceError.code} for ${sessionId}: ${persistenceError.message}`)
            return err(request, {
              code: 'internal',
              message: 'history navigation index is temporarily unavailable; the conversation remains pageable',
              details: {},
            })
          }
          ctx.logger.warn(`session.historyIndex: failed for ${sessionId}: ${String(error)}`)
          return err(request, {
            code: 'internal',
            message: 'history navigation index is temporarily unavailable; the conversation remains pageable',
            details: {},
          })
        }
      },

      async models(request) {
        const { sessionId } = request.payload
        const authorized = await authorizeSession(sessionId, 'read')
        if ('error' in authorized) {
          if (!missingConversation(authorized.error)) return err(request, authorized.error)
          let draft: Awaited<ReturnType<SessionPersistence['reservedProjectDraft']>>
          try {
            draft = await ctx.get('sessionPersistence')?.reservedProjectDraft(sessionId)
          } catch (error: unknown) {
            const failure = asHistoryPersistenceError(error)
            if (failure === undefined) throw error
            ctx.logger.warn(`session.models: ${failure.code} for ${sessionId}: ${failure.message}`)
            return err(request, { code: 'internal', message: 'The project draft could not be recovered for model selection.', details: {} })
          }
          if (draft === undefined) return err(request, authorized.error)
          return describeModelSelection(request, draft.modelSelection === undefined
            ? defaults.defaultModelSelection() : draftModelSelection(draft.modelSelection))
        }
        // The picker is a read: a session whose Agent is not live — and not
        // already resuming for another reason — is served from its durable log
        // instead of resuming one just to render the trigger label. The
        // ownership fence mirrors agentFor's: generic reads never serve
        // subagent-owned identities, live or cold.
        const live = ctx.agents.get(sessionId)
        const attached = ctx.sessions.get(sessionId)
        if (attached !== undefined && hasSubagentOwner(attached, live)) {
          return err(request, subagentOwnershipError(sessionId))
        }
        let current: ModelSelection
        if (live !== undefined) {
          current = selectionFor(live).current
        } else if (pendingResume(sessionId) !== undefined) {
          const found = await agentFor(sessionId)
          if ('error' in found) return err(request, found.error)
          current = selectionFor(found.agent).current
        } else {
          let events: readonly SessionEvent[]
          if (attached !== undefined) {
            // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
            events = attached.snapshotEvents()
          } else {
            let inspected: Awaited<ReturnType<typeof inspectServable>>
            try {
              inspected = await inspectServable(sessionId)
            } catch (error: unknown) {
              if (error instanceof SessionNotFound) {
                return err(request, { code: 'session-not-found', message: error.message, details: { sessionId } })
              }
              throw error
            }
            if (hasApiRemoteSubagentOwner(ctx, { header: inspected.meta }, undefined)) {
              return err(request, subagentOwnershipError(sessionId))
            }
            events = inspected.events
          }
          current = detachedSelection(events) ?? defaults.defaultModelSelection()
        }
        return describeModelSelection(request, current)
      },

      async selectModel(request) {
        const { sessionId, provider, model, reasoningEffort } = request.payload
        let authorized = await authorizeSession(sessionId, 'write')
        if ('error' in authorized && missingConversation(authorized.error)) {
          try {
            authorized = await authorizeReservedDraftWrite(sessionId, authorized.error)
          } catch (error: unknown) {
            if (error instanceof CollaborationError) return err(request, collaborationRefusal(error, 'write', sessionId))
            const failure = asHistoryPersistenceError(error)
            if (failure === undefined) throw error
            return err(request, { code: 'model-unavailable', message: 'The project draft could not be recovered for model selection.', details: { provider, model } })
          }
        }
        if ('error' in authorized) return err(request, authorized.error)
        const sharedModelRefusal = rejectShared(authorized.authority, 'write', sessionId)
        if (sharedModelRefusal !== undefined) return err(request, sharedModelRefusal)
        const found = await agentFor(sessionId)
        if ('error' in found) return err(request, found.error)
        const forbidden = modelRefusal(provider, model)
        if (forbidden !== undefined) return err(request, forbidden)
        return serializeImageAdmission(found.agent, async () => {
          try {
            const resolved = await ctx.llm.resolveCallConfig({
              provider,
              model,
              ...reasoningEffort === undefined
                ? {}
                : { reasoningEffort: ReasoningEffortId(reasoningEffort) },
            })
            const pendingImage = [...found.agent.inbox.nextTurn, ...found.agent.inbox.nextStep]
              .some(message => contentHasImage(message.content))
            if (pendingImage || messagesHaveImage(found.agent.session.deriveMessages())) {
              const info = await ctx.llm.resolveModelInfo(resolved.provider, resolved.model)
              if (info.inputModalities !== undefined && !info.inputModalities.includes('image')) {
                return err(request, {
                  code: 'model-unavailable',
                  message: `Model "${resolved.model}" does not accept image input, but this session already contains images; select an image-capable model.`,
                  details: { provider, model },
                })
              }
            }
            const selected: ModelSelection = {
              provider: resolved.provider,
              model: resolved.model,
              ...resolved.reasoningEffort === undefined
                ? {}
                : { reasoningEffort: resolved.reasoningEffort },
            }
            if (authorized.authority?.participant.scope.kind === 'project') {
              await ctx.get('sessionPersistence')?.saveDraftModelSelection(sessionId, selected)
            }
            selectForNextRequest(found.agent, selected)
            if (authorized.authority?.participant.scope.kind !== 'project') {
              const save = defaults.saveDefaultModelSelection
              if (save !== undefined && !catalogLifetime.signal.aborted) {
                void trackBackground(save(selected)).catch((error: unknown) => {
                  ctx.logger.warn(`api-proxy: the model switch applies to this session but was not saved as the default: ${String(error)}`)
                })
              }
            }
            return ok(request, { selected: { ...selected } })
          } catch (error: unknown) {
            return err(request, {
              code: 'model-unavailable',
              message: error instanceof Error ? error.message : String(error),
              details: { provider, model },
            })
          }
        })
      },

      async rename(request) {
        const { sessionId, title } = request.payload
        const authorized = await authorizeSession(sessionId, 'write')
        if ('error' in authorized) return err(request, authorized.error)
        const sharedRenameRefusal = rejectShared(authorized.authority, 'write', sessionId)
        if (sharedRenameRefusal !== undefined) return err(request, sharedRenameRefusal)
        const found = await agentFor(sessionId)
        if ('error' in found) return err(request, found.error)
        const titles = ctx.get('sessionTitle')
        if (titles === undefined) {
          return err(request, { code: 'internal', message: 'renaming is unavailable: this deployment mounts no session-title service', details: {} })
        }
        try {
          const accepted = titles.rename(found.agent.session, title, request.payload.preserveForkNumber)
          try {
            const flushed = await ctx.sessions.flush(found.agent.session)
            if (!flushed && ctx.get('sessionPersistence') !== undefined) {
              throw new Error('No Session flush listener was available.')
            }
          } catch (error: unknown) {
            ctx.logger.warn('Could not confirm Session title persistence.', error)
            return err(request, {
              code: 'internal',
              message: 'The new title was accepted, but saving it could not be confirmed. Check the title before retrying.',
              details: {},
            })
          }
          return ok(request, { title: accepted.title, seq: accepted.eventSeq })
        } catch (error: unknown) {
          // Only the input's fault maps to title-invalid (the message is
          // product-user-visible in the rename dialog); liveness and disposal
          // races are deployment trouble, not a bad title.
          if (error instanceof SessionTitleInvalidError) {
            return err(request, {
              code: 'title-invalid',
              message: error.message,
              details: { sessionId },
            })
          }
          ctx.logger.warn('Could not rename the Session.', error)
          return err(request, {
            code: 'internal',
            message: 'Could not rename the Session.',
            details: {},
          })
        }
      },

      fork: request => forkSession(request),

      async prompt(request, observe) {
        const { sessionId, mode, content, clientTimeZone, requestId } = request.payload
        if (!hasPromptContent(content)) {
          return err(request, {
            code: 'bad-request',
            message: 'prompt content must include non-whitespace text or an attachment',
            details: { issues: [] },
          })
        }
        // A missing fork or unsupported receiver must never deliver the question to the source.
        const { consultFrom } = request.payload
        if (consultFrom !== undefined || isConsultation(sessionId)) {
          const denied = () => err<{ accepted: true }>(request, {
            code: 'fork-unavailable', message: 'A read-only consultation requires an authorized chat with a closed turn.', details: { sessionId },
          })
          if (!consultFrom || !isConsultation(sessionId) || isConsultation(consultFrom)
            || mode !== 'queue' || request.payload.durable !== true || !requestId
            || !/^thread-message-NEW_TASK-[0-9a-f]{64}$/u.test(requestId)
            || threadMessageKind({ rpcId: requestId }, content) !== 'NEW_TASK') return denied()
          const parent = await authorizeSession(consultFrom, 'write')
          if ('error' in parent || parent.authority?.participant.share || archivedInputError(consultFrom)) return denied()
          const header = ctx.sessions.get(sessionId)?.header ?? await ctx.get('sessionPersistence')?.readHeader(sessionId)
          if (!header) {
            if (requestId !== 'thread-message-NEW_TASK-' + sessionId.slice('consult-'.length)) return denied()
            const fork = await forkSession({ rpcId: request.rpcId, payload: { sessionId: consultFrom } }, sessionId)
            if (!fork.result.ok) return err(request, fork.result.error)
          } else {
            if (!header.isSeeded || header.parentSession !== consultFrom) return denied()
            const child = await authorizeSession(sessionId, 'write')
            if ('error' in child || child.authority?.participant.share) return denied()
          }
        }
        const unavailable = () => err<{ accepted: true }>(request, { code: 'prompt-durability-unavailable',
          message: 'The input receipt could not be verified on this Runtime.', details: { sessionId } })
        let authorized = await timeAdmission(observe, 'sessionAuthority', () => authorizeSession(sessionId, 'write'))
        if ('error' in authorized && missingConversation(authorized.error)
          && mode === 'queue' && request.payload.durable === true && requestId !== undefined) {
          try {
            authorized = await authorizeReservedDraftWrite(sessionId, authorized.error)
          } catch (error: unknown) {
            if (error instanceof CollaborationError) return err(request, collaborationRefusal(error, 'write', sessionId))
            const failure = asHistoryPersistenceError(error)
            if (failure?.code === 'dependency' || failure?.code === 'timeout') return unavailable()
            throw error
          }
        }
        if ('error' in authorized) return err(request, authorized.error)
        if (authorized.authority?.participant.share !== undefined && content.some(part => part.type === 'document')) {
          return err(request, collaborationRefusal(new CollaborationError('forbidden'), 'write', sessionId))
        }
        if (defaults.durablePromptIds && requestId !== undefined && !isPromptRequestId(requestId)) {
          return err(request, {
            code: 'bad-request',
            message: 'A prompt request ID must contain 1 to 256 characters.',
            details: { issues: [] },
          })
        }
        // A consultation may resume after archiving. Check receipts first so a retry stays archived.
        const archived = archivedInputError(sessionId)
        if (archived !== undefined && !consultFrom) return err(request, archived)
        const canonicalTimeZone = clientTimeZone === undefined
          ? undefined
          : canonicalClientTimeZone(clientTimeZone)
        if (clientTimeZone !== undefined && canonicalTimeZone === undefined) {
          return err(request, {
            code: 'invalid-time-zone',
            message: 'clientTimeZone must be UTC or a valid IANA Area/Location name',
            details: { value: clientTimeZone },
          })
        }
        const resolved = await timeAdmission(observe, 'agentReadiness', () => turnAgentFor<{ accepted: true }>(request, sessionId))
        if ('refused' in resolved) return resolved.refused
        const agent = resolved.agent
        // Request identity and optional browser zone ride the exact durable user message.
        const participant = messageParticipant(authorized.authority)
        const receipt = (request.payload.durable === true || defaults.durablePromptIds === true) && requestId !== undefined
          ? {
            key: promptReceiptKey(sessionId, projectParticipant(authorized.authority)?.userId, requestId),
            digest: promptFingerprint(promptInputJson(mode, canonicalTimeZone ?? null, content)),
          }
          : undefined
        const confirm = async (): Promise<RpcResponse<{ accepted: true }>> => {
          try {
            if (receipt !== undefined && await confirmPromptReceipt(agent.session, receipt.key, undefined, observe)) {
              if (requestId?.startsWith('thread-message-NEW_TASK-')) promptWatches.confirm(agent.session, receipt.key)
              return ok(request, { accepted: true as const })
            }
          } catch { /* The caller queries the same receipt after a write failure. */ }
          return unavailable()
        }
        const source = {
          kind: 'user',
          rpcId: requestId ?? request.rpcId,
          ...(receipt === undefined ? {} : { admission: receipt }),
          ...(canonicalTimeZone === undefined ? {} : { clientTimeZone: canonicalTimeZone }),
          ...(participant === undefined ? {} : { participant }),
        } satisfies MessageSource
        const hasImage = content.some(part => part.type === 'image')
        const admissionRequested = observe === undefined ? 0 : performance.now()
        const admit = async (): Promise<RpcResponse<{ accepted: true }>> => {
          observe?.('admissionWait', performance.now() - admissionRequested)
          let retrySequence: number | undefined
          if (receipt !== undefined) {
            const state = ctx.get('sessionProjections')?.stateOf(agent.session, 'acceptedPromptReceipts')
            if (state === undefined || ctx.get('sessionPersistence') === undefined) return unavailable()
            const previous = promptReceipt(state, receipt.key)
            if (previous !== undefined) {
              if (previous.digest !== receipt.digest) return err(request, {
                code: 'bad-request', message: 'This request ID already belongs to different input.', details: { issues: [] },
              })
              if (!executionAuthorityOf(ctx) || agent.status !== 'idle') return confirm()
              retrySequence = agent.session.seq
              try {
                if (!await unenteredGatewayClaim(agent.session, previous.seq)) return await confirm()
              } catch { return unavailable() }
            }
          }
          try {
            if (hasImage) {
              const current = selectionFor(agent).current
              const modelInfo = await ctx.llm.resolveModelInfo(current.provider, current.model)
              if (modelInfo.inputModalities !== undefined && !modelInfo.inputModalities.includes('image')) {
                return err(request, {
                  code: 'attachment-error',
                  message: `Model "${current.model}" does not support image input.`,
                  details: { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' },
                })
              }
            }
            const durable = await durablePromptContent(ctx, content)
            const header = durable.blocks[0]
            if (consultFrom && header?.type === 'text') {
              if (ctx.workspaceRegistry.isArchived(sessionId)) await ctx.workspaceRegistry.unarchiveSession(sessionId)
              const cutoff = consultationCutoff(agent)
              durable.blocks[0] = { ...header, text: header.text.replace('\n', ` Source history through ${cutoff}. State that cutoff for status questions.\n`) }
            }
            const messageSource: MessageSource = durable.documents.length === 0
              ? source
              : { ...source, documents: durable.documents }
            let message: UserMessage = createUserMessage({ content: durable.blocks, source: messageSource })
            const execution = executionAuthorityOf(ctx)
            if (execution !== undefined) {
              const original = message
              message = await timeAdmission(observe, 'executionStamp', () => execution.stamp(agent.session, original))
            }
            for (;;) {
              const barrier = agent.session.writeBarrier ?? ctx.get('agentPresets')?.selectionBarrier(sessionId)
              if (barrier === undefined) break
              await barrier
            }
            // Re-decide after the awaited conversion/stamp: a session archived
            // mid-request admits no input.
            const archived = archivedInputError(sessionId)
            if (archived !== undefined) return err(request, archived)
            // Stamping can wait for reconnection while another instruction changes the Session.
            if (retrySequence !== undefined) {
              if (!execution || !sameExecutionAuthority(executionAuthorityOf(ctx), execution)) return unavailable()
              if (agent.session.seq !== retrySequence || agent.status !== 'idle') return await confirm()
            }
            const appendStarted = observe === undefined ? 0 : performance.now()
            let published: number | undefined
            if (observe !== undefined) promptAppends.set(agent, (messageId) => {
              if (messageId === message.id) published = performance.now()
            })
            try {
              const steer = !requestId?.startsWith('thread-message-MESSAGE-')
                || promptWatches.canSteerResult(agent.session, agent.inbox.nextStep, participant?.userId)
              if (mode === 'steer' && steer) agent.steer(message)
              else agent.followup(message)
            } finally {
              if (observe !== undefined) {
                promptAppends.delete(agent)
                const finished = performance.now()
                observe('inboxAppend', finished - appendStarted)
                if (published !== undefined) {
                  observe('inboxPublish', published - appendStarted)
                  observe('inboxWake', finished - published)
                }
              }
            }
          } catch (error: unknown) {
            if (error instanceof AttachmentError) {
              return err(request, {
                code: 'attachment-error',
                message: error.message,
                details: { reason: error.code },
              })
            }
            if (error instanceof UserDocError) {
              return err(request, {
                code: 'document-error',
                message: error.message,
                details: { reason: error.code },
              })
            }
            return err(request, {
              code: 'agent-busy',
              message: 'prompt rejected',
              details: { reason: String(error) },
            })
          }
          return receipt === undefined ? ok(request, { accepted: true as const }) : confirm()
        }
        return hasImage || receipt !== undefined ? serializeImageAdmission(agent, admit) : admit()
      },

      async promptStatus(request, signal): Promise<RpcResponse<ResponseValue<'session.promptStatus'>>> {
        const { sessionId, requestId, confirmInput, watch } = request.payload
        const unavailable = () => err<{ state: 'accepted' | 'unknown' }>(request, { code: 'prompt-durability-unavailable',
          message: 'The input receipt could not be read on this Runtime.', details: { sessionId } })
        let authorized = await authorizeSession(sessionId, 'read')
        if ('error' in authorized && missingConversation(authorized.error)) {
          try {
            if (await ctx.get('sessionPersistence')?.reservedProjectDraft(sessionId, signal) !== undefined) {
              return ok(request, { state: 'unknown' as const })
            }
          } catch (error: unknown) {
            if (signal?.aborted) return err(request, { code: 'cancelled', message: 'Receipt lookup was cancelled.', details: {} })
            const failure = asHistoryPersistenceError(error)
            if (failure?.code === 'dependency' || failure?.code === 'timeout') return unavailable()
            throw error
          }
          authorized = await authorizeSession(sessionId, 'read')
        }
        if ('error' in authorized) return err(request, authorized.error)
        const submitter = projectParticipant(authorized.authority)?.userId
        const key = promptReceiptKey(sessionId, submitter, requestId)
        if (watch !== undefined) {
          const attached = ctx.sessions.get(sessionId)
          if (attached === undefined) return ok(request, { state: 'unknown' as const })
          const progress = await promptWatches.wait(attached, key, watch, signal, submitter)
          if (signal?.aborted) return err(request, { code: 'cancelled', message: 'Task wait cancelled.', details: {} })
          if (!progress) return ok(request, { state: 'unknown' as const })
          const current = await authorizeSession(sessionId, 'read')
          if ('error' in current) return err(request, current.error)
          if (promptReceiptKey(sessionId, projectParticipant(current.authority)?.userId, requestId) !== key) return unavailable()
          return ok(request, { state: 'accepted' as const, progress })
        }
        const accepted = async (digest: string): Promise<RpcResponse<ResponseValue<'session.promptStatus'>>> => {
          if (!confirmInput) return ok(request, { state: 'accepted' as const })
          signal?.throwIfAborted()
          const current = await authorizeSession(sessionId, 'read')
          if ('error' in current) return err(request, current.error)
          const actor = projectParticipant(current.authority)?.userId
          if (promptReceiptKey(sessionId, actor, requestId) !== key) return unavailable()
          return ok(request, { state: 'accepted' as const, inputProof: promptFingerprint(promptProofJson(requestId, digest)) })
        }
        try {
          const attached = ctx.sessions.get(sessionId)
          if (attached !== undefined) {
            const state = ctx.get('sessionProjections')?.stateOf(attached, 'acceptedPromptReceipts')
            if (state === undefined) return unavailable()
            const marker = promptReceipt(state, key)
            if (marker === undefined) return ok(request, { state: 'unknown' as const })
            if (!await confirmPromptReceipt(attached, key, signal)) return unavailable()
            return await accepted(marker.digest)
          }
          const persistence = ctx.get('sessionPersistence')
          if (persistence === undefined) return unavailable()
          const timeout = defaults.promptReceiptLookupTimeoutMs ?? DEFAULT_PROMPT_RECEIPT_LOOKUP_TIMEOUT_MS
          const deadline = performance.now() + timeout
          const scanSignal = AbortSignal.any([catalogLifetime.signal, signal ?? catalogLifetime.signal, AbortSignal.timeout(timeout)])
          let cursor: import('@deepseek-ai/dsh-session-persistence').SessionPersistenceReadCursor | undefined
          do {
            scanSignal.throwIfAborted()
            if (performance.now() >= deadline) return unavailable()
            const page = await persistence.readPage(sessionId, { direction: 'older', ...(cursor === undefined ? {} : { cursor }) }, scanSignal)
            scanSignal.throwIfAborted()
            for (const event of page.events) {
              const marker = admittedPrompts(event).find(item => item.key === key)
              if (marker) return await accepted(marker.digest)
            }
            if (page.hasMore && (page.nextCursor === undefined || page.nextCursor === cursor)) return unavailable()
            cursor = page.hasMore ? page.nextCursor : undefined
          } while (cursor !== undefined)
          return ok(request, { state: 'unknown' as const })
        } catch {
          if (signal?.aborted) return err(request, { code: 'cancelled', message: 'Receipt lookup was cancelled.', details: {} })
          return unavailable()
        }
      },

      async attachment(request) {
        const { sessionId, attachmentId } = request.payload
        const authorized = await authorizeSession(sessionId, 'read')
        if ('error' in authorized) return err(request, authorized.error)
        let state: SessionReadState
        try {
          state = await readSessionState(sessionId)
        } catch (error: unknown) {
          if (error instanceof SessionNotFound) {
            return err(request, {
              code: 'session-not-found',
              message: error.message,
              details: { sessionId },
            })
          }
          ctx.logger.warn('Could not check access to the attachment.', error)
          return err(request, {
            code: 'internal',
            message: 'Could not check access to the attachment.',
            details: {},
          })
        }
        const ref = referencedImage(state.events, String(attachmentId))
        if (ref === undefined) {
          return err(request, {
            code: 'attachment-error',
            message: 'Image is not referenced by this session.',
            details: { reason: 'ATTACHMENT_NOT_REFERENCED' },
          })
        }
        try {
          const stored = await ctx.attachments.readImage(ref)
          return ok(request, {
            attachment: stored.ref,
            data: Buffer.from(stored.data).toString('base64'),
          })
        } catch (error: unknown) {
          if (error instanceof AttachmentError) {
            return err(request, {
              code: 'attachment-error',
              message: error.message,
              details: { reason: error.code },
            })
          }
          return err(request, {
            code: 'internal',
            message: 'Unable to read image attachment.',
            details: {},
          })
        }
      },

      async activate(request) {
        const { sessionId } = request.payload
        const authorized = await authorizeSession(sessionId, 'write')
        if ('error' in authorized) return err(request, authorized.error)
        const archived = archivedInputError(sessionId)
        if (archived !== undefined) return err(request, archived)
        // Presentation is the open-intent boundary: a rendered conversation
        // publishes the live Agent while ambient scope reads stay cold.
        const found = await agentFor(sessionId)
        if ('error' in found) return err(request, found.error)
        return ok(request, { accepted: true as const })
      },

      async updateQueue(request) {
        const { sessionId, itemId, action } = request.payload
        const authorized = await authorizeSession(sessionId, 'write')
        if ('error' in authorized) return err(request, authorized.error)
        if (action.kind === 'edit' && action.content.some(block => block.type !== 'text')) {
          return err(request, {
            code: 'attachment-error',
            message: 'queue edits accept text content only',
            details: { reason: 'QUEUE_EDIT_NON_TEXT' },
          })
        }
        if (action.kind === 'edit' && !hasPromptContent(action.content)) {
          return err(request, {
            code: 'bad-request',
            message: 'queue edit content must include non-whitespace text',
            details: { issues: [] },
          })
        }
        // Edit and steer admit input; removal stays allowed so queued work
        // can still be released from an archived session.
        if (action.kind !== 'remove') {
          const archived = archivedInputError(sessionId)
          if (archived !== undefined) return err(request, archived)
        }
        let agent = ctx.agents.get(sessionId)
        if (agent === undefined) {
          // A restored Session's pending Inbox rows live in its durable
          // projection, so the shared resolver rebuilds the Agent before the
          // row can be read or mutated. Without a persistence backend no
          // restored row can exist, so the command answers the same not-found
          // shape as a missing Session.
          const found = ctx.get('sessionPersistence') === undefined
            ? undefined
            : await agentFor(sessionId)
          if (found === undefined || 'error' in found) {
            if (found !== undefined && found.error.code !== 'session-not-found') {
              return err(request, found.error)
            }
            return err(request, {
              code: 'queue-item-not-found',
              message: 'queued item is no longer pending',
              details: { itemId },
            })
          }
          agent = found.agent
        }
        if (hasSubagentOwner(agent.session, agent)) {
          const identity = ctx.get('sessionProjections')?.snapshot(agent.session).values.subagent
          if (identity?.mode !== 'continuable' || !agent.session.isOwnSeq(identity.seq)) {
            return err(request, subagentOwnershipError(sessionId))
          }
        }
        const target = agent.inbox.nextTurn.some(message => message.id === itemId)
          ? 'next-turn'
          : agent.inbox.nextStep.some(message => message.id === itemId) ? 'next-step' : undefined
        const message = target === undefined
          ? undefined
          : (target === 'next-turn' ? agent.inbox.nextTurn : agent.inbox.nextStep)
            .find(candidate => candidate.id === itemId)
        if (target === undefined || message === undefined) {
          return err(request, {
            code: 'queue-item-not-found',
            message: 'queued item is no longer pending',
            details: { itemId },
          })
        }
        if (action.kind === 'edit' && message.source.kind === 'user' && 'documents' in message.source
          && Array.isArray(message.source.documents) && message.source.documents.length > 0) {
          return err(request, {
            code: 'document-error',
            message: 'Queue edits cannot replace a message with attached documents.',
            details: { reason: 'QUEUE_EDIT_DOCUMENTS' },
          })
        }
        if (action.kind === 'steer' && (target !== 'next-turn' || agent.status !== 'running')) {
          return err(request, {
            code: 'steer-unavailable',
            message: 'current turn no longer accepts steering',
            details: { itemId },
          })
        }
        if (action.kind !== 'remove') {
          try { await assertLiveSshAdmission(agent) } catch (error: unknown) {
            const sshError = sshRpcError(error, 'session.updateQueue')
            if (sshError !== undefined) return err(request, sshError)
            throw error
          }
        }
        let replacement = action.kind === 'edit'
          ? freezeMessage({ ...message, content: action.content }) : message
        const execution = executionAuthorityOf(ctx)
        if (action.kind !== 'remove' && execution !== undefined) {
          replacement = await execution.stamp(agent.session, replacement)
        }
        if (action.kind !== 'remove') {
          const archived = archivedInputError(sessionId)
          if (archived !== undefined) return err(request, archived)
        }
        const current = (target === 'next-turn' ? agent.inbox.nextTurn : agent.inbox.nextStep)
          .find(candidate => candidate.id === itemId)
        if (current !== message || (action.kind === 'steer' && agent.status !== 'running')) {
          return err(request, { code: 'queue-item-not-found', message: 'queued item changed before the update completed', details: { itemId } })
        }
        if (action.kind === 'edit') {
          agent.inbox.replace(itemId, replacement)
        } else {
          agent.inbox.remove(itemId)
          if (action.kind === 'steer') agent.steer(replacement)
        }
        return ok(request, { accepted: true as const })
      },

      async cancel(request) {
        const { sessionId } = request.payload
        const authorized = await authorizeSession(sessionId, 'write')
        if ('error' in authorized) return err(request, authorized.error)
        const agent = ctx.agents.get(sessionId)
        if (agent === undefined) {
          return err(request, {
            code: 'session-not-found',
            message: `session "${sessionId}" not found (not attached)`,
            details: { sessionId },
          })
        }
        if (hasSubagentOwner(agent.session, agent)) {
          return err(request, subagentOwnershipError(sessionId))
        }
        agent.cancel({ kind: 'user' }, { keepInbox: true })
        return ok(request, { accepted: true as const })
      },
    },

    subagents: {
      async history(request, signal) {
        const {
          parentSessionId, childSessionId, mode, toolCallId, beforeSeq, maxMessages, detail,
        } = request.payload
        const reply = (value: HistoryValue) => {
          const restriction = ctx.get('agentExecutionAdmission')?.restriction(childSessionId)
          const page = sampleTurnClock(value)
          return ok(request, restriction === undefined ? page : { ...page, executionRestriction: restriction.code })
        }
        if (signal?.aborted) {
          return err(request, { code: 'cancelled', message: 'subagent history read was cancelled', details: {} })
        }
        const parentAccess = await authorizeSession(parentSessionId, 'read')
        if ('error' in parentAccess) return err(request, parentAccess.error)
        const childAccess = await authorizeSession(childSessionId, 'read', parentAccess.authority)
        if ('error' in childAccess) return err(request, childAccess.error)
        if (signal?.aborted) {
          return err(request, { code: 'cancelled', message: 'subagent history read was cancelled', details: {} })
        }
        const verified = await catalogChild(ctx, {
          parentSessionId, childSessionId, mode,
        }, signal)
        if (verified.error !== undefined) return err(request, verified.error)
        // The generic-history data plane: an attached child serves its
        // in-memory snapshot; a cold child uses one bounded persistence page.
        let detachedBaseline: SessionProjectionsBlock | undefined
        let source: HistorySource
        try {
          if (toolCallId !== undefined) return reply(await callHistoryFor(childSessionId, toolCallId, signal, parentSessionId))
          source = await historySourceFor(childSessionId, {
            ...(beforeSeq === undefined ? {} : { beforeSeq }),
            ...(maxMessages === undefined ? {} : { maxMessages }),
          }, signal)
          detachedBaseline = beforeSeq === undefined ? await coldHistoryBaseline(source, signal) : undefined
        } catch (error: unknown) {
          if (signal?.aborted) {
            return err(request, {
              code: 'cancelled',
              message: 'subagent history read was cancelled',
              details: {},
            })
          }
          if (error instanceof SessionNotFound) {
            return err(request, {
              code: 'subagent-not-found',
              message: 'subagent disappeared during history read',
              details: { parentSessionId, childSessionId },
            })
          }
          const persistenceError = asHistoryPersistenceError(error)
          if (persistenceError !== undefined) {
            if (persistenceError.code === 'aborted') {
              return err(request, { code: 'cancelled', message: 'subagent history read was cancelled', details: {} })
            }
            const message = historyPersistenceMessage('subagent history', persistenceError.code)
            ctx.logger.warn(`subagent.history: ${persistenceError.code} for ${childSessionId}: ${persistenceError.message}`)
            return err(request, { code: 'internal', message, details: {} })
          }
          ctx.logger.warn(`subagent.history: detached read failed for ${childSessionId}: ${String(error)}`)
          return err(request, {
            code: 'internal',
            message: 'subagent history is temporarily unavailable; retry later',
            details: {},
          })
        }
        if (signal?.aborted) {
          return err(request, {
            code: 'cancelled',
            message: 'subagent history read was cancelled',
            details: {},
          })
        }
        const attached = source.kind === 'attached' ? source.session : undefined
        const header = source.kind === 'attached' ? source.session.header : source.header
        const events = historySourceEvents(source)
        const projections = beforeSeq === undefined
          ? subagentHistoryProjections(ctx, childSessionId, () => source.kind === 'attached'
            ? projectionsFor(ctx, source.session, events, detail)
            : source.bounded
              ? detachedBaseline ?? listProjectionsFor(ctx, source.header, undefined, true)
              : detachedProjectionsFor(ctx, source.header, source.inheritedEventCount, source.events))
          : undefined
        if (header.parentSession !== parentSessionId) {
          return err(request, {
            code: 'subagent-unauthorized',
            message: 'subagent parent changed during history read',
            details: { childSessionId },
          })
        }
        // A cold child cannot be resumed just to render cards. Resolve its
        // recorded standing preset instead; an attached child may use its
        // already-published Agent scope so child-local presenters (for
        // example `report`) remain visible without activating anything.
        await using scope = await presenterScopeFor(childSessionId, { header, events }, {
          lookupLiveAgent: attached !== undefined,
        })
        if (signal?.aborted) {
          return err(request, {
            code: 'cancelled',
            message: 'subagent history read was cancelled',
            details: {},
          })
        }
        const page = historyPage(ctx, events, beforeSeq, maxMessages, scope?.key)
        return reply(historyValue({
          events: page.events,
          hasMore: page.hasMore || (source.kind === 'detached' && source.hasMore),
        }, detail, projections))
      },

    },

    workspace: {
      async list(request) {
        const captured = captureCollaboration('read')
        if ('error' in captured) return err(request, captured.error)
        try {
          const allWorkspaces = ctx.workspaceRegistry.list().map(workspace => workspaceView(workspace))
          const pathChecked = await Promise.all(allWorkspaces.map(async (workspace) => {
            try {
              await resolveProjectPath(workspace.path, captured.authority)
              return workspace
            } catch (error: unknown) {
              if (error instanceof CollaborationError && error.code === 'forbidden') return undefined
              throw error
            }
          }))
          const allowedWorkspaces = pathChecked.filter((item): item is WorkspaceView => item !== undefined)
          // Capture archive snapshot + pinned ids before the single batched
          // authorization round-trip so archiveRevision pairs with the exact
          // filtered id set.
          const archiveSnapshot = ctx.workspaceRegistry.archiveSnapshot()
          const pinnedIds = [...ctx.workspaceRegistry.pinnedSessionIds]
          if (captured.authority === undefined) {
            return ok(request, {
              items: allowedWorkspaces,
              archivedSessionIds: [...archiveSnapshot.archivedSessionIds],
              pinnedSessionIds: pinnedIds,
              archiveRevision: archiveSnapshot.revision,
            })
          }
          const candidateIds = new Set<SessionId>()
          for (const workspace of allowedWorkspaces) {
            for (const id of workspace.sessionIds) candidateIds.add(id)
          }
          for (const id of archiveSnapshot.archivedSessionIds) candidateIds.add(id)
          for (const id of pinnedIds) candidateIds.add(id)
          const readable = candidateIds.size === 0
            ? new Set<SessionId>()
            : await captured.authority.readableSessionIds([...candidateIds])
          const isShared = captured.authority.participant.share !== undefined
          return ok(request, {
            items: allowedWorkspaces.map(workspace => ({
              ...workspace,
              sessionIds: workspace.sessionIds.filter(sessionId => readable.has(sessionId)),
            })).filter(workspace => !isShared || workspace.sessionIds.length > 0),
            archivedSessionIds: archiveSnapshot.archivedSessionIds.filter(sessionId => readable.has(sessionId)),
            pinnedSessionIds: pinnedIds.filter(sessionId => readable.has(sessionId)),
            archiveRevision: archiveSnapshot.revision,
          })
        } catch (error: unknown) {
          return err(request, collaborationRefusal(error, 'read'))
        }
      },

      async create(request) {
        const scope = authorizeScopeWrite()
        if ('error' in scope) return err(request, scope.error)
        let { path } = request.payload
        try {
          path = await resolveProjectPath(path, scope.authority)
        } catch (error: unknown) {
          return err(request, collaborationRefusal(error, 'write'))
        }
        try {
          const { workspace, created } = await ensureWorkspace(path)
          const visible = await readableWorkspaceView(workspaceView(workspace), scope.authority)
          if (visible === undefined) throw new CollaborationError('forbidden')
          return ok(request, { workspace: visible, created })
        } catch (error: unknown) {
          if (error instanceof CollaborationError) {
            return err(request, collaborationRefusal(error, 'write'))
          }
          // The registry rejects a path that does not resolve to an existing
          // directory (provider missing-path / not-a-directory) — the business
          // error of the typed-path flow, surfaced as a validation failure.
          return err(request, {
            code: 'workspace-invalid-path',
            message: `cannot create a workspace at "${path}": ${error instanceof Error ? error.message : String(error)}`,
            details: { path },
          })
        }
      },

      async rename(request) {
        const scope = authorizeScopeWrite()
        if ('error' in scope) return err(request, scope.error)
        const { payload } = request
        const workspace = ctx.workspaceRegistry.get(brandWorkspaceId(payload.workspaceId))
        if (workspace === undefined) return workspaceNotFound(request, payload.workspaceId)
        try {
          await resolveProjectPath(workspace.path, scope.authority)
        } catch (error: unknown) {
          return err(request, collaborationRefusal(error, 'write'))
        }
        const title = payload.title.trim()
        // Uniqueness AND the same-title no-op both ride the create chain so
        // they observe the state left by earlier queued renames — checked
        // up front, a queued A→A could report success while an earlier A→B
        // still lands afterwards.
        const operation = workspaceCreationChain.then(async () => {
          if (title === workspace.title) return
          if (ctx.workspaceRegistry.list().some(other => other.id !== workspace.id && other.title === title)) {
            throw new WorkspaceNameConflictError(title)
          }
          await workspace.setTitle(title)
        })
        workspaceCreationChain = operation.then(() => undefined, () => undefined)
        try {
          await operation
        } catch (error: unknown) {
          if (error instanceof WorkspaceNameConflictError) {
            return err(request, {
              code: 'workspace-name-conflict',
              message: error.message,
              details: { name: error.workspaceName },
            })
          }
          throw error
        }
        try {
          const visible = await readableWorkspaceView(workspaceView(workspace), scope.authority)
          if (visible === undefined) throw new CollaborationError('forbidden')
          return ok(request, { workspace: visible })
        } catch (error: unknown) {
          return err(request, collaborationRefusal(error, 'read'))
        }
      },

      async delete(request) {
        const scope = authorizeScopeWrite()
        if ('error' in scope) return err(request, scope.error)
        const { workspaceId } = request.payload
        const workspace = ctx.workspaceRegistry.get(brandWorkspaceId(workspaceId))
        if (workspace === undefined) return workspaceNotFound(request, workspaceId)
        try {
          await resolveProjectPath(workspace.path, scope.authority)
        } catch (error: unknown) {
          return err(request, collaborationRefusal(error, 'write'))
        }
        const operation = workspaceCreationChain.then(() =>
          ctx.workspaceRegistry.delete(brandWorkspaceId(workspaceId)))
        workspaceCreationChain = operation.then(() => undefined, () => undefined)
        if (!await operation) return workspaceNotFound(request, workspaceId)
        return ok(request, { deleted: true as const })
      },

      async insertBefore(request) {
        const scope = authorizeScopeWrite()
        if ('error' in scope) return err(request, scope.error)
        const { workspaceId, beforeWorkspaceId } = request.payload
        const workspace = ctx.workspaceRegistry.get(brandWorkspaceId(workspaceId))
        if (workspace === undefined) return workspaceNotFound(request, workspaceId)
        const before = beforeWorkspaceId === undefined
          ? undefined
          : ctx.workspaceRegistry.get(brandWorkspaceId(beforeWorkspaceId))
        if (beforeWorkspaceId !== undefined && before === undefined) return workspaceNotFound(request, beforeWorkspaceId)
        try {
          await Promise.all([
            resolveProjectPath(workspace.path, scope.authority),
            ...(before === undefined ? [] : [resolveProjectPath(before.path, scope.authority)]),
          ])
        } catch (error: unknown) {
          return err(request, collaborationRefusal(error, 'write'))
        }
        try {
          const workspaceIds = await ctx.workspaceRegistry.insertBefore(
            brandWorkspaceId(workspaceId),
            beforeWorkspaceId === undefined ? undefined : brandWorkspaceId(beforeWorkspaceId),
          )
          return ok(request, {
            workspaceIds: await readableWorkspaceOrder(workspaceIds, scope.authority),
          })
        } catch (error: unknown) {
          if (!(error instanceof WorkspaceOrderInvalidError)) throw error
          return workspaceNotFound(request, error.workspaceId)
        }
      },

      async insertSessionBefore(request) {
        const { payload } = request
        const authorized = await authorizeSession(payload.sessionId, 'write')
        if ('error' in authorized) return err(request, authorized.error)
        const sharedMoveRefusal = rejectShared(authorized.authority, 'write', payload.sessionId)
        if (sharedMoveRefusal !== undefined) return err(request, sharedMoveRefusal)
        if (payload.beforeSessionId !== undefined) {
          const before = await authorizeSession(payload.beforeSessionId, 'read', authorized.authority)
          if ('error' in before) return err(request, before.error)
        }
        const workspace = ctx.workspaceRegistry.get(brandWorkspaceId(payload.workspaceId))
        if (workspace === undefined) return workspaceNotFound(request, payload.workspaceId)
        try {
          await resolveProjectPath(workspace.path, authorized.authority)
        } catch (error: unknown) {
          return err(request, collaborationRefusal(error, 'write', payload.sessionId))
        }
        try {
          await workspace.insertSessionBefore(payload.sessionId, payload.beforeSessionId)
        } catch (error: unknown) {
          // Only the entity's unaccounted-id rejection is the business code;
          // storage/durability failures propagate as internal errors.
          if (!(error instanceof WorkspaceMoveInvalidError)) throw error
          return err(request, {
            code: 'workspace-move-invalid',
            message: error.message,
            details: {
              workspaceId: payload.workspaceId,
              sessionId: payload.sessionId,
              ...payload.beforeSessionId === undefined ? {} : { beforeSessionId: payload.beforeSessionId },
            },
          })
        }
        try {
          const visible = await readableWorkspaceView(workspaceView(workspace), authorized.authority)
          if (visible === undefined) throw new CollaborationError('forbidden')
          return ok(request, { workspace: visible })
        } catch (error: unknown) {
          return err(request, collaborationRefusal(error, 'read', payload.sessionId))
        }
      },

      async archiveSession(request) {
        const { sessionId, stopActivity } = request.payload
        const authorized = await authorizeSession(sessionId, 'write')
        if ('error' in authorized) return err(request, authorized.error)
        const sharedArchiveRefusal = rejectShared(authorized.authority, 'write', sessionId)
        if (sharedArchiveRefusal !== undefined) return err(request, sharedArchiveRefusal)
        try {
          await ctx.workspaceRegistry.archiveSession(
            sessionId,
            stopActivity === true ? { stopActivity: true } : {},
          )
        } catch (error: unknown) {
          // Only the registry's domain rejections are business codes;
          // storage/durability failures propagate as internal errors.
          if (error instanceof WorkspaceActiveSessionError) {
            return err(request, {
              code: 'session-active',
              message: error.message,
              details: { sessionId, activity: error.activity },
            })
          }
          if (!(error instanceof WorkspaceUnknownSessionError)) throw error
          return err(request, {
            code: 'session-not-found',
            message: error.message,
            details: { sessionId },
          })
        }
        try {
          const archived = await readableArchivedSessionSet(authorized.authority)
          return ok(request, {
            archivedSessionIds: archived.archivedSessionIds,
            archiveRevision: archived.archiveRevision,
          })
        } catch (error: unknown) {
          return err(request, collaborationRefusal(error, 'read', sessionId))
        }
      },

      async unarchiveSession(request) {
        const { sessionId } = request.payload
        const authorized = await authorizeSession(sessionId, 'write')
        if ('error' in authorized) return err(request, authorized.error)
        const sharedUnarchiveRefusal = rejectShared(authorized.authority, 'write', sessionId)
        if (sharedUnarchiveRefusal !== undefined) return err(request, sharedUnarchiveRefusal)
        // Idempotent like the registry operation: an id that is not archived
        // (a lost race with another surface) resolves as a no-op returning the
        // current set, not as an error.
        await ctx.workspaceRegistry.unarchiveSession(sessionId)
        try {
          const archived = await readableArchivedSessionSet(authorized.authority)
          return ok(request, {
            archivedSessionIds: archived.archivedSessionIds,
            archiveRevision: archived.archiveRevision,
          })
        } catch (error: unknown) {
          return err(request, collaborationRefusal(error, 'read', sessionId))
        }
      },

      async pinSession(request) {
        const { sessionId } = request.payload
        const authorized = await authorizeSession(sessionId, 'write')
        if ('error' in authorized) return err(request, authorized.error)
        const sharedPinRefusal = rejectShared(authorized.authority, 'write', sessionId)
        if (sharedPinRefusal !== undefined) return err(request, sharedPinRefusal)
        try {
          await ctx.workspaceRegistry.pinSession(sessionId)
        } catch (error: unknown) {
          if (error instanceof WorkspaceUnknownSessionError) {
            return err(request, {
              code: 'session-not-found',
              message: error.message,
              details: { sessionId },
            })
          }
          if (error instanceof WorkspaceArchivedSessionPinError) {
            return err(request, { code: 'session-archived', message: error.message, details: { sessionId } })
          }
          throw error
        }
        try {
          return ok(request, {
            pinnedSessionIds: await readableSessionList(
              ctx.workspaceRegistry.pinnedSessionIds,
              authorized.authority,
            ),
          })
        } catch (error: unknown) {
          return err(request, collaborationRefusal(error, 'read', sessionId))
        }
      },

      async unpinSession(request) {
        const { sessionId } = request.payload
        const authorized = await authorizeSession(sessionId, 'write')
        if ('error' in authorized) return err(request, authorized.error)
        const sharedUnpinRefusal = rejectShared(authorized.authority, 'write', sessionId)
        if (sharedUnpinRefusal !== undefined) return err(request, sharedUnpinRefusal)
        await ctx.workspaceRegistry.unpinSession(sessionId)
        try {
          return ok(request, {
            pinnedSessionIds: await readableSessionList(
              ctx.workspaceRegistry.pinnedSessionIds,
              authorized.authority,
            ),
          })
        } catch (error: unknown) {
          return err(request, collaborationRefusal(error, 'read', sessionId))
        }
      },
    },

    jobs: {
      async output(request) {
        const { sessionId, jobId, from } = request.payload
        if (sessionId === undefined) {
          // An unowned job is observable by any authenticated principal except single-session shares.
          const captured = captureCollaboration('read')
          if ('error' in captured) return err(request, captured.error)
          const sharedJobRefusal = rejectShared(captured.authority, 'read')
          if (sharedJobRefusal !== undefined) return err(request, sharedJobRefusal)
        } else {
          const authorized = await authorizeSession(sessionId, 'read')
          if ('error' in authorized) return err(request, authorized.error)
        }
        const jobs = ctx.get('jobs')
        if (jobs === undefined) {
          return err(request, { code: 'internal', message: 'no job registry is composed', details: {} })
        }
        try {
          const job = jobs.get(jobId, sessionId)
          const read = jobs.readAt(jobId, from ?? job.output.earliest, sessionId)
          return ok(request, {
            job: jobView(job),
            output: {
              total: job.output.total,
              earliest: job.output.earliest,
              ...job.output.spillPaths === undefined ? {} : { spillPaths: [...job.output.spillPaths] },
            },
            chunks: read.chunks.map(chunk => ({ ...chunk })),
            next: read.next,
            ...read.lossy ? { lossy: true as const } : {},
          })
        } catch (error: unknown) {
          // `unknown job` and `belongs to another session` both mean this
          // session's list carries no row under that id; the client renders
          // one story. The schema bounds `from`, so the registry's offset
          // rejection cannot reach here.
          return err(request, {
            code: 'job-not-found',
            message: error instanceof Error ? error.message : String(error),
            details: sessionId === undefined ? { jobId } : { sessionId, jobId },
          })
        }
      },

      async kill(request) {
        const { sessionId, jobId } = request.payload
        const authorized = await authorizeSession(sessionId, 'write')
        if ('error' in authorized) return err(request, authorized.error)
        const jobs = ctx.get('jobs')
        if (jobs === undefined) {
          return err(request, { code: 'internal', message: 'no job registry is composed', details: {} })
        }
        try {
          jobs.get(jobId, sessionId)
        } catch (error: unknown) {
          return err(request, {
            code: 'job-not-found',
            message: error instanceof Error ? error.message : String(error),
            details: { sessionId, jobId },
          })
        }
        // Same synchronous span as the lookup, so nothing can remove the job
        // in between — and a producer-cancel throw propagates per the
        // registry contract (job state unchanged) instead of masquerading as
        // job-not-found.
        const outcome = jobs.kill(jobId, sessionId, 'cancelled by the user')
        return ok(request, { outcome })
      },
    },

    host: {
      async describe(request) {
        const captured = captureCollaboration('read')
        if ('error' in captured) return err(request, captured.error)
        const projectScope = captured.authority?.participant.scope.kind === 'project'
        const restrictedOpen = projectScope || captured.authority?.participant.share !== undefined
        const attached = ctx.agents.list().map(agent => agent.id)
        let attachedSessions: number
        try {
          attachedSessions = (await readableSessionList(attached, captured.authority)).length
        } catch (error: unknown) {
          return err(request, collaborationRefusal(error, 'read'))
        }
        const selection = defaults.defaultModelSelection()
        const gatewayRuntime = ctx.get('gatewayRuntime', false) as GatewayRuntimeIdentityReader | undefined
        const runtimeIdentity = gatewayRuntime?.identity
        const desktopUnavailable = computerUseUnavailableReason(ctx)
        return ok(request, {
          version: packageManifest.version,
          // Same source as session.create's fallback: the UI's default project
          // must match where an unspecified-cwd session actually lands.
          cwd: defaults.cwd,
          // Read live for the same reason: this is what the NEXT session will
          // start from, so a saved default has to be what it reports.
          provider: selection.provider,
          model: selection.model,
          attachedSessions,
          home: homedir(),
          canOpenPath: !restrictedOpen && canOpenPaths(),
          fileManager: !restrictedOpen && canOpenPaths() ? nativeFileManager() : null,
          executionAuthorityRequired: ctx.get('executionAuthorityRequired') === true,
          ...(desktopUnavailable === undefined ? {} : { computerUseUnavailableReason: desktopUnavailable }),
          runtimeTarget: {
            ...(runtimeIdentity?.kind === 'project'
              ? { kind: 'project' as const, projectId: runtimeIdentity.id } : { kind: 'personal' as const }),
            ...(runtimeIdentity?.runtimeId === undefined ? {} : { runtimeId: runtimeIdentity.runtimeId }),
            ...(gatewayRuntime?.nodeId === undefined ? {} : { nodeId: gatewayRuntime.nodeId }),
          },
          ...(ctx.get('fs') === undefined ? {} : { workspaceFiles: {
            maxBytes: defaults.workspaceFileMaxBytes ?? DEFAULT_WORKSPACE_FILE_MAX_BYTES,
            maxLines: defaults.workspaceFileMaxLines ?? DEFAULT_WORKSPACE_FILE_MAX_LINES,
            maxEntries: defaults.workspaceFileMaxEntries ?? DEFAULT_WORKSPACE_FILE_MAX_ENTRIES,
            maxResources: defaults.workspaceFileMaxResources ?? DEFAULT_WORKSPACE_FILE_MAX_RESOURCES,
          } }),
        })
      },

      async pickDirectory(request, signal) {
        const captured = captureCollaboration('read')
        if ('error' in captured) return err(request, captured.error)
        if (captured.authority?.participant.scope.kind === 'project' || captured.authority?.participant.share !== undefined) {
          return err(request, collaborationRefusal(new CollaborationError('forbidden'), 'read'))
        }
        const capability = ctx.directoryPicker.capability()
        if (capability.kind !== 'native') {
          return err(request, {
            code: 'directory-picker-unavailable',
            message: `host.pickDirectory needs the native capability; the composed picker serves "${capability.kind}"`,
            details: { capability: capability.kind },
          })
        }
        try {
          const path = await capability.pick(signal)
          return ok(request, { path })
        } catch (error: unknown) {
          if (signal.aborted) {
            return err(request, {
              code: 'cancelled',
              message: 'directory picker was aborted',
              details: {},
            })
          }
          ctx.logger.warn('Could not open the directory picker.', error)
          return err(request, {
            code: 'internal',
            message: 'Could not open the directory picker.',
            details: {},
          })
        }
      },

      async listDirectory(request, signal) {
        const captured = captureCollaboration('read')
        if ('error' in captured) return err(request, captured.error)
        const sharedDirRefusal = rejectShared(captured.authority, 'read')
        if (sharedDirRefusal !== undefined) return err(request, sharedDirRefusal)
        const capability = ctx.directoryPicker.capability()
        if (capability.kind !== 'browse') {
          return err(request, {
            code: 'directory-picker-unavailable',
            message: `host.listDirectory needs the browse capability; the composed picker serves "${capability.kind}"`,
            details: { capability: capability.kind },
          })
        }
        try {
          const requestedPath = request.payload.path
            ?? (captured.authority?.participant.scope.kind === 'project' ? defaults.cwd : undefined)
          const path = requestedPath === undefined
            ? undefined
            : await resolveProjectPath(requestedPath, captured.authority)
          // The carrier's signal follows the caller: a disconnect or timeout
          // stops the backend's directory scan instead of outliving it.
          return ok(request, await capability.list(path, signal))
        } catch (error: unknown) {
          if (error instanceof CollaborationError) {
            return err(request, collaborationRefusal(error, 'read'))
          }
          // An abort is the caller's own timeout/disconnect, not a server
          // failure — same code pickDirectory and command.execute report.
          if (signal.aborted) {
            return err(request, { code: 'cancelled', message: 'directory listing was aborted', details: {} })
          }
          return err(request, directoryError(error))
        }
      },

      async createDirectory(request) {
        const scope = authorizeScopeWrite()
        if ('error' in scope) return err(request, scope.error)
        const capability = ctx.directoryPicker.capability()
        if (capability.kind !== 'browse') {
          return err(request, {
            code: 'directory-picker-unavailable',
            message: `host.createDirectory needs the browse capability; the composed picker serves "${capability.kind}"`,
            details: { capability: capability.kind },
          })
        }
        try {
          const path = await resolveProjectPath(request.payload.path, scope.authority)
          return ok(request, { path: await capability.createDirectory(path, request.payload.name) })
        } catch (error: unknown) {
          if (error instanceof CollaborationError) {
            return err(request, collaborationRefusal(error, 'write'))
          }
          return err(request, directoryError(error))
        }
      },

      async openPath(request, signal) {
        const authorized = authorizePersonalConfiguration()
        if (authorized.error !== undefined) return err(request, authorized.error)
        const verified = await verifyDesktopPath(ctx, defaults.cwd, request.payload.path, request.payload.action === 'reveal', signal)
        if ('error' in verified) return err(request, verified.error)
        if (verified.directory && request.payload.action !== 'reveal') {
          if (request.payload.application !== undefined) return err(request, { code: 'bad-request', message: 'Directories open in the file manager.', details: { issues: [] } })
          return openTarget(request, verified.verified, signal, defaults.openDirectory ?? openNativeDirectory)
        }
        return openPath(request, verified.verified, signal, request.payload.action, request.payload.application, verified.document)
      },

      async fileApplications(request, signal) {
        const authorized = authorizePersonalConfiguration()
        if (authorized.error !== undefined) return err(request, authorized.error)
        try {
          if (!canOpenPaths()) return ok(request, { applications: [] })
          const verified = await verifyDesktopPath(ctx, defaults.cwd, request.payload.path, false, signal)
          if ('error' in verified) return err(request, verified.error)
          if (verified.directory || !canOpenPaths()) return ok(request, { applications: [] })
          const applications = defaults.fileApplications !== undefined
            ? await defaults.fileApplications(verified.verified, signal)
            : await nativeFileApplications(verified.verified, signal)
          return ok(request, { applications: [...applications] })
        } catch (error: unknown) {
          if (signal.aborted) {
            return err(request, {
              code: 'cancelled',
              message: 'file application query was aborted',
              details: {},
            })
          }
          ctx.logger.warn('Could not list file applications.', error)
          return err(request, {
            code: 'internal',
            message: 'Could not list file applications.',
            details: {},
          })
        }
      },
    },

    agentPresets: {
      // Authoring is privileged (see PRIVILEGED_METHODS in dsh-client-connection):
      // a composition names the plugins a session runs, and openDocument manages
      // the roster and drives the host desktop.
      async openDocument(request, signal) {
        const authorized = authorizePersonalConfiguration()
        if (authorized.error !== undefined) return err(request, authorized.error)
        const { agentPreset } = request.payload
        const presets = ctx.get('agentPresets')
        if (presets === undefined) return err(request, noRoster(agentPreset))
        try {
          const preset = await presets.resolve(agentPreset)
          // Same line as copy/remove draw: the shipped install is not the
          // user's to manage, and pointing an editor into it invites edits an
          // upgrade will silently overwrite. A declared preset has no
          // directory at all — its composition lives in code.
          if (preset.trust !== 'user' || preset.path === undefined) {
            throw new PresetNotWritableError(preset.id, preset.path === undefined
              ? 'it is declared by a plugin'
              : 'it ships with the deployment')
          }
          // The id resolved against the Host's own roots is what selects the
          // directory — no browser payload carries a path in either direction
          // unless the deployment has no opener to hand it to.
          const directory = dirname(preset.path)
          if (!canOpenPaths()) return ok(request, { opened: false as const, path: directory })
          return await openPath(request, directory, signal, undefined, undefined)
        } catch (error: unknown) {
          return err(request, presetError(agentPreset, error))
        }
      },
    },


    skills: {
      async list(request, signal) {
        const view = await skillViewFor(request.payload.sessionId, signal)
        if ('error' in view) return err(request, view.error)
        try {
          await using _scope = view.lease
          const skills = (await view.registry.list(view.options)).filter(isUserInvocable)
          return ok(request, {
            skills: skills.map(skill => ({
              name: skill.name,
              description: skill.description,
              ...skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse },
              modelInvocable: skill.invocation.modelInvocable,
            })),
          })
        } catch (error: unknown) {
          if (signal?.aborted === true) return err(request, { code: 'cancelled', message: 'Skill listing was cancelled.', details: {} })
          ctx.logger.warn('Could not list skills.', error)
          return err(request, { code: 'internal', message: 'Could not list skills.', details: {} })
        }
      },
      async get(request, signal) {
        const view = await skillViewFor(request.payload.sessionId, signal)
        if ('error' in view) return err(request, view.error)
        try {
          await using _scope = view.lease
          const visible = (await view.registry.list(view.options))
            .some(skill => skill.name === request.payload.name && isUserInvocable(skill))
          if (!visible) return ok(request, {})
          const skill = await view.registry.get(request.payload.name, view.options)
          if (skill === undefined || !isUserInvocable(skill)) return ok(request, {})
          return ok(request, { skill: {
            name: skill.name,
            description: skill.description,
            contentMarkdown: skill.content,
          } })
        } catch (error: unknown) {
          if (signal?.aborted === true) return err(request, { code: 'cancelled', message: 'Skill preview was cancelled.', details: {} })
          ctx.logger.warn('Could not read the skill preview.', error)
          return err(request, { code: 'internal', message: 'Could not read the skill preview.', details: {} })
        }
      },
    },

    settings: {
      async describe(request) {
        const management = await authorizePluginSettings()
        if (management.error !== undefined) return err(request, management.error)
        const captured = management.administrator ? { authority: undefined } : captureCollaboration('read')
        if ('error' in captured) return Promise.resolve(err(request, captured.error))
        const sharedSettingsRefusal = rejectShared(captured.authority, 'read')
        if (sharedSettingsRefusal !== undefined) return Promise.resolve(err(request, sharedSettingsRefusal))
        const projectScope = captured.authority?.participant.scope.kind === 'project'
        const projectManager = captured.authority?.participant.scope.kind === 'project'
          && captured.authority.participant.scope.canManage === true
        const settings = ctx.get('settings')
        if (settings === undefined) return Promise.resolve(err(request, settingsAbsent()))
        const descriptors = settings.describe({ redactSecrets: true })
        const visibleNamespaces = projectScope ? projectVisibleNamespaces(descriptors) : undefined
        const visible = visibleNamespaces === undefined
          ? descriptors
          : descriptors.filter(descriptor => visibleNamespaces.has(String(descriptor.ns)))
        const writable = settings.writable && (!projectScope || projectManager)
        const writableReason = writable
          ? undefined
          : !settings.writable
            ? 'provider' as const
            : projectScope ? 'project' as const : 'provider' as const
        return Promise.resolve(ok(request, {
          writable,
          ...writableReason === undefined ? {} : { writableReason },
          hasDocument: settings.documentPath !== undefined && !projectScope && !management.administrator,
          namespaces: visible.map(descriptor => ({
            ...namespaceView(descriptor, projectScope, projectManager, settings.writable),
            ...(management.administrator && descriptor.owner === 'account' ? { writable: false, writableReason: 'account' as const } : {}),
          })),
        }))
      },
      async openDocument(request, signal) {
        const authorized = authorizePersonalConfiguration()
        if (authorized.error !== undefined) return err(request, authorized.error)
        const settings = ctx.get('settings')
        if (settings === undefined) return err(request, settingsAbsent())
        if (isAborted(signal)) {
          return err(request, {
            code: 'cancelled',
            message: 'settings document open was aborted',
            details: {},
          })
        }
        let path: string | undefined
        try {
          path = await settings.prepareDocument()
        } catch (error: unknown) {
          if (isAborted(signal)) {
            return err(request, {
              code: 'cancelled',
              message: 'settings document preparation was aborted',
              details: {},
            })
          }
          ctx.logger.warn('Could not prepare the Settings document.', error)
          return err(request, {
            code: 'internal',
            message: 'Could not prepare the Settings document.',
            details: {},
          })
        }
        if (path === undefined) {
          return err(request, {
            code: 'internal',
            message: 'settings provider has no local document to open',
            details: {},
          })
        }
        if (isAborted(signal)) {
          return err(request, {
            code: 'cancelled',
            message: 'settings document open was aborted',
            details: {},
          })
        }
        return openTextFile(request, path, signal)
      },
      update: request => settingsWrite(request, request.payload.ns, 'update', request.payload.patch, request.payload.expectedRevision),
      replace: request => settingsWrite(request, request.payload.ns, 'replace', request.payload.section, request.payload.expectedRevision),
      mutate: request => settingsWrite(request, request.payload.ns, 'mutate', request.payload.ops, request.payload.expectedRevision),
    },

    credentials: {
      async describe(request) {
        const captured = captureCollaboration('read')
        if ('error' in captured) return err(request, captured.error)
        const sharedCredsRefusal = rejectShared(captured.authority, 'read')
        if (sharedCredsRefusal !== undefined) return err(request, sharedCredsRefusal)
        const projectScope = captured.authority?.participant.scope.kind === 'project'
        const credentials = ctx.get('credentials')
        if (credentials === undefined) return err(request, credentialsAbsent())
        const configuredRefs = projectScope ? new Set(
          ctx.get('modelProviderConfig')?.snapshot().providers.map(provider => provider.credentialRef),
        ) : undefined
        const entries = await Promise.all(request.payload.refs.map(async (ref) => {
          if (configuredRefs !== undefined && !configuredRefs.has(ref)) {
            return [ref, { configured: false, writable: false }] as const
          }
          const info = await credentials.describe(credentialRef(ref))
          const view: CredentialView = {
            configured: info.configured,
            ...info.source === undefined ? {} : { source: info.source },
            writable: projectScope ? false : info.writable,
          }
          return [ref, view] as const
        }))
        return ok(request, { credentials: Object.fromEntries<CredentialView>(entries) })
      },

      async set(request) {
        const authorized = authorizePersonalConfiguration()
        if (authorized.error !== undefined) return err(request, authorized.error)
        const credentials = ctx.get('credentials')
        if (credentials === undefined) return err(request, credentialsAbsent())
        const { ref, value } = request.payload
        try {
          await credentials.set(credentialRef(ref), value)
        } catch (error: unknown) {
          return err(request, {
            code: 'credential-rejected',
            message: error instanceof Error ? error.message : String(error),
            details: { ref },
          })
        }
        return ok(request, {})
      },

      async unset(request) {
        const authorized = authorizePersonalConfiguration()
        if (authorized.error !== undefined) return err(request, authorized.error)
        const credentials = ctx.get('credentials')
        if (credentials === undefined) return err(request, credentialsAbsent())
        const { ref } = request.payload
        try {
          await credentials.unset(credentialRef(ref))
        } catch (error: unknown) {
          return err(request, {
            code: 'credential-rejected',
            message: error instanceof Error ? error.message : String(error),
            details: { ref },
          })
        }
        return ok(request, {})
      },
    },

    llm: {
      providers(request) {
        const captured = captureCollaboration('read')
        if ('error' in captured) return Promise.resolve(err(request, captured.error))
        const registered = ctx.llm.listProviders()
        const active = new Set(registered.map(provider => provider.id))
        const directory = ctx.llm.listConfigurableProviders()
        const declared = new Set(directory.map(entry => entry.provider))
        const organization = new Set(
          ctx.get('modelProviderConfig')?.snapshot().providers.map(provider => provider.provider) ?? [],
        )
        const managed = new Map(
          ctx.get('modelProviderConfig')?.snapshot().providers.map(provider => [provider.provider, provider]) ?? [],
        )
        const views: ConfigurableProviderView[] = directory.map((entry) => {
          const managedEntry = managed.get(entry.provider)
          return {
            provider: entry.provider,
            displayName: entry.displayName,
            settingsNs: entry.settingsNs,
            settingsPath: [...entry.settingsPath],
            active: active.has(entry.provider),
            management: entry.management
              ?? (managedEntry?.scope === 'project'
                ? 'project'
                : organization.has(entry.provider) ? 'organization' : 'personal'),
            ...entry.declared === undefined ? {} : { declared: entry.declared },
            ...entry.defaultBaseURL === undefined ? {} : { defaultBaseURL: entry.defaultBaseURL },
            ...entry.baseURLEnv === undefined ? {} : { baseURLEnv: [...entry.baseURLEnv] },
            ...entry.nativeAuth === undefined ? {} : { nativeAuth: { env: [...entry.nativeAuth.env], oauth: entry.nativeAuth.oauth } },
            ...(entry.projectId !== undefined
              ? { projectId: entry.projectId }
              : managedEntry?.projectId === undefined ? {} : { projectId: managedEntry.projectId }),
          }
        })
        // Routes registered without a directory declaration still appear —
        // they exist and serve models — just with no settings address. No
        // adapter claimed them, so nothing can say whether they are shipped.
        for (const provider of registered) {
          if (declared.has(provider.id)) continue
          const managedEntry = managed.get(provider.id)
          views.push({
            provider: provider.id,
            displayName: provider.name,
            settingsNs: '',
            settingsPath: [],
            active: true,
            management: managedEntry?.scope === 'project'
              ? 'project'
              : organization.has(provider.id) ? 'organization' : 'external',
            ...(managedEntry?.projectId === undefined ? {} : { projectId: managedEntry.projectId }),
          })
        }
        return Promise.resolve(ok(request, { providers: views }))
      },

      async models(request) {
        const captured = captureCollaboration('read')
        if ('error' in captured) return err(request, captured.error)
        const selected = defaults.defaultModelSelection()
        const catalog = await buildModelCatalog(ctx)
        const visible = catalog.groups.some(group => group.id === selected.provider
          && group.models.some(model => model.id === selected.model))
        return ok(request, {
          ...catalog,
          routableProviders: catalog.groups.map(group => group.id),
          ...visible ? { default: { ...selected } } : {},
        })
      },

      async discoverModels(request, signal) {
        const authorized = authorizePersonalConfiguration()
        if (authorized.error !== undefined) return err(request, authorized.error)
        const { settingsNs, provider, baseURL, api, apiKey } = request.payload
        try {
          const models = await ctx.llm.discoverModels(settingsNs, {
            ...provider === undefined ? {} : { provider },
            ...baseURL === undefined ? {} : { baseURL },
            ...api === undefined ? {} : { api },
            ...apiKey === undefined ? {} : { apiKey },
          }, signal)
          const views: DiscoveredModelView[] = models.map(model => ({
            id: model.id,
            ...model.name === undefined ? {} : { name: model.name },
            ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
            ...model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens },
            ...model.inputModalities === undefined ? {} : { inputModalities: [...model.inputModalities] },
            ...model.reasoning === undefined ? {} : { reasoning: model.reasoning },
            ...model.reasoningEfforts === undefined ? {} : { reasoningEfforts: { ...model.reasoningEfforts } },
          }))
          return ok(request, { models: views })
        } catch (error: unknown) {
          // Every failure here is the user's next move, not a transport fault:
          // a wrong endpoint, a rejected key, or a protocol with no listing all
          // end at the same place — fill the models in by hand. The details
          // repeat only what the caller already sent, never the credential.
          const diagnostic = error instanceof Error ? error.message : String(error)
          const redact = (value: string) => apiKey ? value.replaceAll(apiKey, '[redacted]') : value
          return err(request, {
            code: 'model-discovery-failed',
            message: redact(diagnostic),
            details: { settingsNs: redact(settingsNs), ...baseURL === undefined ? {} : { baseURL: redact(baseURL) } },
          })
        }
      },
    },

    events: {
      mux(_request, signal) {
        const captured = captureCollaboration('read')
        // Captured at subscription time like the collaboration principal:
        // a 'none' connection keeps ordinary mux traffic but never receives
        // answerable or settlement interaction frames.
        const interactions = captureInteractions()
        const authority = 'error' in captured ? undefined : captured.authority
        return startEventStream(signal, authority, async function*(streamSignal): AsyncGenerator<RpcRequest<MuxFrame>, void, unknown> {
          if (streamSignal.aborted) return
          if ('error' in captured) {
            yield frame({ type: 'stream/error', error: captured.error })
            return
          }
          const queue = new FrameQueue<RpcRequest<MuxFrame>>(() => frame({
            type: 'stream/error',
            error: { code: 'internal', message: 'event stream queue limit exceeded', details: {} },
          }))
          const sessions = ctx.sessions.list()
          const initialSessions = sessions.map(session => ({ session, lastSeq: session.seq - 1 }))
          const initialQuestions = [...pendingQuestions.values()]
          const initialApprovals = [...pendingApprovals.values()]
          const subscribed = new Set<SessionId>()
          interface Publication { deliver(): void; release(): void }
          const pendingDeliveries = new Map<SessionId, Publication[]>()
          const initializationDeliveries: Array<Publication & { sessionId: SessionId }> = []
          let stagedItems = 0
          let stagedBytes = 0
          let stagingFailed = false
          const isStagingClosed = (): boolean => stagingFailed || streamSignal.aborted
          const jobs = ctx.get('jobs')
          const openCalls = new Map<SessionId, Map<string, { name: string; args: unknown }>>()
          /** Per-session count of stream frames covered by the pushed baseline. */
          const streamBaseOrdinals = new Map<SessionId, number>()
          let initializing = true
          const fail = createReadStreamFailure(queue, streamErrorFrame)
          const { readable, ensureReadable } = createSessionReadTracker(authority, fail)

          const publishFor = (sessionId: SessionId, deliver: () => void, estimate?: () => number, transient = false): void => {
            if (isStagingClosed()) return
            if (readable.has(sessionId) || authority === undefined) {
              deliver()
              return
            }
            const bytes = estimate?.() ?? 0
            if (stagedItems >= FrameQueue.MAX_ITEMS || stagedBytes + bytes > FrameQueue.MAX_BYTES) {
              stagingFailed = true
              initializationDeliveries.length = 0
              pendingDeliveries.clear()
              queue.fail(frame({ type: 'stream/error', error: { code: 'internal', message: 'event stream admission queue limit exceeded', details: {} } }))
              return
            }
            stagedItems += 1
            stagedBytes += bytes
            const publication = { deliver, release: () => { stagedItems -= 1; stagedBytes -= bytes } }
            if (initializing) {
              initializationDeliveries.push({ sessionId, ...publication })
              return
            }
            const deliveries = pendingDeliveries.get(sessionId)
            if (deliveries !== undefined) {
              deliveries.push(publication)
              return
            }
            const batch = [publication]
            pendingDeliveries.set(sessionId, batch)
            void ensureReadable(sessionId, transient).then((allowed) => {
              if (pendingDeliveries.get(sessionId) !== batch) return
              pendingDeliveries.delete(sessionId)
              for (const item of batch) {
                item.release()
                if (allowed && !streamSignal.aborted) item.deliver()
              }
            })
          }

          const subscription: MuxSubscription = {
            publish(envelope) {
              // Interaction frames stop at the publish boundary: a 'none'
              // subscription never observes the interaction it cannot answer.
              const { payload } = envelope
              if (interactions === 'none' && isInteractionFrame(payload)) return
              if (payload.type === 'approval/requested') {
                const approver = pendingApprovals.get(envelope.rpcId)?.userId
                if (approver !== undefined && approver !== projectParticipant(authority)?.userId) return
              }
              const sessionId = 'sessionId' in payload ? payload.sessionId : undefined
              if (sessionId === undefined) {
                queue.push(envelope)
                return
              }
              const replaceKey = payload.type === 'session/projection' && payload.key === 'contextBreakdown' ? sessionId : undefined
              publishFor(sessionId, () => { queue.push(envelope, replaceKey) }, () => frameBytes(envelope))
            },
            publishAssistant(session, packet, ordinal) {
              publishFor(session.id, () => {
                subscribe(session)
                // The subscription baseline covers earlier frames, including output while the transport was closed.
                if (ordinal > (streamBaseOrdinals.get(session.id) ?? 0)) queue.push(packet)
              }, () => frameBytes(packet), true)
            },
          }

          const pushJobs = (session: Session): void => {
            const views = jobs === undefined ? [] : jobViews(jobs.list(session.id))
            if (views.length > 0) {
              queue.push(frame({ type: 'session/jobs', sessionId: session.id, jobs: views }))
            }
          }

          const subscribe = (session: Session, lastSeq?: number, replayThrough?: number): void => {
            if (subscribed.has(session.id)) return
            subscribed.add(session.id)
            const through = lastSeq ?? session.seq - 1
            // Appends committed before this Session object's session/event
            // emissions could reach a listener — the durable resume marker is
            // the known case — never produce frames of their own. Stream them
            // ahead of the baseline so a window ending at the restored prefix
            // stitches them live instead of repairing the tail through a
            // second history read. Post-construction events stay unframed only
            // for the attach-race callers that pass their own bound; for
            // initial and straggler subscriptions they were delivered to the
            // earlier stream generation (or history covers them), so the
            // replay stops at the constructor window instead of flooding the
            // stream with the session's whole lifecycle.
            const replayEnd = Math.min(through, replayThrough ?? session.firstLiveSeq)
            // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
            for (const event of session.snapshotEvents(session.firstLifecycleSeq)) {
              if (event.seq > replayEnd) break
              publishEvent(session, event)
            }
            const stream = assistantStreams.snapshot(session.id)
            const title = stream.titleEvent
            streamBaseOrdinals.set(session.id, stream.ordinal)
            const serverNow = ctx.agents.get(session.id)?.status === 'running' ? Date.now() : undefined
            subscribeSession(queue, session, lastSeq, stream.baseline, serverNow)
            if (stream.baseline.activeAttempt !== undefined && title?.seq === through && title.seq > replayEnd) {
              publishEvent(session, title)
            }
            pushJobs(session)
          }

          const publishEvent = (session: Session, event: SessionEvent): void => {
            if (event.type === 'tool/call') {
              const data = event.data as ToolCallData
              try {
                let table = openCalls.get(session.id)
                if (table === undefined) openCalls.set(session.id, table = new Map<string, { name: string; args: unknown }>())
                table.set(data.callId, { name: data.name, args: JSON.parse(data.arguments) })
              } catch {
                // Unparseable model arguments: leave the table unset; the result view soft-falls.
              }
            } else if (event.type === 'turn/end') {
              openCalls.delete(session.id)
            }
            const view = viewFor(
              ctx, event,
              // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
              callId => openCalls.get(session.id)?.get(callId) ?? backscanArgs(session.snapshotEvents(), callId),
              ctx.agents.get(session.id),
            )
            queue.push(frame({ type: 'session/event', sessionId: session.id, event, ...view === undefined ? {} : { view } }))
          }

          const disposers = [
            ctx.on('session/event', (session: Session, event: SessionEvent) => {
              publishFor(session.id, () => {
                subscribe(session, event.seq - 1)
                publishEvent(session, event)
              }, () => Buffer.byteLength(JSON.stringify(event)))
            }),
            ctx.on('session/created', (session: Session) => {
              publishFor(session.id, () => {
                // The attach-time bound also covers events appended inside
                // the enter window, which never reached a session/event
                // observer either.
                subscribe(session, session.seq - 1, session.seq - 1)
              })
            }),
            ctx.on('session/disposed', (session: Session) => {
              openCalls.delete(session.id)
              subscribed.delete(session.id)
              readable.delete(session.id)
              for (const item of pendingDeliveries.get(session.id) ?? []) item.release()
              pendingDeliveries.delete(session.id)
              streamBaseOrdinals.delete(session.id)
            }),
            ...jobs === undefined ? [] : [jobs.events.subscribe({ owners: 'all' }, (event) => {
              // Output readers have their own cursor; only lifecycle changes refresh the roster.
              if (event.type === 'output') return
              const owner = event.job.owner
              if (owner !== undefined) {
                publishFor(owner, () => {
                  queue.push(frame({ type: 'session/jobs', sessionId: owner, jobs: jobViews(jobs.list(owner)) }))
                })
                return
              }
              for (const session of ctx.sessions.list()) {
                publishFor(session.id, () => {
                  queue.push(frame({
                    type: 'session/jobs',
                    sessionId: session.id,
                    jobs: jobViews(jobs.list(session.id)),
                  }))
                })
              }
            })],
          ]
          muxQueues.add(subscription)
          const cleanup = (): void => {
            muxQueues.delete(subscription)
            for (const dispose of disposers) dispose()
          }
          try {
            const initialIds = initialSessions.map(({ session }) => session.id)
            if (authority === undefined) {
              for (const sessionId of initialIds) readable.add(sessionId)
            } else {
              for (const sessionId of await readableSessionList(initialIds, authority)) readable.add(sessionId)
            }
            streamSignal.throwIfAborted()

            for (const { session, lastSeq } of initialSessions) {
              if (readable.has(session.id)) subscribe(session, lastSeq)
            }
            for (const pending of initialQuestions) {
              if (interactions === 'none' || !readable.has(pending.sessionId)) continue
              queue.push({
                rpcId: pending.rpcId,
                payload: {
                  type: 'question/requested', sessionId: pending.sessionId,
                  questions: pending.questions,
                  ...(pending.wait === undefined ? {} : { wait: pending.wait }),
                },
              })
            }
            for (const pending of initialApprovals) {
              if (pending.userId !== undefined && pending.userId !== projectParticipant(authority)?.userId) continue
              if (interactions !== 'none' && readable.has(pending.sessionId)) queue.push(requestedFrame(pending))
            }
            for (const session of sessions) {
              if (!readable.has(session.id)) continue
              const agent = ctx.agents.get(session.id)
              if (agent?.session === session
                && (agent.inbox.nextTurn.length !== 0 || agent.inbox.nextStep.length !== 0)) {
                queue.push(frame({ type: 'session/queue', sessionId: session.id, items: queueItems(agent) }))
              }
            }

            while (initializationDeliveries.length > 0) {
              const batch = initializationDeliveries.splice(0)
              const unknown = [...new Set(batch
                .map(({ sessionId }) => sessionId)
                .filter(sessionId => !readable.has(sessionId)))]
              if (authority === undefined) {
                for (const sessionId of unknown) readable.add(sessionId)
              } else {
                for (const sessionId of await readableSessionList(unknown, authority)) readable.add(sessionId)
              }
              streamSignal.throwIfAborted()
              for (const item of batch) {
                item.release()
                if (!isStagingClosed() && readable.has(item.sessionId)) item.deliver()
              }
            }
            initializing = false
          } catch (error: unknown) {
            cleanup()
            if (isAborted(streamSignal)) return
            yield frame({ type: 'stream/error', error: collaborationRefusal(error, 'read') })
            return
          }
          yield* queue.iterate(streamSignal, () => {
            cleanup()
          }, authorizeReadBatch<MuxFrame>(authority, fail))
        }, true)
      },

      host(_request, signal) {
        const captured = captureCollaboration('read')
        // A 'none' connection keeps host state frames but no forwarded events:
        // the remote-event listeners below are never registered for it.
        const interactions = captureInteractions()
        const authority = 'error' in captured ? undefined : captured.authority
        return startEventStream(signal, authority, async function*(streamSignal): AsyncGenerator<RpcRequest<HostFrame>, void, unknown> {
          if (streamSignal.aborted) return
          if ('error' in captured) {
            yield frame({ type: 'stream/error', error: captured.error })
            return
          }
          const queue = new FrameQueue<RpcRequest<HostFrame>>(() => frame({
            type: 'stream/error',
            error: { code: 'internal', message: 'event stream queue limit exceeded', details: {} },
          }))
          const inspectUser = interactions !== 'none'
            && authority?.participant.scope.kind === 'project'
            && authority.participant.share === undefined
            ? authority.participant.userId : undefined
          const initialSessions = ctx.sessions.list()
          const initialSessionIds = initialSessions.map(session => session.id)
          const initialAnnounced = new Set(
            initialSessions
              .filter(session => session.header.draft !== true || !sessionBlank(session))
              .map(session => session.id),
          )
          const announcedSessionIds = new Set<SessionId>()
          const committedWorkspaces = ctx.workspaceRegistry.list()
          const committedWorkspaceIds = new Set<string>()
          const appliedWorkspace = new Map<string, number>()
          let workspaceSequence = 0
          let committedWorkspaceOrder: WorkspaceId[] = []
          let requestedOrder = 0
          let appliedOrder = 0
          let requestedArchived = 0
          let appliedArchived = 0
          let archivedSessionIds = ctx.workspaceRegistry.archivedSessionIds
          let archiveRevision = ctx.workspaceRegistry.archiveRevision
          let pinnedSessionIds = ctx.workspaceRegistry.pinnedSessionIds
          const initializationPublications: Array<() => void> = []
          let initializationBytes = 0
          let overflowed = false
          const stagingClosed = (): boolean => overflowed || streamSignal.aborted
          let initializing = true
          const fail = createReadStreamFailure(queue, streamErrorFrame)
          const { readable, ensureReadable } = createSessionReadTracker(authority, fail)

          const publish = (retained: unknown, operation: () => void): void => {
            if (stagingClosed()) return
            if (!initializing) {
              operation()
              return
            }
            initializationBytes += Buffer.byteLength(JSON.stringify(retained))
            if (initializationPublications.length >= FrameQueue.MAX_ITEMS || initializationBytes > FrameQueue.MAX_BYTES) {
              overflowed = true
              initializationPublications.length = 0
              queue.fail(frame({ type: 'stream/error', error: { code: 'internal', message: 'event stream admission queue limit exceeded', details: {} } }))
              return
            }
            initializationPublications.push(operation)
          }

          const pushSessionAdded = (session: Session): void => {
            const blank = sessionBlank(session)
            if (session.header.draft !== true || !blank) announcedSessionIds.add(session.id)
            queue.push(frame({
              type: 'host/session-added',
              sessionId: session.id,
              blank,
              // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
              ...sessionListFields(session.header, session.snapshotEvents()),
            }))
          }

          const pushWorkspace = async (workspace: WorkspaceView): Promise<void> => {
            const key = String(workspace.workspaceId)
            const sequence = ++workspaceSequence
            try {
              const visible = await readableWorkspaceView(workspace, authority)
              if (visible === undefined || sequence < (appliedWorkspace.get(key) ?? 0)) return
              appliedWorkspace.set(key, sequence)
              committedWorkspaceIds.add(key)
              for (const sessionId of visible.sessionIds) {
                readable.add(sessionId)
                if (!announcedSessionIds.has(sessionId)) {
                  const live = ctx.sessions.get(sessionId)
                  if (live !== undefined) pushSessionAdded(live)
                }
              }
              queue.push(frame({ type: 'host/workspace-changed', workspace: visible }))
            } catch (error: unknown) {
              fail(error)
            }
          }

          const pushArchived = async (sessionIds: readonly SessionId[], revision: number): Promise<void> => {
            const sequence = ++requestedArchived
            try {
              const visible = await readableSessionList(sessionIds, authority)
              if (sequence < appliedArchived) return
              appliedArchived = sequence
              queue.push(frame({
                type: 'host/archived-sessions-changed',
                archivedSessionIds: visible,
                archiveRevision: revision,
              }))
            } catch (error: unknown) {
              fail(error)
            }
          }

          const pushPinned = async (sessionIds: readonly SessionId[]): Promise<void> => {
            try {
              const visible = await readableSessionList(sessionIds, authority)
              if (pinnedSessionIds !== sessionIds) return
              queue.push(frame({ type: 'host/pinned-sessions-changed', pinnedSessionIds: visible }))
            } catch (error: unknown) {
              fail(error)
            }
          }

          let hostClosed = false
          let projectionChangeQueued = false
          const onProjectionRegistrationChanged = (): void => {
            if (projectionChangeQueued) return
            projectionChangeQueued = true
            queueMicrotask(() => {
              projectionChangeQueued = false
              if (hostClosed || streamSignal.aborted) return
              publish('host/projections-changed', () => {
                queue.push(frame({ type: 'host/projections-changed' }))
              })
            })
          }
          projectionRegistrationListeners.add(onProjectionRegistrationChanged)
          const stopWorkspaceFiles = subscribeWorkspaceFileChanges(ctx, {
            authority, signal: streamSignal,
            publish: (change) => { queue.push(frame(change)) },
            fail,
            validateRoot: resolveProjectPath,
          })
          const disposers = [
            () => { projectionRegistrationListeners.delete(onProjectionRegistrationChanged) },
            ctx.on('session/created', ({ id }: Session) => {
              publish(id, () => {
                void ensureReadable(id).then((allowed) => {
                  const session = ctx.sessions.get(id)
                  if (allowed && session !== undefined) pushSessionAdded(session)
                })
              })
            }),
            ctx.on('session/event', (session: Session, event: SessionEvent) => {
              if (!materializesSession(event) || announcedSessionIds.has(session.id)) return
              publish(session.id, () => {
                void ensureReadable(session.id).then((allowed) => {
                  const live = ctx.sessions.get(session.id)
                  if (allowed && live !== undefined && !announcedSessionIds.has(session.id)) pushSessionAdded(live)
                })
              })
            }),
            ctx.on('session/disposed', ({ id }: Session) => {
              publish(id, () => {
                announcedSessionIds.delete(id)
                if (!readable.delete(id)) return
                queue.push(frame({ type: 'host/session-removed', sessionId: id }))
              })
            }),
            ctx.on('agent/status', ({ agent, status }: { agent: Agent; status: AgentStatus }) => {
              const sessionId = agent.id
              publish([sessionId, status], () => {
                const send = (): void => { queue.push(frame({ type: 'host/session-status', sessionId, running: status === 'running' })) }
                if (readable.has(sessionId)) send()
                else void ensureReadable(sessionId).then((allowed) => { if (allowed) send() })
              })
            }),
            ctx.on('agent/error', ({ agent, error }: { agent: Agent; error: unknown }) => {
              const sessionId = agent.id
              const message = errorChain(error)
              publish([sessionId, message], () => {
                const send = (): void => { queue.push(frame({ type: 'host/agent-error', sessionId, message })) }
                if (readable.has(sessionId)) send()
                else void ensureReadable(sessionId).then((allowed) => { if (allowed) send() })
              })
            }),
            ctx.on('domain/changed', (change) => {
              if (change.domain !== 'workspace') return
              publish(change, () => {
                if (change.table === '') {
                  if (change.operation !== 'put') return
                  const state = workspaceDomainState.parse(change.value)
                  const revision = ++requestedOrder
                  void readableWorkspaceOrder(state.workspaceIds, authority).then((visibleOrder) => {
                    // Per-stream visibility reads can settle out of commit order.
                    if (revision < appliedOrder) return
                    appliedOrder = revision
                    const orderChanged = visibleOrder.length === committedWorkspaceOrder.length
                      && visibleOrder.every(workspaceId => committedWorkspaceIds.has(String(workspaceId)))
                      && visibleOrder.some((workspaceId, index) => workspaceId !== committedWorkspaceOrder[index])
                    for (const workspaceId of visibleOrder) {
                      if (committedWorkspaceIds.has(String(workspaceId))) continue
                      const workspace = ctx.workspaceRegistry.get(workspaceId)
                      if (workspace === undefined) {
                        throw new Error(`committed workspace registry references missing workspace "${workspaceId}"`)
                      }
                      void pushWorkspace(workspaceView(workspace))
                    }
                    committedWorkspaceOrder = visibleOrder
                    if (orderChanged) {
                      queue.push(frame({
                        type: 'host/workspace-order-changed',
                        workspaceIds: visibleOrder,
                      }))
                    }
                  }).catch(fail)
                  if (state.archivedSessionIds.length !== archivedSessionIds.length
                    || state.archivedSessionIds.some((id, index) => id !== archivedSessionIds[index])
                    || state.archiveRevision !== archiveRevision) {
                    archivedSessionIds = state.archivedSessionIds
                    archiveRevision = state.archiveRevision
                    void pushArchived(state.archivedSessionIds, state.archiveRevision)
                  }
                  if (state.pinnedSessionIds.length !== pinnedSessionIds.length
                    || state.pinnedSessionIds.some((id, index) => id !== pinnedSessionIds[index])) {
                    pinnedSessionIds = state.pinnedSessionIds
                    void pushPinned(state.pinnedSessionIds)
                  }
                  return
                }
                if (change.table !== 'workspaces') return
                if (change.operation === 'deleted') {
                  appliedWorkspace.set(change.key, ++workspaceSequence)
                  if (!committedWorkspaceIds.delete(change.key)) return
                  queue.push(frame({
                    type: 'host/workspace-removed',
                    workspaceId: change.key as WorkspaceId,
                  }))
                  return
                }
                if (!committedWorkspaceIds.has(change.key)) return
                void pushWorkspace(changedWorkspaceView(change.key, change.value))
              })
            }),
            // Forwarded events are interaction-channel traffic: a 'none'
            // subscription gets no listeners, so no `host/remote-event`
            // frame is ever produced for it. Waterfall entries need the one
            // answerer the Gateway event stream elects; this broadcast channel
            // carries notifications only.
            ...interactions === 'none' ? [] : API_REMOTE_FORWARDED_EVENTS.flatMap((entry) => {
              if (entry.mode !== 'emit') return []
              const name = entry.event
              if (inspectUser !== undefined && (name === '@deepseek-ai/cordis/inspect-query'
                || name === '@deepseek-ai/cordis/inspect-query-resolved')) return []
              return [ctx.on(
                name,
                ((...args: unknown[]) => {
                  const jsonArgs = assertJsonArgs(name, args)
                  publish([name, jsonArgs], () => {
                    const sessionId = remoteNotificationSession(name, jsonArgs)
                    if (sessionId === 'invalid') return
                    if (sessionId === undefined) {
                      if (authority?.participant.share !== undefined) return
                      queue.push(frame({ type: 'host/remote-event', event: name, args: jsonArgs }))
                      return
                    }
                    void ensureReadable(sessionId).then((allowed) => {
                      if (allowed) queue.push(frame({ type: 'host/remote-event', event: name, args: jsonArgs }))
                    })
                  })
                }),
              )]
            }),
          ]
          let closeInspectStream: (() => Promise<void>) | undefined
          const cleanup = async (): Promise<void> => {
            hostClosed = true
            for (const dispose of disposers) dispose()
            await Promise.all([
              stopWorkspaceFiles(),
              closeInspectStream?.().catch(fail),
            ])
          }
          try {
            const initialVisible = authority === undefined
              ? initialSessionIds
              : await readableSessionList(initialSessionIds, authority)
            for (const sessionId of initialVisible) {
              readable.add(sessionId)
              if (initialAnnounced.has(sessionId)) announcedSessionIds.add(sessionId)
            }
            committedWorkspaceOrder = await readableWorkspaceOrder(
              committedWorkspaces.map(workspace => workspace.id),
              authority,
            )
            for (const workspaceId of committedWorkspaceOrder) committedWorkspaceIds.add(String(workspaceId))
            streamSignal.throwIfAborted()
            for (const operation of initializationPublications.splice(0)) operation()
            initializing = false
            if (!stagingClosed() && inspectUser !== undefined) {
              const binding = ctx.inject(['cordisInspectStreams'], (scope) => {
                if (streamSignal.aborted) return
                const forward = (event: string, payload: unknown): void => {
                  if (!streamSignal.aborted) queue.push(frame({ type: 'host/remote-event', event, args: assertJsonArgs(event, [payload]) }))
                }
                const stream = scope.cordisInspectStreams.openClient(inspectUser, (delivery) => {
                  if (delivery.type === 'resolved') {
                    forward('@deepseek-ai/cordis/inspect-query-resolved', delivery.result)
                    return
                  }
                  void authorizeSession(delivery.request.agentId, 'read', authority).then((authorized) => {
                    if (!delivery.signal.aborted && !('error' in authorized)) forward('@deepseek-ai/cordis/inspect-query', delivery.request)
                  }).catch(fail)
                })
                streamSignal.addEventListener('abort', stream.close, { once: true })
                scope.effect(() => () => {
                  streamSignal.removeEventListener('abort', stream.close)
                  stream.close()
                }, 'Cordis inspect stream lease')
                forward('@deepseek-ai/cordis/inspect-connection', { connectionId: stream.id })
              })
              closeInspectStream = () => binding.dispose()
            }
          } catch (error: unknown) {
            await cleanup()
            if (isAborted(streamSignal)) return
            yield frame({ type: 'stream/error', error: collaborationRefusal(error, 'read') })
            return
          }
          yield* queue.iterate(streamSignal, cleanup, authorizeReadBatch<HostFrame>(authority, fail))
        })
      },
    },

    downloads: {
      workspaceMedia: readMedia,
      workspaceFile: downloadFile,
      workspaceFileUpload: uploadFile,
      async sessionLog(request, signal) {
        const captured = captureCollaboration('read')
        if ('error' in captured) return new Response(captured.error.message, { status: 403 })
        const authorized = await authorizeSession(request.sessionId, 'read', captured.authority)
        if ('error' in authorized) return new Response(authorized.error.message, { status: 403 })
        const operationSignal = principalSignal(AbortSignal.any([signal, catalogLifetime.signal]), authorized.authority)
        // Clean error path first: missing services answer 500 and a missing
        // root artifact 404 before any zip byte is produced. The root content
        // read here is reused as the first zip entry, so nothing is read twice.
        const deps = sessionLogExportDeps(ctx)
        if (deps.sessionQuery === undefined || deps.sessionPersistence === undefined || deps.attachments === undefined) {
          return new Response(
            'session log export is unavailable: missing session-query, session-persistence, or attachments service',
            { status: 500 },
          )
        }
        if (!deps.sessionPersistence.supportsRawArtifacts) {
          return new Response(
            'session log export is unavailable: the persistence backend does not expose per-session raw artifacts',
            { status: 501 },
          )
        }
        const ready: SessionLogExportReady = {
          sessionQuery: deps.sessionQuery,
          sessionPersistence: deps.sessionPersistence,
          attachments: deps.attachments,
          sessions: deps.sessions,
        }
        let root: SessionRawArtifact | undefined
        try {
          await flushLiveSessionLog(deps, request.sessionId, operationSignal)
          root = await deps.sessionPersistence.readRaw(request.sessionId, operationSignal)
          operationSignal.throwIfAborted()
        } catch {
          operationSignal.throwIfAborted()
          // Root preparation failure: answer 500 without echoing the error,
          // which may carry absolute host paths into the browser error bar.
          return new Response('session log export failed to prepare the stored artifact', { status: 500 })
        }
        if (root === undefined) {
          return new Response('session not found', { status: 404 })
        }
        return new Response(
          streamSessionLogZip(
            ready,
            root,
            request.sessionId,
            request.includeDescendants === true,
            sessionExportCompressionLevel,
            operationSignal,
            (task) => { void trackBackground(task) },
          ),
          {
            headers: {
              'content-type': 'application/zip',
              'content-disposition': `attachment; filename="${sessionLogZipFilename(request.sessionId)}"`,
            },
          },
        )
      },
    },

    async respond(message: ClientResponse): Promise<RpcReceipt> {
      // A 'none' connection was never shown the interaction, so from its
      // view the echoed rpcId is simply not pending — refuse before any
      // registry lookup and before the claiming ladder can run.
      if (captureInteractions() === 'none') return { accepted: false, reason: 'not-pending' }
      // Route by the echoed rpcId (the wire correlation): approvals first,
      // then questions — the two registries share one id space of UUIDs.
      const approval = pendingApprovals.get(message.rpcId)
      if (approval !== undefined) {
        if (!message.result.ok) return { accepted: false, reason: 'bad-response' }
        const parsed = approvalResponsePayloadSchema.safeParse(message.result.value)
        // The payload's audit correlation must match the entry the rpcId routed
        // to — a mismatched answer is malformed, not merely late.
        if (!parsed.success || parsed.data.approvalId !== approval.approvalId || parsed.data.sessionId !== approval.sessionId) {
          return { accepted: false, reason: 'bad-response' }
        }
        const authorized = await authorizeSession(approval.sessionId, 'approve')
        if ('error' in authorized || (approval.userId !== undefined && projectParticipant(authorized.authority)?.userId !== approval.userId)) {
          return { accepted: false, reason: 'bad-response' }
        }
        if (pendingApprovals.get(message.rpcId) !== approval) return { accepted: false, reason: 'not-pending' }
        try {
          if (authorized.authority !== undefined && !await authorized.authority.claimInteraction(
            approval.sessionId,
            'approval',
            String(approval.approvalId),
            parsed.data.outcome,
            approval.callId,
          )) return { accepted: false, reason: 'not-pending' }
        } catch {
          return { accepted: false, reason: 'bad-response' }
        }
        if (pendingApprovals.get(message.rpcId) !== approval) return { accepted: false, reason: 'not-pending' }
        approval.resolve(parsed.data.outcome)
        return { accepted: true }
      }
      const pending = pendingQuestions.get(message.rpcId)
      if (pending === undefined) return { accepted: false, reason: 'not-pending' }
      if (!message.result.ok) {
        if (message.result.error.code !== 'cancelled' && message.result.error.code !== 'timed-out') {
          return { accepted: false, reason: 'bad-response' }
        }
        const timedOut = message.result.error.code === 'timed-out'
        /* jscpd:ignore-start -- approval and question cancellation share an authorization CAS ladder. */
        const authorized = await authorizeSession(pending.sessionId, 'write')
        if ('error' in authorized) return { accepted: false, reason: 'bad-response' }
        if (pendingQuestions.get(message.rpcId) !== pending) return { accepted: false, reason: 'not-pending' }
        try {
          if (authorized.authority !== undefined && !await authorized.authority.claimInteraction(
            pending.sessionId,
            'question',
            String(pending.rpcId),
            timedOut ? { timedOut: true } : { cancelled: true },
            pending.wait?.callId,
          )) return { accepted: false, reason: 'not-pending' }
        } catch {
          return { accepted: false, reason: 'bad-response' }
        }
        if (pendingQuestions.get(message.rpcId) !== pending) return { accepted: false, reason: 'not-pending' }
        // A client-side countdown ending is 'pending', not a cancellation: the
        // business wait outlives the frame, so the question stays answerable.
        claimQuestion(pending, timedOut ? 'pending' : 'cancelled')
        pending.reject(new UserQuestionError(
          timedOut
            ? 'ask_user_question timed out before the user answered'
            : 'the user cancelled ask_user_question',
          timedOut ? 'ASK_TIMED_OUT' : 'ASK_CANCELLED'))
        return { accepted: true }
        /* jscpd:ignore-end */
      }
      const parsed = questionResponsePayloadSchema.safeParse(message.result.value)
      if (!parsed.success) {
        return { accepted: false, reason: 'bad-response' }
      }
      const payload: QuestionResponsePayload = {
        sessionId: parsed.data.sessionId,
        answer: {
          answers: parsed.data.answer.answers.map(answer => ({
            id: answer.id,
            selected: answer.selected,
            ...(answer.custom === undefined ? {} : { custom: answer.custom }),
          })),
        },
      }
      if (!matchesQuestions(payload, pending)) {
        return { accepted: false, reason: 'bad-response' }
      }
      /* jscpd:ignore-start -- approval and question answer paths share the authorization CAS ladder. */
      const authorized = await authorizeSession(pending.sessionId, 'write')
      if ('error' in authorized) return { accepted: false, reason: 'bad-response' }
      if (pendingQuestions.get(message.rpcId) !== pending) return { accepted: false, reason: 'not-pending' }
      try {
        const execution = executionAuthorityOf(ctx)
        const session = ctx.sessions.get(pending.sessionId)
        if (execution !== undefined) {
          if (session === undefined || !await execution.answer(session, pending.rpcId,
            payload.answer, pending.executionScope, pending.wait?.callId)) {
            return { accepted: false, reason: 'not-pending' }
          }
        } else if (authorized.authority !== undefined && !await authorized.authority.claimInteraction(
          pending.sessionId,
          'question',
          String(pending.rpcId),
          payload.answer,
          pending.wait?.callId,
        )) return { accepted: false, reason: 'not-pending' }
      } catch {
        return { accepted: false, reason: 'bad-response' }
      }
      if (pendingQuestions.get(message.rpcId) !== pending) return { accepted: false, reason: 'not-pending' }
      claimQuestion(pending, 'answered')
      pending.resolve(payload.answer)
      return { accepted: true }
      /* jscpd:ignore-end */
    },

    hasLiveClient(): boolean {
      return liveEventClients > 0
    },
  }
}
