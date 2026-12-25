/** The default composer body: the 'conversation.composer.bar' slot entry.
 * Machine state arrives through the standard provide channel
 * (useInput + inputActions); the keyboard/DOM command face and stop arrive
 * through this entry's own inject, whose hooks compartment binds
 * useNotices/useLexicon; layout-phase inputs (variant, placeholder,
 * region-slot content) ride the owner props. Session facts
 * (running/removed/promptError) are self-selected via useSession. */

import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, KeyboardEvent, MouseEvent, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import {
  IconBrowseOutline16, IconCloseOutline16, IconPaperclipOutline16, IconPlusOutline16, IconRefreshOutline14,
  IconSendOutline16, IconStopFill16,
  IconWarningOutline16, ReferenceIcon, Toast, Tooltip, useMediaQuery,
  FileTypeIcon, classifyFileType,
} from '@deepseek-ai/dsh-client-ui-primitives'
// Type-only: the `plan` projection key merge (the TodoDock posture — the
// composer reads a host-computed value; the domain owns the key).
import type {} from '@deepseek-ai/dsh-plan-mode/client'
// Type-only: the `goal` projection key merge (hint disambiguation).
import type {} from '@deepseek-ai/dsh-goal/client'
// The `imageLimits` projection key merge (intake pre-check) arrives with the
// wire types: apiproxy's sessions contract declares it, and client-runtime's
// api-remotes import already places it in every client program.
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type { ComposerBarProps, ComposerDocument } from '../contract/slots.ts'
import type { DraftDocumentId, EditRange, InputState } from '../input/contract.ts'
import { resolveSubmitMode } from '../contract/composer-submission.ts'
import { deriveDecorations } from '../contract/decorations.ts'
import type { DraftDecorations } from '../contract/decorations.ts'
import { attachmentErrorText, imageSizeText } from '../image-labels.ts'
import { isImageMediaType } from '../service.ts'
import { ContextMeter } from './ContextMeter.tsx'
import { wheelDeltaY } from './ConversationRoot.tsx'
import { PermissionSelect } from './PermissionSelect.tsx'
import { SessionSettingsSheet, type SessionSettingsSection, type SessionSettingsSectionId } from './SessionSettingsSheet.tsx'
import { isSafariBrowser, repairSafariTextareaLayout } from './safari.ts'
import { useComposerStatusLayout } from './useComposerStatusLayout.ts'
import css from './InputBar.module.css'

/** Decoration product of the no-session state (no machine, empty draft). */
const INERT_DECORATIONS: DraftDecorations = { token: null, chips: [], textRefs: [], hint: null }

/** Selection and edit family captured before a controlled textarea mutates. */
interface PendingEdit {
  readonly start: number
  readonly end: number
  readonly draftLength: number
  readonly inputType: string
}

/**
 * Recover the occurrence-aware range for one native edit.
 * @param pending - selection captured by beforeinput.
 * @param prevLength - draft length before the edit.
 * @param nextLength - draft length after the edit.
 * @returns the edit range when the browser record is internally consistent.
 */
function editRangeOf(
  pending: PendingEdit | null,
  prevLength: number,
  nextLength: number,
): EditRange | undefined {
  if (pending === null || pending.draftLength !== prevLength) return undefined
  const { start, end, inputType } = pending
  if (start > end || end > prevLength) return undefined
  const insertedLength = nextLength - prevLength + (end - start)
  if (insertedLength >= 0) return { start, end, insertedLength }
  if (start !== end) return undefined
  const removed = prevLength - nextLength
  if (inputType.endsWith('Backward')) {
    return removed <= start ? { start: start - removed, end: start, insertedLength: 0 } : undefined
  }
  if (inputType.endsWith('Forward')) {
    return start + removed <= prevLength ? { start, end: start + removed, insertedLength: 0 } : undefined
  }
  return undefined
}

function documentStatusText(document: ComposerDocument, t: InputBarProps['t']): string {
  switch (document.status) {
    case 'uploading': return t('document.uploading', { percent: Math.round(document.progress * 100) })
    case 'failed': return document.error ?? t('document.failed')
    case 'ready': return t('document.ready')
  }
}

function DocumentRail({
  documents, lockedDocumentIds, onRemove, onRetry, keepFocus, t,
}: {
  documents: readonly ComposerDocument[]
  lockedDocumentIds: InputState['lockedDocumentIds']
  onRemove: (id: DraftDocumentId) => void
  onRetry: (id: DraftDocumentId) => void
  keepFocus: (event: MouseEvent<HTMLButtonElement>) => void
  t: InputBarProps['t']
}) {
  if (documents.length === 0) return null
  return (
    <div className={css.documentRail} role="list" aria-label={t('document.pending')}>
      {documents.map((document) => {
        const failed = document.status === 'failed'
        const status = documentStatusText(document, t)
        return (
          <div
            key={document.id}
            className={clsx(css.documentItem, failed && css.documentItemFailed)}
            role="listitem"
            data-document-id={document.id}
            data-document-status={document.status}
            data-doc-kind={classifyFileType(document.name)}
            title={failed ? document.error : document.name}
          >
            <span className={css.documentBadge} aria-hidden>
              <FileTypeIcon path={document.name} size={18} />
            </span>
            <div className={css.documentBody}>
              <span className={css.documentName}>{document.name}</span>
              <span className={css.documentStatus}>{status}</span>
              {document.status === 'uploading' && (
                <span className={css.documentProgress} aria-hidden>
                  <span style={{ width: `${Math.round(document.progress * 100)}%` }} />
                </span>
              )}
            </div>
            {failed && (
              <Tooltip label={t('document.retry')} side="top" delayMs={500}>
                <button
                  type="button"
                  className={css.documentAction}
                  aria-label={t('document.retryNamed', { name: document.name })}
                  onMouseDown={keepFocus}
                  onClick={() => { onRetry(document.id) }}
                >
                  <IconRefreshOutline14 size={14} />
                </button>
              </Tooltip>
            )}
            <Tooltip label={t('document.remove')} side="top" delayMs={500}>
              <button
                type="button"
                className={clsx(css.documentAction, css.documentActionRemove)}
                aria-label={t('document.removeNamed', { name: document.name })}
                disabled={lockedDocumentIds?.includes(document.id) === true}
                onMouseDown={keepFocus}
                onClick={() => { onRemove(document.id) }}
              >
                <IconCloseOutline16 size={14} />
              </button>
            </Tooltip>
          </div>
        )
      })}
    </div>
  )
}

const CLIP_SEAT = '[data-clip-seat]'

