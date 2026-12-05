/**
 * Application mount through a dependency fiber, so replacing `uiRenderer`
 * remounts the application. Shared by `AppWebEntry` and the test carrier.
 * @module @deepseek-ai/dsh-client-web/src/mount
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-modules/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'

/**
 * Mount the UI renderer into `container` through a dependency fiber on
 * `uiRenderer`: the mount effect installs when the service is provided and
 * reinstalls when it is replaced. The same fiber schedules optional
 * entries in a later browser task and cancels dispatch if disposed first.
 * @param ctx - booted root Context.
 * @param container - application mount point.
 * @returns resolves once the dependency fiber exists; with `uiRenderer`
 * already provided (as after `bootClient`) the mount effect is installed by
 * then, otherwise it installs when the service arrives. Settlement of the
 * optional-entry startup, including per-entry failures, sets the document's
 * `data-dsh-optional-settled` attribute for boot diagnostics.
 */
export async function mountClient(ctx: Context, container: HTMLElement): Promise<void> {
  const mounted = ctx.inject(['uiRenderer'], (scope) => {
    scope.effect(() => scope.uiRenderer.mount(container), 'web boot: application mount')
    const entries = ctx.get('modules')?.entries
    if (entries !== undefined) {
      scope.effect(() => {
        let active = true
        const start = (): void => {
          if (!active) return
          void entries.startOptional().catch((error: unknown) => { ctx.logger.warn(error) })
            .finally(() => { if (active) document.documentElement.dataset.dshOptionalSettled = '' })
        }
        const idle = (globalThis as {
          requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number
          cancelIdleCallback?: (handle: number) => void
        })
        if (typeof idle.requestIdleCallback === 'function' && typeof idle.cancelIdleCallback === 'function') {
          const cancel = idle.cancelIdleCallback.bind(idle)
          const handle = idle.requestIdleCallback(start, { timeout: 400 })
          return () => { active = false; cancel(handle) }
        }
        const timer = setTimeout(start, 0)
        return () => { active = false; clearTimeout(timer) }
      }, 'web boot: optional entries after renderer mount')
    }
  })
  await mounted
}
