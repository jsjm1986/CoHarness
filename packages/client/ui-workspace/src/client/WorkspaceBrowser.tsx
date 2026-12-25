/**
 * The workspace/session browsing region filling the sidebar shell's
 * `sidebar.workspaces` hole: section header (title + view options + add
 * workspace), search, the grouped tree or flat list, and the workspace
 * dialogs. Wide state renders the full browser; rail state renders the two
 * region icons (search / add workspace) as 36px controls on the shell's shared
 * rail entry path, each requesting expansion through the owner share. Adding
 * is the header button's one action, so it raises the directory flow with no
 * menu in between; the flow and its error dialog live in WorkspacePicker
 * (same package — direct composition, no slot between them).
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import clsx from 'clsx'
import {
  Button, IconArchiveCheckOutline16, IconArchiveOffOutline16, IconArchiveOutline16,
  IconChevronsUpDownOutline16, IconClockOutline16, IconChevronRightOutline14, IconFollowsystemOutline16,
  IconCloseFill14, IconFlatListOutline16, IconFolderClose16, IconPersonalizationOutline16,
  IconProjectAddOutline16, IconPlusOutline16, IconLoadingOutline16, IconQueueOutline14, IconSearchOutline16, IconWorkspaceTreeOutline16,
  Menu, Modal, Toast, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  SessionId, SessionListState, SessionRuntimeTarget, SessionSearchResultItem, SessionSearchProgress, WorkspaceId, WorkspaceView,
} from '@deepseek-ai/dsh-client-runtime/client'
import type { ShortcutCatalogEntry } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { WorkspaceBrowserProps } from './contract/slots.ts'
import type { ArchivedFilter, SessionNode, SessionRowState } from './tree.ts'
import type { SessionGroupBy, SessionOrderBy } from './stores.ts'
import {
  deriveFlat, deriveGroups, deriveSearchResults, orderByRecency, owningGroupKey, owningParentFolder,
  pinCurrentBlank, reconcileManualOrder, sessionKnownIds, sessionMemberIds, sessionSummaries, sessionSummaryOf,
  UNGROUPED_KEY,
} from './tree.ts'
import { ProjectRowItem, SearchResultItem, SessionNodeItem } from './rows/Rows.tsx'
import { FLAT_SESSION_ORDER_KEY } from './stores.ts'
import { runtimeAccountKey } from './pin-order.ts'
import { WorkspacePickFlow } from './WorkspacePicker.tsx'
import { AnimatedRows } from './rows/AnimatedRows.tsx'
import css from './WorkspaceBrowser.module.css'

/**
 * Column slide length (--ds-transition-duration-slow): rail-search focus waits it out —
 * focus() forces a synchronous layout and would jank the slide.
 */
const EXPAND_SLIDE_MS = 300
/** Pause between the latest keystroke and a Host content-search request. */
const SEARCH_DEBOUNCE_MS = 250

/** One Workspace group as deriveGroups emits it — sections nest under it in tree mode. */
type GroupNode = ReturnType<typeof deriveGroups>[number]
/** `session.search` wire bound, measured in JavaScript UTF-16 code units. */
const SEARCH_QUERY_MAX_CODE_UNITS = 500
/** Non-blank Session rows visible per Workspace while no Session raises its watermark. */
const SESSION_WATERMARK_BASE = 5
/** Highest watermark that attention-bearing Sessions raise automatically; Show more and search reveals may exceed it. */
const SESSION_WATERMARK_AUTO_MAX = 50

/** Keep each computer's grouping, drag targets and empty state inside its exact Runtime. */
function listForRuntime(list: SessionListState, runtimeId?: string): SessionListState {
  if (runtimeId === undefined) return list
  const matching = (rows: SessionListState['byId']) => Object.fromEntries(Object.entries(rows)
    .filter(([, row]) => row.runtime?.runtimeId === runtimeId)) as SessionListState['byId']
  const byId = matching(list.byId)
  return { ...list, ids: list.ids.filter(id => byId[id] !== undefined), byId, archivedById: matching(list.archivedById),
    current: list.current !== undefined && byId[list.current] !== undefined ? list.current : undefined }
}

/** Show the blank row plus the first `watermark` non-blank rows, in list order. */
function watermarkRows(sessions: readonly SessionNode[], watermark: number): {
  rows: readonly SessionNode[]
  hiddenCount: number
} {
  let count = 0
  const rows = sessions.filter((session) => {
    if (session.blank) return true
    count += 1
    return count <= watermark
  })
  return { rows, hiddenCount: sessions.length - rows.length }
}

/**
 * Smallest watermark that covers every non-blank row within the automatic maximum that is running, has a running
 * child, awaits the user, carries an unread completion, or is current, and the reveal target at any position.
 */
function requiredWatermark(
  sessions: readonly SessionNode[],
  current: SessionId | undefined,
  revealSessionId: SessionId | undefined,
): number {
  let index = 0
  let required = 0
  for (const session of sessions) {
    if (session.blank) continue
    index += 1
    const attention = index <= SESSION_WATERMARK_AUTO_MAX && (
      session.running || session.runningSubagentCount > 0 || session.pendingInteraction !== undefined
      || session.completed || session.id === current
    )
    if (attention || session.id === revealSessionId) required = index
  }
  return required
}

/** Raise each listed group's watermark to its requirement; returns `marks` itself when nothing rises. */
function raiseWatermarks(
  marks: Readonly<Record<string, number>>,
  required: ReadonlyMap<string, number>,
): Readonly<Record<string, number>> {
  let raised = marks
  for (const [key, watermark] of required) {
    if (watermark > (raised[key] ?? SESSION_WATERMARK_BASE)) raised = { ...raised, [key]: watermark }
  }
  return raised
}

/** Keep controlled input and RPC payload inside the session.search wire contract. */
function sanitizeSearchQuery(value: string): string {
  const withoutNul = value.replaceAll('\0', '')
  if (withoutNul.length <= SEARCH_QUERY_MAX_CODE_UNITS) return withoutNul
  let end = SEARCH_QUERY_MAX_CODE_UNITS
  const last = withoutNul.charCodeAt(end - 1)
  const next = withoutNul.charCodeAt(end)
  if (last >= 0xD800 && last <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) end--
  return withoutNul.slice(0, end)
}

/**
 * Accept the native drag at document level while a row drag is active: row
 * hover still owns the insertion marker, and releasing outside the list must
 * not be rendered as a rejected drop before dragend commits that last marker.
 */
function useNativeDragAcceptance(active: boolean): void {
  useEffect(() => {
    if (!active) return
    const acceptDrag = (event: DragEvent): void => {
      event.preventDefault()
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'move'
    }
    const acceptDrop = (event: DragEvent): void => { event.preventDefault() }
    document.addEventListener('dragover', acceptDrag)
    document.addEventListener('drop', acceptDrop)
    return () => {
      document.removeEventListener('dragover', acceptDrag)
      document.removeEventListener('drop', acceptDrop)
    }
  }, [active])
}

/**
 * Compute the account order a Session drop commits, or undefined when the
 * drop is inert: the drag's pinned partition recorded at drag start gates
 * both rows, so an in-flight pin or unpin renders the drop a no-op. The New
 * Session placeholder is fronted last so a drop above it cannot strand it.
 */
function sessionDragOrder(
  order: readonly SessionId[],
  rows: readonly SessionNode[],
  drag: { sessionId: SessionId; pinned: boolean },
  over: { id: SessionId; half: 'before' | 'after' },
): SessionId[] | undefined {
  const source = rows.find(row => row.id === drag.sessionId)
  const target = rows.find(row => row.id === over.id)
  if (source === undefined || target === undefined || source.blank
    || source.pinned !== drag.pinned || target.pinned !== drag.pinned
    || source.id === target.id || !order.includes(source.id)) return
  const section = rows.filter(row => row.pinned === drag.pinned)
  const sourceIndex = section.findIndex(row => row.id === source.id)
  const withoutSource = section.filter(row => row.id !== source.id)
  const insertAt = withoutSource.findIndex(row => row.id === target.id) + (over.half === 'after' ? 1 : 0)
  if (insertAt === sourceIndex) return
  const next = order.filter(id => id !== source.id)
  const targetIndex = next.indexOf(target.id)
  if (targetIndex === -1) return
  next.splice(targetIndex + (over.half === 'after' ? 1 : 0), 0, source.id)
  return pinCurrentBlank(next, rows.find(row => row.blank)?.id)
}

/** Newest update first with stable Session identity as the tie-break. */
function compareSessionRecency(a: SessionId, b: SessionId, byId: SessionListState['byId']): number {
  const aUpdatedAt = byId[a]?.updatedAt ?? Number.NEGATIVE_INFINITY
  const bUpdatedAt = byId[b]?.updatedAt ?? Number.NEGATIVE_INFINITY
  if (aUpdatedAt !== bUpdatedAt) return bUpdatedAt - aUpdatedAt
  return a < b ? -1 : 1
}

/** Reconcile one editable order account and apply its activity-promotion policy. */
function nextSessionOrderAccount({
  sessionIds, previousOrder, previousUpdatedAt, list, orderBy, sortByRecency, rowState,
}: {
  sessionIds: readonly SessionId[]
  previousOrder: readonly string[] | undefined
  previousUpdatedAt: Readonly<Record<string, number>>
  list: SessionListState
  orderBy: SessionOrderBy
  sortByRecency: boolean
  rowState: SessionRowState
}): { order: SessionId[]; updatedAt: Record<string, number>; changed: boolean } {
  const summaries = sessionSummaries(list)
  let order = reconcileManualOrder(sessionIds, previousOrder, summaries, rowState)
  if (sortByRecency) {
    order.sort((a, b) => compareSessionRecency(a, b, summaries))
  } else if (orderBy === 'updated') {
    const promoted = sessionIds
      .filter((id) => {
        const session = summaries[id]
        return session !== undefined
          && (previousUpdatedAt[id] === undefined || session.updatedAt > previousUpdatedAt[id])
      })
      .sort((a, b) => compareSessionRecency(a, b, summaries))
    if (promoted.length > 0) {
      const promotedIds = new Set(promoted)
      order = [...promoted, ...order.filter(id => !promotedIds.has(id))]
    }
  }
  const updatedAt: Record<string, number> = {}
  for (const id of sessionIds) {
    const session = summaries[id]
    if (session !== undefined) updatedAt[id] = session.updatedAt
  }
  const orderChanged = previousOrder === undefined
    || order.length !== previousOrder.length
    || order.some((id, index) => id !== previousOrder[index])
  const timestampsChanged = Object.keys(updatedAt).length !== Object.keys(previousUpdatedAt).length
    || Object.entries(updatedAt).some(([id, timestamp]) => previousUpdatedAt[id] !== timestamp)
  return { order, updatedAt, changed: orderChanged || timestampsChanged }
}

/** Grouping, ordering, and archived-filter menu; own open state so it resets with the wide chrome. */
function ViewOptionsMenu({ groupBy, orderBy, archivedFilter, onGroupPick, onOrderPick, onArchivedFilterPick, t }: {
  groupBy: SessionGroupBy
  orderBy: SessionOrderBy
  archivedFilter: ArchivedFilter
  onGroupPick: (mode: SessionGroupBy) => void
  onOrderPick: (mode: SessionOrderBy) => void
  onArchivedFilterPick: (filter: ArchivedFilter) => void
  t: WorkspaceBrowserProps['t']
}) {
  const [open, setOpen] = useState(false)
  return (
    <Menu
      open={open}
      onClose={() => { setOpen(false) }}
      items={[
        { type: 'label' as const, id: 'group-by', text: t('groupBy.label') },
        { id: 'workspace', label: t('groupBy.workspace'), icon: <IconFolderClose16 /> },
        { id: 'workspace-tree', label: t('groupBy.workspaceTree'), icon: <IconWorkspaceTreeOutline16 /> },
        { id: 'flat', label: t('groupBy.flat'), icon: <IconFlatListOutline16 /> },
        { type: 'separator' as const, id: 'order-by-separator' },
        { type: 'label' as const, id: 'order-by', text: t('orderBy.label') },
        { id: 'manual', label: t('orderBy.manual'), icon: <IconChevronsUpDownOutline16 /> },
        { id: 'updated', label: t('orderBy.updated'), icon: <IconClockOutline16 /> },
        { type: 'separator' as const, id: 'archived-filter-separator' },
        { type: 'label' as const, id: 'filter-by', text: t('filterBy.label') },
        { id: 'hide-archived', label: t('viewOptions.hideArchived'), icon: <IconArchiveOffOutline16 /> },
        { id: 'show-archived', label: t('viewOptions.showArchived'), icon: <IconQueueOutline14 size={16} /> },
        { id: 'only-archived', label: t('viewOptions.onlyArchived'), icon: <IconArchiveCheckOutline16 /> },
      ]}
      selectedIds={[
        groupBy,
        orderBy,
        { default: 'hide-archived', show: 'show-archived', only: 'only-archived' }[archivedFilter],
      ]}
      onSelect={(id) => {
        if (id === 'workspace' || id === 'workspace-tree' || id === 'flat') onGroupPick(id)
        else if (id === 'manual' || id === 'updated') onOrderPick(id)
        else if (id === 'hide-archived') onArchivedFilterPick('default')
        else if (id === 'show-archived') onArchivedFilterPick('show')
        else if (id === 'only-archived') onArchivedFilterPick('only')
        setOpen(false)
      }}
      align="end"
      dense
      // Portal: the section header clips overflow, so an in-place list would
      // be cut off at the header's bounds.
      portal
      anchor={(
        <Tooltip label={t('viewOptions.label')} side="bottom" delayMs={500}>
          <button
            type="button"
            className={clsx(css.iconButton, css.wide)}
            aria-label={t('viewOptions.label')}
            onClick={() => { setOpen(v => !v) }}
          >
            <IconPersonalizationOutline16 />
          </button>
        </Tooltip>
      )}
    />
  )
}

