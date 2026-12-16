/**
 * The workspace browser's viewing store: the session-list grouping mode,
 * persisted across reloads. Module level exports the factory only (a
 * module-level handle would pin the store identity across plugin reloads);
 * register() receives the factory and the browser derives its PropsStore
 * share from the return type.
 */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-runtime/client'
import type { PinOrderSource } from './pin-order.ts'
import { reconcileManualOrder, type ArchivedFilter } from './tree.ts'

/** Browser-local order account for the hierarchy-free flat Session list. */
export const FLAT_SESSION_ORDER_KEY = '__flat_session_order__'

/** A local Workspace baseline cannot retire another computer's paged accounts. */
function computerAccount(key: string): boolean {
  return key.startsWith('runtime:') || key.startsWith('dsh-workspace:')
}

/** One account's reconciled order and activity baseline, committed with its sibling accounts. */
type SessionOrderAccountUpdate = {
  accountKey: string
  order: string[]
  updatedAt: Record<string, number>
}

/** Session-list grouping mode: workspace sections, a directory-nested workspace tree, or one flat recency list. */
export type SessionGroupBy = 'workspace' | 'workspace-tree' | 'flat'
/** Session order: user-arranged only, or user-arranged plus activity promotion. */
export type SessionOrderBy = 'manual' | 'updated'

