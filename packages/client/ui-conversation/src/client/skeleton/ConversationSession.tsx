/** Strict per-session header/body content inserted into the resident conversation layout. */

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { SessionStatuses } from './SessionStatuses.tsx'
import { SessionPanel } from './SessionPanel.tsx'
import { createPortal } from 'react-dom'
import type { CSSProperties } from 'react'
import clsx from 'clsx'
import { StateDot, useTitleMarquee } from '@deepseek-ai/dsh-client-ui-primitives'
import { parseClientSessionKey } from '@deepseek-ai/dsh-client-runtime/client'
import type { SessionId, SessionListState, SessionSummary } from '@deepseek-ai/dsh-client-runtime/client'
import type {
  ConversationSessionHeaderSlotProps, ConversationSessionSlotProps,
} from '../contract/slots.ts'
import type { ViewTab } from '../contract/views.ts'
import css from './ConversationRoot.module.css'

/** Full props composed from the strict session body contract. */
export type ConversationSessionProps = ConversationSessionSlotProps

/** Full props composed from the strict session header contract. */
export type ConversationSessionHeaderProps = ConversationSessionHeaderSlotProps

interface Breadcrumb {
  readonly id: SessionId
  readonly displayTitle: string
  readonly subagent: boolean
}

const DEFAULT_VIEW_ID = 'chat'

/** Resolve by id and keep stale persisted selections on the stable Chat fallback. */
function resolveActiveView(tabs: readonly ViewTab[], selectedId: string | null): ViewTab | undefined {
  const requestedId = selectedId ?? DEFAULT_VIEW_ID
  return tabs.find(view => view.id === requestedId)
    ?? tabs.find(view => view.id === DEFAULT_VIEW_ID)
}

function deriveAncestry(list: SessionListState, id: SessionId): readonly Breadcrumb[] {
  const chain: Breadcrumb[] = []
  const seen = new Set<SessionId>()
  let cursor: SessionId | undefined = id
  while (cursor !== undefined) {
    if (seen.has(cursor)) break
    seen.add(cursor)
    const summary: SessionSummary | undefined = list.byId[cursor]
    if (summary === undefined) break
    chain.unshift({
      id: summary.id,
      displayTitle: summary.displayTitle,
      subagent: summary.origin === 'subagent',
    })
    if (summary.origin !== 'subagent') break
    cursor = summary.parentId
  }
  return chain
}

function equalBreadcrumbs(left: readonly Breadcrumb[], right: readonly Breadcrumb[]): boolean {
  return left.length === right.length
    && left.every((item, index) => {
      const other = right.at(index)
      return other !== undefined && item.id === other.id && item.displayTitle === other.displayTitle
    })
}

/** The chat's own attention state is independent of its plugins. */
function sessionDotState(list: SessionListState, id: SessionId) {
  const summary = list.byId[id]
  if (summary?.pendingInteraction) return 'warning'
  if (summary?.running) return 'ongoing'
  if (summary?.completionFailed) return 'error'
  return undefined
}

/**
 * Renders Session header chrome above the resident conversation scrollport.
 * Wider layouts retain corner navigation on a blank Session. Compact layouts
 * use the shell's topbar; title, tabs, and utilities wait for content.
 * @param props - Strict Session store, view ledger, navigation, render, and locale shares.
 * @returns the corner-only blank-session header or visible title and tabs.
 */
