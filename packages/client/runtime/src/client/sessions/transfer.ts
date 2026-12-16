import { parseClientSessionKey, runtimeTargetKey } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { ISessions } from '../contract/sessions.ts'

/**
 * Check a drag or restored sidebar target against the current catalog. Plain
 * Host ids are meaningful only within one authenticated Runtime and project.
 * @param sessions - current user's Session catalog.
 * @param source - ordinary Session to read.
 * @param target - Session owning the input or sidebar.
 * @returns whether both live rows still identify the same owner.
 */
export function canShareSession(sessions: ISessions, source: SessionId, target: SessionId): boolean {
  const { byId } = sessions.list.getSnapshot()
  const from = byId[source], to = byId[target]
  if (source === target || from === undefined || from.blank || from.origin === 'subagent'
    || to === undefined || from.projectId !== to.projectId) return false
  const identity = (id: SessionId): string | undefined => {
    const owner = sessions.runtimeIdentityFor?.(id) ?? byId[id]?.runtime ?? parseClientSessionKey(id)?.runtime
    return owner === undefined ? undefined : runtimeTargetKey(owner)
  }
  return identity(source) === identity(target)
}
