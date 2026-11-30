import { createSnapshotStore, ProjectUiPolicyRuntime, type ClientContext, type SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import { expect, it, vi } from 'vitest'
import { bindProjectQuestionSource } from '../src/client/project-question-source.ts'

const hint = new URLSearchParams({ projectDecisionRoot: 'original', dshTarget: 'project:4', dshNode: 'node', dshRuntime: 'runtime', dshPrincipal: '7' })
const project = { kind: 'project', projectId: 4, nodeId: 'node', runtimeId: 'runtime' }
const visible = { phase: 'ready', byId: { original: { origin: 'root' } }, archivedById: {} }

function workbench() {
  const policy = new ProjectUiPolicyRuntime()
  const host = createSnapshotStore<{ runtimeTarget?: Partial<typeof project> } | undefined>(undefined)
  const list = createSnapshotStore<{
    phase: string
    byId: Record<string, { origin: string }>
    archivedById: Record<string, unknown>
  }>(visible)
  const snapshot = createSnapshotStore<{ mode: string; pendingIdentity?: boolean }>({ mode: 'single' })
  const viewport = { snapshot, replaceActive: vi.fn(() => ({ ok: true })) }
  const open = vi.fn(), consumed = vi.fn()
  const services = { get: (name: string) => name === 'connection' ? { hostDescription: host } : viewport,
    sessions: { list, open }, projectUiPolicy: policy }
  const ctx = services as typeof services & ClientContext
  return { ctx, policy, host, list, snapshot, viewport, open, consumed }
}

it('opens the original root passively after the same member, computer and current catalog agree', () => {
  const w = workbench()
  const dispose = bindProjectQuestionSource(w.ctx, hint, w.consumed)
  w.policy.setVerifiedAccountId(8)
  w.host.set({ runtimeTarget: project })
  expect(w.open).not.toHaveBeenCalled()
  w.host.set(undefined)
  w.policy.setVerifiedAccountId(7)
  for (const wrong of [{ kind: 'personal' }, { ...project, nodeId: 'other' }, { ...project, projectId: 9 }, { ...project, runtimeId: 'other' }]) {
    w.host.set({ runtimeTarget: wrong })
    expect(w.open).not.toHaveBeenCalled()
  }
  w.list.set({ ...visible, phase: 'pending' })
  w.host.set({ runtimeTarget: project })
  w.list.set({ ...visible, byId: {} })
  w.list.set({ ...visible, byId: { original: { origin: 'subagent' } } })
  w.list.set({ ...visible, archivedById: { original: true } })
  w.snapshot.set({ mode: 'single', pendingIdentity: true })
  w.list.set(visible)
  expect(w.open).not.toHaveBeenCalled()
  w.snapshot.set({ mode: 'single' })
  expect(w.open).toHaveBeenCalledExactlyOnceWith('original', { activate: false })
  expect(w.consumed).toHaveBeenCalledOnce()
  dispose()
  w.host.set({ runtimeTarget: project })
  expect(w.open).toHaveBeenCalledOnce()
})

it('selects an existing qualified pane only when the viewport admits it and releases observers on disposal', () => {
  const w = workbench(), target = 'qualified-original' as SessionId
  w.ctx.sessions.keyFor = vi.fn(() => target)
  w.list.set({ ...visible, byId: { [target]: { origin: 'root' } } })
  w.host.set({ runtimeTarget: project })
  w.policy.setVerifiedAccountId(7)
  w.snapshot.set({ mode: 'workbench' })
  w.viewport.replaceActive.mockReturnValueOnce({ ok: false }).mockImplementationOnce(() => {
    w.snapshot.set({ mode: 'workbench' })
    return { ok: true }
  })
  const stop = bindProjectQuestionSource(w.ctx, hint, w.consumed)
  expect(w.consumed).not.toHaveBeenCalled()
  w.snapshot.set({ mode: 'workbench' })
  expect(w.viewport.replaceActive).toHaveBeenCalledTimes(2)
  expect(w.viewport.replaceActive).toHaveBeenLastCalledWith(target)
  expect(w.open).not.toHaveBeenCalled()
  expect(w.consumed).toHaveBeenCalledOnce()
  stop()
  w.policy.setVerifiedAccountId(undefined)
  const cancelled = bindProjectQuestionSource(w.ctx, hint, w.consumed)
  cancelled()
  w.policy.setVerifiedAccountId(7)
  expect(w.viewport.replaceActive).toHaveBeenCalledTimes(2)
})
