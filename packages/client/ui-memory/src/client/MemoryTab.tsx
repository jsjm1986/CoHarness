/** The Memory right-Sidebar tab: durable entries on a day-grouped timeline, scoped to the Session's context. */
import { useId, useMemo, useRef, useState, type ReactNode } from 'react'
import clsx from 'clsx'
import {
  Button, IconBrowseOutline16, IconDownloadOutline16, IconPlusOutline16, IconRefreshOutline16,
  IconSearchOutline16, Input, Menu, type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import {
  downloadTextFile, safeDownloadFilename, type SessionListState, type WorkspaceListState,
} from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { MemoryAttribution, MemoryEntry, MemoryKind, MemoryRefusalCode, MemoryScope } from '@deepseek-ai/dsh-memory/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  filterEntries, groupEntriesByDay, MEMORY_KINDS, scopeCaption, scopeKeyOf,
  scopeLabelKey, sourceLabelKey,
} from './memory.ts'
import type { MemoryInjected } from './memory-source.ts'
import css from './MemoryTab.module.css'

/** Props the renderer binds for the Memory tab body. */
export type MemoryTabProps = Pick<PropsRuntime<'sidebar.right.pane.tab'>, 'useSessions' | 'useWorkspaces'>
  & Omit<InjectFace<MemoryInjected>, 'useCanSaveToDocuments'>
  & { useCanSaveToDocuments?: <S>(selector: (value: boolean) => S) => S }
  & PropsLocale<'memory'>

/** Format one durable memory entry as a standalone Markdown note. */
function formatMemoryEntryMarkdown(
  entry: MemoryEntry,
  labels: { readonly kind: string; readonly summary: string; readonly updated: string },
): string {
  return `# ${String(entry.key)}\n\n- ${labels.kind}: ${entry.kind}\n- ${labels.summary}: ${entry.summary}\n- ${labels.updated}\n\n${entry.content.trimEnd()}\n`
}

/** Format a list of durable memory entries as one Markdown export. */
function formatMemoryScopeMarkdown(title: string, entries: readonly MemoryEntry[]): string {
  const sections = entries.map(entry =>
    `## ${String(entry.key)}\n\n> ${entry.summary}\n\n${entry.content.trimEnd()}`,
  )
  return `# ${title}\n\n${sections.join('\n\n')}\n`
}

/** Editor session: creating under `scope`, or editing `entry` with its revision fenced. */
type Editor =
  | { readonly mode: 'create'; readonly scope: MemoryScope }
  | { readonly mode: 'edit'; readonly entry: MemoryEntry }

/** Whether the linked source Session can be opened, or why the link is inert. */
function sourceState(
  id: SessionId, sessions: SessionListState, workspaces: WorkspaceListState,
): 'available' | 'loading' | 'unavailable' {
  if (workspaces.state === 'error') return 'unavailable'
  if (sessions.phase === 'pending' || workspaces.phase === 'pending') return 'loading'
  if (sessions.archivedById[id] !== undefined || workspaces.archivedSessionIds.includes(id)) return 'unavailable'
  return sessions.ids.includes(id) ? 'available' : 'unavailable'
}

const REFUSAL_KEYS: Record<MemoryRefusalCode, `refusal.${MemoryRefusalCode}`> = {
  memory_exists: 'refusal.memory_exists',
  memory_not_found: 'refusal.memory_not_found',
  memory_stale: 'refusal.memory_stale',
  memory_full: 'refusal.memory_full',
  memory_invalid: 'refusal.memory_invalid',
}

const KIND_KEYS: Record<MemoryKind, `kind.${MemoryKind}`> = {
  profile: 'kind.profile',
  guidance: 'kind.guidance',
  background: 'kind.background',
  resource: 'kind.resource',
}

const SOURCE_CLASS: Record<MemoryAttribution['source'], string | undefined> = {
  agent: css.srcAgent,
  extraction: css.srcExtraction,
  consolidation: css.srcConsolidation,
  member: css.srcMember,
}

const KIND_CLASS: Record<MemoryKind, string | undefined> = {
  profile: css.kProfile,
  guidance: css.kGuidance,
  background: css.kBackground,
  resource: css.kResource,
}

/** The editor's translate prop, narrowed to the bound namespace. */
type Translate = PropsLocale<'memory'>['t']

