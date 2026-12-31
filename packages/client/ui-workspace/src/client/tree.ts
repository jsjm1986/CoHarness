/**
 * Derives the workspace browser tree from Host Workspace order and membership.
 * Unassigned Sessions trail under Ungrouped; selected and composer-owned blank
 * Sessions remain visible. Pinned Sessions lead every section in the section's own
 * order, reorderable only among themselves.
 */
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import {
  indexSubagentDescendants, isConsultation, parseClientSessionKey, type PendingInteractionStatus, type SessionId, type SessionListState,
  type SessionSearchResultItem, type SessionSummary, type SubagentDescendantSummary,
  type WorkspaceId, type WorkspaceView,
} from '@deepseek-ai/dsh-client-runtime/client'
import { assertNever } from '@deepseek-ai/dsh-util-values'

/** Group key for Sessions outside every Workspace. */
export const UNGROUPED_KEY = ''

/**
 * Resolve the Workspace browser group that owns one Session.
 * @param workspaces - authoritative Workspace membership.
 * @param sessionId - Session whose browser group is required.
 * @returns owning Workspace id, or {@link UNGROUPED_KEY} when no Workspace accounts for it.
 */
export function owningGroupKey(
  workspaces: readonly WorkspaceView[],
  sessionId: SessionId,
): string {
  return (workspaces.find(workspace => workspace.sessionIds.includes(sessionId))
    ?.workspaceId as string | undefined) ?? UNGROUPED_KEY
}

/** One top-level session row in a group or the flat list. */
export interface SessionNode {
  id: SessionId
  /** Stored title, or empty; the renderer localizes blank and unnamed row labels. */
  title: string
  /** The provisional blank session (renderer shows the localized New Session title). */
  blank: boolean
  /** The runtime Session list reports an interaction awaiting this user. */
  pendingInteraction?: PendingInteractionStatus
  running: boolean
  /** Running descendants connected through uninterrupted subagent-origin lineage. */
  runningSubagentCount: number
  /** Finished running while not selected and not yet opened (the green "done" reminder dot). */
  completed: boolean
  /** Whether the unread completion ended in an error. */
  completionFailed?: boolean
  /** In the registry-global pin set: leads its section, reorderable only among pinned rows. */
  pinned: boolean
  /** In the registry-global archive set: grayed, non-draggable, not openable until restored. */
  archived: boolean
  updatedAt: number
  /** Client-local Workspace hint for a blank draft before Host attachment. */
  workspaceId?: WorkspaceId
  /** Collaboration visibility; present only for project-scoped sessions. */
  visibility?: 'project' | 'private'
  /** Owning project id for project-scoped sessions. */
  projectId?: number
}

/** Session order selected by the Workspace browser. */
export type SessionOrderBy = 'manual' | 'updated'

/** One workspace group section: header row facts + visible top-level session rows. */
export interface GroupNode {
  /** Group key: the workspace id or {@link UNGROUPED_KEY}. */
  key: string
  /** Backing Workspace id; absent only for the ungrouped bucket. */
  workspaceId: WorkspaceId | undefined
  cwd: string | undefined
  /** Workspace creation time (epoch ms); absent only for the ungrouped bucket. */
  createdAt: number | undefined
  label: string
  /** Total visible sessions in the group. */
  sessionCount: number
  expanded: boolean
  /** The group contains the selected session (active folder tint; supplied here so the renderer never scans). */
  containsCurrent: boolean
  /** Visible session rows (empty while the group is folded). */
  sessions: readonly SessionNode[]
}

/** One flat search row combining list metadata with an optional content match. */
export interface SearchResultNode {
  id: SessionId
  title: string
  workspace: string
  /** The runtime Session list reports an interaction awaiting this user. */
  pendingInteraction?: PendingInteractionStatus
  running: boolean
  /** Running descendants connected through uninterrupted subagent-origin lineage. */
  runningSubagentCount: number
  /** Finished running while not selected and not yet opened (the green "done" reminder dot). */
  completed: boolean
  /** Whether the unread completion ended in an error. */
  completionFailed?: boolean
  /** In the registry-global archive set: grayed row with a restore action. */
  archived: boolean
  snippet?: string
}

