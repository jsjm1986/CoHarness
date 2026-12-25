import type { RuntimeNodeId } from './runtime-catalog.ts'

export type CollaborationAction = 'read' | 'write' | 'manage' | 'approve'

/** Project-level theme policy exposed to the user frontend. */
export type ProjectThemePolicy = 'follow-user' | 'light' | 'dark'

/** Active project available to one authenticated account. */
export interface ProjectScopeView {
  /** Workflow names and roots are fetched from the selected computer. */
  metadataOnNode?:true
  projectId: number
  name: string
  path: string
  mode: 'ro' | 'rw'
  /** Fixed project computer; omitted by legacy local-only services. */
  nodeId?: RuntimeNodeId
  nodeName?: string
  /** Whether this account may manage the project's shared configuration. */
  canManage?: boolean
  origin?: 'admin' | 'user'
  /** Reserved space category; `steward` marks the resident maintenance space. */
  kind?: 'standard' | 'steward'
  /** Credential-free independent HTTPS entry for an admitted steward's node; absent keeps the managed entry. */
  rescueUrl?: string
  owner?: { id: number; username: string; displayName: string } | null
  uiThemePolicy?: ProjectThemePolicy
}

/** Current project authority used by Gateway authorization decisions. */
export interface ProjectAuthorityView extends ProjectScopeView {
  /** True when the current organization role grants implicit project authority. */
  administrator: boolean
  /** Current owner or organization administrator authority, read with membership. */
  canManage: boolean
  /** Current project theme policy, read with membership. */
  uiThemePolicy: ProjectThemePolicy
}

/** Browser publication includes ownership read in the same current authority snapshot. */
export interface ProjectReadAuthorityView extends ProjectAuthorityView {
  owner: Exclude<ProjectScopeView['owner'], undefined>
}

export interface ConversationParticipantView {
  userId: number
  displayName: string
  contributionCount: number
  lastContributedAt: number
}

export interface ConversationCollaborationView {
  sessionId: string
  creatorUserId: number
  creatorDisplayName: string
  visibility: 'project' | 'private'
  participants: ConversationParticipantView[]
  updatedAt: number
}

export interface ConversationAccess {
  sessionId: string
  rootSessionId: string
  /** True when the Session is a delegated subagent child rather than a root or forked peer conversation. */
  isSubagent?: boolean
  projectId: number
  visibility: 'project' | 'private'
  creatorUserId: number
  mode: 'ro' | 'rw'
  canRead: true
  canWrite: boolean
  canManage: boolean
}

/** Lightweight account-wide conversation row for the multi-runtime workbench. */
export interface AccountConversationView {
  sessionId: string
  runtime: ({ kind: 'personal' } | { kind: 'project'; projectId: number; projectName: string }) & {
    runtimeId?: import('./runtime-catalog.ts').RuntimeId
    nodeId?: import('./runtime-catalog.ts').RuntimeNodeId
    nodeName?: string
  }
  title?: string
  cwd?: string
  visibility: 'personal' | 'project' | 'private'
  creatorUserId: number
  creatorDisplayName: string
  updatedAt: number
  blank: boolean
  visibleContentSeq?: number
  lastPromptAt?: number
  canWrite: boolean
}

/** Stable collaboration denial used by HTTP and runtime transports. */
export class CollaborationDeniedError extends Error {
  constructor(readonly code: 'not-member' | 'conversation-not-found' | 'forbidden' | 'visibility-locked' | 'steward-reserved'
    | 'invitation-computer-required') {
    super(code)
    this.name = 'CollaborationDeniedError'
  }
}
