/** One level of an oversized raw value, with independent pages for fields and string content. */
import { useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { InspectorObjectValue, type InspectorObjectEntry } from './object-value.ts'
import { RAW_PAGE_SIZE, RAW_STRING_PAGE_SIZE } from './raw-json.ts'
import css from './inspector.module.css'

interface Frame { value: unknown; name: string | null; page: number }

/**
 * Abbreviate a string for a field or path while keeping its last character intact.
 * @param value - Original field text.
 * @returns The first text page with an ellipsis when more text remains.
 */
export function textPreview(value: string): string {
  if (value.length <= RAW_STRING_PAGE_SIZE) return value
  const end = textBoundary(value, RAW_STRING_PAGE_SIZE)
  return end < value.length ? value.slice(0, end) + '…' : value
}

function describe(value: unknown): InspectorObjectValue {
  return new InspectorObjectValue(typeof value === 'string' ? textPreview(value) : value)
}

function textBoundary(value: string, offset: number): number {
  const unit = value.charCodeAt(offset)
  const previous = value.charCodeAt(offset - 1)
  return unit >= 0xdc00 && unit <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff ? offset + 1 : offset
}

interface FieldPage {
  label: string
  rows: (InspectorObjectEntry & { display: InspectorObjectValue })[]
  more: boolean
}

interface InspectionPage {
  readonly label?: string
  readonly rows?: FieldPage['rows']
  readonly more?: boolean
  readonly error?: string
}

class FieldPages {
  private cached?: { page: number; content: FieldPage }
  private cursor?: { page: number; entries: IterableIterator<InspectorObjectEntry>; next: IteratorResult<InspectorObjectEntry> }

  constructor(private readonly value: unknown) {}

  read(page: number): FieldPage {
    if (this.cached?.page === page) return this.cached.content
    const display = describe(this.value)
    if (this.cursor?.page !== page) {
      const entries = display.entries(true, page * RAW_PAGE_SIZE)
      this.cursor = { page, entries, next: entries.next() }
    }
    const cursor = this.cursor
    const rows: FieldPage['rows'] = []
    while (!cursor.next.done && rows.length < RAW_PAGE_SIZE) {
      const field = cursor.next.value
      rows.push({ ...field, display: describe(field.value) })
      cursor.next = cursor.entries.next()
    }
    cursor.page++
    const content = { label: display.label, rows, more: !cursor.next.done }
    this.cached = { page, content }
    return content
  }
}

function readPage(frame: Frame, fields: FieldPages): InspectionPage {
  try {
    if (typeof frame.value === 'string') {
      const start = textBoundary(frame.value, frame.page * RAW_STRING_PAGE_SIZE)
      const end = textBoundary(frame.value, (frame.page + 1) * RAW_STRING_PAGE_SIZE)
      return { label: JSON.stringify(frame.value.slice(start, end)), more: end < frame.value.length }
    }
    return fields.read(frame.page)
  } catch (cause) {
    return { error: cause instanceof Error ? cause.message : String(cause) }
  }
}

/**
 * Display the field name with access to any text beyond its first page.
 * @param name - Original field name.
 * @param inspect - Open the complete name.
 * @param className - Optional style for a static label.
 * @returns A static label or a button showing the first text page.
 */
export function fieldNameLabel(name: string, inspect: (name: string) => void, className?: string) {
  const label = textPreview(name)
  if (label === name) return <span className={className}>{name}: </span>
  return <button type="button" className={css.objectReference} onClick={() => { inspect(name) }}>{label}: </button>
}

/**
 * Browse oversized raw data without mounting the contents of sibling branches.
 * When a keyboard page turn removes its button, focus moves to the new page label.
 * @param props - Original raw value and localized navigation labels.
 * @returns One page of the selected branch. Entering a child replaces the parent's rendered rows.
 */
export function PagedJson({ value, name = '$', revision, t }: PropsLocale<'session-inspector'> & {
  readonly value: unknown
  /** Literal heading, or null to show the field-name heading in the current locale. */
  readonly name?: Frame['name']
  readonly revision?: object
}) {
  const root = useMemo((): Frame => ({ value, name, page: 0 }), [value, name, revision])
  const initial = useMemo(() => ({ root, frame: root, parents: [] as Frame[] }), [root])
  const [position, setPosition] = useState(initial)
  const current = position.root === root ? position : initial
  if (current !== position) setPosition(current)
  const { frame, parents } = current
  const parent = parents.at(-1)
  const fields = useMemo(() => new FieldPages(frame.value), [frame.value, revision])
  const page = useMemo(() => readPage(frame, fields), [frame, fields])
  const open = (item: unknown, name: Frame['name']) => {
    setPosition({ root, parents: [...parents, frame], frame: { value: item, name, page: 0 } })
  }
  const inspectName = (name: string) => { open(name, null) }
  const pageLabel = useRef<HTMLDivElement>(null)
  const turnFrom = useRef<HTMLButtonElement | null>(null)
  useLayoutEffect(() => {
    const button = turnFrom.current
    turnFrom.current = null
    if (button && !button.isConnected) pageLabel.current?.focus()
  }, [frame])
  const turn = (delta: number, event: MouseEvent<HTMLButtonElement>) => {
    const button = event.currentTarget
    turnFrom.current = event.detail === 0 && button.ownerDocument.activeElement === button ? button : null
    setPosition({ root, parents, frame: { ...frame, page: frame.page + delta } })
  }
  return <div className={css.objectTree}>
    {parent !== undefined && <button type="button" className={css.objectReference}
      onClick={() => { setPosition({ root, parents: parents.slice(0, -1), frame: parent }) }}>{t('object.parent')}</button>}
    <div ref={pageLabel} tabIndex={-1}><strong>{fieldNameLabel(frame.name ?? t('object.fieldName'), inspectName)}</strong>
      {page.error === undefined ? page.label : <span role="alert">{page.error}</span>}</div>
    {page.rows !== undefined && <ul>{page.rows.map((field) => {
      const name = textPreview(field.name)
      const circular = field.value !== null && typeof field.value === 'object'
        && (field.value === frame.value || parents.some(item => item.value === field.value))
      const display = field.display
      const inspect = !circular && (display.expandable || typeof field.value === 'string' && field.value.length > RAW_STRING_PAGE_SIZE)
      return <li key={field.key}>
        {fieldNameLabel(field.name, inspectName)}
        {inspect ? <button type="button" className={css.objectReference} aria-label={t('object.inspectField', { name })}
          onClick={() => { open(field.value, name) }}>{display.label}</button>
          : field.accessor ? t('object.accessor') : field.absent ? t('object.absent') : circular ? t('object.circular') : display.label}
      </li>
    })}</ul>}
    {frame.page > 0 && <button type="button" className={css.objectReference} onClick={(event) => { turn(-1, event) }}>{t('object.previous')}</button>}
    {page.more && <button type="button" className={css.objectReference} onClick={(event) => { turn(1, event) }}>{t('object.more')}</button>}
  </div>
}