/** Bounded merged search projection plus the refine-query hint bit. */
export interface SearchResultSet {
  items: readonly SearchResultNode[]
  hasMore: boolean
}

/** Viewing state consumed by the derivation. */
export interface TreeView {
  expandedGroups: readonly string[]
  /** Browser-local order for Sessions without a backing Workspace account. */
  ungroupedOrder?: readonly string[]
}

interface Group {
  key: string
  workspaceId: WorkspaceId | undefined
  cwd: string | undefined
  createdAt: number | undefined
  label: string
  sessions: SessionSummary[]
}

/**
 * Directory display label: basename using the host path's separators.
 * Ungrouped-bucket fallback for surfaces without a workspace title.
 * @param cwd - directory path, or undefined for the ungrouped bucket.
 * @returns basename, the raw cwd when it has no basename, or an empty ungrouped marker.
 */
export function workspaceLabel(cwd: string | undefined): string {
  if (cwd === undefined || cwd === '') return ''
  const base = folderPath(cwd).split('/').pop()
  return base !== undefined && base !== '' ? base : cwd
}

/** Normalize separators for comparison without interpreting POSIX backslashes as separators. */
function folderPath(path: string): string {
  const windows = /^[A-Za-z]:[/\\]/.test(path) || path.startsWith('\\\\')
  return (windows ? path.replaceAll('\\', '/') : path).replace(/\/+$/, '')
}

/**
 * Find the nearest registered ancestor, excluding the Workspace directory itself.
 * Paths use Host spelling; matching is case-sensitive, like Workspace identity.
 * @param path - Workspace directory.
 * @param parents - registered Workspace directory paths.
 * @returns the owning parent path, or undefined when no parent contains the Workspace.
 */
export function owningParentFolder(path: string, parents: readonly string[]): string | undefined {
  const child = folderPath(path)
  let owner: string | undefined
  let length = -1
  for (const parent of parents) {
    const root = folderPath(parent)
    if (root.length > length && child !== root && child.startsWith(`${root}/`)) {
      owner = parent
      length = root.length
    }
  }
  return owner
}

/**
 * Summary lookup that also sees archived rows. The pooled Session list
 * partitions archived summaries out of `byId` (and `ids`), so a derivation
 * that must account for archives reads `byId[id] ?? archivedById[id]` —
 * `byId` wins because a row lives in exactly one partition.
 * @param list - sessions list snapshot.
 * @param id - Session to resolve.
 * @returns the live or archived summary, or undefined until it arrives.
 */
export function sessionSummaryOf(list: SessionListState, id: SessionId): SessionSummary | undefined {
  return list.byId[id] ?? list.archivedById[id]
}

/**
 * Summary record form of {@link sessionSummaryOf} for the helpers that take
 * `summaries` maps (`orderByRecency`, `reconcileManualOrder`, recency sorts).
 * @param list - sessions list snapshot.
 * @returns merged live-then-archived summary record.
 */
export function sessionSummaries(list: SessionListState): SessionListState['byId'] {
  return { ...list.archivedById, ...list.byId }
}

/**
 * Every Session id the list knows, including the archived partition that
 * `ids` excludes. Archive-aware enumerations use this in place of `list.ids`.
 * @param list - sessions list snapshot.
 * @returns live ids in Host order followed by archived ids in map order.
 */
export function sessionKnownIds(list: SessionListState): SessionId[] {
  return [...list.ids, ...(Object.keys(list.archivedById) as SessionId[])]
}

/** Recency comparator: newest first, id as the deterministic tiebreak (ids are unique per group). */
function byRecency(a: SessionSummary, b: SessionSummary): number {
  if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
  return a.id < b.id ? -1 : 1
}

/**
 * Project known account members by current Session recency.
 * @param sessionIds - authoritative account membership.
 * @param summaries - current Session summaries; members without a summary are omitted until it arrives.
 * @returns known members newest first, with Session identity as the deterministic tie-break.
 */