/** In-flight root-row drag: source identity plus the current insert marker. */
interface DragState {
  /** Workspace id, or {@link UNGROUPED_KEY} for the browser-local loose-session account. */
  accountKey: string
  sessionId: SessionNode['id']
  /** Source's pinned membership at drag start; only same-partition targets accept the drag. */
  pinned: boolean
  /** Row the marker sits on and which half (insert above/below it). */
  over: { id: SessionNode['id']; half: 'before' | 'after' } | null
}

/** In-flight Workspace-row drag: source identity plus the current marker. */
interface WorkspaceDragState {
  workspaceId: WorkspaceId
  over: { id: WorkspaceId; half: 'before' | 'after' } | null
}

/** Resolve an insertion side from the full rendered workspace group. */
function workspaceGroupHalf(e: { clientY: number; currentTarget: HTMLElement }): 'before' | 'after' {
  const rect = e.currentTarget.getBoundingClientRect()
  return e.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
}

type SessionTreeProps = Pick<
  WorkspaceBrowserProps,
  'useSessions' | 'startSession' | 'trackDrag' | 'insertWorkspaceBefore' | 'insertSessionBefore' | 'renderSlot' | 't' | 'usePanelInfo'
> & {
  runtimeId?: string | undefined
  /** The computer has not published a Workspace directory; an empty list is still unknown. */
  directoryPending?: boolean | undefined
  open: (sessionId: SessionId) => void
  prefetch?: ((sessionId: SessionId) => void) | undefined
  /** Host account home for POSIX hover-path abbreviation. */
  home?: string | undefined
  workspaces: readonly WorkspaceView[]
  /** Nest Workspaces under their nearest registered ancestor (the workspace-tree grouping). */
  nestWorkspaces: boolean
  /** Explicit persisted zero-or-five-session state by Workspace group. */
  groupExpansion: Readonly<Record<string, boolean>>
  /** Persist one Workspace group's zero-or-five-session state. */
  setGroupExpanded: (key: string, expanded: boolean) => void
  /** Shared editable orders used by Workspace groups and the flat-list account. */
  sessionOrderByAccount: Readonly<Record<string, readonly string[]>>
  /** Last update timestamps observed for one-time recent-update promotions. */
  sessionUpdatedAtByAccount: Readonly<Record<string, Readonly<Record<string, number>>>>
  /** Replace one shared order and its observed timestamps. */
  syncSessionOrderAccount: (accountKey: string, order: string[], updatedAt: Record<string, number>) => void
  /** Apply a drag to one shared order. */
  setSessionOrder: (accountKey: string, order: string[]) => void
  /** Registry-global pin and archive sets plus the archived-visibility choice the rows derive and drag against. */
  rowState: SessionRowState
  /** Switch the archived filter back to the default hide-archived view (the archived-only empty state). */
  onLeaveArchivedOnly: () => void
  /** Open the browser-owned rename dialog for a real Workspace group. */
  onRenameRequest: (workspaceId: WorkspaceId, currentTitle: string) => void
  /** Open the browser-owned delete-confirmation dialog for a real Workspace group. */
  onDeleteRequest: (workspaceId: WorkspaceId, currentTitle: string) => void
  onArchiveRequest?: ((workspaceId: WorkspaceId, currentTitle: string) => void) | undefined
  /** Raise the session rename request (a row title double-click; the menu entry raises the same). */
  onSessionRenameRequest: (sessionId: SessionNode['id'], currentTitle: string) => void
  /** One Session chosen from search that must be exposed and scrolled into view. */
  revealSessionId?: SessionId | undefined
  /** Acknowledge that the chosen Session row has been revealed. */
  onSessionRevealed: (sessionId: SessionId) => void
  /** Session order behavior: fixed after edits, or additionally promoted by user activity. */
  orderBy: SessionOrderBy
  /** The Host workspace account has answered; row motion waits for it. */
  workspaceReady: boolean
  /** The `session.new` catalog row; group `＋` tooltips show its effective keys. */
  newShortcut?: ShortcutCatalogEntry | undefined
  /** Combined Session/Workspace baseline lifecycle; it owns the list's loading, failure, and empty notices. */
  listBaseline: 'loading' | 'ready' | 'error'
  /** Re-pull the failed baselines behind the list error notice. */
  onRetryList: () => void
}

/** The list baseline pull: a named live region while the first baseline is pending. */
function ListLoadingNotice({ t }: Pick<SessionTreeProps, 't'>) {
  return (
    <div className={css.empty} role="status" aria-label={t('list.loading')} data-row-key="loading">
      <span aria-hidden="true">{t('list.loading')}</span>
    </div>
  )
}

/** The list baseline failure: the message plus the re-pull affordance, inside one alert. */
function ListLoadError({ onRetryList, className, t, visible, rowKey }: Pick<SessionTreeProps, 'onRetryList' | 't'> & { className?: string | undefined; visible?: boolean | undefined; rowKey?: string | undefined }) {
  return (
    <div className={className} role={visible === false ? undefined : 'alert'} data-visible={visible || undefined}
      aria-hidden={visible === false || undefined} data-row-key={rowKey}>
      <span>{t('list.failed')}</span>
      <button type="button" className={clsx(css.emptyAction, css.listRetry)} onClick={onRetryList}>
        {t('list.retry')}
      </button>
    </div>
  )
}

/** The list-empty placeholder — a glyph over the text; the archived-only view names its filter and offers the way back. */
function EmptySessions({ rowState, onLeaveArchivedOnly, t, directoryPending }: Pick<SessionTreeProps, 'rowState' | 'onLeaveArchivedOnly' | 't' | 'directoryPending'>) {
  const archivedOnly = rowState.archivedFilter === 'only'
  return (
    <div className={css.empty} data-row-key="empty">
      {archivedOnly ? <IconArchiveOutline16 size={24} /> : <IconQueueOutline14 size={24} />}
      <div>{archivedOnly ? t('empty.noneArchived') : t(directoryPending ? 'computers.notSynced' : 'empty.none')}</div>
      {archivedOnly && (
        <button type="button" className={css.emptyAction} onClick={onLeaveArchivedOnly}>
          {t('empty.viewOthers')}
        </button>
      )}
    </div>
  )
}

