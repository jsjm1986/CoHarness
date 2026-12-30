// Root conversation viewport and its resident Session pane. The pane keeps
// Hero/composer identity while the root owns explicit per-pane bindings.

import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import clsx from 'clsx'
import { Button, IconLoadingOutline16, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { parseClientSessionKey, SessionCreateError, type ConversationIntent, type PendingWait, type SessionId, type WorkspaceId } from '@deepseek-ai/dsh-client-runtime/client'
import type {
  ConversationContentProps, ConversationSlotProps, ConversationViewsProps, WorkbenchLayoutPreset,
} from '../contract/slots.ts'
import { HeroGlow, HeroShell, WorkspaceChip, workspaceLabel } from './EmptyHero.tsx'
import { CHAT_CONTENT_WIDTH_RANGE } from '../../submission-settings.ts'
import inputCss from './InputBar.module.css'
import stripCss from '../contract/ComposerStatsStrip.module.css'
import css from './ConversationRoot.module.css'

function invokePointerCapture(target: HTMLElement, method: 'setPointerCapture' | 'releasePointerCapture', pointerId: number): void {
  const candidate: unknown = Reflect.get(target, method)
  if (typeof candidate === 'function') Reflect.apply(candidate, target, [pointerId])
}

function hasPointerCapture(target: HTMLElement, pointerId: number): boolean {
  const candidate: unknown = Reflect.get(target, 'hasPointerCapture')
  return typeof candidate === 'function' && Reflect.apply(candidate, target, [pointerId]) === true
}

/** Column budget the content must leave free: keeps the width handles fully
 * placeable with headroom over their geometry (24px inset + 10px strip +
 * 24px safe zone per side) — a larger dragged width would push its own
 * handles off the column and leave no way to drag back. */
const CONTENT_EDGE_BUDGET = 176

/** Resolves the rendered content width for a column width.
 * @param columnWidth - the conversation column's rendered width in px.
 * @param preference - the stored width preference in px.
 * @returns the preference clamped to the settings range and the column's edge budget. */
function resolveContentWidth(columnWidth: number, preference: number): number {
  const max = Math.max(
    CHAT_CONTENT_WIDTH_RANGE.min,
    Math.min(CHAT_CONTENT_WIDTH_RANGE.max, columnWidth - CONTENT_EDGE_BUDGET),
  )
  return Math.min(Math.max(preference, CHAT_CONTENT_WIDTH_RANGE.min), max)
}

const WHEEL_DELTA_LINE = 1
const WHEEL_DELTA_PAGE = 2
const FALLBACK_WHEEL_LINE_PX = 16

/**
 * Convert wheel motion over a width handle or draft into transcript pixels.
 * @param event - the vertical delta and its unit.
 * @param scrollport - the transcript viewport supplying the line and page sizes.
 * @returns the signed distance in pixels.
 */
export function wheelDeltaY(event: Pick<WheelEvent, 'deltaMode' | 'deltaY'>, scrollport: HTMLElement): number {
  if (event.deltaMode === WHEEL_DELTA_LINE) {
    const lineHeight = Number.parseFloat(getComputedStyle(scrollport).lineHeight)
    return event.deltaY * (Number.isFinite(lineHeight) ? lineHeight : FALLBACK_WHEEL_LINE_PX)
  }
  if (event.deltaMode === WHEEL_DELTA_PAGE) return event.deltaY * scrollport.clientHeight
  return event.deltaY
}

/** One transcript width handle: pointer capture + rAF-throttled symmetric
 * resize (both sides write the one centered width, so outward travel widens
 * by 2× the pointer distance). pointermove publishes the pointer's Y as a CSS
 * variable so the glow indicator rides it. Only a gesture with actual travel
 * commits — a press-and-release on a column-clamped width must not overwrite
 * the wider stored preference with the clamped display value. Mirrors
 * ui-layout AppFrame's DragHandle capture model. */
function WidthHandle(props: {
  side: 'left' | 'right'
  label: string
  valueMin: number
  valueMax: number
  valueNow: number
  valueText?: string | undefined
  onKeyStep: (event: KeyboardEvent<HTMLDivElement>) => void
  onStart: () => number
  onDrag: (width: number) => void
  onCommit: (width: number) => void
  onEnd: () => void
}) {
  const [dragging, setDragging] = useState(false)
  const base = useRef(0)
  const origin = useRef(0)
  const latest = useRef(0)
  const frame = useRef<number | null>(null)
  const callbacks = useRef(props)
  callbacks.current = props

  const outwardWidth = () => {
    const dx = latest.current - origin.current
    const outward = callbacks.current.side === 'right' ? dx : -dx
    return base.current + outward * 2
  }
  const cancelFrame = () => {
    if (frame.current !== null) { cancelAnimationFrame(frame.current); frame.current = null }
  }
  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    invokePointerCapture(e.currentTarget, 'setPointerCapture', e.pointerId)
    origin.current = e.clientX
    latest.current = e.clientX
    base.current = callbacks.current.onStart()
    setDragging(true)
  }, [])
  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect()
    e.currentTarget.style.setProperty('--dsh-width-handle-pointer-y', `${e.clientY - box.top}px`)
    if (!hasPointerCapture(e.currentTarget, e.pointerId)) return
    latest.current = e.clientX
    frame.current ??= requestAnimationFrame(() => {
      frame.current = null
      callbacks.current.onDrag(outwardWidth())
    })
  }, [])
  const onPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!hasPointerCapture(e.currentTarget, e.pointerId)) return
    invokePointerCapture(e.currentTarget, 'releasePointerCapture', e.pointerId)
    cancelFrame()
    latest.current = e.clientX
    if (latest.current !== origin.current) callbacks.current.onCommit(outwardWidth())
    setDragging(false)
    callbacks.current.onEnd()
  }, [])
  // Releasing the button outside the window delivers pointercancel (or drops
  // the capture silently) instead of pointerup; without this the glow's
  // data-dragging state sticks on. The gesture is abandoned uncommitted —
  // onEnd republishes the stored preference. releasePointerCapture inside
  // onPointerUp also fires lostpointercapture, so this runs (idempotently)
  // after every normal drag end too; keep both paths.
  const onPointerCancel = useCallback(() => {
    cancelFrame()
    setDragging(false)
    callbacks.current.onEnd()
  }, [])
  const onWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    const body = e.currentTarget.parentElement
    /* v8 ignore next -- a width handle renders only inside the Conversation body. */
    if (body === null) return
    const scrollport = body.querySelector<HTMLElement>(':scope > [data-conversation-scroll]')
    /* v8 ignore next -- the Conversation body always contains its direct scroll element. */
    if (scrollport === null) return
    if (e.ctrlKey || e.deltaY === 0) return
    scrollport.scrollBy({ top: wheelDeltaY(e, scrollport) })
  }, [])

  // Both edges drag the same column. The right edge also controls its width by keyboard.
  const accessibility: React.HTMLAttributes<HTMLDivElement> = props.side === 'right'
    ? {
      role: 'separator',
      'aria-orientation': 'vertical',
      'aria-valuemin': props.valueMin,
      'aria-valuemax': props.valueMax,
      'aria-valuenow': props.valueNow,
      'aria-valuetext': props.valueText,
      'aria-label': props.label,
      tabIndex: 0,
      onKeyDown: props.onKeyStep,
    }
    : { 'aria-hidden': true }

  return (
    <div
      className={css.widthHandle}
      {...accessibility}
      data-side={props.side}
      data-width-handle={props.side}
      data-dragging={dragging || undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onPointerCancel}
      onWheel={onWheel}
    />
  )
}

