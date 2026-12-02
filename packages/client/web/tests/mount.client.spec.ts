// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { mountClient } from '../src/mount.ts'

/** Provide a fake `uiRenderer` from its own plugin fiber so it can be replaced. */
function provideRenderer(ctx: Context, mount: (container: HTMLElement) => () => void) {
  return ctx.plugin({ apply: (scope: Context) => { scope.reflect.provide('uiRenderer', { mount }) } })
}

describe('mountClient', () => {
  it('mounts into the container and unmounts when the tree is disposed', async () => {
    const ctx = new Context()
    const unmount = vi.fn()
    const mount = vi.fn((_container: HTMLElement) => unmount)
    provideRenderer(ctx, mount)
    const container = document.createElement('div')

    await mountClient(ctx, container)

    expect(mount).toHaveBeenCalledExactlyOnceWith(container)
    expect(unmount).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
    expect(unmount).toHaveBeenCalledOnce()
  })

  it('remounts when uiRenderer is replaced', async () => {
    const ctx = new Context()
    const container = document.createElement('div')
    const first = { unmount: vi.fn(), mount: vi.fn(() => first.unmount) }
    const second = { unmount: vi.fn(), mount: vi.fn(() => second.unmount) }

    await mountClient(ctx, container)
    expect(first.mount).not.toHaveBeenCalled()

    const renderer = provideRenderer(ctx, first.mount)
    await vi.waitFor(() => { expect(first.mount).toHaveBeenCalledExactlyOnceWith(container) })

    await renderer.dispose()
    expect(first.unmount).toHaveBeenCalledOnce()

    provideRenderer(ctx, second.mount)
    await vi.waitFor(() => { expect(second.mount).toHaveBeenCalledExactlyOnceWith(container) })
    await ctx.fiber.dispose()
    expect(second.unmount).toHaveBeenCalledOnce()
  })
})

it('cancels the browser idle callback on its owning Window before a replacement starts', async () => {
  let dispatch: (() => void) | undefined
  vi.stubGlobal('requestIdleCallback', (callback: () => void) => { dispatch = callback; return 17 })
  const cancel = vi.fn(function (this: unknown, id: number) { expect(this).toBe(globalThis); expect(id).toBe(17) })
  vi.stubGlobal('cancelIdleCallback', cancel)
  const ctx = new Context()
  const startOptional = vi.fn(async () => {})
  try {
    ctx.reflect.provide('modules', { entries: { startOptional } })
    const renderer = provideRenderer(ctx, () => () => {})
    await mountClient(ctx, document.createElement('div'))
    await renderer.dispose()
    expect(cancel).toHaveBeenCalledOnce()
    dispatch?.()
    expect(startOptional).not.toHaveBeenCalled()
  } finally {
    await ctx.fiber.dispose()
    vi.unstubAllGlobals()
  }
})

it('ignores optional startup completion after the renderer that scheduled it unloads', async () => {
  let dispatch: (() => void) | undefined
  vi.stubGlobal('requestIdleCallback', (callback: () => void) => { dispatch = callback; return 1 })
  vi.stubGlobal('cancelIdleCallback', () => {})
  const pending = Promise.withResolvers<undefined>()
  const ctx = new Context()
  const attribute = 'data-dsh-optional-settled'
  const previous = document.documentElement.getAttribute(attribute)
  document.documentElement.removeAttribute(attribute)
  try {
    ctx.reflect.provide('modules', { entries: { startOptional: () => pending.promise } })
    const renderer = provideRenderer(ctx, () => () => {})
    await mountClient(ctx, document.createElement('div'))
    dispatch?.()
    await renderer.dispose()
    pending.resolve(undefined)
    await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
    expect(document.documentElement.hasAttribute(attribute)).toBe(false)
  } finally {
    pending.resolve(undefined)
    await ctx.fiber.dispose()
    if (previous !== null) document.documentElement.setAttribute(attribute, previous)
    vi.unstubAllGlobals()
  }
})
