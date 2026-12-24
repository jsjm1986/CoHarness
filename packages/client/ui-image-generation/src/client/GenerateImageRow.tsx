/** Transcript row of one `generate_image` call: progress, the finished image, or the reason it failed. */
import { useState } from 'react'
import { DisclosureRow, IconSparkle16, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import type { PropsLocale, PropsStore } from '@deepseek-ai/dsh-client-ui-slots'
import { GeneratedImage, type GeneratedImageActions } from './GeneratedImage.tsx'
import type { createShownCallsStore } from './turn-images.ts'
import css from './GeneratedImage.module.css'

/** Full props of the row. */
export type GenerateImageRowProps = ToolCallViewProps & PropsLocale<'imageGeneration'> & GeneratedImageActions
  & PropsStore<ReturnType<typeof createShownCallsStore>>

/* v8 ignore next -- Non-expandable rows never invoke DisclosureRow's required toggle callback. */
const noop = (): void => undefined

/** The prompt of a call whose arguments are complete JSON. */
function promptOf(raw: string): string {
  try {
    const args: unknown = JSON.parse(raw)
    return typeof args === 'object' && args !== null && 'prompt' in args && typeof args.prompt === 'string' ? args.prompt : ''
  } catch { return '' } // Arguments of an interrupted call can be truncated JSON.
}

/** Text fields of the persisted presentation metadata; older or foreign records may lack any of them. */
function factsOf(meta: unknown): { model?: string; path?: string; saveError?: string } {
  if (typeof meta !== 'object' || meta === null) return {}
  return Object.fromEntries(Object.entries(meta).filter(([, value]) => typeof value === 'string'))
}

/**
 * Render one call. A finished image is open until the Turn's reply shows it.
 * @param props - tool call, session image actions, and copy.
 * @returns the call's row.
 */
export function GenerateImageRow(props: GenerateImageRowProps) {
  const { callId, block, phase, t, useStore, loadImage, saveToDocuments } = props
  const shown = useStore(state => state.calls[callId] === true)
  const [toggled, setToggled] = useState<boolean>()
  if (phase === 'preparing') {
    return <div data-tool="generate_image" data-state="preparing">
      <DisclosureRow title={t('row.title')} icon={<IconSparkle16 size={14} />} open={false} expandable={false} onToggle={noop} running />
    </div>
  }
  const settled = 'kind' in block
  const state = !settled ? 'running' : block.error?.code === 'interrupted' ? 'stopped' : block.isError ? 'failed' : 'done'
  const prompt = promptOf((settled ? block.call?.argsRaw : block.argsRaw) ?? '')
  const images = settled && state === 'done' ? block.content.flatMap(item => item.type === 'image' ? [item.attachment] : []) : []
  const error = state === 'failed' && settled ? block.content.flatMap(item => item.type === 'text' ? [item.text] : []).join('\n') : ''
  const facts = factsOf(settled ? block.meta : undefined)
  const expandable = images.length > 0 || error !== ''
  const open = expandable && (toggled ?? !shown)
  return <div data-tool="generate_image" data-state={state}>
    <DisclosureRow
      title={t('row.title')}
      icon={<StateDot state={state === 'running' ? 'ongoing' : state === 'done' ? 'done' : state === 'stopped' ? 'warning' : 'error'} />}
      open={open} expandable={expandable} expandOnRowClick keepContentWhenOpen running={state === 'running'}
      onToggle={() => { setToggled(!open) }}
      collapsedContent={<span className={css.summary}><span>{t(`row.${state}`)}</span><span className={css.prompt} title={prompt}>{prompt}</span></span>}
    >
      <div className={css.body}>
        {images.map(attachment => <GeneratedImage key={attachment.attachmentId} attachment={attachment}
          loadImage={loadImage} saveToDocuments={saveToDocuments} t={t} />)}
        {error !== '' && <p className={css.error}>{error}</p>}
        {facts.model !== undefined && <p className={css.facts}>{t('row.model', { model: facts.model })}</p>}
        {facts.path !== undefined && <p className={css.facts}>{t('row.saved', { path: facts.path })}</p>}
        {facts.saveError !== undefined && <p className={css.facts}>{t('row.saveFailed', { message: facts.saveError })}</p>}
      </div>
    </DisclosureRow>
  </div>
}