/** The local `YYYY-MM-DD` of `now`, for the today label. */
function todayKey(now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

/** Short `HH:mm` for one timeline row's stamp. */
function timeOf(iso: string): string {
  const date = new Date(iso)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * Render the scope switcher and the selected scope's day-grouped timeline.
 * The catalog itself is space-filtered by the Host, so the switcher only
 * appears while more than one scope is offered; write controls follow the
 * Remote catalog's per-scope `writable` flag only.
 * @param props - framework snapshot, localized copy, and injected actions.
 * @returns the Memory tab body.
 */
export function MemoryTab(props: MemoryTabProps) {
  const {
    t, useMemory, useSessions, useWorkspaces, select, refresh, save, remove, sourceKey, openSource,
    useCanSaveToDocuments, saveToDocuments,
  } = props
  const snapshot = useMemory(state => state)
  const canSaveToDocuments = useCanSaveToDocuments?.(value => value) ?? (saveToDocuments !== undefined)
  const sessions = useSessions(state => state)
  const workspaces = useWorkspaces(state => state)
  const [search, setSearch] = useState('')
  const [exportOpen, setExportOpen] = useState(false)
  const [expanded, setExpanded] = useState<string | undefined>(undefined)
  const [editor, setEditor] = useState<(Editor & { requestId: number }) | undefined>(undefined)
  const nextEditor = useRef(0)
  const [confirmation, setConfirmation] = useState<{ rowKey: string; revision: MemoryEntry['revision'] }>()
  const [deletingEntry, setDeletingEntry] = useState<MemoryEntry | undefined>(undefined)
  const pendingDelete = useRef<MemoryEntry | undefined>(undefined)
  const [deleteFailure, setDeleteFailure] = useState<{ key: string; message: string } | undefined>(undefined)
  const expandedToggle = useRef<HTMLButtonElement | null>(null)
  const searchInput = useRef<HTMLInputElement | null>(null)

  const view = snapshot.scopes.find(item => scopeKeyOf(item.scope) === snapshot.selected)
  const loadFailed = snapshot.status === 'error' || snapshot.entriesFailed
  const deleting = deletingEntry !== undefined && scopeKeyOf(deletingEntry.scope) === snapshot.selected
  const sections = useMemo(
    () => groupEntriesByDay(filterEntries(snapshot.entries ?? [], search)),
    [snapshot.entries, search],
  )
  const today = todayKey(new Date())

  const openEditor = (next: Editor | undefined): void => {
    setEditor(next === undefined ? undefined : { ...next, requestId: ++nextEditor.current })
    setConfirmation(undefined)
    setDeleteFailure(undefined)
  }

  const removeEntry = async (entry: MemoryEntry, rowKey: string, trigger: HTMLButtonElement): Promise<void> => {
    const key = String(entry.key)
    pendingDelete.current = entry
    setDeletingEntry(entry)
    setDeleteFailure(undefined)
    try {
      const result = await remove({ scope: entry.scope, key, expectedRevision: entry.revision })
      if (pendingDelete.current !== entry) return
      if (!result.ok) { setDeleteFailure({ key: rowKey, message: t('editor.deleteFailed') }); return }
      if (!result.value.ok) { setDeleteFailure({ key: rowKey, message: t(REFUSAL_KEYS[result.value.code]) }); return }
      setConfirmation(current => current === confirmation ? undefined : current)
      setExpanded(current => current === rowKey ? undefined : current)
      const doc = trigger.ownerDocument
      if (doc.activeElement === trigger || doc.activeElement === doc.body) searchInput.current?.focus()
    } catch {
      if (pendingDelete.current === entry) setDeleteFailure({ key: rowKey, message: t('editor.deleteFailed') })
    } finally {
      if (pendingDelete.current === entry) {
        pendingDelete.current = undefined
        setDeletingEntry(undefined)
      }
    }
  }

  const duplicateCaptions = useMemo(() => {
    const seen = new Set<string>()
    const duplicates = new Set<string>()
    for (const { scope } of snapshot.scopes) {
      const caption = scopeCaption(scope)
      if (caption === undefined) continue
      if (seen.has(caption)) duplicates.add(caption)
      seen.add(caption)
    }
    return duplicates
  }, [snapshot.scopes])
  const scopeName = (item: (typeof snapshot.scopes)[number]): string => {
    const labelKey = scopeLabelKey(item.scope)
    if (labelKey !== undefined) return t(labelKey)
    const caption = scopeCaption(item.scope)
    if (caption === undefined || item.scope.kind !== 'workspace') return item.scope.kind
    const { directory, sshTarget } = item.scope
    const name = duplicateCaptions.has(caption)
      ? (sshTarget === undefined ? directory : `${sshTarget} · ${directory}`)
      : caption
    return `${t('scope.workspace')} · ${name}`
  }

  let body: ReactNode
  if (editor !== undefined && view?.writable === true
    && scopeKeyOf(editor.mode === 'edit' ? editor.entry.scope : editor.scope) === snapshot.selected) {
    body = (
      <MemoryEditor
        key={editor.requestId}
        editor={editor}
        latest={editor.mode === 'edit' ? snapshot.entries?.find(entry => entry.key === editor.entry.key) : undefined}
        t={t}
        onSave={save}
        onDelete={remove}
        onClose={() => { setEditor(current => current === editor ? undefined : current) }}
      />
    )
  } else if (snapshot.status === 'loading' && !snapshot.settled) {
    body = <div className={css.feedback}>{t('list.loading')}</div>
  } else if (snapshot.entries === undefined) {
    body = <div className={css.feedback}>{t(loadFailed ? 'list.failed' : 'list.loading')}</div>
  } else if (snapshot.entries.length === 0) {
    body = <div className={css.feedback}>{t('list.empty')}</div>
  } else if (sections.length === 0) {
    body = <div className={css.feedback}>{t('list.noMatches')}</div>
  } else {
    body = (
      <div className={css.feed}>
        {sections.map(section => (
          <section key={section.day} className={css.daySection}>
            <h2 className={css.dayLabel}>{section.day === today ? t('day.today') : section.day}</h2>
            {section.rows.map((entry) => {
              const key = String(entry.key)
              const rowKey = `${scopeKeyOf(entry.scope)}/${key}`
              const confirming = confirmation?.rowKey === rowKey && confirmation.revision === entry.revision
              const open = expanded === rowKey
              const sourceId = entry.updated.sessionId
              const link = !open || sourceId === undefined ? 'unavailable' : sourceState(sourceKey(sourceId), sessions, workspaces)
              const srcClass = SOURCE_CLASS[entry.updated.source]
              return (
                <article
                  key={rowKey}
                  className={clsx(css.item, open && css.open)}
                >
                  <span className={clsx(css.dot, srcClass)} aria-hidden />
                  <div className={css.itemBody}>
                    <button type="button" className={css.entryToggle} aria-expanded={open}
                      ref={open ? expandedToggle : undefined}
                      onClick={() => {
                        setExpanded(open ? undefined : rowKey)
                        setConfirmation(undefined)
                        setDeleteFailure(undefined)
                      }}>
                      <span className={css.itemHead}>
                        <span className={css.entryKey}>{key}</span>
                        <span className={css.time}>{timeOf(entry.updated.at)}</span>
                      </span>
                      <span className={css.summary}>{entry.summary}</span>
                      <span className={css.tags}>
                        <span className={clsx(css.kbadge, KIND_CLASS[entry.kind])}>{t(KIND_KEYS[entry.kind])}</span>
                        <span className={css.srcLabel}>{t(sourceLabelKey(entry.updated.source))}</span>
                        {entry.updated.userId === undefined
                          ? null
                          : <span className={css.srcLabel}>{t('entry.member', { id: entry.updated.userId })}</span>}
                      </span>
                    </button>
                    {open ? (
                      <div className={css.meta}>
                        {`${t('entry.updated', { time: new Date(entry.updated.at).toLocaleString() })} · ${t('entry.revision', { revision: String(entry.revision).slice(0, 8) })}`}
                      </div>
                    ) : null}
                    {open ? <pre className={css.detail}>{entry.content}</pre> : null}
                    {open ? (
                      <div className={css.actions} data-memory-delete-confirmation={confirming || undefined}>
                        {sourceId === undefined ? null : (
                          <button
                            type="button"
                            className={css.linkButton}
                            disabled={link !== 'available'}
                            onClick={() => { openSource(sourceId) }}
                          >
                            {t('entry.openSession')}
                          </button>
                        )}
                        <button
                          type="button"
                          className={css.linkButton}
                          onClick={() => {
                            downloadTextFile(
                              formatMemoryEntryMarkdown(entry, {
                                kind: t('editor.kind'),
                                summary: t('editor.summary'),
                                updated: t('entry.updated', { time: entry.updated.at }),
                              }),
                              safeDownloadFilename(key, 'memory', 'md'),
                              'text/markdown; charset=utf-8',
                            )
                          }}
                        >
                          {t('entry.download')}
                        </button>
                        {canSaveToDocuments && saveToDocuments !== undefined && (
                          <button
                            type="button"
                            className={css.linkButton}
                            onClick={() => {
                              saveToDocuments({
                                kind: 'text',
                                fileName: safeDownloadFilename(key, 'memory', 'md'),
                                mediaType: 'text/markdown; charset=utf-8',
                                text: formatMemoryEntryMarkdown(entry, {
                                  kind: t('editor.kind'),
                                  summary: t('editor.summary'),
                                  updated: t('entry.updated', { time: entry.updated.at }),
                                }),
                              })
                            }}
                          >
                            {t('entry.saveToDocuments')}
                          </button>
                        )}
                        {view?.writable === true ? (
                          <>
                            <button type="button" className={css.linkButton} disabled={deleting} onClick={() => { openEditor({ mode: 'edit', entry }) }}>
                              {t('editor.edit')}
                            </button>
                            {confirming ? (
                              <>
                                <span className={css.confirmText}>{t('editor.confirmDelete')}</span>
                                <span className={css.confirmActions}>
                                  <button
                                    type="button"
                                    className={clsx(css.linkButton, css.danger)}
                                    disabled={deleting}
                                    aria-busy={deleting && deletingEntry.key === entry.key}
                                    onClick={(event) => { void removeEntry(entry, rowKey, event.currentTarget) }}
                                  >
                                    {t(deleting && deletingEntry.key === entry.key ? 'editor.deleting' : 'editor.confirmAction')}
                                  </button>
                                  <button
                                    type="button"
                                    className={css.linkButton}
                                    disabled={deleting}
                                    onClick={() => {
                                      setConfirmation(undefined)
                                      setDeleteFailure(undefined)
                                      expandedToggle.current?.focus()
                                    }}
                                  >
                                    {t('editor.cancel')}
                                  </button>
                                </span>
                              </>
                            ) : (
                              <button
                                type="button"
                                className={clsx(css.linkButton, css.danger)}
                                disabled={deleting}
                                onClick={() => { setConfirmation({ rowKey, revision: entry.revision }); setDeleteFailure(undefined) }}
                              >
                                {t('editor.delete')}
                              </button>
                            )}
                          </>
                        ) : null}
                      </div>
                    ) : null}
                    {confirming && deleteFailure?.key === rowKey ? <div className={css.editorError} role="alert">{deleteFailure.message}</div> : null}
                  </div>
                </article>
              )
            })}
          </section>
        ))}
      </div>
    )
  }

  return (
    <div className={css.tab}>
      <div className={css.layout}>
        {snapshot.enabled ? null : <div className={css.notice}>{t('disabled.notice')}</div>}
        <div className={css.toolbar}>
          {snapshot.scopes.length > 1 ? (
            <select
              className={css.scopeSelect}
              aria-label={t('scope.switch')}
              value={snapshot.selected}
              onChange={(event) => {
                pendingDelete.current = undefined
                setDeletingEntry(undefined)
                setExpanded(undefined)
                openEditor(undefined)
                select(event.target.value)
              }}
            >
              {snapshot.scopes.map(item => (
                <option key={scopeKeyOf(item.scope)} value={scopeKeyOf(item.scope)}>
                  {`${scopeName(item)} · ${t('scope.entries', { count: item.entries })}`}
                </option>
              ))}
            </select>
          ) : view === undefined ? null : (
            <span className={css.scopeStatic}>{scopeName(view)}</span>
          )}
          <Input
            ref={searchInput}
            className={clsx(css.search)}
            value={search}
            aria-label={t('search.placeholder')}
            placeholder={t('search.placeholder')}
            icon={<IconSearchOutline16 />}
            onChange={(event) => { setSearch(event.target.value) }}
          />
          <Button variant="toolbar" aria-label={t('toolbar.refresh')} onClick={() => { refresh() }}>
            <IconRefreshOutline16 />
          </Button>
          {(snapshot.entries?.length ?? 0) > 0 && view !== undefined && (
            <Menu
              open={exportOpen}
              portal
              align="end"
              anchor={(
                <Button variant="toolbar" aria-label={t('toolbar.export')} onClick={() => { setExportOpen(open => !open) }}>
                  <IconDownloadOutline16 />
                </Button>
              )}
              items={[
                { id: 'md', label: t('export.markdown'), icon: <IconDownloadOutline16 size={14} /> },
                { id: 'json', label: t('export.json'), icon: <IconDownloadOutline16 size={14} /> },
                ...(canSaveToDocuments && saveToDocuments !== undefined
                  ? [{ id: 'save', label: t('export.saveToDocuments'), icon: <IconBrowseOutline16 size={14} /> }]
                  : []),
              ] satisfies MenuEntry[]}
              onSelect={(id) => {
                setExportOpen(false)
                const entries = snapshot.entries ?? []
                const label = scopeName(view)
                if (id === 'json') {
                  downloadTextFile(
                    `${JSON.stringify(entries, null, 2)}\n`,
                    safeDownloadFilename(`memory-${label}`, 'memory', 'json'),
                    'application/json; charset=utf-8',
                  )
                  return
                }
                const markdown = formatMemoryScopeMarkdown(label, entries)
                const fileName = safeDownloadFilename(`memory-${label}`, 'memory', 'md')
                if (id === 'save') {
                  saveToDocuments?.({ kind: 'text', fileName, mediaType: 'text/markdown; charset=utf-8', text: markdown })
                  return
                }
                downloadTextFile(markdown, fileName, 'text/markdown; charset=utf-8')
              }}
              onClose={() => { setExportOpen(false) }}
            />
          )}
          {view?.writable === true ? (
            <Button variant="toolbar" aria-label={t('new.action')} onClick={() => { openEditor({ mode: 'create', scope: view.scope }) }}>
              <IconPlusOutline16 />
            </Button>
          ) : null}
        </div>
        {loadFailed && snapshot.entries !== undefined ? <div role="alert" className={css.notice}>{t('list.failed')}</div> : null}
        <div className={css.scroll}>{body}</div>
        <div className={css.footer}>
          <span>{view === undefined ? '' : scopeName(view)}</span>
          {view?.writable === false ? <span>{t('entry.readonly')}</span> : null}
        </div>
      </div>
    </div>
  )
}

/**
 * After a stale write, the member reviews the refreshed entry before retrying.
 * Adopting its revision updates untouched fields and retains draft changes.
 * @param props - the editor session, copy, and write callbacks.
 * @returns the editor form.
 */
function MemoryEditor({ editor, latest, t, onSave, onDelete, onClose }: {
  readonly editor: Editor
  readonly latest: MemoryEntry | undefined
  readonly t: Translate
  readonly onSave: MemoryInjected['save']
  readonly onDelete: MemoryInjected['remove']
  readonly onClose: () => void
}) {
  const fieldId = useId()
  const [editing, setEditing] = useState(editor.mode === 'edit' ? editor.entry : undefined)
  const scope = editor.mode === 'create' ? editor.scope : editor.entry.scope
  const [kind, setKind] = useState<MemoryKind>(editing?.kind ?? 'guidance')
  const [key, setKey] = useState(editing === undefined ? '' : String(editing.key))
  const [summary, setSummary] = useState(editing?.summary ?? '')
  const [content, setContent] = useState(editing?.content ?? '')
  const [operation, setOperation] = useState<'save' | 'delete' | undefined>(undefined)
  const saving = operation !== undefined
  const [deletePrompt, setDeletePrompt] = useState<'idle' | 'confirming' | 'cancelled'>('idle')
  const [failure, setFailure] = useState<'editor.failed' | 'editor.deleteFailed' | `refusal.${MemoryRefusalCode}` | undefined>(undefined)
  const stale = failure === 'refusal.memory_stale'
  const canReview = stale && editing !== undefined && latest !== undefined && latest.revision !== editing.revision

  const submit = async (): Promise<void> => {
    setOperation('save')
    setFailure(undefined)
    const request = {
      scope,
      key,
      kind,
      summary,
      content,
      ...(editing === undefined ? {} : { expectedRevision: editing.revision }),
    }
    try {
      const result = await onSave(request)
      if (!result.ok) { setFailure('editor.failed'); return }
      const write = result.value
      if (write.ok) { onClose(); return }
      setFailure(REFUSAL_KEYS[write.code])
    } catch {
      setFailure('editor.failed')
    } finally {
      setOperation(undefined)
    }
  }

  const remove = async (): Promise<void> => {
    if (editing === undefined) return
    setOperation('delete')
    setFailure(undefined)
    try {
      const result = await onDelete({ scope: editing.scope, key: String(editing.key), expectedRevision: editing.revision })
      if (!result.ok) { setFailure('editor.deleteFailed'); return }
      if (!result.value.ok) { setFailure(REFUSAL_KEYS[result.value.code]); return }
      onClose()
    } catch {
      setFailure('editor.deleteFailed')
    } finally {
      setOperation(undefined)
    }
  }

  return (
    <div className={css.editor}>
      <h2 className={css.editorHeading}>{t(editing === undefined ? 'editor.create' : 'editor.edit')}</h2>
      <div className={css.editorField}>
        <label htmlFor={`${fieldId}-kind`} className={css.editorLabel}>{t('editor.kind')}</label>
        <select id={`${fieldId}-kind`} value={kind} disabled={saving} onChange={(event) => { setKind(event.target.value as MemoryKind) }}>
          {MEMORY_KINDS.map(option => <option key={option} value={option}>{t(KIND_KEYS[option])}</option>)}
        </select>
      </div>
      <div className={css.editorField}>
        <label htmlFor={`${fieldId}-key`} className={css.editorLabel}>{t('editor.key')}</label>
        <Input id={`${fieldId}-key`} aria-describedby={`${fieldId}-key-hint`} value={key} disabled={saving || editing !== undefined} onChange={(event) => { setKey(event.target.value) }} />
        <span id={`${fieldId}-key-hint`} className={css.editorHint}>{t('editor.keyHint')}</span>
      </div>
      <div className={css.editorField}>
        <label htmlFor={`${fieldId}-summary`} className={css.editorLabel}>{t('editor.summary')}</label>
        <Input id={`${fieldId}-summary`} aria-describedby={`${fieldId}-summary-hint`} value={summary} disabled={saving} onChange={(event) => { setSummary(event.target.value) }} />
        <span id={`${fieldId}-summary-hint`} className={css.editorHint}>{t('editor.summaryHint')}</span>
      </div>
      <div className={css.editorField}>
        <label htmlFor={`${fieldId}-content`} className={css.editorLabel}>{t('editor.content')}</label>
        <textarea id={`${fieldId}-content`} className={css.contentArea} value={content} disabled={saving} onChange={(event) => { setContent(event.target.value) }} />
      </div>
      {failure === undefined ? null : <span className={css.editorError} role="alert">{t(failure)}</span>}
      {canReview ? (
        <div className={css.notice}>
          <div role="status">{t('editor.changed')}</div>
          <pre className={css.detail}>{t(KIND_KEYS[latest.kind])} · {latest.summary}</pre>
          <pre className={css.detail}>{latest.content}</pre>
          <div className={css.editorActions}>
            <Button variant="outline" onClick={() => {
              if (kind === editing.kind) setKind(latest.kind)
              if (summary === editing.summary) setSummary(latest.summary)
              if (content === editing.content) setContent(latest.content)
              setEditing(latest)
              setDeletePrompt('idle')
              setFailure(undefined)
            }}>{t('editor.keepDraft')}</Button>
          </div>
        </div>
      ) : null}
      <div className={css.editorActions} data-memory-editor-delete-confirmation={deletePrompt === 'confirming' || undefined}>
        {deletePrompt === 'confirming' ? (
          <>
            <span id={`${fieldId}-confirm`} role="status" className={css.confirmText}>{t('editor.confirmDelete')}</span>
            <span className={css.confirmActions}>
              <Button variant="outline" disabled={saving || stale} aria-describedby={`${fieldId}-confirm`} aria-busy={saving} onClick={() => { void remove() }}>
                {t(saving ? 'editor.deleting' : 'editor.confirmAction')}
              </Button>
              <Button variant="ghost" autoFocus disabled={saving} aria-describedby={`${fieldId}-confirm`}
                onClick={() => { setDeletePrompt('cancelled'); if (!stale) setFailure(undefined) }}>{t('editor.cancel')}</Button>
            </span>
          </>
        ) : (
          <>
            <Button variant="primary" disabled={saving || stale} onClick={() => { void submit() }}>
              {operation === 'save' ? t('editor.saving') : t('editor.save')}
            </Button>
            <Button variant="ghost" disabled={saving} onClick={onClose}>{t('editor.cancel')}</Button>
            <span className={css.spacer} />
            {editing === undefined ? null : (
              <Button variant="ghost" autoFocus={deletePrompt === 'cancelled'} disabled={saving || stale}
                onClick={() => { setDeletePrompt('confirming'); setFailure(undefined) }}>{t('editor.delete')}</Button>
            )}
          </>
        )}
      </div>
    </div>
  )
}
