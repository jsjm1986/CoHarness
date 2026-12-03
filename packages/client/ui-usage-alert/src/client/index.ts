import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { readApiResponseJson } from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { UsageAlert } from './UsageAlert.tsx'
import { en, zh, NS } from './locales.ts'

/** One durable quota threshold crossing returned by the Gateway account API. */
export interface UsageAlert { metric: 'tokens' | 'company-cost'; threshold: 80 | 100; createdAt: number }
/** Account usage fields required by the shell alert overlay. */
export interface UsageView { month: string; alerts: UsageAlert[] }
/** Apply-side loader injected into the usage-alert presentation component. */
export interface UsageAlertInjected { loadUsage: (signal?: AbortSignal) => Promise<UsageView | null> }

function isUsageAlert(value: unknown): value is UsageAlert {
  if (typeof value !== 'object' || value === null) return false
  const alert = value as Partial<UsageAlert>
  return (alert.metric === 'tokens' || alert.metric === 'company-cost')
    && (alert.threshold === 80 || alert.threshold === 100) && Number.isFinite(alert.createdAt)
}

function isUsageView(value: unknown): value is UsageView {
  if (typeof value !== 'object' || value === null) return false
  const view = value as Partial<UsageView>
  return typeof view.month === 'string' && /^\d{4}-(?:0[1-9]|1[0-2])$/u.test(view.month)
    && Array.isArray(view.alerts) && view.alerts.every(isUsageAlert)
}

export const inject = ['slots', 'locale']
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-usage-alert: dictionaries')
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'usage-alert',
    locale: NS,
    inject: (): UsageAlertInjected => ({
      loadUsage: async (signal) => {
        try {
          const response = await fetch('/account/api/usage', { credentials: 'same-origin', signal: signal ?? null })
          if (!response.ok) return null
          const view = await readApiResponseJson(response)
          return isUsageView(view) ? view : null
        } catch {
          // Advisory usage transport never disrupts the shell.
          return null
        }
      },
    }),
  }, UsageAlert))
}