export function orderByRecency(
  sessionIds: readonly SessionId[],
  summaries: SessionListState['byId'],
): SessionId[] {
  return sessionIds.flatMap((id) => {
    const summary = summaries[id]
    if (summary === undefined) return []
    return [{ id, rank: summary.updatedAt }]
  })
    .sort((a, b) => {
      if (a.rank !== b.rank) return b.rank - a.rank
      return a.id < b.id ? -1 : 1
    })
    .map(member => member.id)
}

/**
 * Archived-row visibility choice: the default hides archived rows, `show`
 * mixes them into their kept slots, and `only` restricts the view (and
 * search) to archived rows.
 */
export type ArchivedFilter = 'default' | 'show' | 'only'

/** Registry-global row state consumed by every tree derivation. */
export interface SessionRowState {
  /** Authorized blanks still holding this document's composer input. */
  inputDraftSessionIds?: readonly SessionId[]
  /** Registry-global pin ids in Host pin order; pinned rows lead their section in the local order. */
  pinnedSessionIds: readonly SessionId[]
  /** Archive set; members keep their account slots and show grayed while visible. */
  archivedSessionIds: readonly SessionId[]
  /** Archived-row visibility choice applied to lists and search alike. */
  archivedFilter: ArchivedFilter
}

/**
 * Reconcile a browser-local order with current account membership. An absent
 * saved order falls back to the caller's member order, so each account's
 * natural baseline (Host order for Workspaces, recency for the browser-local
 * accounts) survives the initial sync. New ordinary forks precede their
 * sources without changing saved entries' relative order; members missing
 * from the saved order supplement it — fresh pins in Host pin order first,
 * ordinary members by recency, and archived members last so an unarchive
 * restores position.
 * @param memberIds - authoritative account membership and its natural order.
 * @param savedOrder - previously saved browser-local order; absent defaults to member order.
 * @param summaries - current Session metadata; unknown new members wait for their summaries.
 * @param rowState - global pin and archive membership; only account members can supplement the order.
 * @returns saved relative positions plus missing members ordered by pin, fork source, recency, and archive status.
 */
export function reconcileManualOrder(
  memberIds: readonly SessionId[],
  savedOrder: readonly string[] | undefined,
  summaries: SessionListState['byId'],
  rowState?: Pick<SessionRowState, 'pinnedSessionIds' | 'archivedSessionIds'>,
): SessionId[] {
  const members = new Map(memberIds.map(id => [id as string, id]))
  const included = new Set<string>()
  const ordered: SessionId[] = []
  for (const key of savedOrder ?? memberIds) {
    const id = members.get(key)
    if (id === undefined || included.has(key)) continue
    ordered.push(id)
    included.add(key)
  }
  const archived = new Set(rowState?.archivedSessionIds)
  const pins: SessionId[] = []
  for (const sessionId of rowState?.pinnedSessionIds ?? []) {
    const id = members.get(sessionId)
    if (id === undefined || included.has(id) || archived.has(id) || summaries[id] === undefined) continue
    pins.push(id)
    included.add(id)
  }
  const ordinary: SessionId[] = []
  const archives: SessionId[] = []
  for (const id of orderByRecency([...members.values()].filter(id => !included.has(id)), summaries)) {
    if (archived.has(id)) archives.push(id)
    else ordinary.push(id)
  }
  const result = [...pins, ...ordered, ...ordinary, ...archives]
  const pending = new Set(ordinary)
  const placeFork = (id: SessionId): void => {
    if (!pending.delete(id)) return
    const parentId = summaries[id]?.parentId
    if (parentId === undefined || parentId === id || !result.includes(parentId)) return
    placeFork(parentId)
    result.splice(result.indexOf(id), 1)
    result.splice(result.indexOf(parentId), 0, id)
  }
  for (const id of [...ordinary].reverse()) placeFork(id)
  return result
}

