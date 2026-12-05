/**
 * InputHub: the SessionInputResolver implementation (`ctx.conversation.input`) — one
 * SessionInputShell per session, created inside the sessions provide
 * materialization (the 'input' standard-kit entry IS the
 * creation trigger) and torn down by the scope disposer (instance-and-scope
 * share one lifecycle). The hub registers the scoped input-mutation
 * listeners on each session's actx (the sole consumer side of the ui-input-trigger
 * bail events) and owns the default-sink choreography: every session is a
 * real host entity, so the sink is one unconditional prompt path.
 */
import type { ClientContext, ISessions, SessionBinding, SessionReference, SessionFace, SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import type { InputTriggerController, SubmitImageAttachment, SubmitOutcome } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import { queueReadFaceOf } from '../contract/queue.ts'
import type { ComposerKeyboard, DraftAttachmentId, DraftDocumentId, DraftInitializationOptions, SessionInputResolver, SessionInput } from './contract.ts'
import type { InputSubmitMode } from '../contract/composer-submission.ts'
import type { PopupDismissFace } from './facade.ts'
import { SessionInputShell } from './facade.ts'

/** Structural command face for per-session popup resolution. */
interface CommandFace {
  popupFor(actx: ClientContext): PopupDismissFace
}

/** Attachment-send face resolved lazily to keep hub/service construction acyclic. */
interface ConversationAttachmentFace {
  sendSession(
    session: SessionFace,
    text: string,
    imageIds: readonly DraftAttachmentId[],
    documentIds: readonly DraftDocumentId[],
    mode: InputSubmitMode,
    signal?: AbortSignal,
  ): Promise<SubmitOutcome>
  /** @param imageIds - draft-local image ids. @param signal - cancellation for byte encoding. */
  serializeDraftImages(imageIds: readonly DraftAttachmentId[], signal?: AbortSignal): Promise<readonly SubmitImageAttachment[]>
  releaseDraftImage(id: DraftAttachmentId): void
  releaseDraftDocuments(sessionId: SessionId, ids: readonly DraftDocumentId[]): void
}

/** Session-addressed input facade registry (SessionInputResolver face + composer-layer extras). */
export class InputHub implements SessionInputResolver {
  private readonly shells = new Map<SessionId, { binding: SessionBinding; shell: SessionInputShell }>()
  private disposed = false
  private readonly disposeShells = new Set<() => Promise<void>>()
  /** Initialization awaiting its Session's first shell; consumed once at shellFor. */
  private readonly pendingInits = new Map<SessionId, DraftInitializationOptions>()

  /**
   * @param ctx - client root context (services resolved lazily per call — boot order stays free).
   * @param t - conversation-namespace translate thunk (reads the active locale at call time).
   * @param draftIsSaved - verifies that this tab can recover the current mirrored Session record.
   * @param pendingNodeWrites - checks for unsynchronized durable drafts.
   * @param scopeRetired - releases view stores after the last shell for a Session retires.
   */
  constructor(
    private readonly rootCtx: ClientContext,
    private readonly t: TranslateNS<'conversation'>,
    private readonly draftIsSaved?: (sessionId: SessionId) => boolean,
    private readonly pendingNodeWrites?: () => boolean,
    private readonly scopeRetired?: (sessionId: SessionId) => void,
  ) {
    rootCtx.effect(() => async () => {
      this.disposed = true
      this.pendingInits.clear()
      await Promise.all([...this.disposeShells].map(dispose => dispose()))
    }, 'conversation.input: release session shells')
  }

  hasUnsavedDrafts(): boolean {
    if (this.pendingNodeWrites?.()) return true
    for (const pending of this.pendingInits.values()) {
      if (pending.prompt !== undefined && pending.prompt !== '') return true
    }
    for (const [id, { shell }] of this.shells) {
      const state = shell.snapshot
      if (state.imageIds.length > 0 || state.documentIds.length > 0
        || state.phase === 'adjudicating' || state.phase === 'submitting') return true
      if (state.draft !== '' && (!shell.hasDraftMirror || this.draftIsSaved?.(id) !== true)) return true
    }
    return false
  }

  /**
   * Resolve the facade for one session-scope ctx (SessionInputResolver face).
   * @param actx - session-scope context.
   * @returns the resident per-session facade.
   */
  for(actx: ClientContext): SessionInput {
    const sessions = this.sessions()
    const id = sessions.scopeOf(actx)
    if (id === undefined || sessions.sessionOf(actx) === undefined) throw new Error('conversation.input.for requires a live session scope')
    return this.shell(id)
  }

  /**
   * Resident shell for one session binding — the provide-channel entry
   * (called during scope materialization, BEFORE the scope record is
   * queryable, hence binding-fed and hence the thunked slash/popup deps).
   * Wires the scoped event listeners + teardown into the session scope.
   * @param binding - session assembly handle.
   * @returns the shell.
   */
  shellFor(binding: SessionBinding): SessionInputShell {
    if (this.disposed) throw new Error('conversation.input: owner was disposed')
    const existing = this.shells.get(binding.sessionId)
    if (existing?.binding === binding) return existing.shell
    const { sessionId: id, session, ctx: actx } = binding
    const pending = this.pendingInits.get(id)
    this.pendingInits.delete(id)
    const shell = new SessionInputShell({
      actx,
      inputTriggers: () => this.controller(actx),
      popup: () => this.popup(actx),
      queue: queueReadFaceOf(session),
      submissionBlock: () => this.sessions().list.getSnapshot().navigationBlockedSessionId === id
        ? this.t('placeholder.openingSession') : undefined,
      defaultSink: (text, imageIds, documentIds, mode, signal) =>
        this.sink(session, text, imageIds, documentIds, mode, signal),
      steerQueue: () => { void this.steerQueue(session, shell) },
      commandImages: {
        serialize: (ids, signal) => this.conversation().serializeDraftImages(ids, signal),
        // Asymmetric with serialize on purpose: release settles AFTER the
        // submit RPC, where session teardown may already have unloaded the
        // conversation service (the same tolerance as the scope disposer
        // above); leaked preview URLs then die with the document.
        release: (ids) => {
          const conversation = this.rootCtx.get('conversation') as ConversationAttachmentFace | undefined
          for (const imageId of ids) conversation?.releaseDraftImage(imageId)
        },
        unsupportedNotice: token => this.t('command.imagesUnsupported', {
          command: token.trim().replace(/^\//u, ''),
        }),
      },
    })
    this.shells.set(id, { binding, shell })
    // Initialize before any consumer can read the shell — the first
    // input-model read holds the complete draft, with no React effect
    // restoring text afterwards.
    if (pending !== undefined) this.applyDraftInitialization(shell, pending)
    const dispose = actx.effect(() => {
      let reference: SessionReference | undefined
      const reconcileOwner = (): void => {
        const state = shell.snapshot
        const pending = state.draft !== '' || state.imageIds.length > 0 || state.documentIds.length > 0
          || state.phase === 'adjudicating' || state.phase === 'submitting'
        if (pending && reference === undefined) {
          reference = this.sessions().retain(id, { source: 'composer' })
        } else if (!pending && reference !== undefined) {
          const previous = reference
          reference = undefined
          previous.release()
        }
      }
      const offs = [
        shell.state.subscribe(reconcileOwner),
        actx.on('slash/input-begin-command', req =>
          shell.beginCommand(req.claim, req.span) ? true : undefined),
        actx.on('slash/input-insert-reference', req =>
          shell.insertReference(req.reference, req.span) ? true : undefined),
        actx.on('slash/input-consume-token', req =>
          shell.consumeToken(req.guard) ? true : undefined),
        actx.on('slash/input-insert-text', req =>
          shell.insertText(req.text, req.span, req.continue === true) ? true : undefined),
      ]
      if (pending !== undefined && shell.snapshot.draft !== '') {
        const sessions = this.sessions()
        if (sessions.scope(id) === actx) {
          reconcileOwner()
        } else {
          // The first owner's publication makes this generation available to retain.
          const stop = sessions.retainInfo(id).subscribe(() => {
            if (sessions.scope(id) !== actx) return
            stop()
            reconcileOwner()
          })
          offs.push(stop)
        }
      }
      return () => {
        this.disposeShells.delete(dispose)
        for (const off of offs) off()
        const drafts = shell.snapshot.imageIds
        const documentDrafts = shell.snapshot.documentIds
        shell.dispose()
        const current = this.shells.get(id)?.shell === shell
        if (current) this.shells.delete(id)
        reference?.release()
        reference = undefined
        const conversation = this.rootCtx.get('conversation') as ConversationAttachmentFace | undefined
        for (const imageId of drafts) conversation?.releaseDraftImage(imageId)
        conversation?.releaseDraftDocuments(id, documentDrafts)
        if (current && !this.shells.has(id)) this.scopeRetired?.(id)
      }
    }, 'conversation.input: session shell')
    this.disposeShells.add(dispose)
    return shell
  }

  /**
   * Resident shell by session id (service-face path; the provide channel has
   * normally created it already — this covers direct id-addressed access).
   * @param id - session id.
   * @returns the shell.
   */
  shell(id: SessionId): SessionInputShell {
    const existing = this.shells.get(id)
    if (existing !== undefined) return existing.shell
    const binding = this.sessions().binding(id)
    if (binding === undefined) throw new Error(`conversation.input: session "${id}" resolved no binding`)
    return this.shellFor(binding)
  }

  /**
   * Existing shell only — unlike {@link shell}, resolves no binding and
   * creates nothing.
   * @param id - Session to look up.
   * @returns the live shell, or undefined when none exists.
   */
  peek(id: SessionId): SessionInputShell | undefined {
    return this.shells.get(id)?.shell
  }

  /**
   * Route draft initialization to one Session's input: applied at once when
   * the shell already exists, otherwise retained until shellFor creates it —
   * either way the first input-model read carries the complete draft.
   * @param id - target Session.
   * @param options - prompt text and/or the clear flag.
   */
  requestDraftInitialization(id: SessionId, options: DraftInitializationOptions): void {
    if (this.disposed) return
    const existing = this.shells.get(id)?.shell
    if (existing === undefined) {
      this.pendingInits.set(id, options)
      return
    }
    this.applyDraftInitialization(existing, options)
  }

  /**
   * Clear or prefill rules over one shell. A live submission owns the draft
   * and refuses the change; explicit clearing replaces text only — image and
   * document attachments are untouched.
   */
  private applyDraftInitialization(shell: SessionInputShell, options: DraftInitializationOptions): void {
    const snapshot = shell.snapshot
    if (snapshot.phase === 'adjudicating' || snapshot.phase === 'submitting') return
    if (options.clearPreviousDraft === true) {
      shell.setDraft(options.prompt ?? '')
      return
    }
    if (options.prompt !== undefined && snapshot.draft === '') shell.setDraft(options.prompt)
  }

  /**
   * Discard one session's unsent browser-owned input and release its resources.
   * This apply-layer operation is used only after an explicit navigation
   * confirmation; it never crosses the public SessionInput face or the durable
   * session log.
   * @param id - session whose draft is being discarded.
   */
  discardDraft(id: SessionId): void {
    const shell = this.shells.get(id)?.shell
    if (shell === undefined || !shell.attachmentsEditable) return
    const snapshot = shell.snapshot
    const conversation = this.conversation()
    for (const imageId of snapshot.imageIds) {
      if (shell.removeImage(imageId)) conversation.releaseDraftImage(imageId)
    }
    const removed = snapshot.documentIds.filter(documentId => shell.removeDocument(documentId))
    conversation.releaseDraftDocuments(id, removed)
    shell.setDraft('')
  }

  /**
   * The InputBar-exclusive keyboard command face: the shell
   * satisfies it structurally; package-internal — handed through the
   * composer-bar entry's inject, never across a plugin boundary.
   * @param id - session id.
   * @returns the shell as the keyboard face.
   */
  keyboard(id: SessionId): ComposerKeyboard {
    return this.shell(id)
  }

  /**
   * Resolve the optional slash controller for composer chrome that launches
   * the shared candidate menu without typing a trigger.
   * @param id - session id.
   * @returns the resident controller, or undefined when ui-input-trigger is absent.
   */
  inputTriggers(id: SessionId): InputTriggerController | undefined {
    const actx = this.sessions().scope(id)
    return actx === undefined ? undefined : this.controller(actx)
  }

  /**
   * Default sink: optimistic clear + prompt. The session is always a real
   * host entity (materialized when its workspace was picked), so there is
   * exactly one path; a failed first prompt is an ordinary prompt failure
   * (banner via promptError, draft restored only while untouched).
   */
  private sink(
    session: SessionFace,
    text: string,
    imageIds: readonly DraftAttachmentId[],
    documentIds: readonly DraftDocumentId[],
    mode: InputSubmitMode,
    signal: AbortSignal,
  ): Promise<SubmitOutcome> {
    if (text === '' && imageIds.length === 0 && documentIds.length === 0) {
      return Promise.resolve({ kind: 'success' })
    }
    return this.conversation().sendSession(session, text, imageIds, documentIds, mode, signal)
  }

  /**
   * Steer every still-pending queued message into the running turn, in FIFO
   * order — the same strict-steer operation as the queue dock's per-row
   * button. A turn closing mid-way (`steer-unavailable`) or a row already
   * claimed by the agent (`queue-item-not-found`) converges silently, while a
   * genuine failure surfaces as one composer notice. Repeated triggers
   * (e.g. two rapid empty-draft chords) rely on that `queue-item-not-found`
   * convergence: the snapshot may still list a row the host already steered,
   * and the duplicate strict steer is a silent no-op.
   * @param session - the addressed host session.
   * @param shell - the resident shell (notice outlet).
   */
  private async steerQueue(session: SessionFace, shell: SessionInputShell): Promise<void> {
    const queued = session.getSnapshot().queue.filter(item => item.placement === 'queued')
    if (queued.length === 0) return
    for (const item of queued) {
      const result = await session.updateQueue(item.id, { kind: 'steer' })
      if (result.ok) continue
      if (result.error.code === 'steer-unavailable' || result.error.code === 'queue-item-not-found') return
      shell.notify('error', this.t('queue.steerFailed'))
      return
    }
  }

  private controller(actx: ClientContext): InputTriggerController | undefined {
    const inputTriggers = this.rootCtx.get('inputTriggers')
    return inputTriggers?.sessionOf(actx)
  }

  private popup(actx: ClientContext): PopupDismissFace | undefined {
    const command = this.rootCtx.get('commandUi') as CommandFace | undefined
    return command?.popupFor(actx)
  }

  private sessions(): ISessions {
    const sessions = this.rootCtx.get('sessions')
    if (sessions === undefined) throw new Error('conversation.input: sessions service unavailable')
    return sessions
  }

  private conversation(): ConversationAttachmentFace {
    const conversation = this.rootCtx.get('conversation') as ConversationAttachmentFace | undefined
    if (conversation === undefined) throw new Error('conversation.input: conversation service unavailable')
    return conversation
  }
}
