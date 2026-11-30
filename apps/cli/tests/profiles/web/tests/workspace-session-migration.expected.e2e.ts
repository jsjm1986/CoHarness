/** Public Web receipts for adopting a Session whose recorded directory now resolves to another Workspace. */
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type { RpcResult } from '@deepseek-ai/dsh-host-apiproxy/api'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { expect, it } from 'vitest'
import { connectDefaultWeb, withDefaultWeb } from './default-web-process.ts'

const sessionId = SessionId('relocated-session')

function accepted<T>(result: RpcResult<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error))
  return result.value
}

it('requires release of the previous Workspace before an explicit Session id can be adopted at its new directory', async (test) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-session-relocation-'))
  test.onTestFinished(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const previous = join(root, 'previous')
  const alias = join(root, 'selected')
  await mkdir(previous)
  await symlink(previous, alias, 'junction')
  const ctx = new Context()
  try {
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root: join(home, 'sessions') })
    await using session = await ctx.sessionPersistence.create({
      version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 1, cwd: alias, agentPreset: 'standard', isSeeded: false,
    })
    await session.flush()
  } finally { await ctx.fiber.dispose() }

  const { originalId, destinationId, refusal } = await withDefaultWeb(test, async ({ url }) => {
    const { post } = await connectDefaultWeb(url, test.signal)
    const original = accepted(await post('workspace.list', {})).items.find(row => row.sessionIds.includes(sessionId))
    if (original === undefined) throw new Error('The historical Session has no registered Workspace')
    expect(original.title).toBe('previous')

    await rm(alias)
    await mkdir(alias)
    const destination = accepted(await post('workspace.create', { path: alias })).workspace
    expect(destination.workspaceId).not.toBe(original.workspaceId)
    const refusal = await post('session.create', { workspaceId: destination.workspaceId, sessionId })
    expect(refusal).toMatchObject({ ok: false, error: { code: 'workspace-attach-failed' } })
    return { originalId: original.workspaceId, destinationId: destination.workspaceId, refusal }
  }, { home })

  const migration = await withDefaultWeb(test, async ({ url }) => {
    const { post } = await connectDefaultWeb(url, test.signal)
    const before = accepted(await post('workspace.list', {})).items
    expect(before.map(row => row.workspaceId)).toEqual(expect.arrayContaining([originalId, destinationId]))
    const create = () => post('session.create', { workspaceId: destinationId, sessionId })
    const coldRefusal = await create()
    expect(coldRefusal).toEqual(refusal)
    const released = accepted(await post('workspace.delete', { workspaceId: originalId }))
    const adopted = accepted(await create())
    expect(accepted(await create())).toEqual(adopted)
    return {
      visibleOwnersBeforeRelease: before.filter(row => row.sessionIds.includes(sessionId)).map(row => row.workspaceId),
      coldRetry: coldRefusal.ok ? 'accepted' : coldRefusal.error.code,
      released,
      adopted,
    }
  }, { home })

  const afterRestart = await withDefaultWeb(test, async ({ url }) => {
    const { post } = await connectDefaultWeb(url, test.signal)
    const rows = accepted(await post('workspace.list', {})).items
    expect(rows.some(row => row.workspaceId === originalId)).toBe(false)
    return rows.filter(row => row.sessionIds.includes(sessionId)).map(row => ({ workspaceId: row.workspaceId, sessionIds: row.sessionIds }))
  }, { home })
  const receipt = JSON.stringify({ refusal, migration, afterRestart }, null, 2)
    .replaceAll(originalId, '<previous-workspace>')
    .replaceAll(destinationId, '<destination-workspace>')
  await expect(receipt + '\n').toMatchFileSnapshot(
    fileURLToPath(new URL('./expected/workspace-session-adoption.json', import.meta.url)),
  )
})
