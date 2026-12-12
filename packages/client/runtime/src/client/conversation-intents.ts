/** Editable, document-owned input while an explicitly selected Session is being prepared. */
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { SessionDraftId, SessionId, WorkspaceId } from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionRuntimeTarget } from './contract/sessions.ts'
import { createSnapshotStore } from './contract/store.ts'
import { SessionCreateError } from './contract/session-create.ts'

/** One click's fixed Host reservation and editable input. */
export interface ConversationIntent {
  readonly id: string
  readonly sessionId: SessionId
  readonly draftId: SessionDraftId
  readonly target: SessionRuntimeTarget
  readonly workspaceId?: WorkspaceId
  readonly paneId?: SessionId
  readonly label: string
  readonly text: string
  readonly phase: 'preparing' | 'unavailable'
  /** Safe presentation category; the intent ID is also the preparation operation ID. */
  readonly failure?: 'denied' | 'preset-unavailable' | 'unavailable'
}

/** Pending input remains addressable after another navigation supersedes its view. */
export interface ConversationIntentsSnapshot {
  readonly active?: ConversationIntent
  readonly saved: readonly ConversationIntent[]
}

type Prepare = (intent: ConversationIntent, signal: AbortSignal, transfer: () => void) => Promise<void>

type ObserveAttempt = (attempt: Promise<void>, editing: AbortSignal) => void

interface Entry {
  intent: ConversationIntent
  readonly prepare: Prepare
  readonly existingKey: SessionId | undefined
  controller?: AbortController
}

/** Per-document intent owner. Preparation never submits input or cancels an accepted Host task. */
export class ConversationIntents {
  /** Editable preparations and retained drafts belonging to this browser document. */
  readonly snapshot = createSnapshotStore<ConversationIntentsSnapshot>({ saved: [] })
  private readonly entries = new Map<string, Entry>()
  private active: string | undefined

  private publish(): void {
    const current = this.active === undefined ? undefined : this.entries.get(this.active)?.intent
    this.snapshot.set({ ...(current === undefined ? {} : { active: current }),
      saved: [...this.entries.values()].filter(e => e.intent.id !== this.active && e.intent.text !== '').map(e => e.intent) })
  }

  /** Set up an editable draft synchronously, before starting the exact target operation.
   * @param destination - captured allocation, Workspace and optional workbench pane.
   * @param prepare - authenticated operation; invokes transfer only after acquiring the real composer.
   * @param existingKey - browser key of an existing Session, including its Runtime and project. Omit for new reservations.
   * @param observe - receive this attempt even when it uses a saved draft’s original preparation.
   * @returns the resumed draft identity or the identity for this action.
   */
  begin(
    destination: Pick<ConversationIntent, 'target' | 'workspaceId' | 'label' | 'paneId'>,
    prepare: Prepare, existingKey?: SessionId, observe?: ObserveAttempt,
  ): string {
    this.hide()
    if (existingKey !== undefined && destination.target.runtimeId !== undefined) {
      for (const { intent, existingKey: key } of this.entries.values()) {
        if (key !== existingKey || intent.target.runtimeId !== destination.target.runtimeId
          || intent.target.nodeId !== destination.target.nodeId) continue
        this.resume(intent.id, observe)
        return intent.id
      }
    }
    const id = randomUUID()
    const intent: ConversationIntent = { ...destination, id, sessionId: `session-${id}` as SessionId,
      draftId: `draft-${id}` as SessionDraftId, phase: 'preparing', text: '' }
    this.entries.set(id, { intent, prepare, existingKey })
    this.resume(id, observe)
    return id
  }

  /** Update only the indicated tab-local draft.
   * @param id - intent identified by the editing surface.
   * @param text - unsent input.
   */
  edit(id: string, text: string): void {
    const entry = this.entries.get(id)
    if (entry === undefined || id !== this.active) return
    entry.intent = { ...entry.intent, text }
    this.publish()
  }

  /** Retry the same reservation or reopen an interrupted draft.
   * @param id - existing local intent.
   * @param observe - observe only the preparation started by this call.
   */
  resume(id: string, observe?: ObserveAttempt): void {
    const entry = this.entries.get(id)
    if (entry === undefined || entry.controller !== undefined) return
    if (this.active !== id) this.hide()
    this.active = id
    const controller = new AbortController()
    entry.controller = controller
    const { failure: _failure, ...previous } = entry.intent
    entry.intent = { ...previous, phase: 'preparing' }
    this.publish()
    const attempt = entry.prepare(entry.intent, controller.signal, () => {
      if (this.active !== id || controller.signal.aborted) return
      this.entries.delete(id)
      this.active = undefined
      this.publish()
    })
    void attempt.catch((error: unknown) => {
      if (entry.controller !== controller || controller.signal.aborted) return
      const refusal = error instanceof Error && ('status' in error && (error.status === 401 || error.status === 403)
        || 'code' in error && error.code === 'access-revoked' || error.name === 'ProjectReadOnlyError')
      const preset = error instanceof SessionCreateError
        && (error.rpcError.code === 'agent-preset-invalid' || error.rpcError.code === 'agent-preset-not-found')
      entry.intent = { ...entry.intent, failure: refusal ? 'denied' : preset ? 'preset-unavailable' : 'unavailable' }
    }).finally(() => {
      if (entry.controller !== controller) return
      delete entry.controller
      if (!this.entries.has(id)) return
      entry.intent = { ...entry.intent, phase: 'unavailable' }
      this.publish()
    })
    observe?.(attempt, controller.signal)
  }

  /** Leave the editor while preserving any input for this intent. */
  hide(): void {
    if (this.active === undefined) return
    const entry = this.entries.get(this.active)
    if (entry !== undefined) {
      entry.controller?.abort()
      delete entry.controller
      if (entry.intent.text === '') this.entries.delete(this.active)
      else entry.intent = { ...entry.intent, phase: 'unavailable' }
    }
    this.active = undefined
    this.publish()
  }

  /** Check for input that still belongs to this document.
   * @returns true when leaving the document would lose unsynchronized input.
   */
  hasUnsavedDrafts(): boolean { return [...this.entries.values()].some(entry => entry.intent.text !== '') }

  /** Forget all content after a verified account change or document disposal. */
  clear(): void {
    for (const entry of this.entries.values()) entry.controller?.abort()
    this.entries.clear()
    this.active = undefined
    this.publish()
  }
}
