import { useState } from 'react'
import { DisclosureRow, IconDataOutline16 } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TurnTokenUsage } from '@deepseek-ai/dsh-token-meter/client'
import type { ComposerBarProps } from '../contract/slots.ts'
import { formatCacheHitPercent, formatExactTokens, formatTokens } from '../contract/token-format.ts'
import css from './TurnUsageDisclosure.module.css'

export interface TurnUsageDisclosureProps {
  usage: TurnTokenUsage
  t: ComposerBarProps['t']
}

function compact(value: number, t: ComposerBarProps['t']): string {
  return t('message.turnUsage.count', { count: formatTokens(value, t) })
}

function exact(value: number, t: ComposerBarProps['t']): string {
  return t('message.turnUsage.count', { count: formatExactTokens(value, t) })
}

/** Compact exact per-turn usage with an opt-in bucket breakdown. */
export function TurnUsageDisclosure({ usage, t }: TurnUsageDisclosureProps) {
  const [open, setOpen] = useState(false)
  const cacheHit = usage.cacheReadTokens === undefined
    ? null
    : formatCacheHitPercent(usage.cacheReadTokens, usage.totalTokens - usage.outputTokens, 1)
  const total = compact(usage.totalTokens, t)
  const summary = cacheHit === null
    ? total
    : t('message.turnUsage.summaryWithCache', { total, percent: cacheHit })
  const routes = usage.routes?.map(route => `${route.provider}/${route.model}`).join(', ') ?? ''
  return (
    <DisclosureRow
      icon={<IconDataOutline16 />}
      title={t('message.turnUsage.title')}
      open={open}
      expandable
      onToggle={() => { setOpen(value => !value) }}
      expandOnRowClick
      keepContentWhenOpen
      collapsedContent={<><span className={css.separator} aria-hidden /><span className={css.summary}>{summary}</span></>}
      className={css.root}
      chevronClassName={css.chevron}
    >
      <dl className={css.details} data-turn-usage-details>
        {routes !== '' && <><dt>{t('message.turnUsage.model')}</dt><dd className={css.route}>{routes}</dd></>}
        <dt>{t('message.turnUsage.input')}</dt><dd>{exact(usage.uncachedInputTokens, t)}</dd>
        {usage.cacheReadTokens !== undefined && <><dt>{t('message.turnUsage.cacheRead')}</dt><dd>{exact(usage.cacheReadTokens, t)}</dd></>}
        {usage.cacheWriteTokens !== undefined && <><dt>{t('message.turnUsage.cacheWrite')}</dt><dd>{exact(usage.cacheWriteTokens, t)}</dd></>}
        <dt>{t('message.turnUsage.output')}</dt>
        <dd>{exact(usage.outputTokens, t)}{usage.reasoningTokens !== undefined && <span className={css.reasoning}>{t('message.turnUsage.reasoning', { tokens: exact(usage.reasoningTokens, t) })}</span>}</dd>
        <dt className={css.totalLabel}>{t('message.turnUsage.total')}</dt><dd className={css.totalValue}>{exact(usage.totalTokens, t)}</dd>
      </dl>
    </DisclosureRow>
  )
}
