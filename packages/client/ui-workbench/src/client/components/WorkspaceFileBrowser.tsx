/** Session-scoped Workspace directory browser used by the Workbench. */
import { useEffect, useRef, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { WorkspaceFileEntry } from '@deepseek-ai/dsh-api-remotes/client'
import type { WorkspaceResourceOpenRequest, WorkspaceResourceTarget } from '@deepseek-ai/dsh-client-runtime/client'
import { runtimeTargetKey, workspaceResourceAddress } from '@deepseek-ai/dsh-client-runtime/client'
import type { WorkspaceBrowserOwner } from '../stores.ts'
import css from './Workbench.module.css'

/** List one direct directory level for the pane-bound Workspace owner. */
export type ListWorkspaceDirectory = (
  owner: WorkspaceBrowserOwner, path: string, signal: AbortSignal,
) => Promise<{ entries: readonly WorkspaceFileEntry[]; truncated: boolean }>
/** Recheck the listed version and append a reference to the same Session's unchanged draft. */
export type InsertWorkspaceFile = (owner: WorkspaceBrowserOwner, entry: WorkspaceFileEntry, signal: AbortSignal) => Promise<boolean>
/** Open a file resource using the identity of the owning Workbench pane. */
export type OpenWorkspaceResource = (request: WorkspaceResourceOpenRequest) => void

/** Browse direct children without treating the directory as a User Document.
 * @param props - Session identity, target runtime, bounded list reader, opener, close action, and labels.
 * @returns a modal directory browser.
 */
export function WorkspaceFileBrowser({
  sessionId, runtimeTarget, cwd, list, open, insert, close, labels,
}: {
  sessionId: import('@deepseek-ai/dsh-client-connection/client').SessionId
  runtimeTarget: WorkspaceResourceTarget
  cwd?: string | undefined
  insert?: InsertWorkspaceFile | undefined
  list: ListWorkspaceDirectory
  open: OpenWorkspaceResource
  close: () => void
  labels: {
    close: string
    title: string
    root: string
    up: string
    loading: string
    empty: string
    directory: string
    truncated: string
    error: string
    reload?: string
    insert?: string
    insertFailure?: string
  }
}) {
  const [path, setPath] = useState('.')
  const [entries, setEntries] = useState<readonly WorkspaceFileEntry[]>([])
  const [truncated, setTruncated] = useState(false)
  const [pending, setPending] = useState(true)
  const [error, setError] = useState<string>()
  const [reload, setReload] = useState(0)
  const ownerKey = runtimeTarget.kind === 'base' ? 'base' : runtimeTargetKey(runtimeTarget)
  const insertion = useRef<AbortController | null>(null)
  const [inserting, setInserting] = useState(false)
  useEffect(() => {
    setInserting(false)
    return () => {
      insertion.current?.abort()
      insertion.current = null
    }
  }, [sessionId, ownerKey, cwd, path, reload])
  const append = async (entry: WorkspaceFileEntry): Promise<void> => {
    if (insert === undefined || insertion.current !== null) return
    const lifetime = new AbortController()
    insertion.current = lifetime
    setInserting(true)
    const owner = { sessionId, runtimeTarget, ...(cwd === undefined ? {} : { cwd }) }
    try {
      if (await insert(owner, entry, lifetime.signal)) {
        if (!lifetime.signal.aborted) close()
        return
      }
    } catch {
      // Transport failures and permission changes share the localized insertion error.
      if (lifetime.signal.aborted) return
    } finally {
      if (insertion.current === lifetime) {
        insertion.current = null
        setInserting(false)
      }
    }
    if (!lifetime.signal.aborted) setError(labels.insertFailure ?? labels.error)
  }
  useEffect(() => {
    const controller = new AbortController()
    setPending(true)
    setError(undefined)
    setEntries([])
    setTruncated(false)
    void list({ sessionId, runtimeTarget }, path, controller.signal).then((value) => {
      if (controller.signal.aborted) return
      setEntries(value.entries)
      setTruncated(value.truncated)
    }, (cause: unknown) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : labels.error)
    }).finally(() => { if (!controller.signal.aborted) setPending(false) })
    return () => { controller.abort() }
  }, [labels.error, list, path, reload, sessionId, ownerKey, cwd])
  const parent = path === '.' ? undefined : path.includes('/')
    ? path.slice(0, path.lastIndexOf('/')) : '.'
  const visibleEntries = [...entries].sort((left, right) => {
    if (left.type !== right.type) return left.type === 'directory' ? -1 : 1
    return left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' })
  })
  const breadcrumbs = path === '.' ? [] : path.split('/').map((segment, index, all) => ({
    label: segment,
    path: all.slice(0, index + 1).join('/'),
  }))
  const show = (entry: WorkspaceFileEntry): void => {
    const request: WorkspaceResourceOpenRequest = {
      runtimeTarget,
      sessionId,
      path: entry.path,
      address: workspaceResourceAddress(sessionId, entry.path),
    }
    if (entry.type === 'directory') setPath(entry.path)
    else {
      try { open(request) }
      catch (cause) { setError(cause instanceof Error ? cause.message : labels.error); return }
      close()
    }
  }
  /* v8 ignore next -- CSS modules always provide this generated class in a built client. */
  const browserClass = css.fileBrowser ?? ''
  return (
    <Modal open title={labels.title} closeLabel={labels.close} onClose={close}
      className={browserClass}
      footer={labels.reload === undefined ? undefined : <Button size="sm" disabled={pending} onClick={() => { setReload(value => value + 1) }}>{labels.reload}</Button>}>
      <nav className={css.fileBrowserPath} aria-label={path}>
        <button type="button" onClick={() => { setPath('.') }} aria-current={path === '.' ? 'page' : undefined}>{labels.root}</button>
        {breadcrumbs.map(crumb => <span key={crumb.path}> / <button type="button" onClick={() => { setPath(crumb.path) }} aria-current={crumb.path === path ? 'page' : undefined}>{crumb.label}</button></span>)}
      </nav>
      {parent !== undefined && <Button size="sm" onClick={() => { setPath(parent) }}>{labels.up}</Button>}
      {pending && <p role="status">{labels.loading}</p>}
      {error !== undefined && <p role="alert">{error}</p>}
      {!pending && error === undefined && entries.length === 0 && <p>{labels.empty}</p>}
      <ul role="list" className={css.fileBrowserList}>
        {visibleEntries.map(entry => (
          <li key={entry.path} className={css.fileBrowserRow}>
            <button type="button" className={css.fileBrowserEntry}
              onClick={() => { show(entry) }} aria-label={`${entry.type === 'directory' ? labels.directory : ''}${entry.name}`}>
              <span aria-hidden="true">{entry.type === 'directory' ? '▸' : '·'}</span><span>{entry.name}</span>
              {entry.type === 'file' && entry.bytes !== undefined && <small>{entry.bytes.toLocaleString()} B</small>}
            </button>
            {insert !== undefined && labels.insert !== undefined && entry.type === 'file' && (
              <Button size="sm" disabled={inserting} aria-label={labels.insert + ' ' + entry.name}
                onClick={() => { void append(entry) }}>{labels.insert}</Button>
            )}
          </li>
        ))}
      </ul>
      {truncated && <p role="status">{labels.truncated}</p>}
    </Modal>
  )
}