/**
 * Keep the selected provisional New Session ahead of either base order.
 * @param order - recency or reconciled order.
 * @param currentBlank - selected blank Session in this account, when present.
 * @returns a copy with the selected blank first and no duplicate slot.
 */
export function pinCurrentBlank(
  order: readonly SessionId[],
  currentBlank: SessionId | undefined,
): SessionId[] {
  if (currentBlank === undefined) return [...order]
  return [currentBlank, ...order.filter(id => id !== currentBlank)]
}

/**
 * Ordinary sessions, the current blank and document-owned input blanks are
 * visible. Subagent children use their parent header catalog; archived
 * sessions follow the archived filter, while their accounting slots remain
 * either way so unarchiving restores position.
 */
function sessionVisible(
  session: SessionSummary,
  current: SessionId | undefined,
  archived: ReadonlySet<SessionId>,
  archivedFilter: ArchivedFilter,
  inputDraftSessionIds?: readonly SessionId[],
): boolean {
  if (session.origin === 'subagent' || isConsultation(parseClientSessionKey(session.id)?.sessionId ?? session.id)) return false
  if (session.blank && session.id !== current && inputDraftSessionIds?.includes(session.id) !== true) return false
  switch (archivedFilter) {
    case 'default':
      return !archived.has(session.id)
    case 'show':
      return true
    case 'only':
      return archived.has(session.id)
    /* v8 ignore next 2 -- closed-union backstop; only reached if the filter is forged */
    default:
      return assertNever(archivedFilter)
  }
}

/**
 * A blank session is the selected Workspace's provisional New Session row;
 * its canonical title never enters search (blank rows are query-excluded)
 * and the renderer localizes its display label. Unnamed history also yields an
 * empty title for localization and does not match a directory-name title search.
 */
function sessionTitle(session: SessionSummary): string {
  return session.blank ? '' : (session.title?.trim() ?? '')
}

/**
 * Keep the visible New Session placeholder first, then partition pinned and
 * ordinary rows without changing either partition's caller order. An
 * archived member is never pinned for section purposes.
 */
function sectionMembers(
  members: readonly SessionSummary[],
  pinned: ReadonlySet<SessionId>,
  archived: ReadonlySet<SessionId>,
): SessionSummary[] {
  const placeholders: SessionSummary[] = []
  const leading: SessionSummary[] = []
  const rest: SessionSummary[] = []
  for (const member of members) {
    if (member.blank) placeholders.push(member)
    else if (!archived.has(member.id) && pinned.has(member.id)) leading.push(member)
    else rest.push(member)
  }
  return [...placeholders, ...leading, ...rest]
}

/** Build one group without projecting session lineage into presentation. */
function buildGroup(
  key: string,
  workspaceId: WorkspaceId | undefined,
  cwd: string | undefined,
  createdAt: number | undefined,
  label: string,
  members: readonly SessionSummary[],
  order: 'account' | 'recency',
): Group {
  const sessions = [...members]
  // Real Workspace order comes from sessionIds. Ungrouped falls back to
  // recency until the browser supplies its persisted local order.
  if (order === 'recency') sessions.sort(byRecency)
  return { key, workspaceId, cwd, createdAt, label, sessions }
}

/**
 * Apply a stored Ungrouped order and append newly loose Sessions by recency.
 * The stored order is already pin-aware (the browser reconciles it against
 * the pin set); the recency fallback covers only members never saved.
 */
function orderedUngrouped(
  members: readonly SessionSummary[],
  stored: readonly string[] | undefined,
  summaries: SessionListState['byId'],
): SessionSummary[] {
  const byId = new Map(members.map(session => [session.id as string, session]))
  const ids = stored === undefined
    ? orderByRecency(members.map(session => session.id), summaries)
    : reconcileManualOrder(members.map(session => session.id), stored, summaries)
  return ids.flatMap((id) => {
    const session = byId.get(id)
    /* v8 ignore next -- ids are projected exclusively from the members used to build byId. */
    return session === undefined ? [] : [session]
  })
}