/** Full props composed from the slot contract. */
export type ConversationRootProps = ConversationSlotProps
export type ConversationContentOwnProps = ConversationContentProps

/** Default `views` position: the session view ring under the stored selection. */
function ConversationSessionView({ renderSlot, compact = false }: ConversationViewsProps) {
  return <>{renderSlot('conversation.session', { compact })}</>
}

/** Composer-seat draft editor for a live preparation intent. The card mirrors
 * the InputBar surface (same radius, elevation, and text metrics) so the real
 * composer lands in the same seat without a layout step on transfer; it owns
 * no send action because submission requires the acquired Session. The wrapper
 * clones the bar's `.root` two-child skeleton — card plus the strip slot the
 * stats pills occupy when the Session lands — so the swap shifts no metric at
 * any user font size or content width. */
function PendingIntentComposer({ intent, t, onInput, onRetry, onHide, onFocusChange, solo = false }: {
  intent: ConversationIntent
  t: ConversationContentOwnProps['t']
  onInput?: ((id: string, text: string) => void) | undefined
  onRetry?: ((id: string) => void) | undefined
  onHide?: (() => void) | undefined
  /** Reports the draft textarea's focus so the real composer can inherit it. */
  onFocusChange?: ((focused: boolean) => void) | undefined
  /** Standalone surface (workbench pane body) without the composer-stack column. */
  solo?: boolean
}) {
  const phase = intent.phase === 'preparing' ? 'preparing' : intent.failure === 'denied' ? 'denied' : 'unavailable'
  const presetUnavailable = phase === 'unavailable' && intent.failure === 'preset-unavailable'
  return <div className={clsx(inputCss.root, css.pendingRoot, solo && css.pendingSolo)} data-conversation-intent={intent.id}
    data-intent-runtime={intent.target.runtimeId} data-intent-failure={intent.failure}>
    <div className={clsx(inputCss.card, css.pendingCard)}>
      <div className={inputCss.scroll}>
        <textarea autoFocus value={intent.text} className={inputCss.input}
          aria-label={t('placeholder.default')}
          placeholder={t('placeholder.default')} onChange={(event) => { onInput?.(intent.id, event.currentTarget.value) }}
          onFocus={() => { onFocusChange?.(true) }} onBlur={() => { onFocusChange?.(false) }} />
      </div>
      <div className={clsx(inputCss.row, css.pendingRow)}>
        <small role="status" className={css.pendingStatus} data-intent-phase={phase}>
          {phase === 'preparing' && <span className={css.pendingSpinner} aria-hidden="true" />}
          {t(phase === 'preparing' ? 'draft.preparing' : phase === 'denied' ? 'draft.denied'
            : presetUnavailable ? 'draft.presetUnavailable' : 'draft.unavailable')}
        </small>
        {phase === 'unavailable' &&
          <Button size="sm" onClick={() => { onRetry?.(intent.id) }}>{t(presetUnavailable ? 'draft.retryAfterCheck' : 'draft.retry')}</Button>}
        <Button size="sm" onClick={() => { onHide?.() }}>{t('draft.back')}</Button>
      </div>
    </div>
    {/* The strip the session stats pills take over: it rides their .root
        class, so the handoff is a content swap at an identical seat and
        metrics, not a layout event. */}
    <p className={clsx(stripCss.strip, css.pendingCaption)}>{intent.label}</p>
  </div>
}

const EMPTY_PENDING: readonly PendingWait[] = []

type InputZoneSlotName =
  | 'conversation.input.left'
  | 'conversation.input.right'
  | 'conversation.composer.dock'
  | 'conversation.input.dock'

/** Leaf subscriber that supplies the point-in-time InputZone currency without
 *  subscribing ConversationContent itself to every keystroke or stream tick. */
const InputZoneSlot = memo(function InputZoneSlot({
  slot, useSession, useInput, renderSlot,
}: {
  slot: InputZoneSlotName
  useSession: ConversationContentOwnProps['useSession']
  useInput: ConversationContentOwnProps['useInput']
  renderSlot: ConversationContentOwnProps['renderSlot']
}) {
  const session = useSession(s => s)
  const input = useInput(s => s)
  if (session === undefined || input === undefined) return null
  return <>{renderSlot(slot, { session, input })}</>
})

/** Leaf subscriber for the composer takeover chain so 20Hz stream snapshots do
 *  not re-render ConversationContent or its fallback InputBar tree, while
 *  keeping one stable React seat across bypass transitions (e.g. recovery-read-only). */
const ComposerChainSlot = memo(function ComposerChainSlot({
  bypass, useSession, renderSlotChain, active, fallback,
}: {
  bypass: boolean
  useSession: ConversationContentOwnProps['useSession']
  renderSlotChain: ConversationContentOwnProps['renderSlotChain']
  active: boolean
  fallback: ReactNode
}) {
  const session = useSession(s => bypass ? undefined : s)
  if (bypass) return <>{fallback}</>
  const pending = session?.pending ?? EMPTY_PENDING
  return <>{renderSlotChain('conversation.composer', { interactions: pending, session, active }, { fallback, overlay: true })}</>
})

