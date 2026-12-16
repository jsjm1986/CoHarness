import {
  indexSubagentDescendants, type SessionId, type SessionListState, type WorkspaceId, type WorkspaceListState,
} from '@deepseek-ai/dsh-client-runtime/client'

/** Counts only. A workspace or its sessions may already have left the user's scope. */
export interface ArchiveResult {
  archived: number
  skipped: number
  failed: number
}

interface ArchiveSource {
  workspaces: () => WorkspaceListState
  sessions: () => SessionListState
  drafts: () => readonly SessionId[]
  archive: (id: SessionId) => Promise<void>
  signal: AbortSignal
}

/**
 * Try only the visible members at confirmation. Recheck ownership, selection and
 * activity before each write. The Host can still refuse a racing turn or grant
 * change. A refusal never retries with stopActivity.
 * @param workspaceId - workspace chosen in the confirmation dialog.
 * @param source - live, account-scoped catalogs and normal single-row operation.
 * @returns per-outcome totals, including entries skipped after disposal.
 */
export async function archiveIdle(workspaceId: WorkspaceId, source: ArchiveSource): Promise<ArchiveResult> {
  const snapshot = source.workspaces()
  const runtime = snapshot.workspaceRuntimeIds?.[workspaceId]
  const ids = new Set(snapshot.items.find(item => item.workspaceId === workspaceId)?.sessionIds)
  const result = { archived: 0, skipped: ids.size, failed: 0 }
  const initial = source.sessions()
  for (const id of ids) {
    if (source.signal.aborted) break
    const list = source.workspaces()
    const sessions = source.sessions()
    const row = sessions.byId[id]
    if (!list.baselinesReady || list.state !== 'idle' || sessions.state !== 'idle'
      || list.workspaceRuntimeIds?.[workspaceId] !== runtime
      || !list.items.find(item => item.workspaceId === workspaceId)?.sessionIds.includes(id)
      || list.archivedSessionIds.includes(id) || list.pinnedSessionIds.includes(id)
      || initial.byId[id] === undefined || row === undefined || row.projectId !== initial.byId[id].projectId
      || (list.computerGroups !== undefined && (runtime === undefined || row.runtime?.runtimeId !== runtime))
      || row.blank || row.origin === 'subagent' || row.executionRestriction !== undefined
      || row.running || row.pendingInteraction !== undefined || sessions.current === id
      || sessions.navigationBlockedSessionId === id || source.drafts().includes(id)
      || sessions.jobsBySession[id]?.some(job => job.status === 'running' || job.status === 'stopping')
      || (indexSubagentDescendants(sessions.byId).get(id)?.runningCount ?? 0) > 0) continue
    result.skipped--
    try {
      await source.archive(id)
      result.archived++
    } catch {
      // A refused archive remains visible. Do not copy RPC details across account changes.
      result.failed++
    }
  }
  return result
}
