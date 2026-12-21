// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-runtime/client'
import { usePinnedBrowserLanguages } from '@deepseek-ai/dsh-client-test-runtime'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { apply as hostApply } from '../src/index.ts'
import { apply, inject, type MessageReply } from '../src/client/index.ts'
import { MessagingSettings, type MessagingSettingsInjected } from '../src/client/MessagingSettings.tsx'
import { zh } from '../src/client/locales.ts'

usePinnedBrowserLanguages('zh-CN')
afterEach(cleanup)

const settings = { enabled: true, crossProject: false, collaborators: false }
const ok = (fields: Partial<MessageReply> = {}) => ({ ok: true as const, value: { settings, ...fields } })
const failure = { ok: false as const, error: 'private carrier details' }
type Result = ReturnType<typeof ok> | typeof failure
const api = () => vi.fn<(input: unknown) => Promise<Result>>()
const pageSlot = 'settings.section'
const btn = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })

function isMessagingSettings(value: object | undefined): value is MessagingSettingsInjected {
  return !!value && 'read' in value && typeof value.read === 'function' && 'save' in value && typeof value.save === 'function'
}

async function boot() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SlotRegistry).await()
  const slots = ctx.get('slots') as SlotRegistry
  const locale = new LocaleRuntime(ctx)
  ctx.provide('locale', locale)
  const base = api()
  const remote = { threadMessages: { request: base } }
  ctx.provide('remote', remote as never)
  ctx.provide('remote.threadMessages', remote.threadMessages as never)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  slots.register({ name: 'root', children: { [pageSlot]: { kind: 'list', scope: 'root' } } } as never, () => null)
  await vi.waitFor(() => { expect(slots.entries(pageSlot)).toHaveLength(1) })
  const t = locale.bind('threadMessaging')
  function page() {
    const entry = slots.entries(pageSlot)[0]!
    const face = entry.inject?.()
    if (!isMessagingSettings(face)) throw new Error('Missing messaging settings callbacks')
    return <MessagingSettings {...{ ...face, t } as ComponentProps<typeof MessagingSettings>} />
  }
  return { slots, base, page }
}

describe('cross-chat messaging', () => {
  it('registers only a lazy account settings section', async () => {
    expect(hostApply).not.toThrow()
    const { slots, base } = await boot()
    expect(slots.entries(pageSlot)[0]?.component).toBe(MessagingSettings)
    expect(resolveSlotLabel(slots.entries(pageSlot)[0]!.options.label)).toBe('跨对话通信')
    expect(base).not.toHaveBeenCalled()
  })

  it('reads and writes individual account permissions without overwriting the other flags', async () => {
    const b = await boot()
    const write = Promise.withResolvers<Result>()
    const wider = { ...settings, crossProject: true }
    const all = { ...wider, collaborators: true }
    b.base.mockResolvedValueOnce(ok({})).mockReturnValueOnce(write.promise)
      .mockResolvedValueOnce(ok({ settings: all })).mockResolvedValueOnce(ok({ settings: { ...all, enabled: false } }))
    const toggle = (name: string) => screen.getByRole<HTMLButtonElement>('switch', { name })
    render(b.page())
    expect(b.base).toHaveBeenCalledWith({ action: 'settings' })
    expect(screen.getByText(zh.loading)).toBeTruthy()
    await screen.findByRole('switch', { name: zh.enabled })
    fireEvent.click(toggle(zh.crossProject))
    expect(b.base).toHaveBeenLastCalledWith({ action: 'configure', field: 'crossProject', value: true })
    expect(toggle(zh.enabled).disabled).toBe(true)
    expect(toggle(zh.crossProject).getAttribute('aria-checked')).toBe('false')
    await act(async () => { write.resolve(ok({ settings: wider })) })
    fireEvent.click(toggle(zh.collaborators))
    await waitFor(() => { expect(toggle(zh.collaborators).getAttribute('aria-checked')).toBe('true') })
    expect(b.base).toHaveBeenLastCalledWith({ action: 'configure', field: 'collaborators', value: true })
    fireEvent.click(toggle(zh.enabled))
    await waitFor(() => { expect(toggle(zh.enabled).getAttribute('aria-checked')).toBe('false') })
    expect(b.base).toHaveBeenLastCalledWith({ action: 'configure', field: 'enabled', value: false })
  })

  it('reloads effective permissions after a read or unconfirmed write', async () => {
    const b = await boot()
    b.base.mockResolvedValueOnce(failure).mockResolvedValueOnce(ok({})).mockResolvedValueOnce(failure)
      .mockResolvedValueOnce(ok({ settings: { ...settings, collaborators: true } }))
    render(b.page())
    expect(await screen.findByText(zh.readFailed)).toBeTruthy()
    fireEvent.click(btn(zh.retry))
    fireEvent.click(await screen.findByRole('switch', { name: zh.collaborators }))
    expect(await screen.findByText(zh.saveFailed)).toBeTruthy()
    expect(screen.queryByRole('switch')).toBeNull()
    fireEvent.click(btn(zh.reload))
    expect((await screen.findByRole('switch', { name: zh.collaborators })).getAttribute('aria-checked')).toBe('true')
    expect(b.base).toHaveBeenLastCalledWith({ action: 'settings' })
  })

  it('ignores success and error replies from closed Settings sections', async () => {
    const b = await boot()
    const first = Promise.withResolvers<Result>()
    const second = Promise.withResolvers<Result>()
    b.base.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockResolvedValueOnce(ok({}))
    render(b.page()).unmount()
    render(b.page()).unmount()
    render(b.page())
    const master = await screen.findByRole('switch', { name: zh.enabled })
    await act(async () => {
      first.resolve(ok({ settings: { ...settings, enabled: false } }))
      second.resolve(failure)
    })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(master.getAttribute('aria-checked')).toBe('true')
  })
})
