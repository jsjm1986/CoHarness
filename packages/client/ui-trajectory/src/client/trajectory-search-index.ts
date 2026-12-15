/** Incremental full-text index for the trajectory ledger. */

import type { TrajectoryTurnModel } from './layout.ts'
import type { TrajectoryCellProps } from './trajectory-record.ts'
import { trajectoryRecordId } from './trajectory-record.ts'
import { TRAJECTORY_PREVIEW_SOURCE_CHARACTERS, trajectoryPreviewText } from './trajectory-preview.ts'
import type { TrajectoryTranslate } from './locales.ts'

interface SearchEntry {
  readonly index: number
  readonly sources: readonly string[]
  readonly text: string
  readonly cell: TrajectoryCellProps
  preview?: string
  literalSource?: string | null
}

function searchableJson(value: unknown): string {
  if (value === undefined) return ''
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}

function sameSources(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function markdownPreview(cell: TrajectoryCellProps): string {
  if (cell.previewMarkdown === undefined) return ''
  const preview = trajectoryPreviewText(cell.previewMarkdown)
  if (cell.text === '') return preview
  return preview === '' ? cell.text : `${cell.text} · ${preview}`
}

function resultPreview(cell: TrajectoryCellProps): string {
  return cell.resultPreviewMarkdown === undefined
    ? cell.result ?? ''
    : trajectoryPreviewText(cell.resultPreviewMarkdown)
}

function recordSources(
  turn: number | null,
  group: string,
  cell: TrajectoryCellProps,
  t: TrajectoryTranslate,
): readonly string[] {
  const blocks = [
    ...(cell.sourceBlocks ?? []),
    ...(cell.outputBlocks ?? []),
  ]
  return [
    turn === null ? 'between turns' : `turn ${turn}`,
    turn === null ? t('section.betweenTurns') : t('turn.label', { turn }),
    group,
    t(cell.kind === 'message' ? 'kind.assistant' : `kind.${cell.kind}`),
    cell.kind,
    cell.kind === 'message' ? 'assistant' : '',
    cell.text,
    cell.previewMarkdown ?? '',
    cell.inputDetail ?? '',
    cell.outputDetail ?? '',
    cell.thinkingDetail ?? '',
    cell.schemaDetail ?? '',
    cell.result ?? '',
    cell.resultPreviewMarkdown ?? '',
    cell.callId ?? '',
    ...blocks.flatMap(block => [
      block.type,
      block.content,
      block.callId ?? '',
      block.toolName ?? '',
      block.attachment?.name ?? '',
    ]),
    searchableJson(cell.messageSource),
    searchableJson(cell.promptDetail),
    searchableJson(cell.previousPromptDetail),
  ]
}

function previewMatches(entry: SearchEntry, term: string): boolean {
  if (entry.preview !== undefined) return entry.preview.includes(term)
  const { cell } = entry
  if (cell.previewMarkdown === undefined && cell.resultPreviewMarkdown === undefined) return false
  if (entry.literalSource === undefined) {
    const source = [cell.previewMarkdown, cell.resultPreviewMarkdown]
      .map(markdown => markdown?.slice(0, TRAJECTORY_PREVIEW_SOURCE_CHARACTERS)).join('\n')
    // ASCII letters and digits in rendered Markdown retain their source order unless a character reference expands.
    entry.literalSource = /^\p{ASCII}*$/u.test(source) && !source.includes('&') ? source.toLowerCase() : null
  }
  if (entry.literalSource !== null) {
    let start = 0
    for (const character of term) {
      if (!/[a-z0-9]/.test(character)) continue
      const found = entry.literalSource.indexOf(character, start)
      if (found < 0) return false
      start = found + 1
    }
  }
  entry.preview = [markdownPreview(cell), resultPreview(cell)].join('\n').toLocaleLowerCase()
  return entry.preview.includes(term)
}

/** Session-view-local index that reparses Markdown only when one record's source changes. */
export class TrajectorySearchIndex {
  private readonly entries = new Map<string, SearchEntry>()
  private turns: readonly TrajectoryTurnModel[] | undefined

  constructor(private readonly t: TrajectoryTranslate) {}

  private update(turns: readonly TrajectoryTurnModel[]): void {
    if (this.turns === turns) return
    const seen = new Set<string>()
    for (const turn of turns) {
      for (const group of turn.groups) {
        for (const cell of group.cells) {
          if (cell.requestOnly === true) continue
          const id = trajectoryRecordId(cell)
          seen.add(id)
          const sources = recordSources(turn.turn, group.title, cell, this.t)
          const previous = this.entries.get(id)
          if (previous !== undefined && sameSources(previous.sources, sources)) {
            if (previous.index !== cell.index) this.entries.set(id, { ...previous, index: cell.index })
          } else {
            const text = sources.join('\n').toLocaleLowerCase()
            this.entries.set(id, { sources, text, index: cell.index, cell })
          }
        }
      }
    }
    for (const id of this.entries.keys()) {
      if (!seen.has(id)) this.entries.delete(id)
    }
    this.turns = turns
  }

  /**
   * Match all terms against the visible rows in a finalized or streaming layout.
   * @param turns - immutable layout slice for this view.
   * @param terms - nonempty lowercase search terms.
   * @returns current ledger indexes in which every term occurs.
   */
  search(turns: readonly TrajectoryTurnModel[], terms: readonly string[]): ReadonlySet<number> {
    this.update(turns)
    const matches = new Set<number>()
    for (const entry of this.entries.values()) {
      if (terms.every(term => entry.text.includes(term) || previewMatches(entry, term))) matches.add(entry.index)
    }
    return matches
  }
}