export const ConversationSessionHeader = memo(function ConversationSessionHeader({
  sessionId, useSession, useSessions, useStore, actions,
  renderSlot, views, open, t, panel, compact = false, leading, toolsHostId, toolsActive = true,
}: ConversationSessionHeaderProps) {
  useSyncExternalStore(views.subscribe, views.version)
  const tabs = views.list()
  const selectedId = useStore(s => s.view)
  const active = resolveActiveView(tabs, selectedId)
  const ancestry = useSessions(s => deriveAncestry(s, sessionId), equalBreadcrumbs)
  const titleRef = useRef<HTMLSpanElement>(null)
  const marquee = useTitleMarquee(titleRef)
  const workspaceName = useSessions(s => s.byId[sessionId]?.workspaceName)
  const runtime = parseClientSessionKey(sessionId)?.runtime
  const scopeLabel = workspaceName ?? (runtime?.kind === 'project'
    ? t('viewport.project', { id: runtime.projectId }) : t('viewport.personal'))
  const dotState = useSessions(s => sessionDotState(s, sessionId))
  const dotLabel = t(dotState === 'warning' ? 'session.status.waiting'
    : dotState === 'error' ? 'session.status.failed' : 'session.status.running')
  const composerPhase = useSession(s => s.composerPhase)
  const blank = useSession(s => s.blank)
  const hideChrome = blank && composerPhase === 'blank'
  const [toolsHost, setToolsHost] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => {
    setToolsHost(toolsHostId === undefined ? null : document.getElementById(toolsHostId))
  }, [toolsHostId])
  const shared = toolsHostId !== undefined && toolsHost !== null

  // Moving the portal host keeps plugin instances and their state intact.
  // Only the viewport changes the compact prop a plugin receives.
  const [toolGroup] = useState(() => {
    const group = document.createElement('div')
    group.className = clsx(css.headerTools)
    return group
  })
  const attachTools = useCallback((slot: HTMLDivElement | null) => {
    if (!slot) return
    // Phone fitting can leave individual controls inert when the portal
    // moves back to a desktop group. Only reset the header's own anchors.
    const folded = ':scope > * > [data-slot] > [data-folded], :scope > * > [data-session-panel-toggle][data-folded]'
    for (const item of toolGroup.querySelectorAll(folded)) {
      item.removeAttribute('data-folded')
      item.removeAttribute('inert')
    }
    slot.appendChild(toolGroup)
  }, [toolGroup])
  const tools = <div ref={attachTools} style={{ display: 'contents' }} />
  const cluster = useRef<HTMLDivElement>(null)
  const [foldTools, setFoldTools] = useState(false)
  const inMenu = compact || (!shared && foldTools)
  useLayoutEffect(() => {
    const center = cluster.current
    if (!center || compact || shared || typeof ResizeObserver === 'undefined') return
    const fit = () => {
      // Measure the inline arrangement even when the tools are in the menu.
      // A visible dropdown lays its contents out vertically until dismissed.
      if (!center.getClientRects().length || toolGroup.closest('[data-tools][data-expanded]')) return
      const toolsWidth = toolGroup.getBoundingClientRect().width
      const gap = Number.parseFloat(getComputedStyle(center).columnGap)
      const room = center.getBoundingClientRect().width - (foldTools ? toolsWidth + gap : 0)
      const lineage = center.querySelector('[data-workbench-duplicate-title] + [data-slot] > *')
      // Keep space for a readable title, its status and the overflow button.
      const required = 192 + (lineage?.getBoundingClientRect().width ?? 0)
      setFoldTools(toolsWidth > 0 && room < required)
    }
    const observer = new ResizeObserver(fit)
    observer.observe(center)
    observer.observe(toolGroup)
    if (titleRef.current) observer.observe(titleRef.current)
    fit()
    return () => { observer.disconnect() }
  }, [compact, shared, foldTools, hideChrome, toolGroup])
  const header = (
    <header
      className={clsx(css.header, hideChrome && css.headerBlank, shared && css.sharedHeader)}
      data-workbench-session-tools={shared ? sessionId : undefined}
      hidden={shared && !toolsActive}
    >
      {hideChrome && (
        <div className={css.headerCorner} data-conversation-header-corner="">
          {renderSlot('conversation.session.header.corner', {})}
        </div>
      )}
      {!hideChrome && (
        <>
          <div className={css.titleRow}>
            {!compact && leading}
            {shared && <span className={css.toolsContext}>{t('viewport.currentTools')}</span>}
            {shared && <span className={css.toolsScope} title={scopeLabel}>{scopeLabel}</span>}
            <div ref={cluster} className={css.titleCluster}>
              {dotState === undefined ? null : (
                <span className={css.sessionDot} data-session-state={dotState} title={dotLabel}>
                  <StateDot state={dotState} size={compact ? 12 : 8} />
                  <span className={css.srOnly}>{dotLabel}</span>
                </span>
              )}
              <nav
                className={css.crumbs}
                aria-label={t('session.hierarchy')}
                /* The strip scrolls horizontally on overflow; map the
                   vertical wheel onto it so a mouse wheel can reach the
                   clipped tail without a visible scrollbar. */
                onWheel={(e) => {
                  const el = e.currentTarget
                  if (el.scrollWidth > el.clientWidth) el.scrollLeft += e.deltaY
                }}
              >
                {ancestry.map((summary, index) => {
                  const last = index === ancestry.length - 1
                  const single = ancestry.length === 1 && !summary.subagent
                  const title = (
                    <button
                      type="button"
                      className={clsx(css.crumb, last && css.crumbCurrent)}
                      data-workbench-duplicate-title={single ? '' : undefined}
                      title={last ? summary.displayTitle : undefined}
                      disabled={last}
                      onClick={() => { open(summary.id) }}
                    >
                      {single
                        ? <span ref={titleRef} className={css.titleText}>{summary.displayTitle}</span>
                        : summary.displayTitle}
                    </button>
                  )
                  const lineageOwner = {
                    lineageSessionId: summary.id,
                    displayTitle: summary.displayTitle,
                    ...last ? {} : { openTitle: () => { open(summary.id) } },
                  }
                  return (
                    <span key={summary.id} className={css.crumbSeg}
                      onPointerEnter={single ? marquee.enter : undefined}
                      onPointerLeave={single ? marquee.leave : undefined}>
                      {index > 0 && <span className={css.crumbSep}>/</span>}
                      {summary.subagent
                        ? renderSlot(
                          'conversation.session.header.lineage',
                          lineageOwner,
                          { fallback: title },
                        )
                        : (
                          <>
                            {title}
                            {renderSlot(
                              'conversation.session.header.lineage',
                              lineageOwner,
                              { fallback: null },
                            )}
                          </>
                        )}
                    </span>
                  )
                })}
                {ancestry.length === 0 && <span className={css.crumbCurrent} data-workbench-duplicate-title="">{sessionId}</span>}
              </nav>
              <SessionStatuses key={sessionId} t={t} compact={compact}
                menuTools={inMenu && tools}>
                {renderSlot('conversation.session.header.titleMeta', { compact })}
              </SessionStatuses>
            </div>
            <div className={css.headerControls}>
              {tabs.length > 1 && (
                <div
                  className={css.tabs}
                  role="tablist"
                  /* Pill position without measuring JS: the bar divides into equal
                     columns and slides --dsh-tab-index to the active tab. */
                  style={{
                    '--dsh-tab-count': tabs.length,
                    '--dsh-tab-index': Math.max(0, tabs.findIndex(t => t.id === active?.id)),
                  } as CSSProperties}
                >
                  {tabs.map(viewTab => (
                    <button
                      key={viewTab.id}
                      type="button"
                      role="tab"
                      aria-selected={viewTab.id === active?.id}
                      className={clsx(css.tab, viewTab.id === active?.id && css.tabActive)}
                      onClick={() => { actions.setView(viewTab.id) }}
                    >
                      {viewTab.label}
                    </button>
                  ))}
                </div>
              )}
              {!inMenu && tools}
              <div className={css.headerCorner} data-conversation-header-corner="">
                {renderSlot('conversation.session.header.corner', {})}
              </div>
            </div>
          </div>
          {createPortal(<>
            {compact && leading}
            <div className={css.headerActions}>
              {renderSlot('conversation.session.header.actions', { compact })}
            </div>
            <div className={css.headerUtilities}>
              {panel !== undefined && toolsActive && active?.id === 'chat' && (
                <SessionPanel key={sessionId} panel={panel} t={t} sessionId={sessionId} useSessions={useSessions}
                  compact={inMenu || toolsHostId !== undefined} inMenu={inMenu} open={open} />
              )}
              {renderSlot('conversation.session.header.utilities', { compact })}
            </div>
          </>, toolGroup)}
        </>
      )}
    </header>
  )
  return toolsHostId === undefined ? header : toolsHost === null ? null : createPortal(header, toolsHost)
})

