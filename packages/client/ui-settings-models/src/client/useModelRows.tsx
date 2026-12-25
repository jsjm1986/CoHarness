/** Model order and the UI state that must move with each draft. */
import { useState } from 'react'
import type { DragEvent, HTMLAttributes, ReactNode } from 'react'
import { IconChevronDownOutline14, IconChevronUpOutline14 } from '@deepseek-ai/dsh-client-ui-primitives'
import type { en } from './locales.ts'
import styles from './ModelsSection.module.css'

interface Row {
  key: number
  expanded: boolean
  editing: ReadonlyMap<string, string>
}

interface ModelRows {
  rows: Row[]
  toggle: (index: number) => void
  edit: (index: number, field: string, value: string | undefined) => void
  remove: (index: number) => void
  reset: () => void
  dropTarget: (index: number) => HTMLAttributes<HTMLDivElement>
  controls: (index: number) => ReactNode
}

/** Move a model by insertion so the other model ids and positions remain paired. */
function moved<T>(entries: readonly T[], from: number, to: number): T[] {
  const order = [...entries]
  const item = order.splice(from, 1)
  order.splice(to, 0, ...item)
  return order
}

/**
 * Keep disclosure, unfinished capacity text and React identity associated with one model while sorting.
 * @param models - models in the order that will be written.
 * @param onChange - replace the complete list after a move or removal.
 * @param disabled - refuse editing, including a drop begun before a save.
 * @param t - localized names for keyboard and pointer controls.
 * @returns per-row editing state and controls scoped to this provider editor.
 */
export function useModelRows<Model>(
  models: readonly Model[],
  onChange: (models: Model[]) => void,
  disabled: boolean | undefined,
  t: (key: keyof typeof en) => string,
): ModelRows {
  const [stored, setRows] = useState<Row[]>([])
  const [drag, setDrag] = useState<number>()
  const rows = stored.slice(0, models.length)
  let next = Math.max(-1, ...stored.map(row => row.key)) + 1
  while (rows.length < models.length) rows.push({ key: next++, expanded: false, editing: new Map() })
  if (rows.length !== stored.length) setRows(rows)
  const move = (from: number, to: number): void => {
    if (disabled || from < 0 || from === to || to < 0 || to >= rows.length) return
    setRows(moved(rows, from, to))
    onChange(moved(models, from, to))
  }
  const end = (): void => { setDrag(undefined) }
  const source = rows.findIndex(row => row.key === drag)
  return {
    rows,
    toggle(index) {
      setRows(rows.map((row, at) => at === index ? { ...row, expanded: !row.expanded } : row))
    },
    edit(index, field, value) {
      setRows(current => current.map((row, at) => {
        if (at !== index) return row
        const editing = new Map(row.editing)
        if (value === undefined) editing.delete(field)
        else editing.set(field, value)
        return { ...row, editing }
      }))
    },
    remove(index) {
      end()
      setRows(rows.filter((_row, at) => at !== index))
      onChange(models.filter((_model, at) => at !== index))
    },
    reset() { setRows([]); end() },
    dropTarget(index) {
      if (disabled || source < 0) return {}
      return {
        onDragOver: (event) => { event.preventDefault() },
        onDrop(event: DragEvent<HTMLDivElement>) {
          event.preventDefault()
          const { top, height } = event.currentTarget.getBoundingClientRect()
          const insertion = index + (event.clientY < top + height / 2 ? 0 : 1)
          move(source, insertion > source ? insertion - 1 : insertion)
          end()
        },
      }
    },
    controls(index) {
      if (rows.length < 2) return null
      return <div
        className={styles['modelOrder']}
        draggable={!disabled && !rows[index]?.expanded}
        onDragStart={(event) => {
          if (disabled || rows[index]?.expanded) {
            event.preventDefault()
            return
          }
          setDrag(rows[index]?.key)
          event.dataTransfer.effectAllowed = 'move'
        }}
        onDragEnd={end}
      >
        {([-1, 1] as const).map((offset) => {
          const label = t(offset < 0 ? 'moveModelUp' : 'moveModelDown')
          return <button
            key={offset}
            type="button"
            className={styles['iconButton']}
            aria-label={label + ' ' + String(index + 1)}
            title={label}
            disabled={disabled || index + offset < 0 || index + offset >= rows.length}
            onClick={() => { move(index, index + offset) }}
          >
            {offset < 0 ? <IconChevronUpOutline14 /> : <IconChevronDownOutline14 />}
          </button>
        })}
      </div>
    },
  }
}
