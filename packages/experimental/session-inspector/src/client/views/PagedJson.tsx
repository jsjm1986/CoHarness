/** One level of an oversized raw value, with independent pages for fields and string content. */
import { useMemo, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { InspectorObjectValue, type InspectorObjectEntry } from './object-value.ts'
import { RAW_PAGE_SIZE, RAW_STRING_PAGE_SIZE } from './raw-json.ts'
import css from './inspector.module.css'

interface Frame { value: unknown; name: string; page: number }

function textPreview(value: string): string {
  return value.length > RAW_STRING_PAGE_SIZE ? value.slice(0, RAW_STRING_PAGE_SIZE) + '…' : value
}

function describe(value: unknown): InspectorObjectValue {
  return new InspectorObjectValue(typeof value === 'string' ? textPreview(value) : value)
}

function textBoundary(value: string, offset: number): number {
  const unit = value.charCodeAt(offset)
  const previous = value.charCodeAt(offset - 1)
  return unit >= 0xdc00 && unit <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff ? offset + 1 : offset
}

function readPage(frame: Frame) {
  try {
    if (typeof frame.value === 'string') {
      const start = textBoundary(frame.value, frame.page * RAW_STRING_PAGE_SIZE)
      const end = textBoundary(frame.value, (frame.page + 1) * RAW_STRING_PAGE_SIZE)
      return { label: JSON.stringify(frame.value.slice(start, end)), more: end < frame.value.length }
    }
    const display = describe(frame.value)
    const rows: (InspectorObjectEntry & { display: InspectorObjectValue })[] = []
    for (const field of display.entries(true, frame.page * RAW_PAGE_SIZE)) {
      if (rows.length === RAW_PAGE_SIZE) return { label: display.label, rows, more: true }
      rows.push({ ...field, display: describe(field.value) })
    }
    return { label: display.label, rows, more: false }
  } catch (cause) {
    return { error: cause instanceof Error ? cause.message : String(cause) }
  }
}

/**
 * Browse oversized raw data without mounting the contents of sibling branches.
 * @param props - Original raw value and localized navigation labels.
 * @returns One page of the selected branch. Entering a child replaces the parent's rendered rows.
 */
export function PagedJson({ value, name = '$', revision, t }: PropsLocale<'session-inspector'> & {
  readonly value: unknown
  readonly name?: string
  readonly revision?: object
}) {
  const root = useMemo((): Frame => ({ value, name, page: 0 }), [value, name, revision])
  const initial = useMemo(() => ({ root, frame: root, parents: [] as Frame[] }), [root])
  const [position, setPosition] = useState(initial)
  const { frame, parents } = position.root === root ? position : initial
  const parent = parents.at(-1)
  const page = useMemo(() => readPage(frame), [frame])
  const open = (item: unknown, name: string) => {
    setPosition({ root, parents: [...parents, frame], frame: { value: item, name, page: 0 } })
  }
  const turn = (delta: number) => {
    setPosition({ root, parents, frame: { ...frame, page: frame.page + delta } })
  }
  return <div className={css.objectTree}>
    {parent !== undefined && <button type="button" className={css.objectReference}
      onClick={() => { setPosition({ root, parents: parents.slice(0, -1), frame: parent }) }}>{t('object.parent')}</button>}
    <div><strong>{frame.name}: </strong>{page.error === undefined ? page.label : <span role="alert">{page.error}</span>}</div>
    {page.rows !== undefined && <ul>{page.rows.map((field) => {
      const name = textPreview(field.name)
      const circular = field.value !== null && typeof field.value === 'object'
        && (field.value === frame.value || parents.some(item => item.value === field.value))
      const display = field.display
      const inspect = !circular && (display.expandable || typeof field.value === 'string' && field.value.length > RAW_STRING_PAGE_SIZE)
      return <li key={field.key}>
        {field.name === name ? <span>{name}: </span> : <button type="button" className={css.objectReference}
          onClick={() => { open(field.name, t('object.fieldName')) }}>{name}: </button>}
        {inspect ? <button type="button" className={css.objectReference} aria-label={t('object.inspectField', { name })}
          onClick={() => { open(field.value, name) }}>{display.label}</button>
          : field.accessor ? t('object.accessor') : field.absent ? t('object.absent') : circular ? t('object.circular') : display.label}
      </li>
    })}</ul>}
    {frame.page > 0 && <button type="button" className={css.objectReference} onClick={() => { turn(-1) }}>{t('object.previous')}</button>}
    {page.more && <button type="button" className={css.objectReference} onClick={() => { turn(1) }}>{t('object.more')}</button>}
  </div>
}