/** The scrolling session tree; unmounting drops the sessions subscription and expand-all state. */
function SessionTree({
  useSessions, usePanelInfo, startSession, trackDrag, open, prefetch, workspaces, rowState, onLeaveArchivedOnly, nestWorkspaces,
  onRenameRequest, onDeleteRequest, onArchiveRequest, onSessionRenameRequest, revealSessionId, onSessionRevealed,
  insertWorkspaceBefore, insertSessionBefore, orderBy, workspaceReady, newShortcut, listBaseline, onRetryList,
  groupExpansion, setGroupExpanded,
  sessionOrderByAccount, sessionUpdatedAtByAccount, syncSessionOrderAccount, setSessionOrder,
  home, renderSlot, t, runtimeId, directoryPending,
}: SessionTreeProps) {
  const source = useSessions(s => s)
  const list = useMemo(() => listForRuntime(source, runtimeId), [source, runtimeId])
  const panelActive = usePanelInfo(info => info.activePanelId !== null)
  const current = panelActive ? undefined : list.current
  const currentBlank = current !== undefined && list.byId[current]?.blank === true ? current : undefined
  const revealGroup = revealSessionId === undefined || !workspaceReady
    ? undefined
    : owningGroupKey(workspaces, revealSessionId)
  // Per-group raised watermarks; an absent key means the base watermark.
  const [storedWatermarks, setStoredWatermarks] = useState<Readonly<Record<string, number>>>({})
  // Advances on user-driven watermark changes so AnimatedRows settles them; automatic raises animate.
  const [watermarkMotionKey, setWatermarkMotionKey] = useState(0)
  // Transient drag marker state; the selected mode owns the resulting order.
  const [drag, setDrag] = useState<DragState | null>(null)
  const sessionDropCommitted = useRef(false)
  const pendingByAccount = useRef(new Map<string, readonly SessionId[]>())
  const [pendingOrders, setPendingOrders] = useState<ReadonlyMap<string, readonly SessionId[]>>(new Map())
  const [orderFailed, setOrderFailed] = useState(false)
  const [workspaceDrag, setWorkspaceDrag] = useState<WorkspaceDragState | null>(null)
  const workspaceDropCommitted = useRef(false)
  const previousOrderBy = useRef(orderBy)
  const nativeDragActive = drag !== null || workspaceDrag !== null
  useNativeDragAcceptance(nativeDragActive)
  const currentGroup = current === undefined
    ? undefined
    : (workspaces.find(w => w.sessionIds.includes(current))?.workspaceId as string | undefined)
      ?? list.byId[current]?.workspaceId
      ?? UNGROUPED_KEY
  useEffect(() => {
    if (current === undefined || currentGroup === undefined || Object.hasOwn(groupExpansion, currentGroup)) return
    setGroupExpanded(currentGroup, true)
  }, [current, currentGroup, setGroupExpanded, groupExpansion])
  const parents = useMemo(() => {
    if (!nestWorkspaces) return new Map<string, WorkspaceId | undefined>()
    const keysByPath = new Map(workspaces.map(workspace => [workspace.path, workspace.workspaceId]))
    const paths = [...keysByPath.keys()]
    return new Map<string, WorkspaceId | undefined>(workspaces.map((workspace) => {
      const path = owningParentFolder(workspace.path, paths)
      return [workspace.workspaceId, path === undefined ? undefined : keysByPath.get(path)]
    }))
  }, [nestWorkspaces, workspaces])
  const currentAncestors = useMemo(() => {
    const keys = new Set<string>()
    for (let key = currentGroup === undefined ? undefined : parents.get(currentGroup); key !== undefined; key = parents.get(key)) {
      keys.add(key)
    }
    return keys
  }, [currentGroup, parents])
  const expandedGroups = useMemo(() => {
    // A Workspace with children expands by default: its subtree is the point
    // of the nesting. An explicit persisted choice wins over the default.
    const ancestorKeys = new Set<string | undefined>(parents.values())
    return [...workspaces.map(workspace => workspace.workspaceId), UNGROUPED_KEY]
      .filter(key => groupExpansion[key] ?? ancestorKeys.has(key))
  }, [groupExpansion, parents, workspaces])
  const ungroupedSessionIds = useMemo(() => {
    const accounted = new Set(workspaces.flatMap(workspace => workspace.sessionIds))
    const hintedWorkspaces = new Set(workspaces.map(workspace => workspace.workspaceId))
    const summaries = sessionSummaries(list)
    return sessionKnownIds(list).filter((id) => {
      const summary = summaries[id]
      const hintedWorkspace = summary?.workspaceId
      return summary !== undefined
        && (hintedWorkspace === undefined || !hintedWorkspaces.has(hintedWorkspace))
        && !accounted.has(id)
    })
  }, [list, workspaces])
  useEffect(() => {
    if (list.phase !== 'ready') return
    const switchedToUpdated = previousOrderBy.current !== 'updated' && orderBy === 'updated'
    previousOrderBy.current = orderBy
    const accounts = [
      ...workspaces.map(workspace => ({
        key: workspace.workspaceId as string,
        sessionIds: workspace.sessionIds.filter(id => sessionSummaryOf(list, id) !== undefined),
      })),
      { key: UNGROUPED_KEY, sessionIds: ungroupedSessionIds },
    ]
    for (const { key, sessionIds } of accounts) {
      const previousOrder = sessionOrderByAccount[key]
      const previousUpdatedAt = sessionUpdatedAtByAccount[key] ?? {}
      const next = nextSessionOrderAccount({
        sessionIds,
        previousOrder,
        previousUpdatedAt,
        list,
        orderBy,
        sortByRecency: orderBy === 'updated' && (previousOrder === undefined || switchedToUpdated),
        rowState,
      })
      if (next.changed) {
        syncSessionOrderAccount(key, next.order.map(id => id as string), next.updatedAt)
      }
    }
  }, [list, orderBy, rowState, sessionOrderByAccount, sessionUpdatedAtByAccount, syncSessionOrderAccount, ungroupedSessionIds, workspaces])
  const orderedWorkspaces = useMemo(() => {
    const summaries = sessionSummaries(list)
    return workspaces.map((workspace) => {
      const preview = orderBy === 'manual' ? pendingOrders.get(workspace.workspaceId) : undefined
      const stored = preview ?? sessionOrderByAccount[workspace.workspaceId as string]
      const sessionIds = pinCurrentBlank(
        reconcileManualOrder(workspace.sessionIds, stored, summaries, rowState),
        currentBlank !== undefined && workspace.sessionIds.includes(currentBlank) ? currentBlank : undefined,
      )
      return { ...workspace, sessionIds }
    })
  }, [currentBlank, list, orderBy, pendingOrders, rowState, sessionOrderByAccount, workspaces])
  const orderedUngroupedSessionIds = useMemo(
    () => pinCurrentBlank(
      reconcileManualOrder(ungroupedSessionIds, sessionOrderByAccount[UNGROUPED_KEY], sessionSummaries(list), rowState),
      currentBlank !== undefined && ungroupedSessionIds.includes(currentBlank) ? currentBlank : undefined,
    ),
    [currentBlank, list, rowState, sessionOrderByAccount, ungroupedSessionIds],
  )
  const groups = useMemo(
    () => deriveGroups(list, orderedWorkspaces, rowState, {
      expandedGroups,
      ungroupedOrder: orderedUngroupedSessionIds,
    }),
    [list, orderedWorkspaces, orderedUngroupedSessionIds, rowState, expandedGroups],
  )
  // A search pick expands the group's whole-session chevron and every
  // ancestor above it, then the five-row overflow control.
  useEffect(() => {
    for (let key = revealGroup; key !== undefined; key = parents.get(key)) {
      if (groupExpansion[key] !== true) setGroupExpanded(key, true)
    }
  }, [groupExpansion, parents, revealGroup, setGroupExpanded])
  const baselines = new Map(groups.map(group => [group.key, Math.max(SESSION_WATERMARK_BASE, requiredWatermark(
    group.sessions,
    current,
    group.key === revealGroup ? revealSessionId : undefined,
  ))]))
  const foldedKeys = new Set(groups.filter(group => !group.expanded).map(group => group.key))
  const underFoldedAncestor = (key: string): boolean => {
    for (let owner = parents.get(key); owner !== undefined; owner = parents.get(owner)) {
      if (foldedKeys.has(owner)) return true
    }
    return false
  }
  // A group hidden by a folded ancestor keeps its own expansion and rows but must not raise its watermark.
  const requiredWatermarks = new Map([...baselines].filter(([key]) => !underFoldedAncestor(key)))
  const sessionWatermarks = raiseWatermarks(storedWatermarks, requiredWatermarks)
  // Raising during render keeps the watermark monotonic without committing a lower frame first.
  if (sessionWatermarks !== storedWatermarks) setStoredWatermarks(marks => raiseWatermarks(marks, requiredWatermarks))
  const dropWatermarks = (drop: (key: string) => boolean): void => {
    if (!Object.keys(storedWatermarks).some(drop)) return
    setStoredWatermarks(marks => Object.fromEntries(Object.entries(marks).filter(([key]) => !drop(key))))
    setWatermarkMotionKey(key => key + 1)
  }
  const withinGroup = (key: string, root: string): boolean => {
    for (let owner: string | undefined = key; owner !== undefined; owner = parents.get(owner)) {
      if (owner === root) return true
    }
    return false
  }
  const now = Date.now()
  const commitSessionDrag = (activeDrag: DragState, over: NonNullable<DragState['over']>): void => {
    if (sessionDropCommitted.current) return
    sessionDropCommitted.current = true
    setDrag(null)
    const group = groups.find(candidate => candidate.key === activeDrag.accountKey)
    if (group === undefined || over.id === activeDrag.sessionId) return
    const accountSessionIds = activeDrag.accountKey === UNGROUPED_KEY
      ? orderedUngroupedSessionIds
      : orderedWorkspaces.find(workspace => workspace.workspaceId === activeDrag.accountKey)?.sessionIds
    if (accountSessionIds === undefined) return
    const renderedSessions = watermarkRows(
      group.sessions,
      sessionWatermarks[group.key] ?? SESSION_WATERMARK_BASE,
    )
    const nextOrder = sessionDragOrder(accountSessionIds, renderedSessions.rows, activeDrag, over)
    if (nextOrder === undefined) return
    if (renderedSessions.hiddenCount > 0) {
      // The collapsed window shows a prefix of the sectioned rows: refuse a
      // drop that would hide the dragged row behind the overflow control.
      const nodes = new Map(group.sessions.map(node => [node.id, node]))
      const nextNodes = nextOrder.flatMap((id) => {
        const node = nodes.get(id)
        return node === undefined ? [] : [node]
      })
      const nextSectioned = [
        ...nextNodes.filter(node => node.blank),
        ...nextNodes.filter(node => !node.blank && node.pinned),
        ...nextNodes.filter(node => !node.blank && !node.pinned),
      ]
      const dragged = requiredWatermark(nextSectioned, activeDrag.sessionId, activeDrag.sessionId)
      if (dragged > (sessionWatermarks[group.key] ?? SESSION_WATERMARK_BASE)) return
    }
    const { accountKey, sessionId } = activeDrag
    setOrderFailed(false)
    if (orderBy === 'updated' || accountKey === UNGROUPED_KEY) {
      pendingByAccount.current.delete(accountKey)
      setPendingOrders(new Map(pendingByAccount.current))
      setSessionOrder(accountKey, nextOrder)
      return
    }
    // Keep the drag preview out of the persistent view store until the Host confirms it.
    const pending = pendingByAccount.current
    pending.set(accountKey, nextOrder)
    setPendingOrders(new Map(pending))
    const settle = (saved: boolean): void => {
      if (pending.get(accountKey) !== nextOrder) return
      pending.delete(accountKey)
      if (saved) setSessionOrder(accountKey, nextOrder)
      else setOrderFailed(true)
      setPendingOrders(new Map(pending))
    }
    const anchor = nextOrder[nextOrder.indexOf(sessionId) + 1]
    void insertSessionBefore(accountKey as WorkspaceId, sessionId, anchor).then(() => { settle(true) }, () => { settle(false) })
  }
  const commitWorkspaceDrag = (
    activeDrag: WorkspaceDragState,
    over: NonNullable<WorkspaceDragState['over']>,
  ): void => {
    if (workspaceDropCommitted.current) return
    workspaceDropCommitted.current = true
    setWorkspaceDrag(null)
    // Reorders happen within one sibling set: the parent's children, or the
    // root rows. In tree mode a parent moves with its descendants.
    const owner = parents.get(activeDrag.workspaceId)
    const siblings = workspaces.filter(workspace => parents.get(workspace.workspaceId) === owner)
    const rowIndex = siblings.findIndex(workspace => workspace.workspaceId === over.id)
    if (rowIndex === -1) return
    const anchor = over.half === 'before' ? over.id : siblings[rowIndex + 1]?.workspaceId
    if (anchor === activeDrag.workspaceId) return
    const sourceIndex = siblings.findIndex(workspace => workspace.workspaceId === activeDrag.workspaceId)
    const anchorIndex = anchor === undefined
      ? siblings.length
      : siblings.findIndex(workspace => workspace.workspaceId === anchor)
    if (sourceIndex !== -1 && (anchorIndex === sourceIndex || anchorIndex === sourceIndex + 1)) return
    insertWorkspaceBefore(activeDrag.workspaceId, anchor).catch((reason: unknown) => {
      console.warn('workspace reorder rejected:', reason)
    })
  }
  const childrenByParent = useMemo(() => {
    const rendered = new Set(groups.map(group => group.key))
    const children = new Map<string | undefined, GroupNode[]>()
    for (const group of groups) {
      // The archived-only view drops empty groups, so an ancestor may be
      // absent; nest under the nearest rendered one.
      let parent = parents.get(group.key)
      while (parent !== undefined && !rendered.has(parent)) parent = parents.get(parent)
      const siblings = children.get(parent)
      if (siblings === undefined) children.set(parent, [group])
      else siblings.push(group)
    }
    return children
  }, [groups, parents])
  const rootGroups = childrenByParent.get(undefined) ?? []
  const workspaceDropAtListStart = rootGroups[0]?.workspaceId !== undefined
    && workspaceDrag?.over?.id === rootGroups[0].workspaceId
    && workspaceDrag.over.half === 'before'

  // Flat DOM-order keys matching the data-row-key attributes the groups emit.
  const rowKeys: string[] = groups.length === 0
    ? [listBaseline === 'error' ? 'list-feedback' : listBaseline === 'loading' ? 'loading' : 'empty']
    : []
  const renderGroup = (group: GroupNode, depth: number): ReactNode => {
    const workspaceId = group.workspaceId
    const children = childrenByParent.get(group.key) ?? []
    const compatibleDrag = workspaceDrag !== null && parents.get(workspaceDrag.workspaceId) === parents.get(group.key)
    const watermark = sessionWatermarks[group.key] ?? SESSION_WATERMARK_BASE
    const collapsed = watermarkRows(group.sessions, baselines.get(group.key) ?? SESSION_WATERMARK_BASE)
    const visible = watermarkRows(group.sessions, watermark)
    const sessionsExpanded = visible.hiddenCount === 0
    rowKeys.push(`workspace:${group.key}`)
    const childRows = group.expanded ? children.map(child => renderGroup(child, depth + 1)) : []
    const sessions = visible.rows
    for (const node of sessions) rowKeys.push(`session:${node.id}`)
    if (collapsed.hiddenCount > 0) rowKeys.push(`overflow:${group.key}`)
    const workspaceMarker = workspaceId !== undefined && workspaceDrag?.over?.id === workspaceId
      ? workspaceDrag.over.half
      : null
    const workspaceDragProps = workspaceId === undefined ? undefined : {
      start: () => {
        workspaceDropCommitted.current = false
        setWorkspaceDrag({ workspaceId, over: null })
      },
      end: () => {
        if (workspaceDrag?.over !== null && workspaceDrag?.over !== undefined) {
          commitWorkspaceDrag(workspaceDrag, workspaceDrag.over)
        } else {
          setWorkspaceDrag(null)
        }
        workspaceDropCommitted.current = false
      },
    }
    const hoverWorkspace = workspaceId === undefined || !compatibleDrag
      ? undefined
      : (half: 'before' | 'after') => {
        setWorkspaceDrag(active => active === null
          ? active
          : { ...active, over: { id: workspaceId, half } })
      }
    const dropWorkspace = workspaceId === undefined || !compatibleDrag
      ? undefined
      : (half: 'before' | 'after') => {
        commitWorkspaceDrag(workspaceDrag, { id: workspaceId, half })
      }
    return (
    // Group section: header, descendant Workspaces, and own Session rows. The
    // inter-group breathing room is the section's own margin
    // (WorkspaceBrowser.module.css).
      <div
        key={group.key}
        style={{ '--dsh-workspace-indent': `${depth * 12}px` } as CSSProperties}
        className={clsx(
          css.groupSection,
          workspaceMarker === 'before' && css.workspaceDropBefore,
          workspaceMarker === 'after' && css.workspaceDropAfter,
        )}
        onDragOver={workspaceDrag === null
          ? undefined
          : (e) => {
            e.preventDefault()
            if (hoverWorkspace === undefined && parents.get(group.key) !== undefined) return
            e.preventDefault()
            e.stopPropagation()
            if (hoverWorkspace === undefined) {
              e.dataTransfer.dropEffect = 'none'
              if (workspaceDrag.over !== null) setWorkspaceDrag({ ...workspaceDrag, over: null })
            } else {
              e.dataTransfer.dropEffect = 'move'
              hoverWorkspace(workspaceGroupHalf(e))
            }
          }}
        onDrop={workspaceDrag === null
          ? undefined
          : (e) => {
            e.preventDefault()
            if (dropWorkspace === undefined && parents.get(group.key) !== undefined) return
            e.stopPropagation()
            if (dropWorkspace === undefined) {
              workspaceDropCommitted.current = true
              setWorkspaceDrag(null)
            } else {
              dropWorkspace(workspaceGroupHalf(e))
            }
          }}
      >
        <ProjectRowItem
          newShortcut={newShortcut}
          group={group}
          containsCurrentDescendant={currentAncestors.has(group.key)}
          home={home}
          t={t}
          onToggle={() => {
            if (group.expanded) dropWatermarks(key => withinGroup(key, group.key))
            setGroupExpanded(group.key, !group.expanded)
          }}
          onCreate={() => {
            if (group.workspaceId !== undefined) {
              setGroupExpanded(group.key, true)
              startSession(group.workspaceId)
            }
          }}
          drag={workspaceDragProps}
          actions={group.workspaceId === undefined
            ? undefined
            : {
              rename: () => {
              /* v8 ignore next -- narrowing guard: the actions object exists only for real-workspace groups. */
                if (group.workspaceId !== undefined) onRenameRequest(group.workspaceId, group.label)
              },
              ...onArchiveRequest === undefined ? {} : { archiveIdle: () => {
                if (group.workspaceId !== undefined) onArchiveRequest(group.workspaceId, group.label)
              } },
              delete: () => {
              /* v8 ignore next -- narrowing guard: the actions object exists only for real-workspace groups. */
                if (group.workspaceId !== undefined) onDeleteRequest(group.workspaceId, group.label)
              },
            }}
        />
        {childRows}
        {sessions.map((node) => {
        // Session drag never leaves its group and never crosses the
        // pinned boundary: pinned rows drop among pinned rows, ordinary
        // rows among ordinary rows. Ungrouped writes only the
        // browser-local account; real Workspaces may also write Host order.
          const compatibleTarget = drag !== null && drag.accountKey === group.key && drag.pinned === node.pinned
          // The New Session row never moves (Rows renders it
          // non-draggable) and drops onto it always resolve below it so
          // the placeholder keeps the section lead.
          const normalizeHalf = (half: 'before' | 'after'): 'before' | 'after' =>
            node.blank ? 'after' : half
          const dragProps = {
            start: () => {
              sessionDropCommitted.current = false
              trackDrag?.(node.id)
              setDrag({ accountKey: group.key, sessionId: node.id, pinned: node.pinned, over: null })
            },
            active: compatibleTarget,
            marker: compatibleTarget && drag.over?.id === node.id ? drag.over.half : null,
            hover: (half: 'before' | 'after') => {
            /* v8 ignore next -- narrowing guard: Rows gates hover on `active`, which is false while the drag state is null. */
              setDrag(d => (d === null ? d : { ...d, over: { id: node.id, half: normalizeHalf(half) } }))
            },
            drop: (half: 'before' | 'after') => {
            /* v8 ignore next -- narrowing guard: Rows gates drop on `active`, which is false while the drag state is null. */
              if (drag === null) return
              commitSessionDrag(drag, { id: node.id, half: normalizeHalf(half) })
            },
            end: () => {
              if (!trackDrag?.(undefined) && drag?.over !== null && drag?.over !== undefined) commitSessionDrag(drag, drag.over)
              else setDrag(null)
              sessionDropCommitted.current = false
            },
          }
          return (
            <SessionNodeItem
              key={node.id}
              node={node}
              currentId={current}
              now={now}
              onOpen={open}
              onPrefetch={prefetch}
              onRenameRequest={onSessionRenameRequest}
              onReveal={node.id === revealSessionId && group.key === revealGroup
                ? () => { onSessionRevealed(node.id) }
                : undefined}
              drag={dragProps}
              renderSlot={renderSlot}
              t={t}
            />
          )
        })}
        {collapsed.hiddenCount > 0 && (
          <button
            type="button"
            data-row-key={`overflow:${group.key}`}
            className={css.sessionOverflowButton}
            aria-expanded={sessionsExpanded}
            onClick={() => {
              if (sessionsExpanded) {
                dropWatermarks(key => key === group.key)
                return
              }
              setStoredWatermarks(marks => ({
                ...marks,
                [group.key]: visible.hiddenCount <= SESSION_WATERMARK_BASE ? Infinity : watermark + SESSION_WATERMARK_BASE,
              }))
              setWatermarkMotionKey(key => key + 1)
            }}
          >
            {sessionsExpanded
              ? t('sessions.collapse')
              : t('sessions.expand', { n: visible.hiddenCount })}
          </button>
        )}
      </div>
    )
  }

  const treeBodyRef = useRef<HTMLDivElement>(null)
  // A dismissed error notice cannot keep its button's focus; the retry hands
  // it to the tree before the baseline flips to loading.
  const retryBaseline = (): void => {
    onRetryList()
    treeBodyRef.current?.querySelector<HTMLElement>('[role="tree"]')?.focus()
  }
  return (
    <div ref={treeBodyRef} className={clsx(css.treeBody, css.wide)}>
      {orderFailed && <div role="alert" className={css.renameError}>{t('orderBy.saveFailed')}</div>}
      {workspaceDropAtListStart && <span className={css.listTopDropIndicator} aria-hidden="true" />}
      <AnimatedRows
        className={clsx(css.list, workspaceDropAtListStart && css.listTopDropActive)}
        label={t('section.sessions')}
        rowKeys={rowKeys}
        ready={list.phase === 'ready' && workspaceReady && !nativeDragActive}
        resetKey={JSON.stringify([orderBy, watermarkMotionKey])}
      >
        {groups.length === 0 && (
          listBaseline === 'error' ? <ListLoadError onRetryList={retryBaseline} className={css.listNotice} t={t} rowKey="list-feedback" />
            : listBaseline === 'loading' ? <ListLoadingNotice t={t} />
              : <EmptySessions rowState={rowState} onLeaveArchivedOnly={onLeaveArchivedOnly}
                t={t} directoryPending={directoryPending} />
        )}
        {rootGroups.map(group => renderGroup(group, 0))}
      </AnimatedRows>
      <span className={css.fade} />
      {/* The failure seat keeps a hidden placeholder so the region's footer
          edge stays constant across baseline states. */}
      <div className={css.listFooter} data-workspace-list-footer>
        <ListLoadError onRetryList={retryBaseline} className={css.listNotice} t={t}
          visible={groups.length > 0 && listBaseline === 'error'} />
      </div>
    </div>
  )
}