/** Measure tool seats together before changing any clipping flags. */
function observeToolRow(element: HTMLDivElement | null): (() => void) | undefined {
  if (element === null || typeof ResizeObserver !== 'function') return undefined
  const row = element
  const floors = new Map<HTMLElement, number>()
  let frame: number | undefined
  function schedule(): void { frame ??= requestAnimationFrame(measure) }
  const resize = new ResizeObserver(schedule)
  resize.observe(row)

  function syncSeats(): void {
    const current = new Set(row.querySelectorAll<HTMLElement>(CLIP_SEAT))
    for (const seat of floors.keys()) {
      if (current.has(seat)) continue
      resize.unobserve(seat)
      floors.delete(seat)
    }
    for (const seat of current) {
      if (floors.has(seat)) continue
      floors.set(seat, -1)
      resize.observe(seat)
    }
  }

  function measure(): void {
    frame = undefined
    const width = row.clientWidth
    const clip: HTMLElement[] = []
    const restore: HTMLElement[] = []
    for (const [seat, floor] of floors) {
      if (seat.querySelector('[role="menu"], [role="listbox"]') !== null) continue
      if (seat.hasAttribute('data-clipped')) {
        if (width > floor) restore.push(seat)
      } else if (seat.scrollWidth > seat.clientWidth) {
        clip.push(seat)
      }
    }
    for (const [index, seat] of clip.entries()) {
      // The first collapse can make room for a neighbouring label.
      floors.set(seat, index === 0 ? width : -1)
      seat.setAttribute('data-clipped', '')
    }
    if (clip.length > 0) {
      if (clip.length > 1 || restore.length > 0) schedule()
      return
    }
    // A restore probe changes the space available to its neighbours.
    // Probe one seat per frame and remember the width of a failed probe.
    const candidate = restore[0]
    if (candidate !== undefined) {
      candidate.removeAttribute('data-clipped')
      if (candidate.scrollWidth > candidate.clientWidth) {
        candidate.setAttribute('data-clipped', '')
        floors.set(candidate, width)
      } else floors.set(candidate, -1)
      if (restore.length > 1) schedule()
    }
  }

  const mutations = new MutationObserver((records) => {
    if (records.every(record => record.attributeName === 'data-clipped')) return
    syncSeats()
    // A sibling can release space without changing the row's overall width.
    for (const seat of floors.keys()) floors.set(seat, -1)
    schedule()
  })
  mutations.observe(row, { childList: true, subtree: true, characterData: true, attributes: true })
  syncSeats()
  schedule()
  return () => {
    resize.disconnect()
    mutations.disconnect()
    if (frame !== undefined) cancelAnimationFrame(frame)
  }
}

export type InputBarProps = ComposerBarProps