/** Render one Session's complete conversation surface. */
export function ConversationContent({
  sessionId, useSession, useSessions, useWorkspaces, useInput, useComposerBlock,
  useDisplaySettings, useProjectPolicy, setDisplayWidth, renderSlot, renderSlotChain, selectWorkspace,
  t, useFactorySlot, variant = 'main', compact = false, multiplePanes = false, active = true, workbench = false, headerLeading, toolsHostId, toolsActive = active,
  pendingIntent, onIntentInput, onIntentRetry, onIntentHide,
}: ConversationContentOwnProps) {
  const compactContent = compact || multiplePanes
  const Views = useFactorySlot('views', ConversationSessionView)
  const openState = useSession(s => s.openState)
  const composerPhase = useSession(s => s.composerPhase)
  const hasUnsentDraft = useInput(
    s => s.draft !== '' || s.imageIds.length > 0 || s.documentIds.length > 0,
  ) ?? false
  const cwd = useSessions(s => sessionId === undefined ? undefined : s.byId[sessionId]?.cwd)
  const workspaceName = useSessions(s => sessionId === undefined ? undefined : s.byId[sessionId]?.workspaceName)
  const summaryBlank = useSessions(s => sessionId === undefined ? undefined : s.byId[sessionId]?.blank)
  const recoveryReadOnly = useSessions(s => sessionId !== undefined && s.byId[sessionId]?.executionRestriction === 'recovery-read-only')
  const summaryWorkspaceId = useSessions(s => sessionId === undefined ? undefined : s.byId[sessionId]?.workspaceId)
  const workspaces = useWorkspaces(s => s)
  // A plugin this package cannot import (ui-model-selection) says this session cannot
  // send; its reason is already localized by whoever raised it.
  const existingBlock = useComposerBlock(block => block)
  const openingSession = useSessions(s => sessionId !== undefined && s.navigationBlockedSessionId === sessionId)
  const composerBlock = openingSession ? { reason: t('placeholder.openingSession') } : existingBlock
  const displaySettings = useDisplaySettings(value => value)
  // The pane's steward marker follows the session's own runtime, not the page
  // scope: a workbench pane can hold another scope's conversation. An encoded
  // personal session is never steward; an encoded project id resolves against
  // the roster mirror; a bare id (current-runtime session, or the hero with no
  // session yet) lands in the active scope.
  const paneRuntime = sessionId === undefined ? undefined : parseClientSessionKey(sessionId)?.runtime
  const stewardScope = useProjectPolicy((policy) => {
    if (paneRuntime?.kind === 'personal') return false
    if (paneRuntime?.kind === 'project') return policy.stewardProjectIds?.includes(paneRuntime.projectId) === true
    return policy.steward === true
  })
  const displaySettingsRef = useRef(displaySettings)
  displaySettingsRef.current = displaySettings
  const rootRef = useRef<HTMLDivElement | null>(null)

  const [pickerOpen, setPickerOpen] = useState(false)
  const [pendingWorkspaceId, setPendingWorkspaceId] = useState<WorkspaceId | undefined>()
  const [discardWorkspaceId, setDiscardWorkspaceId] = useState<WorkspaceId | undefined>()
  const [workspaceError, setWorkspaceError] = useState<string | undefined>()
  const pickerAnchor = useRef<HTMLButtonElement>(null)

  // The seat and its scrollport can resize independently during page zoom,
  // keyboard opening or pane resizing. A seat that fills the viewport joins
  // normal flow; it must not obscure the transcript or reserve overlap space.
  const seatObserver = useRef<ResizeObserver | null>(null)
  const seatFrame = useRef<number | undefined>(undefined)
  const seatScroller = useRef<HTMLElement | null>(null)
  const seatResizeRef = useCallback((seat: HTMLDivElement | null): void => {
    seatObserver.current?.disconnect()
    seatObserver.current = null
    if (seatFrame.current !== undefined) cancelAnimationFrame(seatFrame.current)
    seatFrame.current = undefined
    seatScroller.current?.style.removeProperty('--dsh-composer-height')
    seatScroller.current?.removeAttribute('data-composer-flow')
    const scroller = seat?.parentElement ?? null
    seatScroller.current = scroller
    if (seat === null || scroller === null) return
    if (typeof ResizeObserver === 'undefined') {
      scroller.setAttribute('data-composer-flow', '')
      return
    }
    let height: number | undefined
    let available: number | undefined
    seatObserver.current = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target === seat) {
          height = Math.round(entry.borderBoxSize[0]?.blockSize ?? seat.offsetHeight)
        } else {
          // The scroll body has neither vertical padding nor a horizontal scrollbar.
          available = Math.round(entry.contentRect.height)
        }
      }
      seatFrame.current ??= requestAnimationFrame(() => {
        seatFrame.current = undefined
        if (height === undefined || available === undefined) return
        const cssHeight = `${height}px`
        if (scroller.style.getPropertyValue('--dsh-composer-height') !== cssHeight) {
          scroller.style.setProperty('--dsh-composer-height', cssHeight)
        }
        scroller.toggleAttribute('data-composer-flow', available > 0 && height >= available)
      })
    })
    seatObserver.current.observe(seat, { box: 'border-box' })
    seatObserver.current.observe(scroller)
  }, [])

  // Focus handoff: typing already started in the preparation draft, so the
  // swap must not strand the caret — when the intent resolves while its
  // textarea held focus, the incoming composer gets focus back at the draft
  // tail.
  const pendingDraftFocused = useRef(false)
  const wasPreparing = useRef(false)

  const sessionWorkspace = sessionId === undefined
    ? undefined
    : workspaces.items.find(workspace => workspace.sessionIds.includes(sessionId))
  const draftWorkspace = summaryBlank === true && summaryWorkspaceId !== undefined
    ? workspaces.items.find(workspace => workspace.workspaceId === summaryWorkspaceId)
    : undefined
  const activeWorkspace = sessionWorkspace ?? draftWorkspace
  const hintedWorkspaceId = summaryBlank === true && summaryWorkspaceId !== undefined
    && (activeWorkspace !== undefined || workspaces.phase !== 'ready')
    ? summaryWorkspaceId
    : undefined
  const pendingWorkspace = workspaces.items.find(
    workspace => workspace.workspaceId === pendingWorkspaceId,
  )
  const discardWorkspace = workspaces.items.find(
    workspace => workspace.workspaceId === discardWorkspaceId,
  )

  const navigateWorkspace = (workspaceId: WorkspaceId, discardDraft = false): void => {
    setPendingWorkspaceId(workspaceId)
    setWorkspaceError(undefined)
    void selectWorkspace(workspaceId, { discardDraft }).catch((cause: unknown) => {
      setWorkspaceError(cause instanceof SessionCreateError
        ? t('workspace.selectFailed', { message: cause.rpcError.message, code: cause.rpcError.code })
        : cause instanceof Error ? cause.message : String(cause))
      setPendingWorkspaceId(current => current === workspaceId ? undefined : current)
    })
  }

  const chooseWorkspace = (workspaceId: WorkspaceId): void => {
    setPickerOpen(false)
    if (pendingWorkspaceId !== undefined) return
    if (activeWorkspace?.workspaceId === workspaceId) return
    if (sessionId !== undefined && hasUnsentDraft) {
      setDiscardWorkspaceId(workspaceId)
      return
    }
    navigateWorkspace(workspaceId)
  }

  const confirmWorkspaceDiscard = (): void => {
    const workspaceId = discardWorkspaceId
    if (workspaceId === undefined) return
    setDiscardWorkspaceId(undefined)
    navigateWorkspace(workspaceId, true)
  }

  // Clear the pending pick once the session lands in it, or when the picked
  // workspace disappears from a ready list (deleted from the sidebar).
  useEffect(() => {
    if (pendingWorkspaceId !== undefined && (activeWorkspace?.workspaceId === pendingWorkspaceId
      || (workspaces.phase === 'ready' && pendingWorkspace === undefined))) {
      setPendingWorkspaceId(undefined)
    }
    if (discardWorkspaceId !== undefined && workspaces.phase === 'ready' && discardWorkspace === undefined) {
      setDiscardWorkspaceId(undefined)
    }
  }, [activeWorkspace?.workspaceId, discardWorkspace, discardWorkspaceId, pendingWorkspace, pendingWorkspaceId, workspaces.phase])

  // While a session is still replaying (loading + blank) the hero/docked
  // choice is unknowable — render the composer hidden instead of flashing
  // the centered hero and snapping to the docked bar (or vice versa).
  // Exemption: a session the list summary already proves blank can only
  // land on the hero, so hiding would blank the column for the whole
  // history round-trip (the startup auto-selection flash) for nothing.
  // The exemption is deliberately open-state-wide, not loading-only: a
  // summary-blank session is the hero before its open starts (`cold`) and
  // after one fails (`error`) for the same reason — there is no history.
  // A live intent borrows this resident frame only: the provisional id is not
  // a Session, and an ambient committed Session must not leak its header,
  // transcript, or takeover chain into the preparing surface.
  const preparing = pendingIntent !== undefined
  useEffect(() => {
    if (wasPreparing.current && !preparing && pendingDraftFocused.current) {
      pendingDraftFocused.current = false
      const textarea = rootRef.current?.querySelector<HTMLTextAreaElement>('[data-composer-seat] textarea')
      if (textarea) {
        textarea.focus()
        textarea.setSelectionRange(textarea.value.length, textarea.value.length)
      }
    }
    wasPreparing.current = preparing
  }, [preparing])
  // Initial navigation and unread history retain the mounted composer until its layout is known.
  // A current summary-proven blank Session keeps its Hero while history opens.
  const initialSelectionPending = sessionId === undefined && workspaces.initialSelectionPending === true
  const settling = !preparing && (initialSelectionPending || (sessionId !== undefined && composerPhase === 'blank' && openState === 'loading'
    && summaryBlank !== true))
  const hero = !preparing && (sessionId === undefined
    || (composerPhase === 'blank' && (openState === 'open' || summaryBlank === true)))
  const hasZone = !preparing && sessionId !== undefined
  const onRequestWorkspace = useCallback(() => { setPickerOpen(true) }, [])
  const leftItems = useMemo(
    () => hasZone
      ? <InputZoneSlot slot="conversation.input.left" useSession={useSession} useInput={useInput} renderSlot={renderSlot} />
      : null,
    [hasZone, useSession, useInput, renderSlot],
  )
  const rightItems = useMemo(
    () => hasZone
      ? <InputZoneSlot slot="conversation.input.right" useSession={useSession} useInput={useInput} renderSlot={renderSlot} />
      : null,
    [hasZone, useSession, useInput, renderSlot],
  )
  const footer = useMemo(
    () => !hero && hasZone
      ? <InputZoneSlot slot="conversation.composer.dock" useSession={useSession} useInput={useInput} renderSlot={renderSlot} />
      : null,
    [hero, hasZone, useSession, useInput, renderSlot],
  )
  const inputDock = useMemo(
    () => !recoveryReadOnly && hasZone
      ? <InputZoneSlot slot="conversation.input.dock" useSession={useSession} useInput={useInput} renderSlot={renderSlot} />
      : null,
    [recoveryReadOnly, hasZone, useSession, useInput, renderSlot],
  )

  // The chip is a selector; label resolution walks the flow top-down:
  //   1. a just-picked workspace (pending) → its title;
  //   2. cold start, no session yet → placeholder ("Choose workspace");
  //   3. the blank session's attached or client-hinted workspace is in the list → its title;
  //   4. list still loading → cwd folder name bridges so the title does not
  //      flash on refresh (empty cwd → placeholder);
  //   5. list ready but no owning workspace (deleted from the sidebar) →
  //      placeholder, never the deleted folder's name via cwd.
  const chipTitle = pendingWorkspace?.title
    ?? (sessionId === undefined
      ? undefined
      : activeWorkspace?.title
        ?? workspaceName
        ?? (workspaces.phase === 'ready' || cwd === undefined || cwd === ''
          ? undefined
          : workspaceLabel(cwd)))

  const heroWorkspaceRow = (
    <div className={css.heroWorkspaceRow}>
      {compact || initialSelectionPending ? null : headerLeading}
      <WorkspaceChip
        buttonRef={pickerAnchor}
        label={chipTitle}
        menuOpen={pickerOpen}
        onClick={() => { setPickerOpen(open => !open) }}
        t={t}
      />
      {renderSlot('conversation.hero.workspace', {
        open: pickerOpen,
        anchorRef: pickerAnchor,
        selectedId: pendingWorkspaceId ?? activeWorkspace?.workspaceId ?? hintedWorkspaceId,
        onPick: chooseWorkspace,
        onClose: () => { setPickerOpen(false) },
      })}
      {renderSlot('conversation.hero.context', { compact: compactContent, ...(sessionId === undefined ? {} : { conversationId: sessionId }) })}
      {renderSlot('conversation.hero.agentPreset', {})}
      {sessionId === undefined ? null : renderSlot('conversation.hero.options', {})}
    </div>
  )

  // The placeholder chip ("Choose workspace") and the Workspace-trigger input travel
  // together: no workspace picked yet (cold start, no session at all), or a
  // blank session whose workspace vanished (deleted from the sidebar). The
  // bar is ONE session-maybe slot rendered unconditionally — inert is a prop,
  // not a different tree, so the textarea DOM survives the transition.
  const inert = sessionId === undefined || (hero && chipTitle === undefined)
  // A raised block is the same inert posture with the blocker's own reason:
  // one disabled textarea, never a second tree. The no-workspace state wins
  // when both hold — picking a workspace is the earlier prerequisite.
  const blocked = !inert && composerBlock !== undefined
  const inputBar = preparing
    ? <PendingIntentComposer intent={pendingIntent}
      t={t} onInput={onIntentInput} onRetry={onIntentRetry} onHide={onIntentHide}
      onFocusChange={(focused) => { pendingDraftFocused.current = focused }} />
    : renderSlot('conversation.composer.bar', {
      variant: hero ? 'hero' : 'composer',
      active,
      compact: compactContent,
      ...(recoveryReadOnly
        ? { disabled: true, placeholder: t('placeholder.recoveryReadOnly') }
        : inert
          ? {
            disabled: true,
            placeholder: t('placeholder.workspace'),
            workspacePickerOpen: pickerOpen,
            onRequestWorkspace,
          }
          : blocked
          // `blocked`, not `disabled`: the bar refuses input either way, but a
          // block keeps the model seat live because choosing a model is how the
          // user clears it.
            ? { blocked: composerBlock, placeholder: composerBlock.reason }
          // The steward maintenance space speaks to a runtime that operates
          // on the deployment itself; its composer hints at that contract
          // instead of the generic agent prompt, in the hero and the docked
          // bar alike.
            : stewardScope ? { placeholder: t('placeholder.steward') }
              : hero ? { placeholder: t('placeholder.hero') } : {}),
      overlay: renderSlot('conversation.input.overlay', {}),
      leftItems,
      rightItems,
      // Stats band under the card, inside the bar's width column so both
      // share one constraint (composer.dock = session-stats pill family).
      footer,
    })

  const composerBar = (
    <div className={clsx(css.composerStack, hero && css.composerHero)}>
      {hero && <HeroGlow className={css.heroGlow} />}
      {hero && <HeroShell t={t} renderSlot={renderSlot} />}
      {hero && heroWorkspaceRow}
      {workspaceError !== undefined && <p role="alert" className={css.workspaceError}>{workspaceError}</p>}
      {inputDock}
      {recoveryReadOnly && <p role="status" className={css.recoveryNotice}>{t('recovery.historyReadOnly')}</p>}
      {inputBar}
    </div>
  )

  const phase = settling ? 'settling' : hero ? 'hero' : 'active'

  // Sticky wraps the whole chain output (fallback + elected overlay), not
  // only `.composerStack`: overlay:true renders those as siblings, and sticky
  // on the fallback alone would leave Question/Approval panels at the content
  // end off-screen when the user is not pinned to the floor.
  const composerSeat = (
    <div ref={seatResizeRef} className={css.composerSeat} data-composer-seat="" data-conversation-region="composer"
      aria-hidden={initialSelectionPending || undefined}>
      <ComposerChainSlot
        bypass={preparing || recoveryReadOnly}
        useSession={useSession}
        renderSlotChain={renderSlotChain}
        active={active}
        fallback={composerBar}
      />
    </div>
  )

  // Re-clamp the stored preference after layout. A wider pane restores the
  // preference without persisting a narrower width from an earlier resize.
  const columnWidth = (): number => rootRef.current?.getBoundingClientRect().width ?? 0
  const observedWidth = useRef<number | undefined>(undefined)
  const [widthLimit, setWidthLimit] = useState<number>(CHAT_CONTENT_WIDTH_RANGE.max)
  const publishCommittedWidth = useCallback((root: HTMLDivElement, width: number | undefined): void => {
    const settings = displaySettingsRef.current
    const limit = width === undefined ? CHAT_CONTENT_WIDTH_RANGE.max : resolveContentWidth(width, CHAT_CONTENT_WIDTH_RANGE.max)
    setWidthLimit(limit)
    const value = settings.chatFullWidth
      ? 'calc(100% - var(--dsh-composer-side-clearance) * 2)'
      : `${Math.min(limit, settings.chatContentWidth)}px`
    if (root.style.getPropertyValue('--dsh-chat-user-width') !== value) {
      root.style.setProperty('--dsh-chat-user-width', value)
    }
  }, [])
  const stopRootResize = useRef<(() => void) | undefined>(undefined)
  const rootResizeRef = useCallback((root: HTMLDivElement | null): void => {
    stopRootResize.current?.()
    stopRootResize.current = undefined
    rootRef.current = root
    observedWidth.current = undefined
    if (root === null) return
    if (typeof ResizeObserver === 'undefined') {
      const measure = (): void => {
        observedWidth.current = root.getBoundingClientRect().width
        publishCommittedWidth(root, observedWidth.current)
      }
      measure()
      window.addEventListener('resize', measure)
      stopRootResize.current = () => { window.removeEventListener('resize', measure) }
      return
    }
    const observer = new ResizeObserver(([entry]) => {
      if (entry === undefined) return
      observedWidth.current = entry.borderBoxSize[0]?.inlineSize ?? entry.contentRect.width
      publishCommittedWidth(root, observedWidth.current)
    })
    observer.observe(root, { box: 'border-box' })
    stopRootResize.current = () => { observer.disconnect() }
  }, [publishCommittedWidth])
  useEffect(() => {
    const root = rootRef.current
    if (root !== null) publishCommittedWidth(root, observedWidth.current)
  }, [displaySettings.chatContentWidth, displaySettings.chatFullWidth, publishCommittedWidth])

  // In fill mode the rendered column is the pane minus the side clearance, so
  // a width gesture starts from the measured width rather than the stored one.
  const renderedWidth = (): number | undefined => {
    const root = rootRef.current
    if (root === null) return undefined
    const clearance = Number.parseFloat(getComputedStyle(root).getPropertyValue('--dsh-composer-side-clearance'))
    const gutter = Number.isFinite(clearance) ? clearance * 2 : 0
    return root.getBoundingClientRect().width - gutter
  }
  const dragOrigin = (): number => displaySettingsRef.current.chatFullWidth
    ? renderedWidth() ?? displaySettingsRef.current.chatContentWidth
    : displaySettingsRef.current.chatContentWidth

  // Drag plumbing for the two width handles: onStart snapshots the resolved
  // rendered width (grabbing a clamped column must not jump back to the raw
  // stored preference), onDrag publishes only the live clamped style,
  // onCommit persists the width of a gesture that actually travelled, and
  // onEnd republishes the committed value — an uncommitted press leaves the
  // stored preference untouched.
  const onHandleStart = useCallback((): number => {
    if (rootRef.current === null) return displaySettingsRef.current.chatContentWidth
    return resolveContentWidth(columnWidth(), dragOrigin())
  }, [])
  const onHandleDrag = useCallback((width: number): void => {
    const root = rootRef.current
    if (root === null) return
    root.style.setProperty('--dsh-chat-user-width', `${resolveContentWidth(columnWidth(), width)}px`)
  }, [])
  const onHandleCommit = useCallback((width: number): void => {
    setDisplayWidth(resolveContentWidth(columnWidth(), width))
  }, [setDisplayWidth])
  const onHandleEnd = useCallback((): void => {
    const root = rootRef.current
    if (root !== null) publishCommittedWidth(root, columnWidth())
  }, [publishCommittedWidth])
  const handleWidth = displaySettings.chatFullWidth ? widthLimit : Math.min(widthLimit, displaySettings.chatContentWidth)
  const onWidthKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const step = event.shiftKey ? 64 : 16
    const next = event.key === 'ArrowLeft' ? Math.max(CHAT_CONTENT_WIDTH_RANGE.min, handleWidth - step)
      : event.key === 'ArrowRight' ? Math.min(widthLimit, handleWidth + step)
        : event.key === 'Home' ? CHAT_CONTENT_WIDTH_RANGE.min
          : event.key === 'End' ? widthLimit
            : undefined
    if (next === undefined) return
    event.preventDefault()
    if (next !== handleWidth) setDisplayWidth(next)
  }

  return (
    <div
      ref={rootResizeRef}
      className={clsx(css.root, workbench && css.workbenchContent, variant === 'embedded' && css.embeddedBody)}
      data-phase={phase}
      data-chat-fill={displaySettings.chatFullWidth || undefined}
    >
      {!compact && initialSelectionPending && headerLeading !== undefined && (
        <header className={css.header}><div className={css.titleRow}>{headerLeading}</div></header>
      )}
      {variant === 'embedded' || preparing ? null : renderSlot('conversation.session.header', { compact, leading: hero ? undefined : headerLeading, toolsHostId, toolsActive })}
      <div className={css.scrollRegion} data-conversation-session={preparing ? undefined : sessionId} data-conversation-region="chat">
        {initialSelectionPending && <div className={css.initialLoading} role="status" aria-label={t('hero.loadingWorkspace')}>
          <span aria-hidden="true"><IconLoadingOutline16 size={24} className={css.initialLoadingIcon} /></span>
        </div>}
        <div className={css.scrollBody} data-conversation-scroll="" aria-busy={initialSelectionPending || undefined}>
          {sessionId === undefined || preparing ? null : <Views compact={compactContent} />}
          {composerSeat}
        </div>
        {/* Width handles only while a transcript is on screen; the hero has no
            content column to size. Both edges write the one centered width. */}
        {phase === 'active' && !workbench && variant !== 'embedded' && (['left', 'right'] as const).map(side => (
          <WidthHandle
            key={side}
            side={side}
            label={t('settings.display.widthHandle')}
            valueMin={CHAT_CONTENT_WIDTH_RANGE.min}
            valueMax={widthLimit}
            valueNow={handleWidth}
            valueText={displaySettings.chatFullWidth ? t('settings.display.fill') : undefined}
            onKeyStep={onWidthKeyDown}
            onStart={onHandleStart}
            onDrag={onHandleDrag}
            onCommit={onHandleCommit}
            onEnd={onHandleEnd}
          />
        ))}
      </div>
      <Modal
        open={discardWorkspaceId !== undefined}
        onClose={() => { setDiscardWorkspaceId(undefined) }}
        title={t('workspace.discard.title')}
        description={t('workspace.discard.description', {
          name: discardWorkspace?.title ?? t('hero.chooseWorkspace'),
        })}
        closeLabel={t('workspace.discard.close')}
        footer={(
          <>
            <Button variant="outline" onClick={() => { setDiscardWorkspaceId(undefined) }}>
              {t('workspace.discard.cancel')}
            </Button>
            <Button variant="primary" onClick={confirmWorkspaceDiscard}>
              {t('workspace.discard.confirm')}
            </Button>
          </>
        )}
      />
    </div>
  )
}

