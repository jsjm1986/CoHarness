/**
 * SessionInput shell over the pure input machine: the sole machine caller
 * and effect executor. Owns the InputState store (machine state + the queue
 * overlay), the notice channel, and the submit transaction plumbing
 * (adjudicate via the session's InputTriggerController; claim.submit; default
 * sink). Package-private; the hub alone constructs it and wires the scoped
 * event listeners onto it.
 */
import type { ClientContext, ObservableSnapshot, SessionEventSource, SessionEventLikeEntry, SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { createSnapshotStore, threadMessageKind } from '@deepseek-ai/dsh-client-runtime/client'
import type { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type {
  ArbitrateKey, ArbitrateOutcome, CommandClaim, ConsumeTokenRequest, PickOutcome,
  ReferenceInsert, InputTriggerController, SubmitImageAttachment, SubmitOutcome, TokenSpan,
} from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type {
  DraftAttachmentId, DraftDocumentId, DraftSnapshot, EditRange, EditSelection, InputActions, InputEffect, InputNotice,
  InputState, PasteComponent, QueuedMessage, SessionInput, SubmitAttempt,
} from './contract.ts'
import type { InputSubmitMode } from '../contract/composer-submission.ts'
import { emptyDraftRevision } from '../contract/composer-submission.ts'
import { InputMachine } from './machine.ts'
import { readPersistedDraft } from './persisted-draft.ts'

/** Popup face the shell needs (dismissal only; typed structurally to avoid a value import). */
export interface PopupDismissFace {
  dismiss(): void
}

/**
 * Construction dependencies of one facade. The slash/popup faces are THUNKS: the
 * shell is created inside the sessions provide materialization (before the
 * scope record is queryable), where `slash.sessionOf`/`command.popupFor`
 * cannot resolve yet — resolution defers to first interactive use.
 */
export interface SessionInputDeps {
  /** Only the loaded window of this session contributes history to its composer. */
  events?: SessionEventSource | undefined
  /** Session-scope ctx handed to claim.submit transactions. */
  actx: ClientContext
  /** Enter adjudication face resolver; absent/undefined answer = every '/' line falls to the default sink. */
  inputTriggers?: (() => InputTriggerController | undefined) | undefined
  /** PopupSelect shell face resolver (dismissal on submit lock / escape). */
  popup?: (() => PopupDismissFace | undefined) | undefined
  /** Queue read face; overlaid onto InputState.queue (absent = empty). */
  queue?: ObservableSnapshot<readonly QueuedMessage[]> | undefined
  /** Current navigation refusal; omission leaves submission available. */
  submissionBlock?: (() => string | undefined) | undefined
  /**
   * Steer every still-pending queued message into the running turn, in FIFO
   * order (the empty-draft accelerated-Enter gesture); absent = unsupported.
   */
  steerQueue?: (() => void) | undefined
  /** The plain-message sink (send choreography / materialize fork — the hub owns it). */
  defaultSink(
    text: string,
    imageIds: readonly DraftAttachmentId[],
    documentIds: readonly DraftDocumentId[],
    mode: InputSubmitMode,
    signal: AbortSignal,
  ): Promise<SubmitOutcome>
  /** Command-plane image plumbing (the hub owns the conversation face and the copy). */
  commandImages: {
    /** Resolve ordered draft ids to wire payloads without sending them; rejects when an id no longer resolves. */
    serialize(ids: readonly DraftAttachmentId[], signal?: AbortSignal): Promise<readonly SubmitImageAttachment[]>
    /** Free consumed draft images after a successful command submit. */
    release(ids: readonly DraftAttachmentId[]): void
    /** Localized composer notice for a claimed command that does not accept images. */
    unsupportedNotice(token: string): string
  }
}

/** Guard tier from the machine phase. */
function guardOf(phase: InputState['phase']): 'plain' | 'claimed' | 'frozen' {
  switch (phase) {
    case 'plain': return 'plain'
    case 'claimed': return 'claimed'
    default: return 'frozen' // adjudicating / submitting
  }
}

const EMPTY_QUEUE: readonly QueuedMessage[] = []

/** No-pipeline lexicon: zero text-ref decorations. */
const EMPTY_LEXICON: ReadonlyMap<'/' | '@', readonly string[]> = new Map()

/** One recallable prompt; a run of consecutive identical prompts folds into one, spanning `oldest`..`newest`. */
interface LoadedPrompt {
  readonly text: string
  readonly newest: SessionSeq
  oldest: SessionSeq
}

/**
 * The recallable human prompts of a loaded event window, newest first:
 * their joined text blocks, skipping cross-chat deliveries and prompts
 * without text, and folding consecutive repeats.
 * @param entries - the loaded window, oldest first.
 * @returns prompts newest first.
 */
function loadedPrompts(entries: readonly SessionEventLikeEntry[]): readonly LoadedPrompt[] {
  const prompts: LoadedPrompt[] = []
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (entry?.type !== 'event' || entry.event.type !== 'user/message' || entry.event.data.source.kind !== 'user') continue
    const { source, content } = entry.event.data
    if (threadMessageKind(source, content) !== undefined) continue
    const text = content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
    if (text.trim() === '') continue
    const last = prompts.at(-1)
    if (last?.text === text) last.oldest = entry.event.seq
    else prompts.push({ text, newest: entry.event.seq, oldest: entry.event.seq })
  }
  return prompts
}

/**
 * The per-session input facade: scoped-event application verbs +
 * setDraft/submit + the published InputState store.
 */
export class SessionInputShell implements SessionInput {
  /** Published machine state + queue overlay (the InputZone currency source). */
  readonly state: SnapshotStore<InputState>
  /** Latest surfaced notice (null after clear); the bar renders errors as banners and information inline. */
  readonly notices: SnapshotStore<InputNotice | null> = createSnapshotStore<InputNotice | null>(null)
  /** The public provide-channel action face (one stable identity per session). */
  readonly actions: InputActions = {
    setDraft: (input) => { this.setDraft(input) },
    captureInsertion: () => {
      const snapshot = this.snapshot
      const caret = this.lastCaret ?? snapshot.draft.length
      return { start: caret, end: caret, draftRev: snapshot.draftRev }
    },
    insertText: (text, span, options) => {
      if (this.snapshot.phase === 'adjudicating' || this.snapshot.phase === 'submitting' || this.disposed) return false
      if (options?.onlyIfEmpty && emptyDraftRevision(this.snapshot) === undefined) return false
      return this.insertText(text, span)
    },
    addImages: ids => this.addImages(ids),
    removeImage: (id) => { this.removeImage(id) },
    pruneImages: (ids) => { this.pruneImages(ids) },
    addDocuments: ids => this.addDocuments(ids),
    removeDocument: (id) => { this.removeDocument(id) },
    pruneDocuments: (ids) => { this.pruneDocuments(ids) },
    submit: () => { this.submit('queue') },
  }

  // Real wall clock: the typing-run merge window must actually expire in
  // production (the machine's no-clock default is a constant for pure tests).
  private readonly core = new InputMachine({ now: () => Date.now() })
  private noticeSeq = 0
  private imageIds: readonly DraftAttachmentId[] = []
  private documentIds: readonly DraftDocumentId[] = []
  private attachmentSend: {
    readonly controller: AbortController
    readonly imageIds: readonly DraftAttachmentId[]
    readonly documentIds: readonly DraftDocumentId[]
  } | undefined
  private disposed = false
  private recallPosition: { seq: SessionSeq; rev: number } | undefined
  /** Last shell-reported caret (track()); undefined until the composer binds. */
  private lastCaret: number | undefined
  /** Queue projection subscription owned by this shell's lifetime. */
  private queueUnsubscribe: (() => void) | undefined
  /** Draft persistence mirror; semantic references omit machine-local identities. */
  private mirrorFn: ((draft: string | DraftSnapshot) => void) | undefined

  constructor(private readonly deps: SessionInputDeps) {
    this.state = createSnapshotStore<InputState>(this.compose())
    this.queueUnsubscribe = deps.queue?.subscribe(() => { this.publish() })
  }

  // ---- SessionInput face ----

  /**
   * Single draft write path (all mutation rides machine events).
   * @param input - the full next draft, or a carried structured snapshot
   * (reference spans re-mint; see the `draft-restored` machine event).
   * @param editRange - the DOM-observed edit shape, when the caller knows it
   * (narrows the machine's occurrence math; absent → diff scan).
   */
  setDraft(input: string | DraftSnapshot, editRange?: EditRange): void {
    if (typeof input !== 'string') {
      this.run(this.core.dispatch({ type: 'draft-restored', snapshot: input }))
      return
    }
    this.lastCaret = input.length
    this.run(this.core.dispatch({ type: 'draft-changed', draft: input, ...(editRange !== undefined ? { editRange } : {}) }))
  }

  draftSnapshot(): DraftSnapshot {
    return captureDraft(this.snapshot)
  }

  /** Append ordered image ids unless an admission transaction is locked. */
  addImages(ids: readonly DraftAttachmentId[]): boolean {
    if (!this.attachmentsEditable) return false
    if (ids.length === 0) return true
    this.imageIds = [...this.imageIds, ...ids]
    this.publish()
    return true
  }

  /** Whether navigation or a user action may change this draft's unreserved attachments. */
  get attachmentsEditable(): boolean {
    return !this.disposed && guardOf(this.core.state.phase) !== 'frozen'
  }

  /**
   * Remove an unreserved image from this draft before releasing its browser resource.
   * @param id - local draft image id.
   * @returns whether this draft owned and removed the image.
   */
  removeImage(id: DraftAttachmentId): boolean {
    if (!this.attachmentsEditable || this.attachmentSend?.imageIds.includes(id) === true) return false
    const next = this.imageIds.filter(candidate => candidate !== id)
    if (next.length === this.imageIds.length) return false
    this.imageIds = next
    this.publish()
    return true
  }

  /**
   * Move unreserved image ownership before either shell publishes the change.
   * @param target - the opened Session in the same Runtime.
   * @returns whether both drafts accept a transfer.
   */
  transferImagesTo(target: SessionInputShell): boolean {
    if (!this.attachmentsEditable || !target.attachmentsEditable) return false
    const moved = this.availableImages()
    if (moved.length > 0) {
      this.imageIds = this.imageIds.filter(id => this.attachmentSend?.imageIds.includes(id) === true)
      target.imageIds = [...target.imageIds, ...moved]
      target.publish()
      this.publish()
    }
    return true
  }

  private availableImages(): readonly DraftAttachmentId[] {
    const reserved = this.attachmentSend?.imageIds
    return reserved === undefined || reserved.length === 0
      ? this.imageIds : this.imageIds.filter(id => !reserved.includes(id))
  }

  /**
   * Keep only image ids that still resolve in the browser attachment registry.
   * @param available - live registry ids.
   */
  pruneImages(available: readonly DraftAttachmentId[]): void {
    const keep = new Set(available)
    const next = this.imageIds.filter(id => keep.has(id))
    if (next.length === this.imageIds.length) return
    this.imageIds = next
    this.publish()
  }

  /** Append ordered document ids unless an admission transaction is locked. */
  addDocuments(ids: readonly DraftDocumentId[]): boolean {
    if (!this.attachmentsEditable) return false
    if (ids.length === 0) return true
    this.documentIds = [...this.documentIds, ...ids]
    this.publish()
    return true
  }

  /**
   * Remove one draft id before its caller releases the browser-owned document.
   * @param id - draft document id to remove.
   * @returns true when the id was attached and no pending submission owned it.
   */
  removeDocument(id: DraftDocumentId): boolean {
    if (this.snapshot.lockedDocumentIds?.includes(id) === true) return false
    const next = this.documentIds.filter(candidate => candidate !== id)
    if (next.length === this.documentIds.length) return false
    this.documentIds = next
    this.publish()
    return true
  }

  /**
   * Keep only document ids that still resolve in the browser document registry.
   * @param available - document ids that remain registered by the controller.
   */
  pruneDocuments(available: readonly DraftDocumentId[]): void {
    const keep = new Set(available)
    const next = this.documentIds.filter(id => keep.has(id))
    if (next.length === this.documentIds.length) return
    this.documentIds = next
    this.publish()
  }

  /**
   * Restore failed document ids before any documents added after admission.
   * @param ids - document ids from the failed submission.
   */
  restoreDocuments(ids: readonly DraftDocumentId[]): void {
    const current = new Set(this.documentIds)
    this.documentIds = [...ids.filter(id => !current.has(id)), ...this.documentIds]
    this.publish()
  }

  /**
   * Retire admitted attachments and clear the draft only if it was untouched during this send.
   */
  private commitSend(imageIds: readonly DraftAttachmentId[], documentIds: readonly DraftDocumentId[], draftRev: number): void {
    const submitted = new Set(imageIds)
    this.imageIds = this.imageIds.filter(id => !submitted.has(id))
    const submittedDocuments = new Set(documentIds)
    this.documentIds = this.documentIds.filter(id => !submittedDocuments.has(id))
    if (this.snapshot.draftRev === draftRev) this.run(this.core.dispatch({ type: 'send-committed' }))
    else this.publish()
  }

  /** Undo the latest transaction (InputBar intercepts the platform chord). */
  undo(): void {
    this.run(this.core.dispatch({ type: 'undo' }))
  }

  /** Redo the latest undone transaction. */
  redo(): void {
    this.run(this.core.dispatch({ type: 'redo' }))
  }

  /**
   * Paste text over the selection in one transaction, with any hot-snapshot
   * sync matches componentized inside it.
   * @param text - pasted plain text.
   * @param selection - replaced selection in draft coordinates.
   * @param components - sync-matched reference components (disjoint, inside `text`).
   * @param generation - projection generation for late async-upgrade guards.
   */
  pasteBegin(text: string, selection: EditSelection, components?: readonly PasteComponent[], generation?: number): void {
    this.run(this.core.dispatch({
      type: 'paste-begin', text, selection,
      ...(components !== undefined ? { components } : {}),
      ...(generation !== undefined ? { generation } : {}),
    }))
  }

  /** End the live paste-match attempt (caret/selection ops and Slash updates the machine cannot see). */
  invalidatePaste(): void {
    this.run(this.core.dispatch({ type: 'invalidate-paste' }))
  }

  /**
   * Enter adjudication + submit transaction + default sink. Effects fan out
   * from the machine; this method only feeds the event. Lock entry
   * (adjudicating/submitting) force-closes the transient layers: the popup
   * dismisses and the menu tracks frozen.
   */
  submit(mode: InputSubmitMode = 'queue'): void {
    const block = this.deps.submissionBlock?.()
    if (block !== undefined) {
      this.notify('info', block)
      return
    }
    if (this.snapshot.draft.trim() === '' && (this.imageIds.length > 0 || this.documentIds.length > 0)) {
      if (this.snapshot.phase === 'plain' && this.attachmentSend === undefined) void this.sendAttachments(mode)
      return
    }
    // Claimed pre-gate: a claim that does not declare image acceptance never
    // submits while images are attached — one notice, everything retained.
    // Enter-time adjudication applies the same policy for unclaimed lines
    // inside the command source itself.
    const before = this.snapshot
    if (before.phase === 'claimed' && this.availableImages().length > 0 && before.claim?.images !== true) {
      this.notify('error', this.deps.commandImages.unsupportedNotice(before.claim?.token ?? before.draft))
      return
    }
    this.run(this.core.dispatch({ type: 'enter', mode }))
    const phase = this.snapshot.phase
    if (phase === 'adjudicating' || phase === 'submitting') {
      this.deps.popup?.()?.dismiss()
      this.deps.inputTriggers?.()?.track(this.snapshot.draft, 0, { tier: 'frozen' }, this.snapshot.draftRev)
    }
  }

  private async sendAttachments(mode: InputSubmitMode): Promise<void> {
    const { imageIds, documentIds } = this
    const { draftRev } = this.snapshot
    const controller = new AbortController()
    this.attachmentSend = { controller, imageIds, documentIds }
    this.publish()
    let outcome: SubmitOutcome
    try {
      outcome = await this.deps.defaultSink('', imageIds, documentIds, mode, controller.signal)
    } catch (error: unknown) {
      outcome = { kind: 'error', text: error instanceof Error ? error.message : String(error) }
    }
    if (controller.signal.aborted) return
    this.attachmentSend = undefined
    if (outcome.kind === 'success') this.commitSend(imageIds, documentIds, draftRev)
    else {
      this.publish()
      if (outcome.text !== undefined) this.notify('error', outcome.text)
    }
  }

  /**
   * Feed a draft/caret change through trigger detection (guard derived from
   * the machine phase).
   * @param draft - live draft text.
   * @param caret - caret position in draft coordinates.
   */
  track(draft: string, caret: number): void {
    this.lastCaret = caret
    this.deps.inputTriggers?.()?.track(draft, caret, { tier: guardOf(this.snapshot.phase) }, this.snapshot.draftRev)
  }

  /**
   * Recall consecutive distinct human prompts while the draft remains unedited.
   * @param direction - step towards older history or back to the empty draft.
   * @returns whether an adjacent prompt replaced the draft.
   */
  recallHistory(direction: 'older' | 'newer'): boolean {
    const { phase, draft, draftRev } = this.snapshot
    if (this.disposed || phase !== 'plain') return false
    const position = this.recallPosition?.rev === draftRev ? this.recallPosition : undefined
    if (position === undefined && (draft !== '' || direction === 'newer')) return false
    const prompts = loadedPrompts(this.deps.events?.getSnapshot().entries ?? [])
    const current = position === undefined ? -1
      : prompts.findIndex(prompt => prompt.oldest <= position.seq && position.seq <= prompt.newest)
    if (position !== undefined && current < 0) return false
    const next = current + (direction === 'older' ? 1 : -1)
    if (next < -1 || next >= prompts.length) return false
    const target = prompts[next]
    this.setDraft(target?.text ?? '')
    this.recallPosition = target === undefined ? undefined : { seq: target.newest, rev: this.snapshot.draftRev }
    return true
  }

  /**
   * Keyboard arbitration while the menu is open.
   * @param key - the intercepted key.
   * @param composing - IME composition guard state.
   * @returns the menu's verdict; 'pass' when no pipeline is mounted.
   */
  arbitrate(key: ArbitrateKey, composing: boolean): ArbitrateOutcome {
    return this.deps.inputTriggers?.()?.arbitrate(key, composing) ?? 'pass'
  }

  /**
   * Steer every still-pending queued message into the running turn (the
   * empty-draft accelerated-Enter gesture). Execution belongs to the hub's
   * queue choreography; absent dep = the gesture falls back to the machine's
   * empty-draft no-op.
   */
  steerQueue(): void {
    this.deps.steerQueue?.()
  }

  /**
   * Space adjudication over the controller's hot state.
   * @returns true = a claim/insert was applied — the caller preventDefaults.
   */
  space(): boolean {
    const inputTriggers = this.deps.inputTriggers?.()
    if (inputTriggers === undefined) return false
    const consumed = inputTriggers.onSpace()
    // Machine-driven draft replacement never passes through onChange, so
    // re-track: the caret lands after the token, where detection sees
    // whitespace and closes the menu.
    if (consumed) {
      const next = this.snapshot
      inputTriggers.track(next.draft, next.draft.length, { tier: guardOf(next.phase) }, next.draftRev)
    }
    return consumed
  }

  /** Dismiss the popupSelect shell (any interaction outside the box). */
  dismissPopup(): void {
    this.deps.popup?.()?.dismiss()
  }

  /**
   * Hot plain-text reference lexicon source for the decoration scan
   * (the plain-text-reference decision;
   * see .agents/notes/implemented/architecture/2026-07-25-web-input-machine-and-slash-pipeline.md):
   * delegates to the controller's aggregated store. Stable
   * identity per shell; without a pipeline the snapshot is the empty Map and
   * subscribers never fire.
   */
  readonly lexicon: ObservableSnapshot<ReadonlyMap<'/' | '@', readonly string[]>> = {
    getSnapshot: () => this.deps.inputTriggers?.()?.lexicon.getSnapshot() ?? EMPTY_LEXICON,
    subscribe: fn => this.deps.inputTriggers?.()?.lexicon.subscribe(fn) ?? (() => {}),
  }

  /**
   * Apply one command claim (scoped begin-command event listener body).
   * @param claim - the command claim from the pick path.
   * @param span - pick-time span snapshot.
   * @returns whether the machine accepted (phase + span CAS passed and the draft mutated).
   */
  beginCommand(claim: CommandClaim, span: TokenSpan): boolean {
    const before = this.core.state.draftRev
    this.run(this.core.dispatch({ type: 'begin-command', claim, span }))
    return this.core.state.phase === 'claimed' && this.core.state.draftRev !== before
  }

  /**
   * Apply one reference insertion (scoped insert-reference event listener body).
   * @param ref - the reference insertion from the pick path.
   * @param span - pick-time span snapshot.
   * @returns whether the machine accepted.
   */
  insertReference(ref: ReferenceInsert, span: TokenSpan): boolean {
    const before = this.core.state.draftRev
    this.run(this.core.dispatch({ type: 'insert-ref', reference: ref, span }))
    return this.core.state.draftRev !== before
  }

  /**
   * Consume one command token after business success (scoped consume-token
   * event listener body). Span guard: revision CAS then splice; bare-token
   * guard: trimmed-draft equality then clear.
   * @param guard - exact span or bare-token guard.
   * @returns whether the token was consumed.
   */
  consumeToken(guard: ConsumeTokenRequest['guard']): boolean {
    const snapshot = this.core.state
    if (guard.kind === 'span') {
      if (guard.span.draftRev !== snapshot.draftRev) return false
      const draft = snapshot.draft
      this.setDraft(draft.slice(0, guard.span.start) + draft.slice(guard.span.end))
      return true
    }
    if (snapshot.draft.trim() !== guard.token) return false
    this.setDraft('')
    return true
  }

  /**
   * Insert plain reference text over the pick-time span (scoped insert-text
   * event listener body; plain-text-reference decision, web-input-machine
   * note). Same CAS-then-splice shape as the
   * consume-token span branch: the machine sees an ordinary draft-changed
   * transaction (one undo step), no occurrence is minted — the chip look is
   * a scan-derived decoration, never state.
   * @param text - the plain reference text to splice in (e.g. `/name `).
   * @param span - pick-time span snapshot (draftRev CAS).
   * @param keepCompleting - re-track at the caret after the splice so an open
   * token (a directory pick's trailing slash) reopens the menu.
   * @returns whether the text was applied.
   */
  insertText(text: string, span: TokenSpan, keepCompleting = false): boolean {
    const snapshot = this.core.state
    if (span.draftRev !== snapshot.draftRev) return false
    const draft = snapshot.draft
    this.setDraft(draft.slice(0, span.start) + text + draft.slice(span.end))
    this.lastCaret = span.start + text.length
    if (keepCompleting) {
      // Machine-driven draft replacement never passes through onChange, so
      // re-track at the caret inside the still-open token (see space()).
      const next = this.snapshot
      this.deps.inputTriggers?.()?.track(next.draft, span.start + text.length, { tier: guardOf(next.phase) }, next.draftRev)
    }
    return true
  }

  /**
   * Surface a notice from outside the machine (detached command results).
   * @param level - severity tier.
   * @param text - notice body.
   */
  notify(level: 'info' | 'error', text: string): void {
    this.noticeSeq += 1
    this.notices.set({ level, text, seq: this.noticeSeq })
  }

  // ---- wiring-layer extras (not on the frozen SessionInput face) ----

  /** Teardown: abort any in-flight attempt and stop accepting async settlements. */
  dispose(): void {
    this.mirrorFn = undefined
    const unsubscribe = this.queueUnsubscribe
    this.queueUnsubscribe = undefined
    unsubscribe?.()
    this.disposed = true
    this.attachmentSend?.controller.abort(new Error('session input disposed'))
    this.attachmentSend = undefined
    this.run(this.core.dispatch({ type: 'release' }))
  }

  /** Read the live machine state (guard derivation reads here). */
  get snapshot(): InputState {
    return this.state.getSnapshot()
  }

  /**
   * Restore an empty, editable input from persisted data and bind its mirror.
   * An existing draft or live submission takes precedence. Binding immediately
   * persists the current semantic draft, including input prepared before mount.
   * The store writer remains bound until this input is disposed, including
   * while its Conversation view is hidden. It must not capture view-local state.
   * @param write - store draft write.
   * @param initialDraft - optional JSON-parsed draft from the session store.
   * @returns an optional early-release disposer for a shorter-lived store owner.
   */
  bindMirror(write: (draft: string | DraftSnapshot) => void, initialDraft?: unknown): () => void {
    if (this.snapshot.draft === '' && initialDraft !== undefined) {
      this.setDraft(readPersistedDraft(initialDraft))
    }
    this.mirrorFn = write
    write(persistDraft(this.snapshot))
    return () => {
      if (this.mirrorFn === write) this.mirrorFn = undefined
    }
  }

  /** Whether current input changes reach the owning Session store synchronously. */
  get hasDraftMirror(): boolean { return this.mirrorFn !== undefined }

  // ---- effect executor ----

  private run(effects: readonly InputEffect[]): void {
    for (const fx of effects) this.execute(fx)
    this.publish()
  }

  private execute(fx: InputEffect): void {
    switch (fx.type) {
      case 'notice': {
        this.noticeSeq += 1
        this.notices.set({ level: fx.level, text: fx.text, seq: this.noticeSeq })
        return
      }
      case 'adjudicate': {
        this.adjudicate(fx.attempt, fx.draft)
        return
      }
      case 'begin-submit': {
        this.beginSubmit(fx.attempt, fx.claim, fx.args)
        return
      }
      case 'default-sink': {
        this.sinkSerialized(fx.attempt, fx.draft, fx.mode)
        return
      }
      default:
        return // machine-internal effects (mirror rides publish)
    }
  }

  /**
   * Prompt serialization before the sink: expand each
   * inline reference range to its owner's model form via the session controller's
   * codec routing. Owner missing / serialize failure / disposal blocks the
   * send — notice + draft and chips retained, never a silent downgrade to
   * the clipboard text. Chip-free drafts skip the async detour.
   */
  private sinkSerialized(attempt: SubmitAttempt, draft: string, mode: InputSubmitMode): void {
    const imageIds = this.availableImages()
    const documentIds = this.documentIds.filter(id => this.attachmentSend?.documentIds.includes(id) !== true)
    const occurrences = this.core.state.occurrences
    if (occurrences.length === 0) {
      this.settleSubmit(
        attempt,
        this.deps.defaultSink(draft.trim(), imageIds, documentIds, mode, attempt.signal),
        imageIds,
        documentIds,
      )
      return
    }
    const inputTriggers = this.deps.inputTriggers?.()
    const controller = new AbortController()
    const serializationSignal = AbortSignal.any([attempt.signal, controller.signal])
    void Promise.all(occurrences.map(async (o) => {
      if (inputTriggers === undefined) throw new Error(`no serializer for reference source "${o.source}"`)
      return {
        offset: o.offset,
        length: o.length,
        text: await inputTriggers.serializeReference(o.source, o.ref, serializationSignal),
      }
    })).then(
      (parts) => {
        if (this.dead(attempt)) return
        // Splice model forms over their display ranges (offsets are draft-time;
        // parts arrive offset-sorted since the table is).
        let out = ''
        let cursor = 0
        for (const part of parts) {
          out += draft.slice(cursor, part.offset) + part.text
          cursor = part.offset + part.length
        }
        out += draft.slice(cursor)
        this.settleSubmit(
          attempt,
          this.deps.defaultSink(out.trim(), imageIds, documentIds, mode, attempt.signal),
          imageIds,
          documentIds,
        )
      },
      (error: unknown) => {
        controller.abort()
        if (this.dead(attempt)) return
        const message = error instanceof Error ? error.message : String(error)
        this.run(this.core.dispatch({ type: 'submit-settled', attempt, ok: false, message }))
      },
    )
  }

  /** Settle one admission attempt; successful sends consume only their captured images. */
  private settleSubmit(
    attempt: SubmitAttempt,
    pending: Promise<SubmitOutcome>,
    imageIds: readonly DraftAttachmentId[] = [],
    documentIds: readonly DraftDocumentId[] = [],
  ): void {
    pending.then(
      (outcome) => {
        if (this.dead(attempt)) return
        if (outcome.kind === 'success' && imageIds.length > 0) {
          const submitted = new Set(imageIds)
          this.imageIds = this.imageIds.filter(id => !submitted.has(id))
        }
        if (outcome.kind === 'success' && documentIds.length > 0) {
          const submitted = new Set(documentIds)
          this.documentIds = this.documentIds.filter(id => !submitted.has(id))
        }
        this.run(this.core.dispatch({
          type: 'submit-settled',
          attempt,
          ok: outcome.kind === 'success',
          outcome,
        }))
      },
      (error: unknown) => {
        if (this.dead(attempt)) return
        this.run(this.core.dispatch({
          type: 'submit-settled',
          attempt,
          ok: false,
          message: error instanceof Error ? error.message : String(error),
        }))
      },
    )
  }

  /** Enter adjudication: poll the session controller; failure = notice + draft retained (never a silent downgrade). */
  private adjudicate(attempt: SubmitAttempt, draft: string): void {
    const inputTriggers = this.deps.inputTriggers?.()
    if (inputTriggers === undefined) {
      // No pipeline mounted: the '/' line is an ordinary message.
      this.run(this.core.dispatch({ type: 'adjudicated', attempt, outcome: undefined }))
      return
    }
    inputTriggers.adjudicate(draft.trim(), attempt.signal, { images: this.availableImages().length }).then(
      (outcome: PickOutcome) => {
        if (this.dead(attempt)) return
        this.run(this.core.dispatch({ type: 'adjudicated', attempt, outcome }))
      },
      (error: unknown) => {
        if (this.dead(attempt)) return
        const message = error instanceof Error ? error.message : String(error)
        this.run(this.core.dispatch({ type: 'adjudication-failed', attempt, message }))
      },
    )
  }

  /**
   * The submit transaction: claim.submit against the session scope; ok maps
   * from the outcome kind. An accepting claim receives the serialized draft
   * images, which are cleared and released only on a success outcome; a
   * failure (serialize, transport, or handler error) keeps draft and images
   * for correction.
   */
  private beginSubmit(attempt: SubmitAttempt, claim: CommandClaim, args: string): void {
    const imageIds = claim.images === true ? this.availableImages() : []
    Promise.resolve()
      .then(async () => {
        const images = imageIds.length > 0
          ? await this.deps.commandImages.serialize(imageIds, attempt.signal)
          : []
        // Serialization may outlive the attempt (large files, session
        // teardown); a dead attempt must not reach the Host executor.
        if (this.dead(attempt)) return undefined
        return claim.submit(args, this.deps.actx, images)
      })
      .then(
        (outcome) => {
          if (outcome === undefined || this.dead(attempt)) return
          if (outcome.kind === 'success' && imageIds.length > 0) {
            const submitted = new Set(imageIds)
            this.imageIds = this.imageIds.filter(id => !submitted.has(id))
            this.deps.commandImages.release(imageIds)
          }
          this.run(this.core.dispatch({
            type: 'submit-settled', attempt, ok: outcome.kind === 'success', outcome,
            ...(outcome.kind === 'error' && outcome.text === undefined ? { message: 'command failed' } : {}),
          }))
        },
        (error: unknown) => {
          if (this.dead(attempt)) return
          const message = error instanceof Error ? error.message : String(error)
          this.run(this.core.dispatch({ type: 'submit-settled', attempt, ok: false, message }))
        },
      )
  }

  /** Late-settlement guard: superseded attempts and disposed facades drop silently. */
  private dead(attempt: SubmitAttempt): boolean {
    return this.disposed || attempt.signal.aborted
  }

  private compose(): InputState {
    const core = this.core.state
    const frozen = guardOf(core.phase) === 'frozen'
    const lockedImageIds = frozen ? this.imageIds : this.attachmentSend?.imageIds
    const lockedDocumentIds = frozen ? this.documentIds : this.attachmentSend?.documentIds
    return {
      ...core,
      imageIds: this.imageIds,
      documentIds: this.documentIds,
      ...(lockedImageIds !== undefined && lockedImageIds.length > 0 ? { lockedImageIds } : {}),
      ...(lockedDocumentIds !== undefined && lockedDocumentIds.length > 0 ? { lockedDocumentIds } : {}),
      queue: this.deps.queue?.getSnapshot() ?? EMPTY_QUEUE,
    }
  }

  private publish(): void {
    const next = this.compose()
    // Snapshot identity contract: subscribers re-render only when a member
    // actually moved. Session/queue notifies that leave input state
    // untouched must not republish a fresh object — every gratuitous set
    // schedules a synchronous render on every InputZone subscriber.
    const previous = this.state.getSnapshot()
    if (!sameInputState(previous, next)) this.state.set(next)
    if (previous.draft !== next.draft || previous.occurrences !== next.occurrences
      || previous.claim?.token !== next.claim?.token) {
      this.mirrorFn?.(persistDraft(next))
    }
  }
}

/** Copy semantic draft data without carrying occurrence ids or executable claims. */
function captureDraft(state: InputState): DraftSnapshot {
  return {
    text: state.draft,
    references: state.occurrences.map(({ occurrenceId: _, ...reference }) => reference),
    ...state.claim === undefined ? {} : { command: { token: state.claim.token } },
  }
}

/** Plain drafts retain the compact string representation accepted by older clients. */
function persistDraft(state: InputState): string | DraftSnapshot {
  return state.occurrences.length === 0 && state.claim === undefined ? state.draft : captureDraft(state)
}

/**
 * Field-wise equality between two composed states. Every member is already
 * reference-stable between mutations (machine arrays, queue mirror, shell
 * id lists); `claim` is rebuilt per read, so it compares by members.
 */
function sameInputState(a: InputState, b: InputState): boolean {
  if (!(
    a.draft === b.draft
    && a.draftRev === b.draftRev
    && a.phase === b.phase
    && a.occurrences === b.occurrences
    && a.paste === b.paste
    && a.imageIds === b.imageIds
    && a.documentIds === b.documentIds
    && a.lockedImageIds === b.lockedImageIds
    && a.lockedDocumentIds === b.lockedDocumentIds
    && a.queue === b.queue
  )) return false
  const claim = a.claim
  const other = b.claim
  if (claim === undefined || other === undefined) return claim === other
  return claim.token === other.token && claim.hint === other.hint && claim.images === other.images
}
