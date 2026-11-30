// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { CollaborationClient, createBrowserCollaborationTransport, type CollaborationContext, type CollaborationTransport } from '../src/client/collaboration-client.ts'

const RUNTIME_A = '10000000-0000-4000-8000-000000000001' as never
const RUNTIME_B = '10000000-0000-4000-8000-000000000002' as never
const NODE_B = '20000000-0000-4000-8000-000000000002' as never

const CONTEXT: CollaborationContext = {
  user: { id: 7, username: 'alice', displayName: 'Alice', role: 'user' },
  scope: { kind: 'personal' },
  projects: [{ projectId: 42, name: 'Shared', path: '/shared', mode: 'rw', canManage: true }],
  environment: { id: RUNTIME_A, nodeId: NODE_B, nodeName: 'Mac' },
}

function makeTransport(overrides: Partial<CollaborationTransport> = {}): CollaborationTransport {
  return {
    loadContext: vi.fn().mockResolvedValue(CONTEXT),
    switchScope: vi.fn().mockResolvedValue(`/?dshRuntime=${RUNTIME_B}`),
    loadConversation: vi.fn(),
    setVisibility: vi.fn(),
    reload: vi.fn(),
    canNavigate: () => true,
    ...overrides,
  }
}

describe('CollaborationClient SPA hot runtime switch', () => {
  it('completes same-release computer/scope switches in-process without calling reload', async () => {
    const reload = vi.fn()
    const softSwitch = vi.fn().mockResolvedValue(true)
    const client = new CollaborationClient(makeTransport({ reload, softSwitch }))
    await client.load()

    await client.switchScope({ kind: 'project', projectId: 42, runtimeId: RUNTIME_B, nodeId: NODE_B })

    expect(softSwitch).toHaveBeenCalledTimes(1)
    expect(softSwitch).toHaveBeenCalledWith({
      destination: `/?dshRuntime=${RUNTIME_B}`,
      runtimeId: RUNTIME_B,
      scope: 'project:42',
      nodeId: NODE_B,
    }, expect.any(AbortSignal))
    expect(reload).not.toHaveBeenCalled()
    client.dispose()
  })

  it('falls back to full document reload when softSwitch returns false (release mismatch or full-index)', async () => {
    const reload = vi.fn()
    const softSwitch = vi.fn().mockResolvedValue(false)
    const client = new CollaborationClient(makeTransport({ reload, softSwitch }))
    await client.load()

    await client.switchScope({ kind: 'personal', runtimeId: RUNTIME_B })

    expect(softSwitch).toHaveBeenCalledTimes(1)
    expect(reload).toHaveBeenCalledWith(`/?dshRuntime=${RUNTIME_B}`)
    expect(client.getSnapshot().scopeBusy).toBe(false)
    client.dispose()
  })

  it('falls back to full document reload when softSwitch rejects', async () => {
    const reload = vi.fn()
    const softSwitch = vi.fn().mockRejectedValue(new Error('network glitch'))
    const client = new CollaborationClient(makeTransport({ reload, softSwitch }))
    await client.load()

    await client.switchScope({ kind: 'personal', runtimeId: RUNTIME_B })

    expect(reload).toHaveBeenCalledWith(`/?dshRuntime=${RUNTIME_B}`)
    client.dispose()
  })

  it('keeps a draft typed during the bootstrap probe and releases the current scope switch', async () => {
    const probe = Promise.withResolvers<boolean>()
    const started = Promise.withResolvers<undefined>()
    let canNavigate = true
    const reload = vi.fn()
    const softSwitch = vi.fn(() => { started.resolve(undefined); return probe.promise })
    const client = new CollaborationClient(makeTransport({ reload, softSwitch, canNavigate: () => canNavigate }))
    await client.load()
    const switching = client.switchScope({ kind: 'personal', runtimeId: RUNTIME_B })
    await started.promise
    canNavigate = false
    probe.resolve(true)
    await switching
    expect(reload).not.toHaveBeenCalled()
    expect(client.getSnapshot()).toMatchObject({ scopeBusy: false, scopeOffer: { runtimeId: RUNTIME_B } })
    client.dispose()
  })

  it('still protects unsaved drafts before invoking softSwitch', async () => {
    const reload = vi.fn()
    const softSwitch = vi.fn().mockResolvedValue(true)
    const client = new CollaborationClient(makeTransport({ reload, softSwitch, canNavigate: () => false }))
    await client.load()

    await client.switchScope({ kind: 'personal', runtimeId: RUNTIME_B })

    expect(softSwitch).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
    expect(client.getSnapshot().scopeOffer?.runtimeId).toBe(RUNTIME_B)
    client.dispose()
  })

  it('uses the navigation service supplied by the mounted document', async () => {
    const handler = vi.fn().mockResolvedValue(true)
    expect(createBrowserCollaborationTransport().softSwitch).toBeUndefined()
    const transport = createBrowserCollaborationTransport({ softSwitch: handler })
    expect(transport.softSwitch).toBeDefined()
    const result = await transport.softSwitch!({
      destination: `/?dshRuntime=${RUNTIME_B}`,
      runtimeId: RUNTIME_B,
      scope: 'personal',
    })
    expect(result).toBe(true)
    expect(handler).toHaveBeenCalledTimes(1)
  })
})
