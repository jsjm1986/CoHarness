/**
 * The outward session face. Feature packages never see the concrete Session
 * class: components read conversation state through `useSession` (the
 * ObservableSnapshot half), and orchestration code calls the behavior verbs
 * below — nothing else. Widening this interface is the explicit act of
 * widening what features may do to a session (and what every test fixture
 * must stub); runtime-internal entry points (history staging, wire-frame
 * dispatch) stay on the class, invisible out here.
 */
import type { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import type { AttachmentIdType, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {
  MessageId, PromptContentPart, QueueAction, RpcId, RpcResult, SessionId,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { ChatSnapshot, ConversationSnapshot } from '../sessions/conversation.ts'
import type { PendingSubmissionImage } from '../sessions/conversation.ts'
import type { SessionPublishedInteraction } from '../sessions/pending.ts'
import type { ObservableSnapshot } from './store.ts'

/**
 * Why a local submission echo retired from the session snapshot. Chat echoes
 * persist until durable admission — transcript and steering identities also
 * wait out the queue publication that carried them — while queued echoes
 * retire on queue acceptance. Identified failures retire submissions that
 * have not already reached durable admission.
 */
export type PendingSubmissionRetirement =
  | { readonly reason: 'observed'; readonly attachments: readonly ImageAttachmentRef[] }
  | { readonly reason: 'failed' }

/** Input used to register one optimistic local submission echo. */
export interface BeginSubmissionInput {
  /** Prompt mode; the Session fixes the echo's surface from its live running state. */
  readonly mode: 'queue' | 'steer'
  /** Prompt text exactly as the upcoming request will send it. */
  readonly text: string
  /** Ordered browser previews matching the upcoming image parts. */
  readonly images: readonly PendingSubmissionImage[]
  /** Ordered document references included in this exact submission. */
  readonly documentIds?: readonly string[]
  /** Called exactly once when the echo retires. */
  readonly onRetire?: (retirement: PendingSubmissionRetirement) => void
}

/** Identity and escape hatch returned by {@link ISession.beginSubmission}. */
export interface SubmissionHandle {
  /** Prompt identity to pass to {@link ISession.prompt}. */
  readonly requestId: RpcId
  /** Retire the echo as failed when serialization cannot reach prompt(). */
  abandon(): void
}

/** Key-addressed projection read face (the useProjection resolution path; see ProjectionValueStore). */
export interface ProjectionsFace {
  /**
   * The identity-stable bare observable for one projection key (absence is
   * an `undefined` snapshot, never a missing face).
   * @param key - projection key.
   * @returns the key's value face.
   */
  faceOf(key: string): ObservableSnapshot<unknown>
}

/** Identity plus the behavior verbs features may invoke on a session. */
export interface ISession {
  /**
   * Publish a plugin-owned interaction carrier into the pending feed the
   * composer chain reads. The carrier owns its own settlement channel; this
   * seat only carries it to presentation. Republishing the same `key` replaces
   * the earlier entry.
   * @param entry - the publisher's carrier (`kind`/`key`/`sessionId` at minimum).
   * @returns withdrawal for the publisher's hide or dispose path.
   */
  publishInteraction(entry: SessionPublishedInteraction): () => void
  /** Browser resource identity; pooled Sessions qualify the original Host ID with its runtime. */
  readonly sessionId: SessionId
  /** Host-computed projection values by key (the useProjection seat). */
  readonly projections: ProjectionsFace
  /**
   * Register one local submission echo in `snapshot.pendingSubmissions`,
   * synchronously, before the caller serializes and sends the prompt. Chat
   * echoes persist until durable admission; transcript identities also wait
   * for the queue-claim watermark so stale queue rows stay suppressed.
   * Queued echoes retire on queue acceptance. Identified failures retire
   * submissions that have not already reached durable admission.
   * @param input - echo content and the optional settlement callback.
   * @returns the minted identity for {@link prompt} plus the pre-prompt abandon path.
   */
  /** Whether this target acknowledges a prompt only after durable admission. */
  readonly hasDurableAdmission?: () => boolean
  readonly beginSubmission?: (input: BeginSubmissionInput) => SubmissionHandle
  /** Read the complete turn owning a call independently of the visible window.
   * A lost session or denied read withdraws that window and its retained tail.
   * @param callId - durable root or nested Tool call identity.
   * @param signal - cancellation owned by the detail reader.
   * @returns independently assembled chat nodes; missing calls produce an empty snapshot.
   */
  readCallHistory(callId: ToolCallId, signal?: AbortSignal): Promise<ChatSnapshot>
  /**
   * Send a prompt into the session.
   * @param content - text plus browser-owned temporary image uploads.
   * @param mode - 'queue' appends a turn; 'steer' interrupts the running one.
   * @returns acceptance, or the business error (also mirrored into snapshot.promptError).
   */
  prompt(
    content: PromptContentPart[],
    mode: 'queue' | 'steer',
    signal?: AbortSignal,
    requestId?: RpcId,
  ): Promise<RpcResult<{ accepted: true }> | RemoteResult<{ accepted: true }>>
  /**
   * Resolve one durable image referenced by this session.
   * @param attachmentId - opaque id found in the folded session log.
   * @returns the authenticated reference and decoded bytes.
   */
  readAttachment(
    attachmentId: AttachmentIdType,
  ): Promise<RpcResult<{ attachment: ImageAttachmentRef; data: Uint8Array }>>
  /**
   * Apply one edit, remove, or strict steer action to a still-pending queue occurrence.
   * @param itemId - agent-owned inbox occurrence identity.
   * @param action - requested queue operation.
   * @returns acceptance, or a business/transport error.
   */
  updateQueue(itemId: MessageId, action: QueueAction): Promise<RpcResult<{ accepted: true }>>
  /**
   * Cancel the running turn. Pending queued work remains and resumes in FIFO
   * order after the Host reaches cancellation quiescence.
   * @returns acceptance, or the business error.
   */
  cancel(): Promise<RpcResult<{ accepted: true }> | RemoteResult<{ accepted: true }>>
  /**
   * Rename this session (explicit user title; pins it against automatic
   * regeneration).
   * @param title - raw title text (the host normalizes acceptance).
   * @param options - reserve space for a generated fork number during normalization.
   * @returns the normalized accepted title and its event seq, or the business error.
   */
  rename(title: string, options?: { preserveForkNumber?: boolean }): Promise<RpcResult<{ title: string; seq: number }>>
  /**
   * Extend the history window backwards (older messages pagination).
   * Usable while a turn is running. Transient errors retain the current nodes
   * and set historyLoadFailed for retry. Loss of access withdraws the window.
   * @returns completion of the page request, if any.
   */
  loadOlder(): Promise<void>
  /**
   * Materialize older pages toward an indexed turn-start sequence. Each request
   * reads a bounded batch, with a smaller bound while a turn runs.
   * Optional for lightweight external session doubles; the built-in Session
   * implements it for navigation markers that are outside the current tail.
   * @param targetSeq - durable turn-start sequence from the history index.
   * @returns true when the target is available in the current window.
   */
  loadHistoryUntil?(targetSeq: number): Promise<boolean>
  /**
   * Download omitted historical `assistant/attempt` events for the installed
   * window. Trajectory and inspect handoff call this; Chat does not. No-op
   * when the window already has detail.
   * Transient failures keep the conversation available for a retry. A lost
   * session or denied read withdraws the window and its retained tail.
   * @returns when the fill settles or the window has been withdrawn.
   */
  ensureHistoryDetail(): Promise<void>
  /**
   * Execute one slash-command line against this session's agent — pure
   * admission semantics (the host executor durably logs the lifecycle).
   * @param line - the full command line, leading slash included.
   * @returns the admission result, or the Remote face's error branch.
   */
  command(line: string): Promise<RemoteResult<{ matched: boolean }>>
}

/**
 * The full outward face: behavior verbs plus the conversation read side
 * (the `useSession` hook source). This is the type carried by
 * `SessionBinding.session` and the provide channel.
 */
export type SessionFace = ISession & ObservableSnapshot<ConversationSnapshot>
