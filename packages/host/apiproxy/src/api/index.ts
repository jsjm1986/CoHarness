/**
 * apiproxy contract-layer barrel. api/ has zero Node dependencies and is
 * importable from the browser; the TS interfaces are the authoritative contract, while HTTP,
 * WebSocket, and in-process SSE are merely physical channels (four-quadrant message model).
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionSummary } from './sessions.ts'
import type { DesktopApi } from './desktop.ts'
import type { SessionsApi } from './sessions.ts'
import type { HostApi } from './host.ts'
import type { WorkspaceApi } from './workspace.ts'
import type { WorkspaceFilesApi } from './workspace-files.ts'
import type { WorkspaceChangesApi } from './workspace-changes.ts'
import type { AgentPresetsApi } from './agent-presets.ts'
import type { SkillsApi } from './skills.ts'
import type { SubagentsApi } from './subagents.ts'
import type { JobsApi } from './jobs.ts'
import type { EventsApi } from './events.ts'
import type { SettingsApi } from './settings.ts'
import type { CredentialsApi } from './credentials.ts'
import type { LlmApi } from './llm.ts'
import type { DownloadsApi } from './downloads.ts'
import type { ClientResponse, RpcReceipt } from './rpc.ts'

/** A personal catalogue observation in the same order as session.list. */
export interface PersonalSessionCatalogRead {
  readonly kind: 'full' | 'changes'
  /** All visible rows for a full observation, or the freshly selected visible rows. */
  readonly items: readonly SessionSummary[]
  /** Previously visible sessions absent from a changes observation. */
  readonly removed: readonly SessionId[]
  /** Complete order of visible sessions. An unchanged order retains its array identity across changes. */
  readonly order: readonly SessionId[]
}

/** A serial Host-side reader owned by one personal catalogue publisher. */
export interface PersonalSessionCatalogReader {
  /**
   * Reconcile the previous successful observation against current storage and authority.
   * @param dirtyIds - additional sessions to refresh, or undefined for a full baseline after a missed acknowledgement.
   * @param signal - cancellation of this read.
   * @returns visible changes and their order, or a complete replacement when the previous baseline cannot be reused.
   */
  read(dirtyIds: readonly SessionId[] | undefined, signal?: AbortSignal): Promise<PersonalSessionCatalogRead>
  /** Cancel an in-flight read and release its retained directory metadata. */
  dispose(): void
}

/** Root interface of the unified API. New client-request domain = one new file pair + one field here + one map row. */
export interface ApiProxy {
  /**
   * Open a Host-local reader for a personal catalogue publisher.
   * @returns a reader owned by the caller until disposal.
   */
  openPersonalSessionCatalog?(): PersonalSessionCatalogReader
  desktop: DesktopApi
  sessions: SessionsApi
  subagents: SubagentsApi
  jobs: JobsApi
  host: HostApi
  workspace: WorkspaceApi
  workspaceFiles: WorkspaceFilesApi
  workspaceChanges: WorkspaceChangesApi
  skills: SkillsApi
  agentPresets: AgentPresetsApi
  events: EventsApi
  settings: SettingsApi
  credentials: CredentialsApi
  llm: LlmApi
  /** Host-only download surfaces (GET, no wire envelope); absent from IApiClient. */
  downloads: DownloadsApi
  /**
   * Response entry for server requests; not a domain method.
   * @param message - Client response carrying the server request's rpcId.
   * @returns Transport receipt for the response delivery.
   */
  respond(message: ClientResponse): Promise<RpcReceipt>
  /**
   * Host-only liveness probe: whether at least one `events.mux` Client stream is
   * open and has not been cancelled. Producers that dispatch to page listeners use
   * it to fail fast instead of waiting out their response deadline.
   * @returns whether a live Client event stream exists.
   */
  hasLiveClient(): boolean
}