/** The flat "In one list" body: every session is one draggable top-level row. */
function FlatList({
  useSessions, usePanelInfo, trackDrag, open, prefetch, onSessionRenameRequest, revealSessionId, onSessionRevealed, rowState,
  orderBy, workspaceReady, sessionOrderByAccount, sessionUpdatedAtByAccount, listBaseline, onRetryList,
  syncSessionOrderAccount, setSessionOrder, renderSlot, t, runtimeId, directoryPending,
}: Pick<
  SessionTreeProps,
  | 'useSessions'
  | 'usePanelInfo'
  | 'open'
  | 'trackDrag'
  | 'prefetch'
  | 'onSessionRenameRequest'
  | 'revealSessionId'
  | 'onSessionRevealed'
  | 'rowState'
  | 'orderBy'
  | 'workspaceReady'
  | 'listBaseline'
  | 'onRetryList'
  | 'sessionOrderByAccount'
  | 'sessionUpdatedAtByAccount'
  | 'syncSessionOrderAccount'
  | 'setSessionOrder'
  | 'renderSlot'
  | 't'
  | 'runtimeId'
  | 'directoryPending'
>) {
  const source = useSessions(s => s)
  const list = useMemo(() => listForRuntime(source, runtimeId), [source, runtimeId])
  const panelActive = usePanelInfo(info => info.activePanelId !== null)
  const current = panelActive ? undefined : list.current
  // Complete account membership in recency order — the flat list's natural
  // baseline. Archives stay members so an unarchive restores position;
  // deriveFlat sections the pinned block ahead of the supplied order.
  const sessionIds = useMemo(() => orderByRecency(sessionMemberIds(list, rowState.inputDraftSessionIds), sessionSummaries(list)),
    [list, rowState.inputDraftSessionIds])
  const previousOrderBy = useRef(orderBy)
  useEffect(() => {
    if (list.phase !== 'ready') return
    const previousOrder = sessionOrderByAccount[FLAT_SESSION_ORDER_KEY]
    const previousUpdatedAt = sessionUpdatedAtByAccount[FLAT_SESSION_ORDER_KEY] ?? {}
    const switchedToUpdated = previousOrderBy.current !== 'updated' && orderBy === 'updated'
    previousOrderBy.current = orderBy
    const next = nextSessionOrderAccount({
      sessionIds,
      previousOrder,
      previousUpdatedAt,
      list,
      orderBy,
      sortByRecency: orderBy === 'updated' && (previousOrder === undefined || switchedToUpdated),
      rowState,
    })
    if (next.changed) {
      syncSessionOrderAccount(FLAT_SESSION_ORDER_KEY, next.order.map(id => id as string), next.updatedAt)
    }
  }, [list, orderBy, rowState, sessionOrderByAccount, sessionUpdatedAtByAccount, sessionIds, syncSessionOrderAccount])
  const currentBlank = current !== undefined && list.byId[current]?.blank === true ? current : undefined
  const orderedSessionIds = useMemo(
    () => pinCurrentBlank(
      reconcileManualOrder(sessionIds, sessionOrderByAccount[FLAT_SESSION_ORDER_KEY], sessionSummaries(list), rowState),
      currentBlank !== undefined && sessionIds.includes(currentBlank) ? currentBlank : undefined,
    ),
    [currentBlank, list, rowState, sessionIds, sessionOrderByAccount],
  )
  const rows = useMemo(
    () => deriveFlat(list, orderedSessionIds, rowState),
    [list, orderedSessionIds, rowState],
  )
  const [drag, setDrag] = useState<DragState | null>(null)
  const dropCommitted = useRef(false)
  useNativeDragAcceptance(drag !== null)
  const commitDrag = (activeDrag: DragState, over: NonNullable<DragState['over']>): void => {
    if (dropCommitted.current) return
    dropCommitted.current = true
    setDrag(null)
    const nextOrder = sessionDragOrder(orderedSessionIds, rows, activeDrag, over)
    if (nextOrder !== undefined) setSessionOrder(FLAT_SESSION_ORDER_KEY, nextOrder.map(id => id as string))
  }
  const now = Date.now()
  const treeBodyRef = useRef<HTMLDivElement>(null)
  const retryBaseline = (): void => {
    onRetryList()
    treeBodyRef.current?.querySelector<HTMLElement>('[role="tree"]')?.focus()
  }
  return (
    <div ref={treeBodyRef} className={clsx(css.treeBody, css.wide)}>
      <AnimatedRows
        className={clsx(css.list, css.flatList)}
        label={t('section.sessions')}
        rowKeys={rows.length === 0
          ? [listBaseline === 'error' ? 'list-feedback' : listBaseline === 'loading' ? 'loading' : 'empty']
          : rows.map(row => `session:${row.id}`)}
        ready={list.phase === 'ready' && workspaceReady && drag === null}
        resetKey={orderBy}
      >
        {rows.length === 0 && (
          listBaseline === 'error' ? <ListLoadError onRetryList={retryBaseline} className={css.listNotice} t={t} rowKey="list-feedback" />
            : listBaseline === 'loading' ? <ListLoadingNotice t={t} />
              : <div className={css.empty} data-row-key="empty">{t(directoryPending ? 'computers.notSynced' : 'empty.none')}</div>
        )}
        {rows.map((node) => {
          const active = drag !== null && drag.pinned === node.pinned
          // Same rule as the grouped list: the New Session row cannot be
          // dragged and a drop onto it resolves below the placeholder.
          const normalizeHalf = (half: 'before' | 'after'): 'before' | 'after' =>
            node.blank ? 'after' : half
          return (
            <SessionNodeItem
              key={node.id}
              node={node}
              currentId={current}
              now={now}
              onOpen={open}
              onPrefetch={prefetch}
              onRenameRequest={onSessionRenameRequest}
              onReveal={node.id === revealSessionId
                ? () => { onSessionRevealed(node.id) }
                : undefined}
              renderSlot={renderSlot}
              drag={{
                start: () => {
                  dropCommitted.current = false
                  trackDrag?.(node.id)
                  setDrag({ accountKey: FLAT_SESSION_ORDER_KEY, sessionId: node.id, pinned: node.pinned, over: null })
                },
                active,
                marker: active && drag.over?.id === node.id ? drag.over.half : null,
                hover: (half) => {
                  setDrag(current => current === null ? current : { ...current, over: { id: node.id, half: normalizeHalf(half) } })
                },
                drop: (half) => {
                  if (drag !== null) commitDrag(drag, { id: node.id, half: normalizeHalf(half) })
                },
                end: () => {
                  if (!trackDrag?.(undefined) && drag?.over !== null && drag?.over !== undefined) commitDrag(drag, drag.over)
                  else setDrag(null)
                  dropCommitted.current = false
                },
              }}
              t={t}
            />
          )
        })}
      </AnimatedRows>
      <span className={css.fade} />
      <div className={css.listFooter} data-workspace-list-footer>
        <ListLoadError onRetryList={retryBaseline} className={css.listNotice} t={t}
          visible={rows.length > 0 && listBaseline === 'error'} />
      </div>
    </div>
  )
}