/** Workspace browser viewing state persisted across surface remounts and reloads. */
type WorkspaceViewState = {
  groupBy: SessionGroupBy
  orderBy: SessionOrderBy
  /** Explicit zero-or-five-session state keyed by Workspace group identity. */
  groupExpansion: Record<string, boolean>
  /** Shared editable order per Workspace group plus the browser-local flat-list account. */
  sessionOrderByAccount: Record<string, string[]>
  /** Last observed update timestamps per order account for one-time promotion events. */
  sessionUpdatedAtByAccount: Record<string, Record<string, number>>
  /** Archived-row visibility; omitted in pre-filter v5 snapshots and read as 'default'. */
  archivedFilter?: ArchivedFilter
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function recordOf(value: unknown, accepts: (entry: unknown) => boolean): boolean {
  return record(value) && Object.values(value).every(accepts)
}

function acceptsWorkspaceView(value: unknown): value is WorkspaceViewState {
  return record(value)
    && (value.groupBy === 'workspace' || value.groupBy === 'workspace-tree' || value.groupBy === 'flat')
    && (value.orderBy === 'manual' || value.orderBy === 'updated')
    && (value.archivedFilter === undefined || value.archivedFilter === 'default' || value.archivedFilter === 'show' || value.archivedFilter === 'only')
    && recordOf(value.groupExpansion, entry => typeof entry === 'boolean')
    && recordOf(value.sessionOrderByAccount, entry => Array.isArray(entry) && entry.every(id => typeof id === 'string'))
    && recordOf(value.sessionUpdatedAtByAccount, entry => recordOf(entry, Number.isFinite))
}

/**
 * Annotation twin of the actions literal below (the export needs a declared
 * return type); drift fails assignability at the defineStore call.
 */
type WorkspaceViewActions = {
  setGroupBy: (draft: WorkspaceViewState, mode: SessionGroupBy) => void
  setOrderBy: (draft: WorkspaceViewState, mode: SessionOrderBy) => void
  setGroupExpanded: (draft: WorkspaceViewState, key: string, expanded: boolean) => void
  retainAccountKeys: (draft: WorkspaceViewState, workspaceKeys: readonly string[]) => void
  syncSessionOrderAccounts: (
    draft: WorkspaceViewState,
    updates: readonly SessionOrderAccountUpdate[],
  ) => void
  syncSessionOrderAccount: (
    draft: WorkspaceViewState,
    accountKey: string,
    order: string[],
    updatedAt: Record<string, number>,
  ) => void
  setSessionOrder: (draft: WorkspaceViewState, accountKey: string, order: string[]) => void
  pinSessionOrder: (
    draft: WorkspaceViewState,
    sessionId: string,
    accountKeys: readonly string[],
    source: PinOrderSource,
  ) => void
  placeForkOrder: (
    draft: WorkspaceViewState,
    childId: string,
    sourceId: string,
    accountKeys: readonly string[],
    source: PinOrderSource,
  ) => void
  setArchivedFilter: (draft: WorkspaceViewState, filter: ArchivedFilter) => void
}

/**
 * Create the workspace browser viewing store handle.
 * @returns the store handle (spec + type + identity + factory in one).
 */
export function createWorkspaceViewStore(): EngineStoreHandle<WorkspaceViewState, WorkspaceViewActions> {
  return defineStore({
    init: (): WorkspaceViewState => ({
      groupBy: 'workspace',
      orderBy: 'updated',
      groupExpansion: {},
      sessionOrderByAccount: {},
      sessionUpdatedAtByAccount: {},
      archivedFilter: 'default',
    }),
    persist: 'dsh.workspace.view.v5',
    acceptsPersisted: acceptsWorkspaceView,
    actions: {
      setGroupBy: (d, mode: SessionGroupBy) => { d.groupBy = mode },
      setOrderBy: (d, mode: SessionOrderBy) => { d.orderBy = mode },
      setGroupExpanded: (d, key: string, expanded: boolean) => { d.groupExpansion[key] = expanded },
      retainAccountKeys: (d, workspaceKeys: readonly string[]) => {
        const retained = new Set(workspaceKeys)
        const keep = ([key]: [string, unknown]): boolean => retained.has(key) || computerAccount(key)
        d.groupExpansion = Object.fromEntries(
          Object.entries(d.groupExpansion).filter(keep),
        )
        d.sessionOrderByAccount = Object.fromEntries(
          Object.entries(d.sessionOrderByAccount).filter(keep),
        )
        d.sessionUpdatedAtByAccount = Object.fromEntries(
          Object.entries(d.sessionUpdatedAtByAccount).filter(keep),
        )
      },
      syncSessionOrderAccounts: (d, updates) => {
        for (const { accountKey, order, updatedAt } of updates) {
          d.sessionOrderByAccount[accountKey] = order
          d.sessionUpdatedAtByAccount[accountKey] = updatedAt
        }
      },
      syncSessionOrderAccount: (d, accountKey, order, updatedAt) => {
        d.sessionOrderByAccount[accountKey] = order
        d.sessionUpdatedAtByAccount[accountKey] = updatedAt
      },
      setSessionOrder: (d, accountKey: string, order: string[]) => {
        d.sessionOrderByAccount[accountKey] = order
      },
      pinSessionOrder: (d, sessionId, accountKeys, source) => {
        const selected = new Set(accountKeys)
        const updated = Object.fromEntries(Object.entries(source.members).map(([key, members]) => {
          const order = reconcileManualOrder(members, d.sessionOrderByAccount[key], source.summaries, source.rowState)
          return [key, selected.has(key) ? [sessionId, ...order.filter(id => id !== sessionId)] : order]
        }))
        const previous = source.partial ? d.sessionOrderByAccount
          : Object.fromEntries(Object.entries(d.sessionOrderByAccount).filter(([key]) => computerAccount(key)))
        d.sessionOrderByAccount = { ...previous, ...updated }
      },
      placeForkOrder: (d, childId, sourceId, accountKeys, source) => {
        if (d.orderBy !== 'manual') return
        const selected = new Set(accountKeys)
        for (const [key, members] of Object.entries(source.members)) {
          if (!selected.has(key) || d.sessionOrderByAccount[key]?.includes(childId)) continue
          const order: string[] = reconcileManualOrder(members, d.sessionOrderByAccount[key], source.summaries, source.rowState)
            .filter(id => id !== childId)
          const at = order.indexOf(sourceId)
          if (at === -1) continue
          d.sessionOrderByAccount[key] = [...order.slice(0, at), childId, ...order.slice(at)]
        }
      },
      setArchivedFilter: (d, filter: ArchivedFilter) => { d.archivedFilter = filter },
    },
  })
}