/**
 * Group Sessions by Host Workspace: one group per entity in stable Host
 * order, with members resolved from sessionIds in their stored order. Sessions
 * outside every Workspace trail in the browser-local Ungrouped order, which
 * falls back to recency before that order is initialized.
 */
function groupByWorkspace(
  list: SessionListState,
  workspaces: readonly WorkspaceView[],
  archived: ReadonlySet<SessionId>,
  archivedFilter: ArchivedFilter,
  ungroupedOrder: readonly string[] | undefined,
  inputDraftSessionIds?: readonly SessionId[],
): Group[] {
  const groups: Group[] = []
  const accounted = new Set<SessionId>()
  // Inspect only the selected blank and existing input owners for hints.
  const hintedIds = new Set([...(list.current === undefined ? [] : [list.current]), ...inputDraftSessionIds ?? []])
  const hints = [...hintedIds].flatMap((id) => {
    const summary = list.byId[id]
    return summary?.blank === true && summary.workspaceId !== undefined ? [summary] : []
  })
  const workspaceMembers = hints.length === 0
    ? undefined
    : new Set(workspaces.flatMap(workspace => workspace.sessionIds))
  const summaries = sessionSummaries(list)
  for (const workspace of workspaces) {
    const members: SessionSummary[] = []
    for (const id of workspace.sessionIds) {
      const summary = summaries[id]
      if (summary === undefined) continue // account may lead the list pull; the row appears when the summary lands
      accounted.add(id)
      if (!sessionVisible(summary, list.current, archived, archivedFilter, inputDraftSessionIds)) continue
      members.push(summary)
    }
    // A newly reserved draft is not attached by the Host until its first
    // visible message. Its client-local Workspace hint keeps the current
    // placeholder in the intended group during that short interval.
    for (const hint of [...hints].reverse()) {
      if (hint.workspaceId !== workspace.workspaceId || workspaceMembers?.has(hint.id) === true || accounted.has(hint.id)
        || !sessionVisible(hint, list.current, archived, archivedFilter, inputDraftSessionIds)) continue
      accounted.add(hint.id)
      members.unshift(hint)
    }
    // The archived-only view lists archives, not the Workspace inventory, so
    // a Workspace without archived Sessions contributes no group.
    if (archivedFilter === 'only' && members.length === 0) continue
    groups.push(buildGroup(
      workspace.workspaceId, workspace.workspaceId, workspace.path,
      Date.parse(workspace.createdAt), workspace.title, members, 'account',
    ))
  }
  const stray = sessionKnownIds(list)
    .map(id => summaries[id])
    .filter((s): s is SessionSummary =>
      s !== undefined && !accounted.has(s.id) && sessionVisible(s, list.current, archived, archivedFilter, inputDraftSessionIds))
  if (stray.length > 0) {
    groups.push(buildGroup(
      UNGROUPED_KEY,
      undefined,
      undefined,
      undefined,
      '',
      orderedUngrouped(stray, ungroupedOrder, summaries),
      ungroupedOrder === undefined ? 'recency' : 'account',
    ))
  }
  return groups
}

function sessionNode(
  s: SessionSummary,
  descendants: ReadonlyMap<SessionId, SubagentDescendantSummary>,
  pinned: ReadonlySet<SessionId>,
  archived: ReadonlySet<SessionId>,
): SessionNode {
  return {
    id: s.id,
    title: sessionTitle(s),
    blank: s.blank,
    running: s.running,
    runningSubagentCount: descendants.get(s.id)?.runningCount ?? 0,
    completed: s.completed === true,
    ...s.completionFailed ? { completionFailed: true } : {},
    pinned: !archived.has(s.id) && pinned.has(s.id),
    archived: archived.has(s.id),
    updatedAt: s.updatedAt,
    ...(s.workspaceId === undefined ? {} : { workspaceId: s.workspaceId }),
    ...(s.pendingInteraction === undefined ? {} : { pendingInteraction: s.pendingInteraction }),
    ...(s.visibility === undefined ? {} : { visibility: s.visibility }),
    ...(s.projectId === undefined ? {} : { projectId: s.projectId }),
  }
}

