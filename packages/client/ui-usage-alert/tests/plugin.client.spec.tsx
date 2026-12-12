// @vitest-environment jsdom

import { Context } from '@deepseek-ai/cordis'
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { SlotRegistry } from '@deepseek-ai/dsh-client-runtime/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { UsageAlert } from '../src/client/UsageAlert.tsx'
import { apply, inject, type UsageAlertInjected, type UsageView } from '../src/client/index.ts'
import { zh } from '../src/client/locales.ts'

// Keep the real hooks and expose a configurable namespace for the setter probe.
vi.mock('react', async importOriginal => ({ ...await importOriginal<typeof import('react')>() }))

const t = makeTranslate(zh)
import { apply as nodeApply } from '../src/index.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

async function bench() {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  ctx.provide('locale', { register: () => () => {} })
  ctx.slots.register({
    name: 'root',
    children: { 'shell.overlay': { kind: 'list', scope: 'global' } },
  } as never, (() => null) as never)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  const entry = ctx.slots.entries('shell.overlay')[0]
  if (entry === undefined) throw new Error('usage alert slot entry was not registered')
  return {
    ctx,
    fiber,
    face: (entry.inject as unknown as (() => UsageAlertInjected) | undefined)?.(),
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

const kit = {
  t,
  useSessions: (() => { throw new Error('unused by usage alert') }) as never,
  useWorkspaces: (() => { throw new Error('unused by usage alert') }) as never,
  usePanelInfo: (() => { throw new Error('unused by usage alert') }) as never,
  useRemoteAccess: () => true,
}

describe('usage alert browser plugin', () => {
  it('registers one overlay entry and removes it with the plugin fiber', async () => {
    const b = await bench()
    expect(b.face?.loadUsage).toBeTypeOf('function')
    expect(b.ctx.slots.entries('shell.overlay')).toHaveLength(1)

    await b.fiber.dispose()

    expect(b.ctx.slots.entries('shell.overlay')).toHaveLength(0)
  })

  it('loads the authenticated same-origin account summary', async () => {
    const view: UsageView = { month: '2026-08', alerts: [
      { metric: 'tokens', threshold: 80, createdAt: 10 }, { metric: 'company-cost', threshold: 100, createdAt: 12 },
    ] }
    const fetchCall = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(view) })
    vi.stubGlobal('fetch', fetchCall)
    const b = await bench()

    await expect(b.face?.loadUsage()).resolves.toEqual(view)
    expect(fetchCall).toHaveBeenCalledWith('/account/api/usage', { credentials: 'same-origin', signal: null })
  })

  it.each([
    null, {}, { alerts: [] }, { month: '2026-00', alerts: [] }, { month: '2026-13', alerts: [] }, { month: '2026-08', alerts: null },
    ...[null, { metric: 'unknown', threshold: 80, createdAt: 1 }, { metric: 'tokens', threshold: 50, createdAt: 1 },
      { metric: 'tokens', threshold: 100, createdAt: 'yesterday' }].map(alert => ({ month: '2026-08', alerts: [alert] })),
  ])('omits malformed usage advisories from the authenticated overlay (%#)', async (body) => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(body)))
    const b = await bench()
    await expect(b.face?.loadUsage()).resolves.toBeNull()
    await b.fiber.dispose()
  })

  it('keeps non-success and failed advisory reads out of the shell', async () => {
    const fetchCall = vi.fn()
      .mockResolvedValueOnce({ ok: false })
      .mockRejectedValueOnce(new Error('offline'))
    vi.stubGlobal('fetch', fetchCall)
    const b = await bench()

    await expect(b.face?.loadUsage()).resolves.toBeNull()
    await expect(b.face?.loadUsage()).resolves.toBeNull()
  })

  it('the node half applies without host-side behavior', () => {
    expect(() => { nodeApply() }).not.toThrow()
  })
})

describe('UsageAlert', () => {
  it('renders nothing before data arrives or when no crossing exists', async () => {
    const pending = deferred<UsageView | null>()
    const view = render(<UsageAlert {...kit} loadUsage={() => pending.promise} />)
    expect(view.container.firstChild).toBeNull()

    await act(async () => { pending.resolve({ month: '2026-08', alerts: [] }) })
    expect(view.container.firstChild).toBeNull()
  })

  it('renders token and company-cost crossings supplied by the gateway', async () => {
    render(<UsageAlert {...kit} loadUsage={() => Promise.resolve({
      month: '2026-08',
      alerts: [
        { metric: 'tokens', threshold: 80, createdAt: 1 },
        { metric: 'company-cost', threshold: 100, createdAt: 2 },
      ],
    })} />)

    await waitFor(() => { expect(screen.getAllByRole('status')).toHaveLength(2) })
    expect(screen.getByText(/本月 Token 用量已达到额度的 80%/)).toBeTruthy()
    expect(screen.getByText(/本月公司模型成本已达到额度的 100%/)).toBeTruthy()
  })

  it('cancels the authenticated request when its mounted overlay is removed', async () => {
    const pending = deferred<Response>()
    const fetchCall = vi.fn<typeof fetch>(() => pending.promise)
    vi.stubGlobal('fetch', fetchCall)
    const b = await bench()
    const view = render(<UsageAlert {...kit} loadUsage={b.face!.loadUsage} />)
    const signal = fetchCall.mock.calls[0]?.[1]?.signal
    expect(signal?.aborted).toBe(false)
    view.unmount()
    expect(signal?.aborted).toBe(true)
    await act(async () => { pending.resolve(Response.json({ month: '2026-08', alerts: [] })) })
    await b.fiber.dispose()
  })

  it.each([false, true])('publishes a late response only to a mounted alert (unmounted = %s)', async (unmounted) => {
    const pending = deferred<UsageView | null>()
    const useState = React.useState
    const publish = vi.fn()
    const state = vi.spyOn(React, 'useState').mockImplementationOnce(() => {
      const [value, update] = useState<unknown>(null)
      return [value, (next: unknown) => { publish(next); update(next) }]
    })
    try {
      const view = render(<UsageAlert {...kit} loadUsage={() => pending.promise} />)
      if (unmounted) view.unmount()
      const result: UsageView = { month: '2026-08', alerts: [{ metric: 'tokens', threshold: 80, createdAt: 1 }] }
      await act(async () => { pending.resolve(result) })
      if (unmounted) expect(publish).not.toHaveBeenCalled()
      else expect(publish).toHaveBeenCalledExactlyOnceWith(result)
    } finally { state.mockRestore() }
  })
})
