/** Shared value rendering for JSON details and lazy runtime objects with identity links. */

import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { InspectorObjects, InspectorObjectReference } from './objects.ts'
import { InspectorObjectValue, type InspectorObjectEntry } from './object-value.ts'
import { fieldNameLabel, PagedJson, textPreview } from './PagedJson.tsx'
import { inspectorJson, RAW_PAGE_SIZE, RAW_STRING_PAGE_SIZE } from './raw-json.ts'
import css from './inspector.module.css'

/** Original value and Session-local reference navigation. */
export type InspectorObjectTreeProps = PropsLocale<'session-inspector'> & {
  readonly value: unknown
  readonly objects: InspectorObjects
  readonly navigate: (reference: InspectorObjectReference) => void
}

interface ValueTreeProps extends PropsLocale<'session-inspector'> {
  readonly value: unknown
  readonly navigation?: {
    readonly objects: InspectorObjects
    readonly navigate: InspectorObjectTreeProps['navigate']
    readonly revision: object
  } | undefined
}

interface BranchProps extends ValueTreeProps {
  readonly name: string
  readonly path: string
  readonly ancestors: ReadonlyMap<object, string>
  readonly root?: boolean
  readonly accessor?: boolean
  readonly absent?: boolean
}

function ObjectBranch({ value, name, path, ancestors, root, accessor, absent, navigation, t }: BranchProps) {
  const json = navigation === undefined
  const objects = navigation?.objects
  const revision = navigation?.revision
  const [expanded, setExpanded] = useState(root === true || json)
  const [limit, setLimit] = useState(RAW_PAGE_SIZE)
  const [readingName, setReadingName] = useState(false)
  const longString = typeof value === 'string' && value.length > RAW_STRING_PAGE_SIZE
  const content = useMemo(() => {
    try {
      const reference = !root && value !== null && typeof value === 'object' ? objects?.reference(value) : undefined
      const circular = value !== null && typeof value === 'object' ? ancestors.get(value) : undefined
      const inline = reference === undefined || reference.kind === 'nodeData'
      const display = inline && circular === undefined && !accessor && !longString ? new InspectorObjectValue(value) : undefined
      const entries: InspectorObjectEntry[] = []
      if (expanded && display?.expandable === true) {
        for (const entry of display.entries(json)) {
          entries.push(entry)
          if (entries.length > limit) break
        }
      }
      return { reference, circular, display, entries, error: undefined }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }, [value, root, objects, ancestors, accessor, expanded, limit, revision, json, longString])
  const children = useMemo(() => {
    const next = new Map(ancestors)
    if (value !== null && typeof value === 'object') next.set(value, path)
    return next
  }, [ancestors, value, path])
  const field = fieldNameLabel(name, () => { setReadingName(true) }, css.objectField)
  if (readingName) return <li>
    <button type="button" className={css.objectReference} onClick={() => { setReadingName(false) }}>{t('object.parent')}</button>
    <PagedJson value={name} name={t('object.fieldName')} t={t} />
  </li>
  if (content.error !== undefined) return <li role="alert">{field}{content.error}</li>
  if (absent) return <li>{field}<span className={css.objectMuted}>{t('object.absent')}</span></li>
  if (accessor) return <li>{field}<span className={css.objectMuted}>{t('object.accessor')}</span></li>
  const reference = content.reference
  const link = reference === undefined || navigation === undefined ? undefined : <button type="button" className={css.objectReference}
    onClick={() => { navigation.navigate(reference) }}>
    ↗ {t(`object.${reference.kind}`)} · {reference.identity}
  </button>
  if (reference !== undefined && (reference.kind !== 'nodeData' || content.circular !== undefined)) return <li>{field}{link}</li>
  if (content.circular !== undefined) return <li>{field}<span className={css.objectMuted}>↩ {content.circular}</span></li>
  if (longString) return <li><PagedJson value={value} name={name} t={t} /></li>
  // oxlint-disable-next-line typescript/no-non-null-assertion -- Accessors, references, cycles, and read errors return above.
  const display = content.display!
  if (!display.expandable) return <li>{field}<span className={css.objectValue}>{display.label}</span></li>
  return <li>{link}<details open={expanded} onToggle={(event) => { setExpanded(event.currentTarget.open) }}>
    <summary>{field}<span className={css.objectMuted}>{display.label}</span></summary>
    {expanded && <ul>
      {content.entries.slice(0, limit).map(({ key, properties, ...entry }) => <ObjectBranch key={key} {...entry}
        name={properties ? t('object.properties') : entry.name}
        path={properties ? path : `${path}.${textPreview(entry.name)}`} ancestors={children} navigation={navigation} t={t} />)}
      {content.entries.length === 0 && <li className={css.objectMuted}>{t('object.empty')}</li>}
      {content.entries.length > limit && <li><button type="button" className={css.objectReference}
        onClick={() => { setLimit(value => value + RAW_PAGE_SIZE) }}>{t('object.more')}</button></li>}
    </ul>}
  </details></li>
}

function ValueTree(props: ValueTreeProps) {
  const ancestors = useMemo(() => new Map<object, string>(), [])
  return <ul className={css.objectTree}><ObjectBranch {...props} name="$" path="$" ancestors={ancestors} root /></ul>
}

/**
 * Display a complete small record or inspect a larger value one page at a time.
 * @param props - Original record and localized tree labels.
 * @returns Recorded fields, or a local error when formatting fails.
 */
export function InspectorJsonTree({ value, revision, t }: PropsLocale<'session-inspector'> & { readonly value: unknown; readonly revision?: object }) {
  const detail = useMemo(() => {
    const preview = inspectorJson(value)
    const parsed: unknown = preview.failed || preview.text === '' ? undefined : JSON.parse(preview.text)
    return { ...preview, parsed }
  }, [value, revision])
  if (detail.failed) return <pre role="alert">{t('table.rawError')}{'\n'}{detail.text}</pre>
  if (detail.paged) return <PagedJson value={value} revision={detail} t={t} />
  return <ValueTree value={detail.parsed} t={t} />
}

/**
 * Inspect the root and nested Node Data inline; other registered objects remain navigation links.
 * Node Data titles also navigate, while repeated ancestors never expand recursively.
 * Expanded fields are cached until their value or Conversation publication changes.
 * @param props - Original object, weak identity lookup, locale, and reference activation.
 * @returns A lazily expanded, typed tree that retains Map keys and collection identities.
 */
export function InspectorObjectTree(props: InspectorObjectTreeProps) {
  const updates = props.objects.updates
  const subscribe = useCallback((listener: () => void) => updates.subscribe(listener), [updates])
  const getRevision = useCallback(() => updates.getSnapshot(), [updates])
  const revision = useSyncExternalStore(subscribe, getRevision)
  return <ValueTree value={props.value} t={props.t}
    navigation={{ objects: props.objects, navigate: props.navigate, revision }} />
}