/** Render the current conversation or bounded explicit Session panes. */
export function ConversationRoot(props: ConversationRootProps) {
  const toolsId = useId()
  const viewport = props.useStore(snapshot => snapshot)
  const available = props.useViewportAvailable(value => value)
  const intents = props.useConversationIntents(value => value)
  const pending = intents.active
  const draftFailures = props.useDraftFailures(value => value)
  const [maximizedId, setMaximizedId] = useState<SessionId | undefined>()
  const [width, setWidth] = useState<number | undefined>()
  /** Single-pane tab presentation chosen from the layout preset menu. */
  const [soloTabbed, setSoloTabbed] = useState(false)
  /** Preset matching the last applied arrangement; cleared on manual resize. */
  const [layoutPreset, setLayoutPreset] = useState<WorkbenchLayoutPreset | undefined>()
  /** Separator index while its drag runs, driving the ratio readout. */
  const [draggingSeparator, setDraggingSeparator] = useState<number | null>(null)
  /** Drop edge while a pane drag hovers a sibling. */
  const [dropTarget, setDropTarget] = useState<{ id: SessionId; after: boolean } | null>(null)
  /** Pane id mid-drag, dimming its source cell. */
  const [draggingPaneId, setDraggingPaneId] = useState<SessionId | undefined>(undefined)
  const dragPaneId = useRef<SessionId | undefined>(undefined)
  const root = useRef<HTMLDivElement | null>(null)
  // A composition without the workbench toolbar still renders panes it
  // already holds — parked unavailable panes must not drop their explanation.
  const workbench = viewport.mode === 'workbench' && (available || viewport.paneIds.length > 0)
  useEffect(() => {
    const node = root.current
    if (node === null) return
    let frame: number | undefined
    const schedule = (): void => {
      if (frame !== undefined) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        const next = node.getBoundingClientRect().width
        if (next > 0) setWidth(next)
      })
    }
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule)
    if (observer === undefined) { schedule(); window.addEventListener('resize', schedule) }
    else observer.observe(node)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', schedule)
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [workbench])
  const drag = useRef<{ pointerId: number; index: number; x: number; width: number; total: number; ratios: number[] } | null>(null)
  // Esc mid-drag abandons the gesture: the live ratios roll back to the
  // snapshot taken at pointerdown and the captured pointer's remaining moves
  // no-op against the cleared drag record.
  useEffect(() => {
    if (draggingSeparator === null) return
    const onEscape = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      const snapshot = drag.current
      drag.current = null
      setDraggingSeparator(null)
      if (snapshot !== null) props.onViewportRatios(snapshot.ratios)
    }
    window.addEventListener('keydown', onEscape, true)
    return () => { window.removeEventListener('keydown', onEscape, true) }
  }, [draggingSeparator, props.onViewportRatios])
  const compact = props.compact ?? false
  const tabbed = compact || (width !== undefined && width < 728) || soloTabbed
  const toolsHostId = !tabbed && viewport.paneIds.length > 0 ? toolsId : undefined
  const activePane = viewport.activePaneId ?? viewport.paneIds[0]
  const maximized = maximizedId !== undefined && viewport.paneIds.includes(maximizedId) ? maximizedId : undefined
  // A selected tab always wins over a desktop-only maximization preference.
  const focusedPane = tabbed ? activePane : maximized ?? activePane
  const paneIds = (tabbed || maximized !== undefined) && focusedPane !== undefined ? [focusedPane] : viewport.paneIds
  const collapsed = new Set(viewport.collapsedIds)
  const expandedCount = viewport.paneIds.filter(id => !collapsed.has(id)).length
  const minimumPaneWidth = 280
  const columns = Math.max(1, paneIds.length)
  const rows = Array.from({ length: Math.ceil(paneIds.length / columns) }, (_, row) => paneIds.slice(row * columns, (row + 1) * columns))
  useEffect(() => {
    if (!workbench || tabbed) return
    const scroller = root.current?.querySelector<HTMLElement>('[data-workbench-grid]')
    if (scroller === undefined || scroller === null || scroller.scrollWidth <= scroller.clientWidth) return
    const pane = scroller.querySelector<HTMLElement>('[data-session-pane][data-active]')
    if (pane === null) return
    const area = scroller.getBoundingClientRect()
    const bounds = pane.getBoundingClientRect()
    if (bounds.left < area.left) scroller.scrollLeft += bounds.left - area.left
    else if (bounds.right > area.right) scroller.scrollLeft += bounds.right - area.right
  }, [activePane, tabbed, width, maximized, workbench, viewport.paneIds, viewport.collapsedIds])
  const resize = (index: number, ratios: readonly number[], delta: number, rowWidth: number, rowTotal: number): void => {
    const next = [...ratios]
    const left = next[index] ?? 0
    const right = next[index + 1] ?? 0
    const total = left + right
    const minimum = Math.min(minimumPaneWidth / Math.max(1, rowWidth) * rowTotal, total / 2)
    next[index] = Math.max(minimum, Math.min(total - minimum, left + delta))
    next[index + 1] = total - next[index]
    props.onViewportRatios(next)
  }
  const applyLayout = (preset: WorkbenchLayoutPreset): void => {
    setLayoutPreset(preset)
    if (preset === 'tabbed') { setSoloTabbed(true); return }
    setSoloTabbed(false)
    const last = viewport.paneIds.length - 1
    props.onViewportRatios(viewport.paneIds.map((_, index) =>
      preset === 'lead' && index === 0 || preset === 'trail' && index === last ? 2 : 1))
  }
  const onPaneDragStart = (event: React.DragEvent<HTMLElement>, id: SessionId): void => {
    const handle = event.target instanceof HTMLElement ? event.target.closest('[data-pane-drag]') : null
    if (handle === null || collapsed.has(id)) return
    event.dataTransfer.setData('text/plain', id)
    event.dataTransfer.effectAllowed = 'move'
    dragPaneId.current = id
    setDraggingPaneId(id)
  }
  const onPaneDragOver = (event: React.DragEvent<HTMLElement>, id: SessionId): void => {
    if (dragPaneId.current === undefined || dragPaneId.current === id) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    const box = event.currentTarget.getBoundingClientRect()
    const after = event.clientX > box.left + box.width / 2
    setDropTarget(current => current !== null && current.id === id && current.after === after ? current : { id, after })
  }
  const onPaneDrop = (event: React.DragEvent<HTMLElement>, id: SessionId): void => {
    const dragged = dragPaneId.current
    if (dragged === undefined) return
    event.preventDefault()
    const box = event.currentTarget.getBoundingClientRect()
    const rest = viewport.paneIds.filter(pane => pane !== dragged)
    const index = Math.max(0, rest.indexOf(id) + (event.clientX > box.left + box.width / 2 ? 1 : 0))
    props.onViewportReorder(dragged, index)
    dragPaneId.current = undefined
    setDraggingPaneId(undefined)
    setDropTarget(null)
  }
  const onPaneDragEnd = (): void => {
    dragPaneId.current = undefined
    setDraggingPaneId(undefined)
    setDropTarget(null)
  }
  const editor = pending === undefined ? null : <PendingIntentComposer intent={pending} t={props.t}
    onInput={props.onIntentInput} onRetry={props.onIntentRetry} onHide={props.onIntentHide} solo />
  const retryStorage = draftFailures.length ? <div role="status" className={css.resumeDraft}>
    {props.t(draftFailures.some(row => row.versionUnavailable) ? 'draft.versionUnavailable' : 'draft.storageUnavailable')} <button type="button"
      onClick={() => { for (const row of draftFailures) props.onRetryNodeDraft(row.sessionId) }}>{props.t('draft.retry')}</button>
  </div> : null
  const saved = intents.saved.map(draft => <button type="button" className={css.resumeDraft} key={draft.id}
    onClick={() => { props.onIntentRetry(draft.id) }}>{props.t('draft.resume')} · {draft.label || draft.text.slice(0, 32)}</button>)
  // A live intent outside the Workbench still mounts the resident content
  // frame: the full page chrome is real, only the transcript and session-only
  // regions stay empty until the Session lands, and the composer seat edits
  // the intent draft directly.
  if (!workbench && pending !== undefined) return (
    <div className={css.workbenchRoot}>
      {retryStorage}{saved}
      {props.renderFactorySlot('conversation.content', { variant: 'main', compact, workbench: false,
        pendingIntent: pending, onIntentInput: props.onIntentInput, onIntentRetry: props.onIntentRetry, onIntentHide: props.onIntentHide })}
    </div>
  )
  if (!workbench) return (
    <div className={css.workbenchRoot}>
      {retryStorage}{saved}
      {props.renderFactorySlot('conversation.content', { variant: 'main', compact, workbench: false,
        headerLeading: available && !compact ? props.renderSlot('conversation.workbench.toolbar', { viewport, tabbed: false, inline: true }) : undefined })}
    </div>
  )
  return (
    <div ref={root} className={css.workbenchRoot} data-workbench="" data-tabbed={tabbed || undefined} data-maximized={maximized !== undefined || undefined}>
      {retryStorage}{saved}
      {pending !== undefined && (pending.paneId === undefined || !paneIds.includes(pending.paneId)) && editor}
      {props.renderSlot('conversation.workbench.toolbar', { viewport, tabbed, layout: layoutPreset, onSelectLayout: applyLayout, toolsHostId })}
      {paneIds.length === 0 ? props.renderSlot('conversation.workbench.empty', { viewport }) : (
        <div className={css.workbenchGrid} data-workbench-grid="">
          {rows.map((row, rowIndex) => {
            const ratioStart = rowIndex * columns
            const ratios = row.map((_, index) => viewport.paneRatios[ratioStart + index] ?? 1)
            const total = ratios.reduce((sum, ratio) => sum + ratio, 0)
            const expandedTotal = row.reduce((sum, id, index) => sum + (collapsed.has(id) ? 0 : (ratios[index] ?? 1)), 0)
            const expandedInRow = row.filter(id => !collapsed.has(id)).length
            return (
              <div
                key={rowIndex}
                className={css.workbenchRow}
                data-workbench-row=""
                data-collapsed={expandedInRow === 0 || undefined}
                style={{ minWidth: expandedInRow > 1 ? row.reduce((sum, id) => sum + (collapsed.has(id) ? 46 : minimumPaneWidth), 0) : 0,
                  gridTemplateColumns: row.map((id, column) => collapsed.has(id)
                    ? '46px'
                    : `minmax(${expandedInRow > 1 ? minimumPaneWidth : 0}px, ${(ratios[column] ?? 1) / expandedTotal}fr)`).join(' ') }}
              >
                {row.map((id, column) => {
                  const index = ratioStart + column
                  const isCollapsed = collapsed.has(id)
                  const nextId = row[column + 1]
                  return (
                    <section
                      key={id}
                      className={css.workbenchPane}
                      data-session-pane={id}
                      data-active={id === activePane || undefined}
                      data-collapsed={isCollapsed || undefined}
                      data-drag-source={draggingPaneId === id || undefined}
                      data-drop-target={dropTarget?.id === id ? (dropTarget.after ? 'after' : 'before') : undefined}
                      onPointerDown={() => { props.onViewportFocus(id) }}
                      onFocusCapture={() => { props.onViewportFocus(id) }}
                      onDragStart={(event) => { onPaneDragStart(event, id) }}
                      onDragOver={(event) => { onPaneDragOver(event, id) }}
                      onDrop={(event) => { onPaneDrop(event, id) }}
                      onDragEnd={onPaneDragEnd}
                    >
                      {pending?.paneId === id ? editor : viewport.paneVerification?.[id] !== undefined ? <p className={css.workbenchUnavailable} role="status"
                        aria-busy={viewport.paneVerification[id] === 'checking'}>{props.t(viewport.paneVerification[id] === 'checking'
                          ? 'viewport.checking' : 'viewport.unavailable')}</p> : <props.SessionProvider sessionId={id} empty={() => <p className={css.workbenchUnavailable} role="status">{props.t('viewport.unavailable')}</p>}>
                        {() => (
                          <>
                            {props.renderSlot('conversation.workbench.pane.header', {
                              condensed: toolsHostId !== undefined,
                              active: id === activePane,
                              onFocus: () => { props.onViewportFocus(id) },
                              onClose: () => { if (maximized === id) setMaximizedId(undefined); props.onViewportRemove(id) },
                              maximized: maximized === id,
                              onMaximize: () => {
                                props.onViewportFocus(id)
                                const next = maximized !== id
                                props.onViewportMaximize(id, next)
                                setMaximizedId(current => current === id ? undefined : id)
                              },
                              collapsed: isCollapsed,
                              collapsible: expandedCount > 1,
                              onToggleCollapse: () => { props.onViewportCollapse(id, !isCollapsed) },
                              solo: expandedCount === 1 && !isCollapsed && viewport.paneIds.length > 1,
                              onSolo: () => { props.onViewportSolo(id) },
                            })}
                            <div className={css.paneBody} hidden={isCollapsed}>
                              {props.renderFactorySlot('conversation.content', { variant: 'main', compact, multiplePanes: viewport.paneIds.length > 1, active: id === activePane, workbench: true, toolsHostId, toolsActive: id === focusedPane })}
                            </div>
                          </>
                        )}
                      </props.SessionProvider>}
                      {nextId !== undefined && !isCollapsed && !collapsed.has(nextId) && (
                        <div
                          className={css.paneSeparator}
                          role="separator"
                          aria-orientation="vertical"
                          aria-label={props.t('viewport.resize')}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={Math.round((ratios[column] ?? 1) / total * 100)}
                          tabIndex={0}
                          data-dragging={draggingSeparator === index || undefined}
                          onDoubleClick={() => { props.onViewportRatios(viewport.paneIds.map(() => 1)); setLayoutPreset('equal') }}
                          onPointerDown={(event) => {
                            event.preventDefault()
                            event.stopPropagation()
                            invokePointerCapture(event.currentTarget, 'setPointerCapture', event.pointerId)
                            setDraggingSeparator(index)
                            drag.current = {
                              pointerId: event.pointerId, index, x: event.clientX,
                              width: event.currentTarget.parentElement?.parentElement?.clientWidth ?? 1,
                              total, ratios: [...viewport.paneRatios],
                            }
                          }}
                          onPointerMove={(event) => {
                            const current = drag.current
                            if (current === null || current.pointerId !== event.pointerId) return
                            setLayoutPreset(undefined)
                            resize(current.index, current.ratios,
                              (event.clientX - current.x) / current.width * current.total, current.width, current.total)
                          }}
                          onPointerUp={(event) => {
                            drag.current = null
                            setDraggingSeparator(null)
                            invokePointerCapture(event.currentTarget, 'releasePointerCapture', event.pointerId)
                          }}
                          onPointerCancel={() => { drag.current = null; setDraggingSeparator(null) }}
                          onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
                            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
                            event.preventDefault()
                            setLayoutPreset(undefined)
                            resize(index, viewport.paneRatios, (event.key === 'ArrowLeft' ? -0.025 : 0.025) * total, event.currentTarget.parentElement?.parentElement?.clientWidth ?? 1, total)
                          }}
                        >
                          <span className={css.paneRatioHint}>
                            {Math.round((ratios[column] ?? 1) / total * 100)} · {Math.round((ratios[column + 1] ?? 1) / total * 100)}
                          </span>
                        </div>
                      )}
                    </section>
                  )
                })}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