/**
 * Renders the active Session view inside the resident scrollport and keeps
 * the input draft mirrored while blank Hero chrome is visible.
 * @param props - Strict Session input/store, view ledger, and render shares.
 * @returns the active view area, or null while the Session remains blank.
 */
export const ConversationSession = memo(function ConversationSession({
  sessionId, useSession, inputActions, useStore, actions,
  renderSlot, views, bindDraftMirror, releaseSessionImages, compact = false, view,
}: ConversationSessionProps) {
  useSyncExternalStore(views.subscribe, views.version)
  const tabs = views.list()
  const selectedId = useStore(s => s.view)
  const active = resolveActiveView(tabs, selectedId)
  const composerPhase = useSession(s => s.composerPhase)
  const blank = useSession(s => s.blank)
  // `?? null`: persisted snapshots from before the inspect field rehydrate without it.
  const inspect = useStore(s => s.inspect ?? null)
  const onInspectDone = useCallback(() => { actions.setInspect(null) }, [actions])

  useEffect(() => {
    bindDraftMirror(actions.setDraft)
    // Mount-only (deps pinned to inputActions): later store writes come from
    // the Session-owned mirror, including while this view is unmounted.
  }, [inputActions])

  useEffect(() => () => {
    releaseSessionImages(sessionId)
  }, [releaseSessionImages, sessionId])

  if (blank && composerPhase === 'blank') return null
  const viewId = view ?? active?.id
  return (
    <div className={css.viewArea}>
      {viewId !== undefined && renderSlot('conversation.view', {
        compact,
        inspect,
        onInspectDone,
      }, { only: viewId })}
    </div>
  )
})