export const InputBar = memo(function InputBar({
  useSession, useInput, inputActions, renderSlotChain, keyboard, onFirstEditablePaint, dropSession,
  addImages, addDocuments, removeImage, removeDocument, retryDocument, draftImages,
  toggleCommandMenu, stop, command, t,
  renderSlot, useBusyEnter, useNotices, useLexicon, useMenuLauncher, useDocuments,
  usePermissionCatalog, usePermissionAvailability, useStopShortcut,
  useProjection, sessionId, variant, disabled: inert = false, blocked,
  workspacePickerOpen = false, onRequestWorkspace,
  placeholder, accessory, overlay, leftItems, rightItems, footer, active = true, compact = false,
}: InputBarProps) {
  const input = useInput(s => s)
  const busyEnter = useBusyEnter(value => value)
  const stopKeys = useStopShortcut(keys => keys)
  const viewportPhone = useMediaQuery('(max-width: 767px)')
  const touchPrimary = useMediaQuery('(pointer: coarse)')
  const landscapeSendKey = useMediaQuery('(pointer: coarse) and (orientation: landscape) and (max-height: 320px)')
  const phone = compact || viewportPhone
  const rowRef = useRef<HTMLDivElement>(null)
  const setToolRow = useCallback((row: HTMLDivElement | null) => {
    rowRef.current = row
    return observeToolRow(row)
  }, [])
  const { context: contextSeat, status: statusSeat } = useComposerStatusLayout(rowRef)
  const notice = useNotices(s => s)
  const lexicon = useLexicon(s => s)
  const referenceNames = useMemo(() => new Map([...lexicon].map(([trigger, names]) =>
    [trigger, new Set(names)] as const)), [lexicon])
  const commandMenuOpen = useMenuLauncher(source => source === 'command')
  const documentSnapshot = useDocuments(s => s)
  const promptError = useSession(s => s.promptError) ?? null
  const running = useSession(s => s.running) ?? false
  const subagent = useSession(s => s.subagent) ?? null
  const removed = useSession(s => s.removed) ?? false
  // Plan mode swaps the textarea placeholder (the projection is the folded
  // host value; owner-prop placeholders — hero, session-unavailable — win).
  const planActive = useProjection('plan', plan => plan !== undefined && (plan.pending ? !plan.active : plan.active))
  // Absent (undefined: no frame yet) and cleared (null) both mean no goal.
  const hasGoal = useProjection('goal', goal => goal != null)
  // Session-maybe: the machine faces are absent together while no session is
  // current; the bar renders the same DOM inert instead of a parallel tree.
  const live = input !== undefined && keyboard !== undefined && inputActions !== undefined
  const draft = input?.draft ?? ''
  const attachments = useMemo(
    () => input === undefined || draftImages === undefined ? [] : draftImages(input.imageIds),
    [draftImages, input?.imageIds],
  )
  const documents = useMemo(() => {
    if (input === undefined) return []
    const byId = new Map(documentSnapshot.map(document => [document.id, document]))
    return input.documentIds.flatMap((id) => {
      const document = byId.get(id)
      return document === undefined ? [] : [document]
    })
  }, [documentSnapshot, input?.documentIds])
  const documentsPending = documents.some(document => document.status !== 'ready')
  const empty = draft.trim() === '' && attachments.length === 0 && documents.length === 0
  // Transient error banner (machine notices, image-intake rejections, and
  // prompt failures): the seq keys the Toast so an identical repeated message
  // restarts the hold-then-fade cycle instead of reusing the faded one.
  const [toast, setToast] = useState<{ seq: number; text: string } | null>(null)
  const toastSeq = useRef(0)
  const showToast = useCallback((text: string) => {
    toastSeq.current += 1
    setToast({ seq: toastSeq.current, text })
  }, [])
  const dismissToast = useCallback(() => { setToast(null) }, [])
  const [sessionSettingsOpen, setSessionSettingsOpen] = useState(false)
  const [sessionSettingsSection, setSessionSettingsSection] = useState<SessionSettingsSectionId>('model')
  const openSessionSettings = useCallback((section: SessionSettingsSectionId): void => {
    setSessionSettingsSection(section)
    setSessionSettingsOpen(true)
  }, [])
  const closeSessionSettings = useCallback((): void => { setSessionSettingsOpen(false) }, [])
  // The deployment's image-intake limits (absent while no attachment service
  // is composed — the pre-check below then defers entirely to the host).
  const imageLimits = useProjection('imageLimits')
  // Prompt failures are ordinary failures (no create/attach transaction exists
  // anymore): the toast announces promptError, the draft stays in the machine,
  // and the user resubmits. A remount over a session whose machine still holds
  // an unresolved promptError deliberately re-announces it once — the failure
  // is still pending, and a transient banner is its only surface. Attachment
  // rejections show product copy keyed by the wire reason; other codes are
  // developer-facing and keep the raw message plus code.
  useEffect(() => {
    if (promptError === null) return
    showToast(promptError.error.code === 'attachment-error'
      ? attachmentErrorText(t, promptError.error.details.reason, imageLimits)
      : promptError.error.code === 'prompt-durability-unavailable' ? t('input.unconfirmed')
        : `${promptError.error.message} (${promptError.error.code})`)
  }, [promptError, showToast, t, imageLimits])
  useEffect(() => {
    if (notice?.level === 'error') showToast(notice.text)
  }, [notice, showToast])
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const cardRef = useRef<HTMLDivElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const mirrorRef = useRef<HTMLDivElement | null>(null)
  const safari = useMemo(() => isSafariBrowser(navigator), [])
  const safariNativeShrinkRef = useRef(false)
  // IME guard: composition Enter picks a candidate, it must not send. The ref outlives renders;
  // clearing is deferred one tick because Safari delivers the closing keydown AFTER compositionend.
  const composingRef = useRef(false)
  const compositionTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const caretFrame = useRef<number>(undefined)
  useLayoutEffect(() => () => {
    clearTimeout(compositionTimer.current)
    composingRef.current = false
    if (caretFrame.current !== undefined) cancelAnimationFrame(caretFrame.current)
  }, [sessionId])
  const onCompositionStart = (): void => {
    clearTimeout(compositionTimer.current)
    composingRef.current = true
  }
  const onCompositionEnd = (): void => {
    clearTimeout(compositionTimer.current)
    compositionTimer.current = setTimeout(() => {
      composingRef.current = false
    }, 10)
  }

  // The Access seat's data: the host-computed permissions projection
  // (undefined = capability absent → the chip renders nothing).
  const permissions = useProjection('permissions')
  const permissionCatalog = usePermissionCatalog(s => s)
  const permissionAvailability = usePermissionAvailability(s => s)

  // A continuable child without its live parent cannot accept human input,
  // but its independent Stop below stays available while it runs.
  const continuable = subagent?.address.mode === 'continuable'
  const parentOffline = continuable && !subagent.parentAvailable
  // Running input stays free; locked = session removed, the
  // inert no-workspace state, the machine faces absent (no session), or a
  // parent-offline continuable child. An owner block also disables input;
  // adjudicating and submitting render read-only so the draft stays visible.
  const disabled = removed || inert || !live || blocked !== undefined || parentOffline
  const locked = disabled
  // The model seat is the ONE control a block leaves live: every block this
  // contract has is cleared by choosing a model, so locking it too would leave
  // the composer asking for the only thing it prevents. The other reasons to
  // be disabled do lock it — there is no session to choose a model for.
  const modelSeatLocked = removed || inert || !live
  const machineBusy = input?.phase === 'adjudicating' || input?.phase === 'submitting'
  // The no-workspace textarea remains the resident DOM node but acts as the
  // existing picker trigger. Message controls stay locked until a Session
  // exists; the trigger itself is read-only rather than disabled so pointer
  // and keyboard users can reach the recovery action.
  const workspaceTrigger = inert && !removed && onRequestWorkspace !== undefined
  const textareaDisabled = removed || (locked && !workspaceTrigger)
  useLayoutEffect(() => {
    if (onFirstEditablePaint === undefined || !active || textareaDisabled || machineBusy || workspaceTrigger) return
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        const field = inputRef.current
        if (field === null || field.disabled || field.readOnly || field.closest('[inert], [hidden]') !== null
          || field.getClientRects().length === 0 || getComputedStyle(field).visibility !== 'visible') return
        onFirstEditablePaint()
      })
    })
    return () => { cancelAnimationFrame(frame) }
  }, [active, machineBusy, onFirstEditablePaint, textareaDisabled, workspaceTrigger])
  const steeringAvailable = subagent === null || continuable
  const canSteerQueue = !locked && !machineBusy && !commandMenuOpen && empty && running && steeringAvailable
    && input.queue.some(row => row.placement === 'queued')

  useEffect(() => {
    if (input === undefined || inputActions === undefined) return
    if (attachments.length !== input.imageIds.length) {
      inputActions.pruneImages(attachments.map(attachment => attachment.id))
    }
  }, [attachments, input?.imageIds, inputActions])

  useEffect(() => {
    if (input === undefined || inputActions === undefined) return
    if (documents.length !== input.documentIds.length) {
      inputActions.pruneDocuments(documents.map(document => document.id))
    }
  }, [documents, input?.documentIds, inputActions])

  // A native Safari edit that shortens the draft may leave the previous
  // soft-wrap layout behind after the mirror shrinks. The native-change signal
  // keeps ordinary typing and programmatic draft updates from reading layout;
  // the helper then repairs only measured overflow before paint while
  // preserving native editing state. See
  // .agents/notes/implemented/bug-fix/2026-08-13-safari-textarea-soft-wrap-reflow.md.
  useLayoutEffect(() => {
    const nativeShrink = safariNativeShrinkRef.current
    safariNativeShrinkRef.current = false
    if (safari && nativeShrink) repairSafariTextareaLayout(inputRef.current)
  }, [draft, safari])
  // Scroll the draft scrollport the minimum that brings `caret` into view — the
  // browser's own behavior for typing, performed for the paths where it does
  // not act.
  //
  // The mirror is the caret's ruler: it renders the same draft at the same
  // metrics and the same wrap width in the same stack (that is what makes it
  // the height authority), so a Range collapsed at the caret's index reports
  // where the caret is without a caret API.
  const revealCaret = (caret: number): void => {
    const scrollEl = scrollRef.current
    const mirrorEl = mirrorRef.current
    const text = mirrorEl?.firstChild
    if (scrollEl === null || mirrorEl === null || !(text instanceof Text)) return
    // A box that cannot scroll has nothing to reveal: the draft fits, so every
    // caret is already in view and the assignment below would clamp to itself.
    if (scrollEl.scrollHeight <= scrollEl.clientHeight) return
    const at = Math.min(caret, text.data.length)
    // A caret straight after a newline sits on a line with nothing on it to
    // measure — the shape a trailing-newline draft ends in — and the engines
    // disagree there: chromium returns NO client rects at all (an all-zero box,
    // which would scroll the wrong way), firefox reports the line above, WebKit
    // the right one. Measure the newline itself instead, which is the line the
    // caret just left, and step one line down; that they all agree on.
    const afterNewline = at > 0 && text.data[at - 1] === '\n'
    const range = document.createRange()
    range.setStart(text, afterNewline ? at - 1 : at)
    if (afterNewline) range.setEnd(text, at)
    else range.collapse(true)
    const line = afterNewline ? Number.parseFloat(getComputedStyle(mirrorEl).lineHeight) : 0
    const rect = range.getBoundingClientRect()
    const box = scrollEl.getBoundingClientRect()
    if (rect.bottom + line > box.bottom) scrollEl.scrollTop += rect.bottom + line - box.bottom
    else if (rect.top + line < box.top) scrollEl.scrollTop -= box.top - rect.top - line
  }

  // Reveal the focus end of the current selection. Today's entry paths leave a
  // collapsed selection, but honoring direction keeps a future range-preserving
  // path from revealing its anchor instead of its focus.
  const revealSelectionFocus = (el: HTMLTextAreaElement): void => {
    // selectionStart/End are number|null in lib.dom; the type-aware lint program narrows them.
    const caret = el.selectionDirection === 'backward' ? el.selectionStart : el.selectionEnd
    revealCaret(caret)
  }

  // Touch users choose when to open the keyboard. Desktop unlock uses
  // `preventScroll` to keep a tall draft from moving the transcript. A reused
  // textarea keeps its previous scroll offset when the Session's draft changes.
  useEffect(() => {
    const el = inputRef.current
    if (!active || locked || el === null) return
    // Pane activation must preserve a user's focus on tabs, menus, or another
    // control. Automatic focus remains available on an otherwise empty page.
    const focused = document.activeElement
    if (touchPrimary && focused !== el) return
    if (el.closest('[data-session-pane]') !== null && focused instanceof HTMLElement
      && focused !== document.body && focused !== el) return
    if (!touchPrimary) el.focus({ preventScroll: true })
    revealSelectionFocus(el)
  }, [active, locked, sessionId, touchPrimary])

  // A persisted draft arrives AFTER the unlock effect: ConversationSession
  // adopts it in its own mount effect, and a parent's mount effect runs after
  // its children's. Reveal when the draft becomes non-empty so a restored long
  // draft does not stay at its head with the caret at its end. This effect does
  // not focus: send-clear, failed-send restore, and first-character transitions
  // must not steal focus from another control the user moved to.
  useEffect(() => {
    const el = inputRef.current
    if (locked || draft === '' || el === null) return
    revealSelectionFocus(el)
  }, [draft !== ''])

  // Caret restore after an edit the composer performs itself. The machine owns
  // the draft and the undo log, so paste and cut suppress the native edit and
  // write the value through the machine — and a
  // programmatic selection change reveals nothing: measured in chromium and
  // WebKit, pasting a long block leaves the view where it was while the caret
  // sits at the end of the draft. Native typing gets its reveal from the
  // browser; these two have to ask for it, so they share one restore.
  const restoreCaret = (el: HTMLTextAreaElement, caret: number): void => {
    if (caretFrame.current !== undefined) cancelAnimationFrame(caretFrame.current)
    caretFrame.current = requestAnimationFrame(() => {
      caretFrame.current = undefined
      el.setSelectionRange(caret, caret)
      revealCaret(caret)
    })
  }

  // Wheel chaining on the draft scrollport, one lifetime (it is never
  // unmounted — the inert state renders the same element disabled). While the
  // capped box can still move in this direction, keep the native scroll; only
  // at its own edge forward the delta to the active conversation scrollport, so
  // a short draft never traps the gesture and a long draft stays scrollable.
  // Hero mounts have no host and keep native wheel scrolling.
  useEffect(() => {
    const el = scrollRef.current
    if (el === null) return
    const onWheel = (e: WheelEvent): void => {
      if (e.ctrlKey || e.deltaY === 0) return
      const host = el.closest('[data-conversation-scroll]')
      if (!(host instanceof HTMLElement)) return
      const atTop = el.scrollTop <= 0
      const atEnd = el.scrollTop + el.clientHeight >= el.scrollHeight - 1
      if ((e.deltaY < 0 && !atTop) || (e.deltaY > 0 && !atEnd)) return
      e.preventDefault()
      host.scrollTop += wheelDeltaY(e, host)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => { el.removeEventListener('wheel', onWheel) }
  }, [])

  // selectionStart/End are number|null in lib.dom; the type-aware lint program narrows them.
  const selectionOf = (el: HTMLTextAreaElement) => ({
    start: el.selectionStart,
    end: el.selectionEnd,
  })

  // change carries only the resulting string. Keep the pre-edit selection so
  // repeated text around a reference cannot make the fallback diff attribute
  // the edit to the wrong occurrence.
  const pendingEditRef = useRef<PendingEdit | null>(null)
  useEffect(() => {
    const el = inputRef.current
    if (el === null) return
    const onBeforeInput = (event: InputEvent): void => {
      if (!event.inputType.startsWith('insert') && !event.inputType.startsWith('delete')) {
        pendingEditRef.current = null
        return
      }
      const selection = selectionOf(el)
      pendingEditRef.current = {
        ...selection,
        draftLength: el.value.length,
        inputType: event.inputType,
      }
    }
    el.addEventListener('beforeinput', onBeforeInput)
    return () => { el.removeEventListener('beforeinput', onBeforeInput) }
  }, [])

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (workspaceTrigger) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        onRequestWorkspace()
      }
      return
    }
    // Absent machine without a Workspace recovery action stays disabled; the
    // guard narrows the faces for the paths below.
    if (input === undefined || keyboard === undefined || inputActions === undefined) return
    // Shift+Enter is the native newline UNCONDITIONALLY — decided before the
    // IME guard so a composition-closing Shift+Enter still breaks the line.
    if (e.key === 'Enter' && e.shiftKey) return
    // keyCode 229 is the legacy IME-composition signal engines emit without isComposing.
    // oxlint-disable-next-line typescript/no-deprecated
    const composing = composingRef.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229
    if (!composing && !machineBusy && !locked
      && (e.key === 'Backspace' || e.key === 'Delete')) {
      const selection = selectionOf(e.currentTarget)
      if (selection.start === selection.end) {
        const occurrence = input.occurrences.find(o => e.key === 'Backspace'
          ? o.offset + o.length === selection.start
          : o.offset === selection.start)
        if (occurrence !== undefined) {
          e.preventDefault()
          const start = occurrence.offset
          const end = occurrence.offset + occurrence.length
          keyboard.setDraft(draft.slice(0, start) + draft.slice(end), { start, end, insertedLength: 0 })
          restoreCaret(e.currentTarget, start)
          keyboard.track(keyboard.snapshot.draft, start)
          return
        }
      }
    }
    const plainNavigation = !composing && !machineBusy && !locked && !e.ctrlKey && !e.altKey && !e.metaKey
    if (plainNavigation && (e.key === 'Home' || e.key === 'End') && /^Mac/.test(navigator.platform)) {
      e.preventDefault()
      const el = e.currentTarget
      const backwards = el.selectionDirection === 'backward'
      const focus = backwards ? el.selectionStart : el.selectionEnd
      const anchor = backwards ? el.selectionEnd : el.selectionStart
      const end = draft.indexOf('\n', focus)
      const caret = e.key === 'Home' ? draft.slice(0, focus).lastIndexOf('\n') + 1 : end < 0 ? draft.length : end
      const from = e.shiftKey ? anchor : caret
      el.setSelectionRange(Math.min(from, caret), Math.max(from, caret), from > caret ? 'backward' : 'forward')
      revealCaret(caret)
      keyboard.track(draft, caret)
      return
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      const decision = keyboard.arbitrate(e.key === 'ArrowUp' ? 'up' : 'down', composing)
      if (decision === 'consumed') e.preventDefault()
      const el = e.currentTarget
      if (decision === 'pass' && plainNavigation && !e.shiftKey && el.selectionStart === draft.length
        && el.selectionEnd === draft.length && keyboard.recallHistory(e.key === 'ArrowUp' ? 'older' : 'newer')) {
        e.preventDefault()
        restoreCaret(el, keyboard.snapshot.draft.length)
      }
      return
    }
    if (e.key === 'Tab') {
      // Tab settles the highlighted completion and passes without one, keeping
      // native focus traversal; Shift+Tab leaves the menu like Escape whenever
      // it is open, highlight or not, so the two Tab gestures never disagree
      // about consuming the draft.
      if (keyboard.arbitrate(e.shiftKey ? 'tabBack' : 'tab', composing) !== 'pass') e.preventDefault()
      return
    }
    if (e.key === 'Escape') {
      // Escape layering: an open overlay closes; claimed without an overlay
      // does NOT release (backspacing the token is the only exit gesture).
      keyboard.dismissPopup()
      if (keyboard.arbitrate('escape', composing) === 'consumed') e.preventDefault()
      return
    }
    if ((e.metaKey || e.ctrlKey) && (e.key === 'z' || e.key === 'Z' || e.key === 'y')) {
      // The machine owns the undo/redo log (chip transactions have semantics
      // the browser stack cannot represent); never let the native stack run.
      e.preventDefault()
      if (machineBusy || locked) return
      const redo = e.key === 'y' || e.shiftKey
      if (redo) keyboard.redo()
      else keyboard.undo()
      return
    }
    if (e.key === ' ') {
      if (composing) return
      if (keyboard.space()) e.preventDefault() // claim token already carries the trailing separator
      return
    }
    if (e.key !== 'Enter') return
    if (composing) return
    // Menu-open Enter picks the highlight through arbitration; a no-highlight
    // menu passes down to the machine's own adjudication.
    const arbitrated = keyboard.arbitrate('enter', composing)
    if (arbitrated !== 'pass') {
      e.preventDefault()
      return
    }
    e.preventDefault()
    if (e.repeat) return // held-down Enter must not machine-gun sends
    if (locked || machineBusy || documentsPending) return
    const accelerated = e.ctrlKey || e.metaKey
    // Empty-draft accelerated Enter acts on the queue instead of the (empty)
    // draft: the machine rejects empty drafts, so the gesture steers every
    // still-pending queued message into the running turn (the dock's per-row
    // steer button applied to the whole queue). Steering needs the same
    // window as the per-row button: a running ordinary session.
    if (accelerated && canSteerQueue) {
      keyboard.steerQueue()
      return
    }
    keyboard.submit(resolveSubmitMode(
      busyEnter,
      running,
      accelerated ? 'accelerated' : 'enter',
      steeringAvailable,
    ))
  }

  const onChange = (e: ChangeEvent<HTMLTextAreaElement>): void => {
    if (keyboard === undefined || locked) return // disabled/read-only states cannot edit the draft
    if (machineBusy) return // submitting is the read-only span; adjudicating holds the pending lock
    const next = e.target.value
    const pending = pendingEditRef.current
    pendingEditRef.current = null
    safariNativeShrinkRef.current = safari && next.length < draft.length
    keyboard.setDraft(next, editRangeOf(pending, draft.length, next.length))
    // selectionStart is number|null in lib.dom; the type-aware lint program narrows it.
    keyboard.track(next, e.target.selectionStart)
  }

  const onCopyOrCut = (e: React.ClipboardEvent<HTMLTextAreaElement>, cut: boolean): void => {
    if (input === undefined || keyboard === undefined) return // absent machine: no draft can be copied or cut
    const el = e.currentTarget
    const { start, end } = selectionOf(el)
    if (start === end) return
    const touched = input.occurrences.filter(o => o.offset < end && o.offset + o.length > start)
    if (touched.length === 0 && !cut) return // plain copy of plain text: native path is fine
    e.preventDefault()
    const copyStart = touched.reduce((value, o) => Math.min(value, o.offset), start)
    const copyEnd = touched.reduce((value, o) => Math.max(value, o.offset + o.length), end)
    // Expand structured ranges to their owner clipboard projections.
    let text = ''
    let cursor = copyStart
    for (const o of touched) {
      text += draft.slice(cursor, o.offset) + o.clipboardText
      cursor = o.offset + o.length
    }
    text += draft.slice(cursor, copyEnd)
    e.clipboardData.setData('text/plain', text)
    if (cut && !machineBusy && !locked) {
      keyboard.setDraft(
        draft.slice(0, copyStart) + draft.slice(copyEnd),
        { start: copyStart, end: copyEnd, insertedLength: 0 },
      )
      restoreCaret(el, copyStart)
    }
  }

  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>): void => {
    if (keyboard === undefined) return // absent machine: no draft can accept a paste
    if (machineBusy || locked) return
    const files = Array.from(e.clipboardData.items)
      .filter(item => item.kind === 'file')
      .map(item => item.getAsFile())
      .filter((file): file is File => file !== null)
    if (files.length > 0) intakeFiles(files)
    const text = e.clipboardData.getData('text/plain')
    if (text === '') {
      if (files.length > 0) e.preventDefault()
      return
    }
    e.preventDefault()
    const el = e.currentTarget
    const sel = selectionOf(el)
    // Sync components stay empty at this layer: hot-snapshot matching needs
    // the Slash roster, which lives behind keyboard.track — the paste attempt
    // opens in the machine and the controller upgrades tokens as matches
    // land (paste-upgrade). The DOM layer only starts the transaction.
    keyboard.pasteBegin(text, sel)
    const caret = sel.start + text.length
    restoreCaret(el, caret)
    keyboard.track(keyboard.snapshot.draft, caret)
  }

  // Intake pre-check (DeepSeek Chat semantics): an addition that would break
  // a projected limit is refused as a whole batch, announced immediately, and
  // never enters the rail — no more submit-time failure rolling the rail
  // back. The host enforces the same limits at submit for callers that bypass
  // this composer.
  const intakeImages = useCallback((files: readonly File[]): void => {
    if (addImages === undefined || files.length === 0) return
    const rejected = ((): string | null => {
      if (imageLimits !== undefined) {
        // Format precedes limits (DeepSeek Chat's filter order): a batch with
        // a non-image must announce the format problem, not a count or size
        // it could never pass anyway — addImages rejects it authoritatively.
        if (files.some(file => !(imageLimits.mediaTypes as readonly string[]).includes(file.type))) {
          return addImages(files)
        }
        if (attachments.length + files.length > imageLimits.maxImagesPerMessage) {
          return t('image.tooMany', { count: imageLimits.maxImagesPerMessage })
        }
        if (files.some(file => file.size > imageLimits.maxImageBytes)) {
          return t('image.fileTooLarge', { size: imageSizeText(imageLimits.maxImageBytes) })
        }
        const total = attachments.reduce((sum, attachment) => sum + attachment.file.size, 0)
          + files.reduce((sum, file) => sum + file.size, 0)
        if (total > imageLimits.maxMessageImageBytes) {
          return t('image.totalTooLarge', { size: imageSizeText(imageLimits.maxMessageImageBytes) })
        }
      }
      return addImages(files)
    })()
    if (rejected !== null) showToast(rejected)
  }, [addImages, attachments, imageLimits, showToast, t])

  const intakeDocuments = useCallback((files: readonly File[]): void => {
    if (addDocuments === undefined || files.length === 0) return
    const rejected = addDocuments(files)
    if (rejected !== null) showToast(rejected)
  }, [addDocuments, showToast])

  const intakeFiles = useCallback((files: readonly File[]): void => {
    if (locked || machineBusy || (subagent !== null && !continuable) || files.length === 0) return
    // Child prompts support images, but not generic file receipts or the
    // document-browser fallback. Refuse mixed batches before intake.
    if (continuable && files.some(file => !isImageMediaType(file.type))) {
      showToast(t('image.unsupportedType'))
      return
    }
    const images = files.filter(file => file.type.startsWith('image/'))
    const documents = files.filter(file => !file.type.startsWith('image/'))
    intakeImages(images)
    intakeDocuments(documents)
  }, [continuable, intakeDocuments, intakeImages, locked, machineBusy, subagent, showToast, t])

  const onFileInputChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const files = [...(event.currentTarget.files ?? [])]
    event.currentTarget.value = ''
    if (locked || machineBusy) return
    intakeFiles(files)
  }

  const hintId = useId()
  const hintRef = useRef<HTMLDivElement>(null)
  const [customHint, setCustomHint] = useState(false)
  const hintSession = !locked && !machineBusy && !canSteerQueue && draft === '' ? sessionId : undefined
  useLayoutEffect(() => {
    const node = hintRef.current
    if (!node) return
    const sync = () => { setCustomHint(node.textContent.trim() !== '') }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(node, { childList: true, subtree: true, characterData: true })
    return () => { observer.disconnect() }
  }, [hintSession])
  const sessionDrop = useRef<AbortController | null>(null)
  useEffect(() => () => { sessionDrop.current?.abort() }, [active, locked, sessionId, machineBusy])
  const sessionMime = 'application/x-dsh-session'
  const canAcceptDrop = active && (subagent === null || continuable) && !locked && !machineBusy
    && (addImages !== undefined || addDocuments !== undefined)

  const onSelect = (e: React.SyntheticEvent<HTMLTextAreaElement>): void => {
    // Any caret/selection gesture ends a live paste attempt (the machine
    // cannot observe DOM selection). Cheap no-op when none is live.
    if (keyboard !== undefined && keyboard.snapshot.paste !== undefined) keyboard.invalidatePaste()
    void e
  }

  // Button presses steal focus from the textarea; suppress at mousedown so
  // typing continues seamlessly. `preventScroll` for the same reason as the
  // unlock effect, and with no reveal of its own: the caret has not moved, and
  // the next keystroke gets the browser's native one.
  const keepFocus = (e: MouseEvent<HTMLButtonElement>): void => {
    e.preventDefault()
    inputRef.current?.focus({ preventScroll: true })
  }

  const onToggleCommandMenu = (): void => {
    const el = inputRef.current
    if (el === null) return
    // The menu is a combobox over the composer, so the keyboard has to be in
    // the textarea before the launcher opens it: activating the button from
    // the keyboard leaves focus on the button, and restoring it afterwards
    // would re-track an empty draft and close the menu again.
    el.focus({ preventScroll: true })
    toggleCommandMenu?.(selectionOf(el))
  }

  const [stopRequest, setStopRequest] = useState<{ session: typeof sessionId; error: typeof promptError } | null>(null)
  const stopping = running && stopRequest !== null && stopRequest.session === sessionId && stopRequest.error === promptError
  useEffect(() => {
    if (!stopping) setStopRequest(null)
  }, [stopping])
  const requestStop = useCallback(() => {
    setStopRequest({ session: sessionId, error: promptError })
    stop?.()
  }, [stop, sessionId, promptError])

  // An empty or owner-blocked ordinary composer keeps Stop. A sendable draft
  // uses the same delivery as Enter; continuable children keep independent Stop.
  const primaryStops = running && subagent === null && (empty || blocked !== undefined)
  const primaryDisabled = primaryStops ? stop === undefined : empty || disabled || machineBusy || documentsPending
  const interruptible = running && continuable
  const primarySubmitMode = resolveSubmitMode(busyEnter, running, 'enter', steeringAvailable)
  const plainMessageDraft = !empty && input?.phase === 'plain' && !draft.trimStart().startsWith('/')
  const primaryLabel = primaryStops ? t('input.stop')
    : running && steeringAvailable && !primaryDisabled && plainMessageDraft
      ? t(primarySubmitMode === 'steer' ? 'input.send.steer' : 'input.send.queue')
      : t('input.send')
  const onPrimary = (): void => {
    if (primaryStops) {
      requestStop()
      return
    }
    if (keyboard === undefined) return // absent machine: the button is disabled
    /* v8 ignore next -- the primary button is disabled for empty, unavailable, and pending-upload states. */
    if (!primaryDisabled) keyboard.submit(primarySubmitMode)
  }

  // The Access seat: the projection-fed permission chip (renders nothing
  // while the permissions key is absent — permission-less host or Draft —
  // or while the command face is absent with the session).
  const accessSelect: ReactNode = command === undefined
    ? null
    : <PermissionSelect
      key={sessionId}
      value={permissions}
      catalog={permissionCatalog}
      availability={permissionAvailability}
      locked={locked}
      command={command}
      t={t}
      presentation="trigger"
      onOpenSettings={openSessionSettings}
    />

  const sessionSettingsSections: readonly SessionSettingsSection[] = phone && sessionSettingsOpen ? [
    {
      id: 'model',
      label: t('input.sessionModel'),
      content: renderSlot('conversation.input.model', {
        locked: modelSeatLocked,
        presentation: 'section',
        settingsSection: 'model',
        onOpenSettings: openSessionSettings,
      }),
    },
    {
      id: 'reasoning',
      label: t('input.sessionReasoning'),
      content: renderSlot('conversation.input.model', {
        locked: modelSeatLocked,
        presentation: 'section',
        settingsSection: 'reasoning',
        onOpenSettings: openSessionSettings,
      }),
    },
    {
      id: 'permission',
      label: t('input.sessionPermission'),
      content: command === undefined
        ? null
        : <PermissionSelect
          key={`${sessionId}-section`}
          value={permissions}
          catalog={permissionCatalog}
          availability={permissionAvailability}
          locked={locked}
          command={command}
          t={t}
          presentation="section"
          onOpenSettings={openSessionSettings}
        />,
    },
  ] : []

  // Mirror-layer decorations: a visible backdrop with transparent textarea
  // text. Claim tokens and references retain the draft's own glyph metrics,
  // so their decoration cannot drift from wrapping, selection, or the caret.
  const deco = useMemo(
    () => (input === undefined ? INERT_DECORATIONS : deriveDecorations(input, referenceNames)),
    [input, referenceNames],
  )
  const backdrop: ReactNode[] = []
  {
    // Segment boundaries: the token range end, every structured-reference
    // offset, and every text-ref range — merged in draft order (the sources never
    // overlap: structured references own their ranges, text-refs own plain tokens, the
    // claim token only leads).
    let cursor = 0
    const pushPlain = (upTo: number): void => {
      if (upTo > cursor) backdrop.push(draft.slice(cursor, upTo))
      cursor = upTo
    }
    if (deco.token !== null) {
      backdrop.push(
        <mark key="token" className={css.hlToken} data-decoration="token">
          {draft.slice(deco.token.start, deco.token.end)}
        </mark>,
      )
      cursor = deco.token.end
    }
    type Boundary =
      | { at: number; kind: 'chip'; chip: (typeof deco.chips)[number] }
      | { at: number; kind: 'text-ref'; ref: (typeof deco.textRefs)[number] }
    const boundaries: Boundary[] = [
      ...deco.chips.map(chip => ({ at: chip.offset, kind: 'chip' as const, chip })),
      ...deco.textRefs.map(ref => ({ at: ref.start, kind: 'text-ref' as const, ref })),
    ].sort((a, b) => a.at - b.at)
    for (const b of boundaries) {
      if (b.at < cursor) continue // claim-token overlap: the leading mark wins
      pushPlain(b.at)
      if (b.kind === 'chip') {
        const chip = b.chip
        backdrop.push(
          <span
            key={`chip-${chip.occurrenceId}`}
            className={clsx(css.chip, chip.invalid && css.chipInvalid)}
            data-decoration="chip"
            data-reference-appearance={chip.appearance}
            data-occurrence={chip.occurrenceId}
            data-invalid={chip.invalid || undefined}
            title={chip.label}
          >
            {chip.appearance === undefined
              ? chip.text[0]
              : (
                <span className={css.chipTrigger}>
                  <span className={css.chipTriggerGlyph}>{chip.text[0]}</span>
                  <ReferenceIcon kind={chip.appearance} size={16} className={css.chipIcon} />
                </span>
              )}
            <span>{chip.text.slice(1)}</span>
          </span>,
        )
        cursor = chip.offset + chip.length
      } else {
        // Plain-range highlight: the glyphs stay the
        // textarea's (advance untouched); the mark paints the chip look.
        const text = draft.slice(b.ref.start, b.ref.end)
        backdrop.push(
          <mark key={`ref-${b.ref.start}`} className={css.textRef} data-decoration="text-ref">
            {b.ref.appearance === 'folder'
              ? (
                <>
                  <span className={css.textRefTrigger}>
                    <span className={css.textRefTriggerGlyph}>{text[0]}</span>
                    <ReferenceIcon kind="folder" size={16} className={css.textRefIcon} />
                  </span>
                  {text.slice(1)}
                </>
              )
              : text}
          </mark>,
        )
        cursor = b.ref.end
      }
    }
    pushPlain(draft.length)
    if (deco.hint !== null) {
      // Claim tokens have the `/name ` format (trailing space); trim to the bare name.
      const commandName = input?.claim?.token.slice(1).trim() ?? ''
      const hintKey = `hint.${commandName === 'goal' && hasGoal ? 'goal.active' : commandName}`
      // Dynamic lookup by claimed command name: unknown commands miss the
      // dictionary and keep the machine's own hint, so the call is wide.
      const translated = (t as Translate)(hintKey)
      const displayHint = translated !== hintKey ? translated : deco.hint
      backdrop.push(<span key="hint" className={css.hint} data-decoration="hint">{displayHint}</span>)
    }
  }

  return (
    <div className={clsx(css.root, variant === 'hero' && css.hero)} data-composer-tool-layout={touchPrimary ? 'compact' : 'default'}>
      {toast !== null && (
        <Toast
          key={toast.seq}
          text={toast.text}
          icon={<IconWarningOutline16 />}
          anchor={cardRef.current}
          onDone={dismissToast}
        />
      )}
      {notice?.level === 'info' && (
        <div className={css.notice} role="status">
          {notice.text}
        </div>
      )}
      {/* Trigger clicks land on the card, not the textarea: the toolbar row's
          disabled controls swallow clicks otherwise (the CSS state disarms
          their pointer events), so the WHOLE capsule is the pick target.
          pointerdown stops here so the Menu's outside-close cannot race the
          click's reopen (close-then-open flickers the chip's open echo). */}
      <div
        ref={cardRef}
        className={clsx(css.card, workspaceTrigger && css.cardWorkspaceTrigger)}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes(sessionMime)) return
          event.preventDefault()
          event.stopPropagation()
          event.dataTransfer.dropEffect = active && !locked && !machineBusy && dropSession !== undefined ? 'copy' : 'none'
        }}
        onDrop={(event) => {
          if (!event.dataTransfer.types.includes(sessionMime)) return
          event.preventDefault()
          event.stopPropagation()
          if (!active || locked || machineBusy || dropSession === undefined) return
          sessionDrop.current?.abort()
          const controller = new AbortController()
          sessionDrop.current = controller
          const editor = inputRef.current
          const offset = editor !== null && document.activeElement === editor ? editor.selectionEnd : input.draft.length
          void dropSession(event.dataTransfer.getData(sessionMime), offset, controller.signal)
        }}
        data-composer-card
        onClick={workspaceTrigger ? onRequestWorkspace : undefined}
        onPointerDown={workspaceTrigger ? (e) => { e.stopPropagation() } : undefined}
      >
        {overlay !== undefined && <div className={css.overlayAnchor}>{overlay}</div>}
        {accessory !== undefined && <div className={css.accessory}>{accessory}</div>}
        {renderSlot('conversation.input.attachments', {
          attachments,
          lockedImageIds: input?.lockedImageIds,
          canAcceptDrop,
          active,
          onAddImages: intakeFiles,
          onRemoveImage: (id) => { removeImage?.(id) },
          dropLimits: imageLimits === undefined ? undefined : {
            count: imageLimits.maxImagesPerMessage,
            size: imageSizeText(imageLimits.maxImageBytes),
          },
        })}
        <DocumentRail
          documents={documents}
          lockedDocumentIds={input?.lockedDocumentIds}
          onRemove={(id) => { removeDocument?.(id) }}
          onRetry={(id) => { retryDocument?.(id) }}
          keepFocus={keepFocus}
          t={t}
        />
        {/* One scrollport, two text layers. The hidden mirror renders draft+'\n' and stretches the
            stack to the draft's FULL height (counting rows by '\n' cannot see soft wraps); the
            absolutely-positioned backdrop and textarea ride that height, and .scroll — capped at 14
            lines in CSS — is the only thing that scrolls. The caret belongs to the textarea and the
            glyphs to the backdrop, so they can only stay together by moving together: one scroll
            offset the browser applies to both layers at once, never a JS mirror between two boxes,
            which a compositor-driven gesture outruns and leaves the words trailing the caret. */}
        <div ref={scrollRef} className={css.scroll} data-input-scroll>
          <div className={css.grow}>
            <div
              aria-hidden
              className={clsx(css.backdrop, textareaDisabled && css.backdropDisabled)}
              data-input-backdrop
              data-disabled={textareaDisabled || undefined}
            >
              {backdrop}
            </div>
            {hintSession !== undefined && <div ref={hintRef} id={hintId} className={css.placeholder} data-composer-placeholder="">
              {renderSlotChain('conversation.input.placeholder', { sessionId: hintSession }, { fallback: null })}
            </div>}
            <textarea
              ref={inputRef}
              className={css.input}
              value={draft}
              disabled={textareaDisabled}
              readOnly={machineBusy || workspaceTrigger}
              enterKeyHint={landscapeSendKey && !workspaceTrigger ? 'send' : undefined}
              aria-label={workspaceTrigger ? t('hero.chooseWorkspace') : undefined}
              aria-labelledby={hintSession !== undefined && customHint ? hintId : undefined}
              aria-haspopup={workspaceTrigger ? 'menu' : undefined}
              aria-expanded={workspaceTrigger ? workspacePickerOpen : undefined}
              data-phase={input?.phase ?? 'inert'}
              placeholder={placeholder ?? (parentOffline
                ? t('placeholder.parentOffline')
                : disabled
                  ? t('placeholder.unavailable')
                  // The steer hint deliberately outranks the plan placeholder:
                  // while it shows, the whole-queue gesture is genuinely available
                  // (the gate never consults plan mode), so the actionable hint wins.
                  : canSteerQueue
                    ? t('placeholder.steerQueue')
                    : planActive ? t('placeholder.plan') : t('placeholder.default'))}
              rows={2}
              onChange={onChange}
              onKeyDown={onKeyDown}
              onSelect={onSelect}
              onCopy={(e) => { onCopyOrCut(e, false) }}
              onCut={(e) => { onCopyOrCut(e, true) }}
              onPaste={onPaste}
              onCompositionStart={onCompositionStart}
              onCompositionEnd={onCompositionEnd}
            />
            <div ref={mirrorRef} aria-hidden className={css.mirror} data-input-mirror>{`${draft}\n`}</div>
          </div>
        </div>
        <div ref={setToolRow} className={css.row} data-composer-toolbar>
          <div className={css.tools}>
            <Tooltip label={t('document.attach')} side="top" delayMs={500}>
              <button
                type="button"
                className={css.add}
                aria-label={t('document.attach')}
                disabled={locked || machineBusy || addDocuments === undefined || subagent !== null}
                onMouseDown={keepFocus}
                onClick={() => { fileInputRef.current?.click() }}
              >
                <IconPaperclipOutline16 size={14} />
              </button>
            </Tooltip>
            <Tooltip label={t('document.browse')} side="top" delayMs={500}>
              <button
                type="button"
                className={css.add}
                aria-label={t('document.browse')}
                disabled={locked || machineBusy || addDocuments === undefined || subagent !== null}
                onMouseDown={keepFocus}
                onClick={() => {
                  if (typeof window !== 'undefined') {
                    window.dispatchEvent(new CustomEvent('dsh-documents-open-picker', { detail: { mode: 'select', sessionId } }))
                  }
                }}
              >
                <IconBrowseOutline16 size={14} />
              </button>
            </Tooltip>
            <input
              ref={fileInputRef}
              className={css.fileInput}
              type="file"
              multiple
              disabled={subagent !== null}
              tabIndex={-1}
              aria-hidden="true"
              onChange={onFileInputChange}
            />
            <Tooltip label={t('input.commands')} side="top" delayMs={500}>
              <button
                type="button"
                className={css.add}
                aria-label={t('input.commands')}
                aria-haspopup="listbox"
                aria-expanded={commandMenuOpen}
                disabled={locked || toggleCommandMenu === undefined}
                onMouseDown={keepFocus}
                onClick={onToggleCommandMenu}
              >
                <IconPlusOutline16 size={14} />
              </button>
            </Tooltip>
            <div className={css.modes} data-clip-seat="">
              {accessSelect}
              {renderSlot('conversation.input.plan', { locked })}
            </div>
            <div ref={statusSeat.toolbar} className={clsx(css.extensionItems, css.toolbarStatus)} data-clip-seat="" />
            {leftItems != null && (
              <div className={css.extensionItems} data-clip-seat="" data-input-extension="left">{leftItems}</div>
            )}
          </div>
          <div className={css.trailing}>
            {rightItems != null && (
              <div className={css.extensionItems} data-clip-seat="" data-input-extension="right">{rightItems}</div>
            )}
            {renderSlot('conversation.input.model', {
              locked: modelSeatLocked,
              presentation: 'trigger',
              settingsSection: 'model',
              onOpenSettings: openSessionSettings,
            })}
            <div ref={contextSeat.toolbar} className={css.statusHome} />
            {interruptible && (
              <Tooltip label={t('input.stop')} shortcutKeys={stopKeys} side="top" delayMs={500} disabled={stop === undefined}>
                <button
                  type="button"
                  className={css.primary}
                  aria-label={t('input.stop')}
                  aria-busy={stopping || undefined}
                  data-stopping={stopping || undefined}
                  disabled={stop === undefined}
                  onMouseDown={keepFocus}
                  onClick={requestStop}
                >
                  <IconStopFill16 aria-hidden />
                </button>
              </Tooltip>
            )}
            <Tooltip label={primaryLabel} shortcutKeys={primaryStops ? stopKeys : undefined} side="top" delayMs={500} disabled={primaryDisabled}>
              <button
                type="button"
                className={css.primary}
                aria-label={primaryLabel}
                aria-busy={primaryStops && stopping || undefined}
                data-stopping={primaryStops && stopping || undefined}
                disabled={primaryDisabled}
                onMouseDown={keepFocus}
                onClick={onPrimary}
              >
                {primaryStops
                  ? <IconStopFill16 aria-hidden />
                  : <IconSendOutline16 aria-hidden />}
              </button>
            </Tooltip>
          </div>
        </div>
      </div>
      {phone && (
        <SessionSettingsSheet
          open={sessionSettingsOpen}
          activeSection={sessionSettingsSection}
          sections={sessionSettingsSections}
          title={t('input.sessionSettings')}
          closeLabel={t('input.sessionSettingsClose')}
          onClose={closeSessionSettings}
          onSectionChange={setSessionSettingsSection}
        />
      )}
      <div className={css.statusFooter} data-composer-footer>
        {footer}
        <div className={css.footerStatuses}>
          <div ref={contextSeat.footer} className={css.statusHome} />
          <div ref={statusSeat.footer} className={css.statusHome} />
        </div>
      </div>
      {contextSeat.mount && createPortal(<ContextMeter useProjection={useProjection} renderSlot={renderSlot} t={t} />, contextSeat.mount)}
      {statusSeat.mount && createPortal(renderSlot('conversation.input.status', {}), statusSeat.mount)}
    </div>
  )
})
