// GenericToolCard: the default tool row — classifies the tool into a visual
// variant and renders the summary row. Supplied by the Tool call tree as the
// keyed atomic-view slot's render-site fallback (an
// unregistered tool name lands here); registrants may also compose it as a
// base, feeding the same owner payload through.

import type { ReactNode } from 'react'
import {
  IconApiOutline14, IconBrowseOutline16, IconCodeOutline16, IconEditOutline16, IconSearchOutline16, IconSparkle16,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ToolCallOwnerProps, ToolTreeProps } from '../../contract/slots.ts'
import { readCardModel } from '../models/read-card-model.ts'
import { diffCardModel } from '../models/diff-card-model.ts'
import { searchCardModel } from '../models/search-card-model.ts'
import { terminalCardModel, terminalFailed } from '../models/terminal-card-model.ts'
import { webCardModel } from '../models/web-card-model.ts'
import { toolRowModel, type ToolRowVariant } from '../models/tool-call-model.ts'
import { localizeAutoReviewDenial } from '../models/auto-review-denial.ts'
import { ToolRow } from '../components/ToolRow.tsx'

/** Variant leading icons (figma table); all glyphs render at 14 inside the 16px leading box. */
const VARIANT_ICONS: Record<ToolRowVariant, ReactNode> = {
  search: <IconSearchOutline16 size={14} />,
  read: <IconBrowseOutline16 size={14} />,
  bash: <IconApiOutline14 size={14} />,
  write: <IconEditOutline16 size={14} />,
  edit: <IconEditOutline16 size={14} />,
  code: <IconCodeOutline16 size={14} />,
  others: <IconSparkle16 size={14} />,
}

/** Card props: the owner payload plus the render site's locale seat (plain prop). */
export type GenericToolCardProps = ToolCallOwnerProps & {
  t: ToolTreeProps['t']
}

function chatReceipt(meta: unknown, t: ToolTreeProps['t']): string | undefined {
  if (!meta || typeof meta !== 'object' || !('round' in meta) || typeof meta.round !== 'number'
    || !('limit' in meta)) return
  const { round, limit } = meta
  if (limit === 'unlimited') return t('thread.unlimited', { round })
  if (typeof limit !== 'number') return
  const status = t('thread.receipt', { round, limit, remaining: limit - round })
  return 'stopAtLimit' in meta && meta.stopAtLimit === true ? status + '\n' + t('thread.stopAtLimit') : status
}

function chatSummary(meta: unknown, summary: string, t: ToolTreeProps['t']) {
  if (meta && typeof meta === 'object') {
    if ('selected' in meta && meta.selected === true) return t('thread.selected')
    if ('namedTitle' in meta && typeof meta.namedTitle === 'string') return meta.namedTitle
  }
  if (!summary) return t('thread.namedChat')
  if (summary.startsWith('reply:ask:')) return t('thread.followUp')
  if (summary.startsWith('reply:')) return t('thread.reply')
  return summary.replace(/^(?:chat|queue):/u, '')
}

export function GenericToolCard({ useDisclosure, toolName, block, cwd, home, openFile, openDetails, inspect, t }: GenericToolCardProps) {
  const model = toolRowModel(toolName, block, cwd, home)
  const chat = toolName === 'send_thread_message'
  const stopped = 'kind' in block && block.isError && block.error?.code === 'ABORTED'
    ? t('row.stopped') : undefined
  const invalid = chat && 'kind' in block && block.isError && block.error?.code === 'INVALID_ARGS'
    ? t('thread.checkRequest') : undefined
  const meta = chat && 'kind' in block && !block.isError ? block.meta : undefined
  const finding = meta && typeof meta === 'object' && 'finding' in meta && meta.finding === true
  const summary = finding ? '' : chat ? chatSummary(meta, model.summary, t) : model.summary
  const receipt = finding ? t('thread.review') : chatReceipt(meta, t)
  const terminal = terminalCardModel(block, cwd)
  const read = readCardModel(block, cwd, home)
  const diff = diffCardModel(block)
  const search = searchCardModel(block)
  const web = webCardModel(block)
  // A failing exit status is the terminal card's own error signal (the call
  // itself settles isError:false), surfaced as the row's red state dot.
  const state = model.state === 'ok' && terminal !== null && terminalFailed(terminal)
    ? 'error'
    : model.state
  const singleFile = model.filePath !== undefined
  const autoReview = model.autoReviewDenial === null
    ? null
    : localizeAutoReviewDenial(model.autoReviewDenial, t)
  return (
    <ToolRow
      useDisclosure={useDisclosure}
      t={t}
      variant={model.variant}
      toolName={toolName}
      icon={VARIANT_ICONS[model.variant]}
      title={finding ? t('thread.find') : t(model.titleKey)}
      // A terminal presenter's description is the contract's above-card text, so
      // it outranks the args-derived summary here exactly as it does in BashRow;
      // a search result view's replacement title outranks it the same way.
      summary={terminal?.description ?? search?.title ?? summary}
      // Single-file tools never expose an args body — the path link is the only
      // args interaction. A card is not an args body: a read/write/edit row is
      // single-file AND carries a card, so the card expands under the path link.
      // An Auto denial suppresses the args body the same way: the call never
      // executed, so its input is not evidence of anything the agent did.
      bodyRaw={singleFile || autoReview !== null ? null : model.bodyRaw}
      output={autoReview?.output ?? stopped ?? invalid ?? receipt ?? model.output}
      errorSummary={autoReview?.summary ?? stopped ?? invalid ?? model.errorSummary}
      terminal={terminal}
      diff={diff}
      read={read}
      search={search}
      web={web}
      state={state}
      filePath={model.filePath}
      onOpenFile={singleFile ? openFile : undefined}
      openDetails={openDetails}
      inspect={inspect}
    />
  )
}
