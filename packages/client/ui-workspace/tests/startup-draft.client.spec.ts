/** Browser startup text waits for a writable, verified Session. */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { ProjectUiPolicyRuntime, createSnapshotStore, type SessionId, type SessionListState, type SessionRuntimeTarget } from '@deepseek-ai/dsh-client-runtime/client'
import { bindStartupDraft } from '../src/client/startup-draft.ts'

function fixture() {
  type Inputs = Parameters<typeof bindStartupDraft>
  type Description = NonNullable<ReturnType<Inputs[1]['hostDescription']['getSnapshot']>>
  const owner = { kind: 'personal' as const, nodeId: 'node-a', runtimeId: 'runtime-a' }
  const hostDescription: Inputs[1]['hostDescription'] = createSnapshotStore({
    executionAuthorityRequired: true, runtimeTarget: owner,
  } as Description)
  const policy = new ProjectUiPolicyRuntime()
  policy.setVerifiedAccountId(1)
  const id = 'saved' as SessionId
  const list = createSnapshotStore<SessionListState>({
    ids: [id], current: id, currentAddress: undefined,
    byId: { [id]: { id, displayTitle: 'Saved', updatedAt: 1, running: false, blank: false } },
    archivedById: {}, phase: 'ready', state: 'idle', error: null, subagentsByParent: {}, jobsBySession: {}, observedJobs: {},
  })
  const text = createSnapshotStore('original')
  const first = Promise.withResolvers<boolean>()
  const prepare = vi.fn<() => Promise<boolean>>().mockResolvedValue(true).mockReturnValueOnce(first.promise)
  const append = vi.fn<(input: unknown) => boolean>(() => true)
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const sessions: Pick<Inputs[0]['sessions'], 'list' | 'runtimeIdentityFor'> = {
    list, runtimeIdentityFor: () => owner as SessionRuntimeTarget,
  }
  ctx.provide('sessions', sessions as Inputs[0]['sessions'])
  ctx.provide('projectUiPolicy', policy)
  ctx.on('conversation/prepare-input', () => prepare())
  ctx.on('conversation/append-input', (input) => { append(input); return true })
  const dispose = bindStartupDraft(ctx, { hostDescription } as Inputs[1], {
    ...owner, scope: 'personal', principalId: 1, savedSessionId: 'saved',
    read: () => text.getSnapshot(),
    subscribe: listener => text.subscribe(listener),
    transfer(adopt) {
      if (!adopt(text.getSnapshot())) return false
      text.set('')
      return true
    },
  })
  return { first, text, prepare, append, policy, dispose }
}

describe('startup draft preparation', () => {
  it('rechecks a burst of edits after an unavailable writer and transfers the latest text once', async () => {
    const b = fixture()
    try {
      b.text.set('edit')
      b.text.set('latest')
      expect(b.prepare).toHaveBeenCalledOnce()
      b.first.resolve(false)
      await vi.waitFor(() => { expect(b.append).toHaveBeenCalledOnce() })
      expect(b.append).toHaveBeenCalledWith({ sessionId: 'saved', text: 'latest' })
      expect(b.prepare).toHaveBeenCalledTimes(2)
      expect(b.text.getSnapshot()).toBe('')
    } finally { b.dispose() }
  })

  it('consumes edits from an already successful preparation without repeating the transfer', async () => {
    const b = fixture()
    try {
      b.text.set('latest')
      b.first.resolve(true)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(b.append).toHaveBeenCalledExactlyOnceWith({ sessionId: 'saved', text: 'latest' })
      expect(b.prepare).toHaveBeenCalledOnce()
    } finally { b.dispose() }
  })

  it.each(['dispose', 'account change', 'no change'])('does not retry after %s', async (condition) => {
    const b = fixture()
    try {
      if (condition !== 'no change') b.text.set('edit')
      if (condition === 'dispose') b.dispose()
      if (condition === 'account change') b.policy.setVerifiedAccountId(2)
      b.first.resolve(false)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(b.append).not.toHaveBeenCalled()
      expect(b.prepare).toHaveBeenCalledOnce()
      expect(b.text.getSnapshot()).toBe(condition === 'no change' ? 'original' : 'edit')
    } finally { b.dispose() }
  })
})