// ---- Domain interfaces and payload entities ----
export type {
  HistoryDetail, HistoryEntry, HistoryOmittedSpan, ModelCatalogFailure, ModelCatalogModel, ModelProviderGroup, ModelReasoning,
  ModelReasoningEffort, ModelSelection, ModelSelectionProjectionState, PromptContentPart, PromptProgress, QueueAction, SessionModels,
  SessionDraftId, SessionHistoryIndex, SessionHistoryIndexItem, SessionHistoryPage, SessionListMetadata, SessionProjectionsBlock,
  SessionSearchItem, SessionsApi, SessionSummary,
} from './sessions.ts'
export type { DesktopApi, DesktopConfirmation, DesktopStatus } from './desktop.ts'
export { supportsDesktopDocument, type DirectoryEntry, type DirectoryListing, type HostApi } from './host.ts'
export type {
  SubagentAddress, SubagentCatalog, SubagentInterruptReceipt, SubagentListEntry,
  SubagentPromptContentPart, SubagentPromptReceipt,
} from '@deepseek-ai/dsh-subagent/client'
export type { SubagentsApi } from './subagents.ts'
export type { JobChannel, JobKillValue, JobOutputChunk, JobOutputCoords, JobOutputValue, JobsApi, JobView } from './jobs.ts'
export type { WorkspaceApi, WorkspaceId, WorkspaceView } from './workspace.ts'
export type {
  WorkspaceFileByteWindow,
  WorkspaceOfficePreview,
  WorkspaceFileEntry,
  WorkspaceFileStat,
  WorkspaceFileTextPage,
  WorkspaceFilesApi,
} from './workspace-files.ts'
export type { WorkspaceChangesApi, WorkspaceReviewSummary } from './workspace-changes.ts'
export type { SkillsApi, SkillEntry, SkillPreview } from './skills.ts'
export type { AgentPresetsApi } from './agent-presets.ts'
export type { EventsApi, MuxFrame, HostFrame, QueuedInboxItem, SessionAssistantStreamBaseline, SessionAssistantStreamFrame, ToolCallView, ToolEventView, ToolResultView } from './events.ts'
export type { GoalId, GoalRef } from '@deepseek-ai/dsh-goal/client'
export type {
  SettingsApi, SettingsNamespaceView, SettingsOwner, SettingsPathOpView, SettingsSecretView, SettingsWritableReason,
} from './settings.ts'
export type { CredentialsApi, CredentialView } from './credentials.ts'
export type { ConfigurableProviderView, DiscoveredModelView, LlmApi } from './llm.ts'
export type { DownloadsApi, WorkspaceFileUploadResult } from './downloads.ts'
export type { ApprovalResponsePayload } from './approvals.ts'

export type { QuestionResponsePayload } from './questions.ts'

// ---- Message layer: narrow forms (domain-signature view) ----
export type { RpcRequest, RpcResponse } from './rpc.ts'

// ---- Message layer: the four wire full forms + carrier receipt ----
export type {
  ClientRequest,
  ClientResponse,
  RpcMessage,
  RpcReceipt,
  ServerRequest,
  ServerResponse,
} from './rpc.ts'

// ---- Errors, ids, and the shared server-request serialization ----
export { isPromptRequestId, promptInputJson, promptProofJson } from './prompt-wire.ts'
export { isConsultation, threadMessageKind } from './thread-message.ts'
export { RpcId, serverRequestJson, transportError } from './rpc.ts'
export type { RpcError, RpcErrorCode, RpcErrorDetailsMap, RpcResult } from './rpc.ts'
export {
  clientRequestSchema,
  serverRequestSchema,
  serverResponseSchema,
} from './rpc.schema.ts'

// ---- Fixed session-search product bounds ----
export {
  SESSION_SEARCH_RESULT_LIMIT,
  SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS,
} from './session-search.ts'

// ---- Method registry and derived generics ----
export type { RequestPayload, ResponseValue, RpcMethodMap } from './rpc-map.ts'

export { clientSessionKey, parseClientSessionKey, runtimeTargetKey, addressRuntimeUrl } from './client-session.ts'
export type { ClientComputerId, ClientRuntimeId, ClientRuntimeLocation } from './client-session.ts'
export type { ClientSessionAddress, ClientSessionKey, ClientRuntimeTarget } from './client-session.ts'

// ---- Connection interaction-participation mode (install option + wire declaration) ----
export type { ConnectionInteractions } from './interactions.ts'
export { INTERACTIONS_HEADER, INTERACTIONS_QUERY, parseInteractions } from './interactions.ts'
export { REMOTE_SESSION_POLICIES, registerRemoteSessionPolicy, lookupRemoteSessionPolicy, remoteSessionId, mapRemoteSessionIds } from './remote-session-routing.ts'
export type { RemoteSessionPolicy } from './remote-session-routing.ts'