interface RemoteSearchState {
  archivedFilter?: ArchivedFilter
  query: string
  status: 'idle' | 'loading' | 'ready' | 'error'
  items: readonly SessionSearchResultItem[]
  hasMore: boolean
  targets?: SessionSearchProgress['targets']
}

/** Flat search body: local metadata matches plus the current Host result page. */
function SearchResults({
  useSessions,
  usePanelInfo,
  open,
  prefetch,
  onUnarchive,
  workspaces,
  archivedSessionIds,
  archivedFilter,
  query,
  remote,
  resultLimit,
  computerMatches = [],
  selectComputer,
  t,
}: Pick<SessionTreeProps, 'useSessions' | 'usePanelInfo' | 'open' | 'prefetch' | 't'> & {
  /** Unarchive an archived result row (its trailing restore button). */
  onUnarchive: (id: SessionNode['id']) => void
  workspaces: readonly WorkspaceView[]
  archivedSessionIds: readonly SessionNode['id'][]
  /** Search follows the same archived-visibility choice as the tree. */
  archivedFilter: ArchivedFilter
  query: string
  remote: RemoteSearchState
  resultLimit: number
  computerMatches?: readonly { id: string; name: string }[]
  selectComputer?: (id: string) => void
}) {
  const list = useSessions(s => s)
  const panelActive = usePanelInfo(info => info.activePanelId !== null)
  const current = panelActive ? undefined : list.current
  const currentRemote = remote.query === query && remote.archivedFilter === archivedFilter
    ? remote
    : { query, status: 'loading' as const, items: [], hasMore: false }
  const results = useMemo(
    () => deriveSearchResults(list, workspaces, query, archivedSessionIds, archivedFilter, currentRemote, resultLimit),
    [list, workspaces, query, archivedSessionIds, archivedFilter, currentRemote, resultLimit],
  )
  const pending = currentRemote.status === 'loading'
  const failed = currentRemote.status === 'error'
  const targetNames = (status: 'pending' | 'error'): string => (currentRemote.targets ?? []).filter(target => target.status === status)
    .map(({ runtime }) => runtime.nodeName ?? (runtime.kind === 'project' ? runtime.projectName ?? `#${runtime.projectId}` : t('search.currentEnvironment'))).join('、')
  const pendingNames = targetNames('pending'), failedNames = targetNames('error')
  const multipleTargets = (currentRemote.targets?.length ?? 0) > 1

  return (
    <div className={clsx(css.treeBody, css.wide)}>
      <div className={css.list}>
        {computerMatches.map(computer => <div key={computer.id} className={css.computerHeader}>
          <button type="button" className={css.computerHeading} onClick={() => { selectComputer?.(computer.id) }}>
            <IconFollowsystemOutline16 size={14} /><span className={css.computerName}>{computer.name}</span>
          </button>
        </div>)}
        <div className={css.searchTree} role="tree" aria-label={t('search.results.aria')}>
          {results.items.map(result => (
            <SearchResultItem
              key={result.id}
              result={result}
              currentId={current}
              onOpen={open}
              onPrefetch={prefetch}
              onUnarchive={onUnarchive}
              t={t}
            />
          ))}
        </div>
        {pending && (
          <div className={css.searchStatus} role="status">{multipleTargets && pendingNames ? t('search.computersPending', { names: pendingNames }) : t('search.pending')}</div>
        )}
        {(failed || failedNames !== '') && (
          <div className={css.searchWarning} role="status">
            {multipleTargets && failedNames ? t('search.computersFailed', { names: failedNames }) : t('search.unavailable')}
          </div>
        )}
        {!pending && !failed && failedNames === '' && !results.hasMore && results.items.length === 0 && computerMatches.length === 0 && (
          <div className={css.empty}>{t('search.noMatches')}</div>
        )}
        {results.hasMore && (
          <div className={css.searchStatus}>
            {results.items.length === 0 ? t('search.incomplete') : t('search.hasMore', { n: results.items.length })}
          </div>
        )}
      </div>
      <span className={css.fade} />
    </div>
  )
}

/** Reports only mounted computer sections visible in this sidebar's scroll viewport. */
function ComputerSection({ id, name, onVisible, children }: {
  id: string
  name: string
  onVisible: (id: string, visible: boolean) => void
  children: ReactNode
}) {
  const section = useRef<HTMLElement>(null)
  useEffect(() => {
    const element = section.current
    if (element === null) return
    if (typeof IntersectionObserver === 'undefined') {
      onVisible(id, true)
      return () => { onVisible(id, false) }
    }
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) onVisible(id, entry.isIntersecting)
    })
    observer.observe(element)
    return () => { observer.disconnect(); onVisible(id, false) }
  }, [id, onVisible])
  return <section ref={section} className={css.computerSection} aria-label={name}>{children}</section>
}

/**
 * Render the browsing region.
 * @param props - composed slot props (shell owner share + store + injected actions).
 * @returns the region element tree.
 */
