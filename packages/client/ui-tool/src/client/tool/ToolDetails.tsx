/** Card-aware output body for the selected Tool call in details. */
import type { ReactNode } from 'react'
import { downloadTextFile, safeDownloadFilename, type ToolCallBlock } from '@deepseek-ai/dsh-client-runtime/client'
import {
  Button, DiffBlock, IconBrowseOutline16, IconDownloadOutline16, ReadBlock, SearchBlock, TerminalBlock, WebBlock,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ToolDetailsProps } from '../contract/slots.ts'
import { ToolDetails as DetailList } from './components/ToolDetails.tsx'
import { detailsCardModel } from './models/details-card-model.ts'
import { diffCardModel } from './models/diff-card-model.ts'
import { imageCardModel } from './models/image-card-model.ts'
import { readCardModel } from './models/read-card-model.ts'
import { searchCardModel } from './models/search-card-model.ts'
import { terminalBlockLabels, terminalCardModel } from './models/terminal-card-model.ts'
import { todoDiffModel } from './models/todo-diff-model.ts'
import { diffBlockLabels, readBlockLabels, searchBlockLabels, webBlockLabels } from './models/primitive-labels.ts'
import { resultText } from './models/tool-call-model.ts'
import { webCardModel } from './models/web-card-model.ts'
import css from './ToolDetails.module.css'

interface ExportableToolOutput {
  readonly text: string
  readonly fileName: string
  readonly mediaType: string
}

function isJsonStructuredText(text: string): boolean {
  const trimmed = text.trim()
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return false
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return typeof parsed === 'object' && parsed !== null
  } catch {
    // Plain text starting with `{` or `[` is not JSON.
    return false
  }
}

function exportableToolOutput(block: ToolCallBlock, hasDiff: boolean): ExportableToolOutput | null {
  if (!('kind' in block)) return null
  const text = resultText(block)
  if (text.trim() === '') return null
  const baseName = `${block.call?.name ?? 'tool'}-output`
  if (hasDiff) {
    return { text, fileName: safeDownloadFilename(baseName, 'tool-output', 'diff'), mediaType: 'text/x-diff; charset=utf-8' }
  }
  if (isJsonStructuredText(text)) {
    return { text, fileName: safeDownloadFilename(baseName, 'tool-output', 'json'), mediaType: 'application/json; charset=utf-8' }
  }
  return { text, fileName: safeDownloadFilename(baseName, 'tool-output', 'txt'), mediaType: 'text/plain; charset=utf-8' }
}

/**
 * Render the selected Tool call's structured output when its presentation
 * intent is known, otherwise preserve the flattened result text.
 * @param props - selected call slice, workspace root, host home, session seat, and locale seat.
 * @returns the details output body.
 */
export function ToolDetails({
  block, cwd, renderMessageImages, useHostDescription, useSession, useCanSaveToDocuments, saveToDocuments, t,
}: Pick<
  ToolDetailsProps,
  'block' | 'cwd' | 'renderMessageImages' | 'useHostDescription' | 'useSession' | 'useCanSaveToDocuments' | 'saveToDocuments' | 't'
>) {
  const home = useHostDescription(description => description?.home)
  const baseline = useSession(snapshot => snapshot.views.get('tool-todo-history')?.get(block.callId))
  const hasMore = useSession(snapshot => snapshot.hasMore)
  const canSaveToDocuments = useCanSaveToDocuments?.(value => value) ?? (saveToDocuments !== undefined)
  const terminal = terminalCardModel(block, cwd)
  const diff = terminal === null ? diffCardModel(block) : null
  const exportable = exportableToolOutput(block, diff !== null)

  const actionBar = exportable === null ? null : (
    <div className={css.exportActions}>
      <Button
        variant="ghost"
        size="sm"
        icon={<IconDownloadOutline16 size={14} />}
        onClick={() => { downloadTextFile(exportable.text, exportable.fileName, exportable.mediaType) }}
      >
        {t('details.downloadOutput')}
      </Button>
      {canSaveToDocuments && saveToDocuments !== undefined && (
        <Button
          variant="ghost"
          size="sm"
          icon={<IconBrowseOutline16 size={14} />}
          onClick={() => {
            saveToDocuments({
              kind: 'text',
              fileName: exportable.fileName,
              mediaType: exportable.mediaType,
              text: exportable.text,
            })
          }}
        >
          {t('details.saveToDocuments')}
        </Button>
      )}
    </div>
  )

  const wrap = (body: ReactNode): ReactNode => actionBar === null ? body : <>{actionBar}{body}</>

  if (terminal !== null) {
    return wrap(
      <>
        {terminal.description !== undefined ? (
          <div className={css.description}>{terminal.description}</div>
        ) : null}
        <TerminalBlock {...terminal.card} labels={terminalBlockLabels(t)} className={css.cardBody} />
      </>,
    )
  }
  const read = readCardModel(block, cwd, home)
  if (read !== null) return wrap(<ReadBlock {...read} labels={readBlockLabels(t)} className={css.read} />)
  // The details owner supplies the same slot-backed renderer the chat row
  // receives; an image without it still shows its label and envelope text.
  const image = imageCardModel(block, cwd, home)
  if (image !== null) {
    return wrap(
      <>
        <div className={css.imageLabel}>{image.label}</div>
        {renderMessageImages?.({ images: image.images, align: 'start' })}
        <pre className={css.code}>{image.text}</pre>
      </>,
    )
  }
  if (diff !== null) return wrap(<DiffBlock {...diff.card} labels={diffBlockLabels(t)} className={css.cardBody} />)
  const search = searchCardModel(block)
  if (search !== null) {
    return wrap(
      <>
        <SearchBlock {...search.card} labels={searchBlockLabels(t)} className={css.cardBody} />
        {search.recovery !== undefined ? <div className={css.recovery}>{search.recovery}</div> : null}
      </>,
    )
  }
  const web = webCardModel(block)
  if (web !== null) {
    const body = 'kind' in block ? resultText(block) : ''
    return wrap(
      <>
        <WebBlock {...web} labels={webBlockLabels(t)} className={css.web} />
        {body !== '' ? <pre className={css.code}>{body}</pre> : null}
      </>,
    )
  }
  if (!('kind' in block)) return <div className={css.empty}>{t('details.running')}</div>
  // Recorded entity lists, receipts, and report fields share the compact
  // detail body the keyed chat rows render; todo_write adds its
  // recorded-list diff against the preceding durable write.
  const details = todoDiffModel(block, baseline, hasMore, t)?.details
    ?? detailsCardModel(block, t, document.documentElement.lang)
  if (details !== null) return wrap(<DetailList model={details} t={t} />)
  return wrap(
    <pre className={css.code} data-error={block.isError || undefined}>
      {resultText(block)}
    </pre>,
  )
}