/**
 * Derive the workspace browser groups with every session as a top-level row.
 *
 * Every group shows, except that the archived-only filter drops groups
 * without archived members; sessions populate under expanded groups in the
 * selected local order with pinned rows leading each section. Blank sessions are
 * excluded except for the selected provisional New Session row, which leads
 * its section ahead of the pinned block; archived sessions keep their slots
 * and appear per the archived filter. Content search lives outside this
 * derivation (see {@link deriveSearchResults}).
 * @param list - sessions list snapshot (`current` feeds containsCurrent).
 * @param workspaces - real workspaces in stable Host order.
 * @param rowState - registry-global pin and archive sets plus the archived filter.
 * @param view - local expansion arrays.
 * @returns group sections in render order.
 */
export function deriveGroups(
  list: SessionListState,
  workspaces: readonly WorkspaceView[],
  rowState: SessionRowState,
  view: TreeView,
): GroupNode[] {
  const archived = new Set(rowState.archivedSessionIds)
  const pinned = new Set(rowState.pinnedSessionIds)
  const expandedGroups = new Set(view.expandedGroups)
  const summaries = sessionSummaries(list)
  const descendants = indexSubagentDescendants(summaries)
  const currentSummary = list.current === undefined ? undefined : list.byId[list.current]
  const currentGroup = list.current === undefined
    ? undefined
    : (workspaces.find(w => w.sessionIds.includes(list.current as SessionId))?.workspaceId as string | undefined)
        ?? currentSummary?.workspaceId
        ?? UNGROUPED_KEY
  const groups: GroupNode[] = []
  const groupsByWorkspace = groupByWorkspace(list, workspaces, archived, rowState.archivedFilter,
    view.ungroupedOrder, rowState.inputDraftSessionIds)
  for (const g of groupsByWorkspace) {
    const expanded = expandedGroups.has(g.key)
    groups.push({
      key: g.key,
      workspaceId: g.workspaceId,
      cwd: g.cwd,
      createdAt: g.createdAt,
      label: g.label,
      sessionCount: g.sessions.length,
      expanded,
      containsCurrent: g.key === currentGroup,
      sessions: expanded
        ? sectionMembers(g.sessions, pinned, archived)
          .map(session => sessionNode(session, descendants, pinned, archived))
        : [],
    })
  }
  return groups
}

/**
 * Select complete flat-list membership, independently of archive visibility:
 * every known ordinary Session keeps its account slot so an unarchive
 * restores its position.
 * @param list - sessions list snapshot.
 * @param inputDraftSessionIds - authorized blanks still holding this document's composer input.
 * @returns known ordinary Session ids, including archives, the current blank and owned input blanks.
 */
export function sessionMemberIds(list: SessionListState, inputDraftSessionIds?: readonly SessionId[]): SessionId[] {
  const summaries = sessionSummaries(list)
  return sessionKnownIds(list).filter((id) => {
    const s = summaries[id]
    return s !== undefined
      && s.origin !== 'subagent' && !isConsultation(parseClientSessionKey(s.id)?.sessionId ?? s.id)
      && (!s.blank || s.id === list.current || inputDraftSessionIds?.includes(s.id) === true)
  })
}

/**
 * Derive flat rows from the browser's complete ordered Session ids, with
 * pinned rows fronted ahead of the supplied order ("In one list" mode).
 * Content search lives outside this derivation (see {@link deriveSearchResults}).
 * @param list - sessions list snapshot used to resolve the ids.
 * @param sessionIds - complete account members in the selected order, including hidden archives.
 * @param rowState - registry-global pin and archive sets.
 * @returns flat rows in sectioned order.
 */