export function WorkspaceBrowser({
  wide,
  expandSidebar,
  useWorkspaces,
  useStore,
  actions,
  startSession,
  open,
  prefetch,
  usePanelInfo,
  requestSessionRename,
  notifyArchivedNotOpenable,
  renameWorkspace,
  deleteWorkspace,
  archiveIdle,
  trackDrag,
  insertWorkspaceBefore,
  unarchiveSession,
  insertSessionBefore,
  createWorkspace,
  searchSessions,
  searchResultLimit,
  useDirectoryFlow,
  useHostDescription,
  useViewport,
  useCurrentSessions,
  useInputDraftSessions,
  useWorkspaceShortcuts,
  useShortcuts,
  renderSlot,
  t,
  listDirectory,
  requestSearch,
  requestAddWorkspace,
  closeAddWorkspace,
  setDirectoryBusy,
  dismissForkError,
  refreshComputers, loadComputerRows, loadMoreComputers, computerPageConcurrency = 1,
  startRuntimeSession,
  retryLists,
}: WorkspaceBrowserProps) {
  const computerGroups = useWorkspaces(state => state.computerGroups)
  const workspaceRuntimeIds = useWorkspaces(state => state.workspaceRuntimeIds)
  const moreComputers = useWorkspaces(state => state.moreComputers)
  const directoryState = useWorkspaces(state => state.directoryState)
  const activeComputer = useCurrentSessions(state => state.current === undefined ? undefined : state.byId[state.current]?.runtime?.nodeId)
  const [expandedComputers, setExpandedComputers] = useState<Readonly<Record<string, boolean>>>({})
  const [showAllComputers, setShowAllComputers] = useState(false)
  const [visibleSections, setVisibleSections] = useState<ReadonlySet<string>>(new Set())
  const sectionVisibility = useCallback((id: string, visible: boolean) => {
    setVisibleSections((previous) => {
      if (previous.has(id) === visible) return previous
      const next = new Set(previous)
      if (visible) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])
  const computerRegionId = useId()
  const computerList = useRef<HTMLDivElement>(null)
  const pageRequests = useRef(new Map<string, AbortController>())
  const [failedPages, setFailedPages] = useState<ReadonlyMap<string, boolean>>(new Map())
  const loadPage = (target: SessionRuntimeTarget, more = false): void => {
    const key = target.runtimeId
    if (loadComputerRows === undefined || key === undefined || pageRequests.current.has(key)) return
    const guard = new AbortController()
    pageRequests.current.set(key, guard)
    void loadComputerRows(target, more, guard.signal).then(() => {
      if (!guard.signal.aborted) setFailedPages((old) => { const next = new Map(old); next.delete(key); return next })
    }, () => { if (!guard.signal.aborted) setFailedPages(old => new Map(old).set(key, more)) }).finally(() => {
      if (pageRequests.current.get(key) === guard) pageRequests.current.delete(key)
    })
  }
  useEffect(() => {
    const list = computerList.current
    if (loadComputerRows === undefined || list === null) return
    const clip = list.getBoundingClientRect()
    const inScrollport = (id: string): boolean => {
      if (!visibleSections.has(id)) return false
      if (typeof IntersectionObserver === 'undefined') return true
      // Intersection notifications can still describe the previous scroll position on focus.
      const section = list.ownerDocument.getElementById(`${computerRegionId}-${id}`)?.parentElement
      const bounds = section?.getBoundingClientRect()
      return bounds !== undefined && bounds.bottom > Math.max(clip.top, 0)
        && bounds.top < Math.min(clip.bottom, list.ownerDocument.documentElement.clientHeight)
    }
    for (const group of computerGroups ?? []) {
      const key = group.runtime.runtimeId
      if (expandedComputers[group.runtime.nodeId] ?? group.runtime.nodeId === activeComputer) {
        if (group.syncedAt === null && !failedPages.has(key) && pageRequests.current.size < computerPageConcurrency
          && inScrollport(group.runtime.nodeId)) loadPage(group.runtime)
      } else {
        const request = pageRequests.current.get(key)
        if (request !== undefined) { request.abort(); pageRequests.current.delete(key) }
      }
    }
  }, [computerGroups, expandedComputers, activeComputer, loadComputerRows, failedPages, visibleSections,
    computerPageConcurrency, computerRegionId])
  useEffect(() => () => { for (const request of pageRequests.current.values()) request.abort() }, [])
  const pendingRuntime = useRef(new Set<string>())
  const [busyRuntimes, setBusyRuntimes] = useState<ReadonlySet<string>>(new Set())
  const [runtimeWorkspacePicker, setRuntimeWorkspacePicker] = useState<SessionRuntimeTarget | null>(null)
  const runtimeWorkspaceAnchor = useRef<HTMLButtonElement | null>(null)
  const currentSessionId = useCurrentSessions(state => state.current)
  useEffect(() => {
    if (activeComputer !== undefined) setExpandedComputers(previous => ({ ...previous, [activeComputer]: true }))
  }, [activeComputer])
  const [navigationError, setNavigationError] = useState<string | null>(null)
  const [navigationPending, setNavigationPending] = useState(false)
  const navigationAttempt = useRef(0)
  useEffect(() => () => { navigationAttempt.current++ }, [])
  // The Session list's archived partition merges every pooled runtime's set;
  // the Workspace mirror covers a non-pooled runtime whose sessions list keeps
  // archived rows unpartitioned. The union of both marks membership.
  const archivedById = useCurrentSessions(state => state.archivedById)
  const workspaceArchivedIds = useWorkspaces(state => state.archivedSessionIds)
  const archivedSessionIds = useMemo(
    () => [...new Set([...(Object.keys(archivedById) as SessionId[]), ...workspaceArchivedIds])],
    [archivedById, workspaceArchivedIds],
  )
  // Archived sessions are not openable: the row stays visible under the
  // filter but a click explains instead of navigating.
  const guardedPrefetch = useCallback((sessionId: SessionId): void => {
    if (prefetch === undefined || archivedSessionIds.includes(sessionId)) return
    prefetch(sessionId)
  }, [archivedSessionIds, prefetch])
  const guardedOpen = (sessionId: SessionId): void => {
    if (archivedSessionIds.includes(sessionId)) {
      notifyArchivedNotOpenable()
      return
    }
    const attempt = ++navigationAttempt.current
    setNavigationError(null)
    setNavigationPending(true)
    const report = (error: unknown): void => {
      if (attempt !== navigationAttempt.current) return
      setNavigationError(error instanceof Error ? error.message : String(error))
    }
    try {
      void Promise.resolve(open(sessionId)).catch(report).finally(() => {
        if (attempt === navigationAttempt.current) setNavigationPending(false)
      })
    } catch (error) { report(error); setNavigationPending(false) }
  }
  const [revealSessionId, setRevealSessionId] = useState<SessionId | undefined>(undefined)
  const openSearchResult = (sessionId: SessionId): void => {
    if (archivedSessionIds.includes(sessionId)) {
      notifyArchivedNotOpenable()
      return
    }
    setRevealSessionId(sessionId)
    setQuery('')
    setSearchExpanded(false)
    guardedOpen(sessionId)
  }
  const acknowledgeSessionReveal = (sessionId: SessionId): void => {
    setRevealSessionId(current => current === sessionId ? undefined : current)
  }
  const onSessionUnarchive = (sessionId: SessionId): void => {
    void unarchiveSession(sessionId)
  }
  const home = useHostDescription(description => description?.home)
  const viewportMode = useViewport(state => state.mode)
  const workbenchMode = viewportMode === 'workbench'
  const workspaces = useWorkspaces(state => state.items)
  const workspacePhase = useWorkspaces(state => state.phase)
  const workspaceListState = useWorkspaces(state => state.state)
  const baselinesReady = useWorkspaces(state => state.baselinesReady)
  const sessionListState = useCurrentSessions(state => state.state)
  // The region lifecycle published on the list: a failed baseline shows the
  // retryable error, an in-flight or pending pull shows the loading seat, and
  // only the settled pair renders rows or the empty notice.
  const listBaseline: 'loading' | 'ready' | 'error' =
    workspaceListState === 'error' || sessionListState === 'error' ? 'error'
      : !baselinesReady || workspaceListState === 'loading' || sessionListState === 'loading' ? 'loading' : 'ready'
  const pinnedSessionIds = useWorkspaces(state => state.pinnedSessionIds)
  // Persisted view blobs written before the archived filter existed rehydrate
  // without the field; they read as the default hide-archived view.
  const archivedFilter = useStore(s => s.archivedFilter ?? 'default')
  const inputDraftSessionIds = useInputDraftSessions(ids => ids)
  const rowState = useMemo<SessionRowState>(
    () => ({ pinnedSessionIds, archivedSessionIds, archivedFilter, inputDraftSessionIds }),
    [archivedSessionIds, archivedFilter, pinnedSessionIds, inputDraftSessionIds],
  )
  // Live occupancy of this surface's directory-flow hole (the same source the
  // flow reads): a composition without a picking affordance can add nothing.
  const directoryFlowAvailable = useDirectoryFlow(occupied => occupied)
  const groupBy = useStore(s => s.groupBy)
  const orderBy = useStore(s => s.orderBy)
  const groupExpansion = useStore(s => s.groupExpansion)
  const sessionOrderByAccount = useStore(s => s.sessionOrderByAccount)
  const sessionUpdatedAtByAccount = useStore(s => s.sessionUpdatedAtByAccount)
  const currentBlankSessionId = useCurrentSessions((state) => {
    const current = state.current
    const summary = current === undefined ? undefined : state.byId[current]
    return summary?.blank === true ? current : undefined
  })
  const currentBlankWorkspaceId = useCurrentSessions(state => currentBlankSessionId === undefined
    ? undefined
    : state.byId[currentBlankSessionId]?.workspaceId)
  const currentBlankRuntime = useCurrentSessions(state => currentBlankSessionId === undefined
    ? undefined : state.byId[currentBlankSessionId]?.runtime?.runtimeId)
  const localAccount = (key: string): string => runtimeAccountKey(key, computerGroups === undefined ? undefined : currentBlankRuntime)
  const currentBlankAccount = currentBlankSessionId === undefined
    ? undefined
    : (workspaces.find(workspace => workspace.sessionIds.includes(currentBlankSessionId))
      ?.workspaceId as string | undefined) ?? currentBlankWorkspaceId ?? localAccount(UNGROUPED_KEY)
  const promotedBlank = useRef<{ sessionId: SessionId; accountKey: string } | undefined>(undefined)
  useEffect(() => {
    if (currentBlankSessionId === undefined || currentBlankAccount === undefined) {
      promotedBlank.current = undefined
      return
    }
    if (promotedBlank.current?.sessionId === currentBlankSessionId
      && promotedBlank.current.accountKey === currentBlankAccount) return
    promotedBlank.current = { sessionId: currentBlankSessionId, accountKey: currentBlankAccount }
    const flatAccount = runtimeAccountKey(FLAT_SESSION_ORDER_KEY, computerGroups === undefined ? undefined : currentBlankRuntime)
    for (const accountKey of new Set([currentBlankAccount, flatAccount])) {
      // No saved order yet: keep the account's natural baseline — the Host
      // member order for Workspace accounts — so promotion fronts the blank
      // without imposing recency on a list the user never arranged. The
      // browser-local accounts fall back to an empty save and reconcile
      // supplies their recency rest.
      const previous = sessionOrderByAccount[accountKey]
        ?? workspaces.find(workspace => (workspace.workspaceId as string) === accountKey)?.sessionIds
        ?? []
      actions.setSessionOrder(accountKey, [
        currentBlankSessionId,
        ...previous.filter(id => id !== currentBlankSessionId),
      ])
    }
  }, [actions.setSessionOrder, computerGroups, currentBlankAccount, currentBlankRuntime,
    currentBlankSessionId, sessionOrderByAccount, workspaces])
  useEffect(() => {
    if (workspacePhase !== 'ready') return
    actions.retainAccountKeys([
      UNGROUPED_KEY,
      FLAT_SESSION_ORDER_KEY,
      ...(computerGroups ?? []).flatMap(group => [UNGROUPED_KEY, FLAT_SESSION_ORDER_KEY]
        .map(key => runtimeAccountKey(key, group.runtime.runtimeId))),
      ...workspaces.map(workspace => workspace.workspaceId as string),
    ])
  }, [actions.retainAccountKeys, computerGroups, workspacePhase, workspaces])
  // The query outlives the tree and the input (both wide-only) so collapsing
  // does not silently drop an in-progress filter.
  const [query, setQuery] = useState('')
  const [searchExpanded, setSearchExpanded] = useState(false)
  const normalizedQuery = sanitizeSearchQuery(query).trim()
  const [remoteSearch, setRemoteSearch] = useState<RemoteSearchState>({
    query: '',
    status: 'idle',
    items: [],
    hasMore: false,
  })
  const searchRoot = useRef<HTMLDivElement | null>(null)
  const searchInput = useRef<HTMLInputElement | null>(null)
  const searchComposing = useRef(false)
  const searchButton = useRef<HTMLButtonElement | null>(null)
  // Workspace commands own the picker's opening state: the ＋ button and the
  // `workspace.add` command publish into one request, and the flow consumes
  // it through `closeAddWorkspace`.
  const shortcutState = useWorkspaceShortcuts(state => state)
  const shortcuts = useShortcuts(rows => rows)
  const searchShortcut = shortcuts.find(row => row.id === 'session.search')
  const addShortcut = shortcuts.find(row => row.id === 'workspace.add')
  const newShortcut = shortcuts.find(row => row.id === 'session.new')
  const wsPickerOpen = shortcutState.addRequested
  const wsPlusRef = useRef<HTMLButtonElement>(null)
  const composingRef = useRef(false)

  // Rail search = expand + land in the search box: the flag arms before the
  // expand request; once the shell flips wide the input mounts and takes focus.
  const [searchOnExpand, setSearchOnExpand] = useState(false)
  useEffect(() => {
    if (wide && searchOnExpand) {
      const timer = window.setTimeout(() => {
        searchInput.current?.focus({ preventScroll: true })
        setSearchOnExpand(false)
      }, EXPAND_SLIDE_MS)
      return () => { window.clearTimeout(timer) }
    }
  }, [wide, searchOnExpand])

  useEffect(() => {
    if (!wide || !searchExpanded || searchOnExpand) return
    searchInput.current?.focus({ preventScroll: true })
  }, [wide, searchExpanded, searchOnExpand])

  // Command-opened search takes the same expand-then-focus path as the rail
  // gesture; each request increments the counter so repeats re-arm it.
  useEffect(() => {
    if (shortcutState.searchRequest === 0) return
    closeAddWorkspace()
    setSearchExpanded(true)
    if (!wide) {
      setSearchOnExpand(true)
      expandSidebar()
    } else searchInput.current?.focus({ preventScroll: true })
  }, [shortcutState.searchRequest])

  // Outside-click dismissal stays off while the rail gesture is in flight
  // (searchOnExpand): the rail click flips the shell wide and mounts this
  // listener during its own dispatch, then keeps bubbling to document with
  // the now-unmounted rail button as its target — outside searchRoot, so the
  // listener would dismiss the search that click just opened.
  useEffect(() => {
    if (!wide || !searchExpanded || searchOnExpand) return
    const onClick = (event: MouseEvent): void => {
      if (!(event.target instanceof Node) || searchRoot.current?.contains(event.target) === true) return
      searchInput.current?.blur()
      if (normalizedQuery !== '') return
      setSearchExpanded(false)
    }
    document.addEventListener('click', onClick)
    return () => { document.removeEventListener('click', onClick) }
  }, [normalizedQuery, wide, searchExpanded, searchOnExpand])

  useEffect(() => {
    if (normalizedQuery !== '') setRevealSessionId(undefined)
  }, [normalizedQuery])

  useEffect(() => {
    if (normalizedQuery === '') {
      setRemoteSearch({ query: '', status: 'idle', items: [], hasMore: false })
      return
    }
    if (workbenchMode) return
    const controller = new AbortController()
    setRemoteSearch({
      query: normalizedQuery, archivedFilter,
      status: 'loading',
      items: [],
      hasMore: false,
    })
    const timer = window.setTimeout(() => {
      let progressive = false
      searchSessions(normalizedQuery, controller.signal, (result) => {
        if (controller.signal.aborted) return
        progressive = true
        setRemoteSearch({ ...result, query: normalizedQuery, archivedFilter,
          status: result.targets.some(target => target.status === 'pending') ? 'loading' : 'ready' })
      }, archivedFilter === 'show' ? undefined : archivedFilter === 'only').then((result) => {
        if (controller.signal.aborted) return
        if (progressive) return
        setRemoteSearch({
          query: normalizedQuery, archivedFilter,
          status: 'ready',
          items: result.items,
          hasMore: result.hasMore,
        })
      }).catch(() => {
        if (controller.signal.aborted) return
        if (progressive) { setRemoteSearch(previous => ({ ...previous, status: 'error' })); return }
        setRemoteSearch({
          query: normalizedQuery, archivedFilter,
          status: 'error',
          items: [],
          hasMore: false,
        })
      })
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [archivedFilter, normalizedQuery, searchSessions, workbenchMode])

  // Rename dialog (browser-owned so it outlives row unmounts during collapse).
  const [renameTarget, setRenameTarget] = useState<{ workspaceId: WorkspaceId; currentTitle: string } | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [renameError, setRenameError] = useState<string | null>(null)
  const renameTrimmed = renameDraft.trim()
  const renameDuplicate = renameTarget !== null && renameTrimmed !== '' && renameTrimmed !== renameTarget.currentTitle
    && workspaces.some(w => w.workspaceId !== renameTarget.workspaceId && w.title === renameTrimmed
      && workspaceRuntimeIds?.[w.workspaceId] === workspaceRuntimeIds?.[renameTarget.workspaceId])
  const renameBlocked = renaming || renameTrimmed === ''
    || renameTarget === null || renameTrimmed === renameTarget.currentTitle || renameDuplicate
  const closeRename = () => {
    if (renaming) return
    setRenameTarget(null)
    setRenameError(null)
  }
  const confirmRename = () => {
    if (renameBlocked) return
    setRenaming(true)
    setRenameError(null)
    renameWorkspace(renameTarget.workspaceId, renameTrimmed).then(() => {
      setRenaming(false)
      setRenameTarget(null)
    }).catch((reason: unknown) => {
      setRenaming(false)
      setRenameError(reason instanceof Error ? reason.message : String(reason))
    })
  }

  // Delete dialog is separate from the row so a successful removal can
  // unmount that row without tearing down the in-flight confirmation state.
  const [archiveTarget, setArchiveTarget] = useState<{ workspaceId: WorkspaceId; title: string } | null>(null)
  const [archiveStatus, setArchiveStatus] = useState<import('./archive-idle.ts').ArchiveResult | 'busy' | null>(null)
  const requestArchive = archiveIdle === undefined ? undefined : (workspaceId: WorkspaceId, title: string) => {
    setArchiveTarget({ workspaceId, title })
    setArchiveStatus(null)
  }
  const closeArchive = () => { if (archiveStatus !== 'busy') setArchiveTarget(null) }
  const confirmArchive = () => {
    if (archiveIdle === undefined || archiveTarget === null || archiveStatus !== null) return
    setArchiveStatus('busy')
    void archiveIdle(archiveTarget.workspaceId).then(setArchiveStatus)
  }
  const [deleteTarget, setDeleteTarget] = useState<{ workspaceId: WorkspaceId; title: string } | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteCommittedId, setDeleteCommittedId] = useState<WorkspaceId | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  useEffect(() => {
    if (deleteCommittedId === null
      || workspaces.some(workspace => workspace.workspaceId === deleteCommittedId)) return
    setDeleting(false)
    setDeleteCommittedId(null)
    setDeleteTarget(null)
  }, [deleteCommittedId, workspaces])
  const closeDelete = () => {
    if (deleting) return
    setDeleteTarget(null)
    setDeleteError(null)
  }
  const confirmDelete = () => {
    /* v8 ignore next -- the Modal is absent without a target and its button is disabled while deleting. */
    if (deleting || deleteTarget === null) return
    setDeleting(true)
    setDeleteCommittedId(null)
    setDeleteError(null)
    deleteWorkspace(deleteTarget.workspaceId).then(() => {
      // Keep the confirmation pending until this component has rendered the
      // committed list projection without the deleted id. Closing earlier
      // exposes one stale React frame to the next Create Workspace gesture.
      setDeleteCommittedId(deleteTarget.workspaceId)
    }).catch((reason: unknown) => {
      setDeleting(false)
      setDeleteError(reason instanceof Error ? reason.message : String(reason))
    })
  }

  const renderRuntime = (runtimeId?: string, directoryPending?: boolean): ReactNode => {
    const accountKey = (key: string): string => runtimeAccountKey(key, runtimeId)
    const orders = Object.fromEntries([
      ...Object.entries(sessionOrderByAccount).filter(([key]) => key !== UNGROUPED_KEY && key !== FLAT_SESSION_ORDER_KEY),
      ...[UNGROUPED_KEY, FLAT_SESSION_ORDER_KEY].flatMap((key) => {
        const saved = sessionOrderByAccount[accountKey(key)]
        return saved === undefined ? [] : [[key, saved] as const]
      }),
    ])
    const timestamps = { ...sessionUpdatedAtByAccount, [UNGROUPED_KEY]: sessionUpdatedAtByAccount[accountKey(UNGROUPED_KEY)] ?? {},
      [FLAT_SESSION_ORDER_KEY]: sessionUpdatedAtByAccount[accountKey(FLAT_SESSION_ORDER_KEY)] ?? {} }
    const syncOrder = (key: string, order: string[], times: Record<string, number>): void => {
      actions.syncSessionOrderAccount(accountKey(key), order, times)
    }
    const setOrder = (key: string, order: string[]): void => { actions.setSessionOrder(accountKey(key), order) }
    return groupBy === 'flat'
      ? <FlatList useSessions={useCurrentSessions} usePanelInfo={usePanelInfo}
        trackDrag={trackDrag} open={guardedOpen} prefetch={guardedPrefetch}
        runtimeId={runtimeId} directoryPending={directoryPending}
        onSessionRenameRequest={requestSessionRename} revealSessionId={revealSessionId} onSessionRevealed={acknowledgeSessionReveal}
        rowState={rowState} orderBy={orderBy} workspaceReady={workspacePhase === 'ready'}
        listBaseline={listBaseline} onRetryList={retryLists}
        sessionOrderByAccount={orders} sessionUpdatedAtByAccount={timestamps}
        syncSessionOrderAccount={syncOrder} setSessionOrder={setOrder} renderSlot={renderSlot} t={t} />
      : <SessionTree useSessions={useCurrentSessions} usePanelInfo={usePanelInfo} runtimeId={runtimeId} directoryPending={directoryPending}
        onSessionRenameRequest={requestSessionRename} revealSessionId={revealSessionId} onSessionRevealed={acknowledgeSessionReveal}
        newShortcut={newShortcut} workspaces={runtimeId === undefined ? workspaces
          : workspaces.filter(item => workspaceRuntimeIds?.[item.workspaceId] === runtimeId)}
        nestWorkspaces={groupBy === 'workspace-tree'} groupExpansion={{ ...groupExpansion, [UNGROUPED_KEY]: groupExpansion[accountKey(UNGROUPED_KEY)] ?? false }} setGroupExpanded={(key, expanded) => { actions.setGroupExpanded(accountKey(key), expanded) }}
        sessionOrderByAccount={orders} sessionUpdatedAtByAccount={timestamps}
        syncSessionOrderAccount={syncOrder} setSessionOrder={setOrder}
        rowState={rowState} onLeaveArchivedOnly={() => { actions.setArchivedFilter('default') }} startSession={startSession} trackDrag={trackDrag} open={guardedOpen} prefetch={guardedPrefetch}
        workspaceReady={workspacePhase === 'ready'} listBaseline={listBaseline} onRetryList={retryLists}
        insertWorkspaceBefore={insertWorkspaceBefore} insertSessionBefore={insertSessionBefore}
        orderBy={orderBy} home={home} renderSlot={renderSlot} t={t}
        onRenameRequest={(workspaceId, currentTitle) => {
          setRenameTarget({ workspaceId, currentTitle }); setRenameDraft(currentTitle); setRenameError(null)
        }}
        onArchiveRequest={requestArchive}
        onDeleteRequest={(workspaceId, title) => { setDeleteTarget({ workspaceId, title }); setDeleteError(null) }} />
  }
  const computersById = new Map<string, { id: string; name: string; runtimes: NonNullable<typeof computerGroups>[number][] }>()
  for (const group of computerGroups ?? []) {
    const id = group.runtime.nodeId
    const computer = computersById.get(id) ?? { id, name: group.runtime.nodeName, runtimes: [] }
    computer.runtimes.push(group); computersById.set(id, computer)
  }
  const computers = [...computersById.values()]
  const matchingComputers = normalizedQuery === '' ? computers : computers.filter(computer => computer.name.toLowerCase().includes(normalizedQuery.toLowerCase()))
  const visibleComputers = showAllComputers || normalizedQuery !== '' ? matchingComputers : matchingComputers.filter((computer, index) => index < 5 || computer.id === activeComputer)
  const startComputerSession = (target: SessionRuntimeTarget, workspaceId?: WorkspaceId): void => {
    const id = target.runtimeId
    if (id === undefined || startRuntimeSession === undefined || pendingRuntime.current.has(id)) return
    pendingRuntime.current.add(id)
    setBusyRuntimes(new Set(pendingRuntime.current))
    setNavigationError(null)
    void startRuntimeSession(target, workspaceId).catch((error: unknown) => {
      if (error instanceof Error && error.name === 'AbortError') return
      setNavigationError(error instanceof Error ? error.message : String(error))
    }).finally(() => { pendingRuntime.current.delete(id); setBusyRuntimes(new Set(pendingRuntime.current)) })
  }
  const renderRuntimeCreate = (group: NonNullable<typeof computerGroups>[number], iconOnly: boolean): ReactNode => {
    if (startRuntimeSession === undefined) return null
    const id = group.runtime.runtimeId, busy = busyRuntimes.has(id)
    const label = t(busy ? 'computers.opening' : 'computers.newSession')
    const button = <button type="button" className={iconOnly ? css.computerNew : undefined} aria-label={label}
      disabled={busy || group.status !== 'active'} aria-busy={busy} onClick={(event) => {
        if (pendingRuntime.current.has(id)) return
        const choices = workspaces.filter(workspace => workspaceRuntimeIds?.[workspace.workspaceId] === id)
        const current = choices.find(workspace => currentSessionId !== undefined && workspace.sessionIds.includes(currentSessionId))
        if (current !== undefined || choices.length <= 1) {
          startComputerSession(group.runtime, (current ?? choices[0])?.workspaceId)
        } else {
          runtimeWorkspaceAnchor.current = event.currentTarget
          setRuntimeWorkspacePicker(group.runtime)
        }
      }}>{iconOnly ? <IconPlusOutline16 size={14} /> : label}</button>
    return iconOnly ? <Tooltip label={label} side="right">{button}</Tooltip> : button
  }
  const renderComputers = (): ReactNode => <div className={css.computerList} ref={computerList}>
    <Menu open={runtimeWorkspacePicker !== null && computerGroups?.some(group => group.status === 'active'
      && group.runtime.runtimeId === runtimeWorkspacePicker.runtimeId) === true}
    anchor={null} portal side="right"
    getAnchorRect={() => runtimeWorkspaceAnchor.current?.getBoundingClientRect() ?? null}
    items={workspaces.filter(workspace => workspaceRuntimeIds?.[workspace.workspaceId] === runtimeWorkspacePicker?.runtimeId)
      .map(workspace => ({ id: workspace.workspaceId, label: workspace.title, icon: <IconFolderClose16 size={16} /> }))}
    onClose={() => { setRuntimeWorkspacePicker(null) }}
    onSelect={(workspaceId) => {
      const target = runtimeWorkspacePicker
      setRuntimeWorkspacePicker(null)
      if (target !== null) startComputerSession(target, workspaceId as WorkspaceId)
    }} />
    {directoryState === 'error' && <div className={css.computerNotice} role="status">
      <span>{t('computers.refreshFailed')}</span><button type="button" onClick={() => { void refreshComputers?.() }}>{t('computers.retry')}</button>
    </div>}
    {visibleComputers.map((computer) => {
      const expanded = expandedComputers[computer.id] ?? computer.id === activeComputer
      const onlyRuntime = computer.runtimes[0]
      return <ComputerSection key={computer.id} id={computer.id} name={computer.name} onVisible={sectionVisibility}>
        <div className={css.computerHeader}><button type="button" className={css.computerHeading} aria-expanded={expanded}
          aria-controls={`${computerRegionId}-${computer.id}`} title={computer.name}
          onClick={() => {
            setExpandedComputers(previous => ({ ...previous, [computer.id]: !expanded }))
            if (!expanded && loadComputerRows === undefined) void refreshComputers?.()
          }}>
          <IconChevronRightOutline14 className={expanded ? css.computerExpanded : undefined} size={12} />
          <IconFollowsystemOutline16 size={14} />
          <span className={css.computerName}>{computer.name}</span>
          {computer.runtimes.every(item => item.status !== 'active') && <span className={css.computerState}>{t('computers.offline')}</span>}
        </button>
        {expanded && computer.runtimes.length === 1 && onlyRuntime !== undefined && renderRuntimeCreate(onlyRuntime, true)}
        </div>
        {expanded && <div className={css.computerBody} id={`${computerRegionId}-${computer.id}`}>{computer.runtimes.map(group => <div key={group.runtime.runtimeId}>
          {computer.runtimes.length > 1 && <div className={css.runtimeActions}>
            <span>{t('computers.runtime', { name: group.runtime.runtimeId.slice(0, 8) })}</span>
            {renderRuntimeCreate(group, false)}
          </div>}
          {renderRuntime(group.runtime.runtimeId, group.syncedAt === null && group.items.length === 0)}
          {failedPages.has(group.runtime.runtimeId) && <button type="button" className={css.moreComputers}
            onClick={() => { loadPage(group.runtime, failedPages.get(group.runtime.runtimeId)) }}>{t('computers.retry')}</button>}
          {(group.conversationsCursor || group.workspacesCursor) && <button type="button" className={css.moreComputers}
            onClick={() => { loadPage(group.runtime, true) }}>{t('computers.moreRows')}</button>}
        </div>)}</div>}
      </ComputerSection>
    })}
    {!showAllComputers && normalizedQuery === '' && computers.length > visibleComputers.length
      && <button type="button" className={css.moreComputers} onClick={() => { setShowAllComputers(true) }}>
        {t('computers.showAll', { n: computers.length })}
      </button>}
    {moreComputers && <button type="button" className={css.moreComputers}
      onClick={() => { setShowAllComputers(true); void loadMoreComputers?.().catch(() => { void refreshComputers?.() }) }}>{t('computers.more')}</button>}
    {showAllComputers && normalizedQuery === '' && computers.length > 5 && <button type="button" className={css.moreComputers}
      onClick={() => { setShowAllComputers(false) }}>{t('computers.showLess')}</button>}
  </div>

  return (
    <div className={clsx(css.root, !wide && css.rail, workbenchMode && css.workbenchMode)}>
      {workbenchMode && wide && (
        <div className={css.workbenchPanel}>
          {renderSlot('sidebar.workspaces.workbench', {})}
        </div>
      )}
      <div className={css.sectionHeader}>
        {wide && (
          <span className={clsx(css.sectionLabel, css.wide, searchExpanded && css.sectionLabelHidden)}>
            {navigationPending && <span role="status" aria-label={t('navigation.opening')} className={css.navigationPending}>
              <IconLoadingOutline16 size={12} />
            </span>}
            {groupBy === 'flat' ? t('section.sessions') : t('section.workspaces')}
          </span>
        )}
        {wide && (
          <div className={clsx(css.searchSlot, searchExpanded && css.searchSlotExpanded)}>
            <div
              ref={searchRoot}
              className={clsx(css.search, searchExpanded && css.searchExpanded)}
              onClick={() => {
                closeAddWorkspace()
                setSearchExpanded(true)
                searchInput.current?.focus()
              }}
            >
              <Tooltip label={t('search')} shortcutKeys={searchShortcut?.keys} side="bottom" delayMs={500} disabled={searchExpanded}>
                <button
                  type="button"
                  ref={searchButton}
                  className={css.searchButton}
                  aria-label={t('search.sessions.aria')}
                  aria-keyshortcuts={searchShortcut?.aria}
                  aria-expanded={searchExpanded}
                  onClick={() => {
                    requestSearch()
                  }}
                >
                  <IconSearchOutline16 size={searchExpanded ? 11 : 14} />
                </button>
              </Tooltip>
              <input
                ref={searchInput}
                className={css.searchInput}
                type="text"
                placeholder={t(computerGroups === undefined ? 'search.placeholder' : 'search.personalPlaceholder')}
                maxLength={SEARCH_QUERY_MAX_CODE_UNITS}
                value={query}
                tabIndex={searchExpanded ? 0 : -1}
                aria-hidden={!searchExpanded}
                onChange={(e) => { setQuery(sanitizeSearchQuery(e.target.value)) }}
                onCompositionStart={() => { searchComposing.current = true }}
                onCompositionEnd={() => { searchComposing.current = false }}
                onBlur={() => { searchComposing.current = false }}
                onKeyDown={(e) => {
                  if (e.key !== 'Escape' || searchComposing.current || e.nativeEvent.isComposing
                    || Reflect.get(e.nativeEvent, 'keyCode') === 229) return
                  setQuery('')
                  setSearchExpanded(false)
                  searchButton.current?.focus({ preventScroll: true })
                }}
              />
              {searchExpanded && (
                <button
                  type="button"
                  className={css.clearButton}
                  aria-label={t('search.clear')}
                  onClick={(e) => {
                    e.stopPropagation()
                    setQuery('')
                    setSearchExpanded(false)
                    searchButton.current?.focus({ preventScroll: true })
                  }}
                >
                  <IconCloseFill14 />
                </button>
              )}
            </div>
          </div>
        )}
        <div className={clsx(css.headerActions, wide && searchExpanded && css.headerActionsHidden)}>
          {wide && (
            <ViewOptionsMenu
              groupBy={groupBy}
              orderBy={orderBy}
              archivedFilter={archivedFilter}
              onGroupPick={(mode) => { actions.setGroupBy(mode) }}
              onOrderPick={(mode) => { actions.setOrderBy(mode) }}
              onArchivedFilterPick={(filter) => { actions.setArchivedFilter(filter) }}
              t={t}
            />
          )}
          {/* Adding is the button's one action, so a composition with no
              picking affordance has nothing to offer here: the region hides the
              button rather than leaving a dead one in the header. */}
          {directoryFlowAvailable && (
            <Tooltip label={t('workspace.add')} shortcutKeys={addShortcut?.keys} side="bottom" delayMs={500}>
              <button
                ref={wsPlusRef}
                type="button"
                className={css.iconButton}
                aria-label={t('workspace.add')}
                aria-keyshortcuts={addShortcut?.aria}
                onClick={() => {
                  requestAddWorkspace()
                }}
              >
                <IconProjectAddOutline16 size={wide ? 16 : 18} />
              </button>
            </Tooltip>
          )}
        </div>
        {/* Add flow + its error dialog (same package — direct composition). */}
        <WorkspacePickFlow
          t={t}
          open={wsPickerOpen}
          anchorRef={wsPlusRef}
          useWorkspaces={useWorkspaces}
          createWorkspace={createWorkspace}
          useDirectoryFlow={useDirectoryFlow}
          renderDirectoryFlow={owner => renderSlot('sidebar.workspaces.directoryFlow', owner)}
          addOnly
          side="right"
          onPick={(workspaceId) => {
            closeAddWorkspace()
            startSession(workspaceId)
          }}
          onClose={() => { closeAddWorkspace() }}
          onBusyChange={setDirectoryBusy}
          listDirectory={listDirectory}
        />
      </div>

      {/* The collapsed rail keeps search as its own 36px control; workbench
          mode replaces the whole region, so the rail gesture stays hidden. */}
      {!wide && !workbenchMode && <div className={css.search}>
        <Tooltip label={t('search')} shortcutKeys={searchShortcut?.keys}>
          <button
            type="button"
            className={css.searchButton}
            aria-label={t('search.sessions.aria')}
            aria-keyshortcuts={searchShortcut?.aria}
            onClick={() => {
              requestSearch()
            }}
          >
            <IconSearchOutline16 size={18} />
          </button>
        </Tooltip>
      </div>}

      {/* Always-mounted seat keeps the region's flex slot while the list
          itself is wide-only. */}
      {navigationError !== null && <div className={css.renameError} role="alert">{navigationError}</div>}
      {wide && computerGroups === undefined && directoryState === 'error' && <div className={css.computerNotice} role="status">
        <span>{t('computers.refreshFailed')}</span><button type="button" onClick={() => { void refreshComputers?.() }}>{t('computers.retry')}</button>
      </div>}
      <div className={clsx(css.listArea, workbenchMode && css.workbenchListHidden)} aria-busy={navigationPending || undefined}
        data-workspace-list-region data-workspace-list-state={listBaseline}>
        {wide && (computerGroups !== undefined && normalizedQuery === '' ? renderComputers() : normalizedQuery !== ''
          ? (
            <SearchResults
              useSessions={useCurrentSessions}
              usePanelInfo={usePanelInfo}
              open={openSearchResult}
              prefetch={guardedPrefetch}
              onUnarchive={onSessionUnarchive}
              workspaces={workspaces}
              archivedSessionIds={archivedSessionIds}
              archivedFilter={archivedFilter}
              query={normalizedQuery}
              remote={remoteSearch}
              resultLimit={searchResultLimit}
              computerMatches={matchingComputers}
              selectComputer={(id) => { setQuery(''); setExpandedComputers(previous => ({ ...previous, [id]: true })); setShowAllComputers(true) }}
              t={t}
            />
          )
          : groupBy === 'flat'
            ? (
              <FlatList
                useSessions={useCurrentSessions} usePanelInfo={usePanelInfo}
                trackDrag={trackDrag} open={guardedOpen} prefetch={guardedPrefetch}
                onSessionRenameRequest={requestSessionRename}
                revealSessionId={revealSessionId}
                onSessionRevealed={acknowledgeSessionReveal}
                rowState={rowState}
                orderBy={orderBy}
                workspaceReady={workspacePhase === 'ready'}
                listBaseline={listBaseline}
                onRetryList={retryLists}
                sessionOrderByAccount={sessionOrderByAccount}
                sessionUpdatedAtByAccount={sessionUpdatedAtByAccount}
                syncSessionOrderAccount={actions.syncSessionOrderAccount}
                setSessionOrder={actions.setSessionOrder}
                renderSlot={renderSlot}
                t={t}
              />
            )
            : (
              <SessionTree
                useSessions={useCurrentSessions}
                usePanelInfo={usePanelInfo}
                onSessionRenameRequest={requestSessionRename}
                revealSessionId={revealSessionId}
                onSessionRevealed={acknowledgeSessionReveal}
                newShortcut={newShortcut}
                workspaces={workspaces}
                nestWorkspaces={groupBy === 'workspace-tree'}
                groupExpansion={groupExpansion}
                setGroupExpanded={actions.setGroupExpanded}
                sessionOrderByAccount={sessionOrderByAccount}
                sessionUpdatedAtByAccount={sessionUpdatedAtByAccount}
                syncSessionOrderAccount={actions.syncSessionOrderAccount}
                setSessionOrder={actions.setSessionOrder}
                rowState={rowState}
                onLeaveArchivedOnly={() => { actions.setArchivedFilter('default') }}
                startSession={startSession}
                trackDrag={trackDrag} open={guardedOpen}
                prefetch={guardedPrefetch}
                workspaceReady={workspacePhase === 'ready'}
                listBaseline={listBaseline}
                onRetryList={retryLists}
                insertWorkspaceBefore={insertWorkspaceBefore}
                insertSessionBefore={insertSessionBefore}
                orderBy={orderBy}
                home={home}
                renderSlot={renderSlot}
                t={t}
                onRenameRequest={(workspaceId, currentTitle) => {
                  setRenameTarget({ workspaceId, currentTitle })
                  setRenameDraft(currentTitle)
                  setRenameError(null)
                }}
                onArchiveRequest={requestArchive}
                onDeleteRequest={(workspaceId, title) => {
                  setDeleteTarget({ workspaceId, title })
                  setDeleteError(null)
                }}
              />
            ))}
      </div>

      <Modal
        open={renameTarget !== null}
        onClose={closeRename}
        closeLabel={t('close')}
        title={t('rename.workspace.title')}
        footer={(
          <>
            <Button variant="outline" disabled={renaming} onClick={closeRename}>{t('cancel')}</Button>
            <Button variant="primary" disabled={renameBlocked} onClick={confirmRename}>{t('rename')}</Button>
          </>
        )}
      >
        <input
          className={css.renameInput}
          value={renameDraft}
          aria-label={t('field.workspaceName')}
          autoFocus
          disabled={renaming}
          onFocus={(e) => { e.target.select() }}
          onChange={(e) => { setRenameDraft(e.target.value); setRenameError(null) }}
          onCompositionStart={() => { composingRef.current = true }}
          onCompositionEnd={() => { composingRef.current = false }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              // Safari can deliver compositionend before the confirming Enter.
              if (composingRef.current || e.nativeEvent.isComposing
                || Reflect.get(e.nativeEvent, 'keyCode') === 229) return
              confirmRename()
            }
          }}
        />
        {renameDuplicate && (
          <div className={css.renameError} role="alert">{t('conflict.named', { name: renameTrimmed })}</div>
        )}
        {renameError !== null && <div className={css.renameError} role="alert">{renameError}</div>}
      </Modal>

      <Modal
        open={archiveTarget !== null}
        onClose={closeArchive}
        closeLabel={t('close')}
        title={t('archiveIdle.action')}
        {...archiveTarget === null ? {} : { description: t('archiveIdle.desc', { name: archiveTarget.title }) }}
        footer={<>
          <Button variant="outline" disabled={archiveStatus === 'busy'} onClick={closeArchive}>
            {archiveStatus === null ? t('cancel') : t('close')}
          </Button>
          {archiveStatus === null && <Button onClick={confirmArchive}>{t('archiveIdle.action')}</Button>}
        </>}
      >
        {archiveStatus !== null && <div className={css.deleteStatus} role="status">
          {archiveStatus === 'busy' ? t('archiveIdle.busy') : t('archiveIdle.result', { ...archiveStatus })}
        </div>}
      </Modal>
      <Modal
        open={deleteTarget !== null}
        onClose={closeDelete}
        closeLabel={t('close')}
        title={t('delete.workspace')}
        {...deleteTarget === null
          ? {}
          : { description: t('delete.desc', { name: deleteTarget.title }) }}
        footer={(
          <>
            <Button variant="outline" disabled={deleting} onClick={closeDelete}>{t('cancel')}</Button>
            <Button
              variant="outline"
              className={css.deleteAction}
              disabled={deleting}
              onClick={confirmDelete}
            >
              {t('delete.workspace')}
            </Button>
          </>
        )}
      >
        {deleting && <div className={css.deleteStatus} role="status">{t('delete.pending')}</div>}
        {deleteError !== null && <div className={css.renameError} role="alert">{deleteError}</div>}
      </Modal>
      {shortcutState.forkError !== null && (
        <Toast
          key={shortcutState.forkError.seq}
          text={t(shortcutState.forkError.reason === 'unavailable' ? 'shortcut.noCompletedTurn' : 'shortcut.forkFailed')}
          onDone={dismissForkError}
        />
      )}
    </div>
  )
}