export function deriveFlat(
  list: SessionListState,
  sessionIds: readonly SessionId[],
  rowState: SessionRowState,
): SessionNode[] {
  const archived = new Set(rowState.archivedSessionIds)
  const pinned = new Set(rowState.pinnedSessionIds)
  const summaries = sessionSummaries(list)
  const descendants = indexSubagentDescendants(summaries)
  const members = sessionIds.flatMap((id) => {
    const s = summaries[id]
    return s !== undefined && sessionVisible(s, list.current, archived, rowState.archivedFilter, rowState.inputDraftSessionIds) ? [s] : []
  })
  return sectionMembers(members, pinned, archived)
    .map(session => sessionNode(session, descendants, pinned, archived))
}

/**
 * Merge immediate title/Workspace substring matches with ranked Host content
 * matches. Local rows lead newest-first, content-only rows retain backend
 * order, and duplicate sessions receive the backend snippet in place.
 * @param list - session metadata authority.
 * @param workspaces - Workspace membership and display labels.
 * @param query - caller text; surrounding whitespace is ignored.
 * @param archivedSessionIds - registry-global archive set (members match per the archived filter).
 * @param archivedFilter - archived-row visibility choice; search follows it.
 * @param content - ranked Host content-search page.
 * @param limit - protocol-owned maximum merged row count.
 * @returns bounded deduplicated flat rows and a refine-query hint bit.
 */
export function deriveSearchResults(
  list: SessionListState,
  workspaces: readonly WorkspaceView[],
  query: string,
  archivedSessionIds: readonly SessionId[],
  archivedFilter: ArchivedFilter,
  content: { items: readonly SessionSearchResultItem[]; hasMore: boolean },
  limit: number,
): SearchResultSet {
  const q = query.trim().toLowerCase()
  if (q === '') return { items: [], hasMore: false }
  const archived = new Set(archivedSessionIds)
  const summaries = sessionSummaries(list)
  const descendants = indexSubagentDescendants(summaries)

  const workspaceBySession = new Map<SessionId, string>()
  for (const workspace of workspaces) {
    for (const sessionId of workspace.sessionIds) {
      if (!workspaceBySession.has(sessionId)) workspaceBySession.set(sessionId, workspace.title)
    }
  }
  const labelOf = (summary: SessionSummary): string =>
    workspaceBySession.get(summary.id) ?? workspaceLabel(summary.cwd)
  const contentBySession = new Map<SessionId, SessionSearchResultItem>()
  for (const item of content.items) {
    if (!contentBySession.has(item.sessionId)) contentBySession.set(item.sessionId, item)
  }

  const local: SessionSummary[] = []
  for (const id of sessionKnownIds(list)) {
    const summary = summaries[id]
    // Blank placeholders never match a query (their canonical title displays
    // localized, so matching it would tie search to one language).
    if (summary === undefined || summary.blank || !sessionVisible(summary, list.current, archived, archivedFilter)) continue
    local.push(summary)
  }
  const matches = new TextSearchIndex(local.sort(byRecency), summary => ({
    fuzzy: [sessionTitle(summary), labelOf(summary)],
    substring: [summary.id],
  })).search(q)

  const ordered: SessionSummary[] = []
  const included = new Set<SessionId>()
  const include = (summary: SessionSummary): void => {
    if (included.has(summary.id)) return
    included.add(summary.id)
    ordered.push(summary)
  }
  for (const summary of matches) include(summary)
  for (const item of content.items) {
    const summary = summaries[item.sessionId]
    if (summary !== undefined && !summary.blank && sessionVisible(summary, list.current, archived, archivedFilter)) include(summary)
  }

  return {
    items: ordered.slice(0, limit).map((summary) => {
      const match = contentBySession.get(summary.id)
      return {
        id: summary.id,
        title: sessionTitle(summary),
        workspace: labelOf(summary),
        running: summary.running,
        runningSubagentCount: descendants.get(summary.id)?.runningCount ?? 0,
        ...(summary.pendingInteraction === undefined
          ? {}
          : { pendingInteraction: summary.pendingInteraction }),
        completed: summary.completed === true,
        ...summary.completionFailed ? { completionFailed: true } : {},
        archived: archived.has(summary.id),
        ...match === undefined ? {} : { snippet: match.snippet },
      }
    }),
    hasMore: content.hasMore || ordered.length > limit,
  }
}
