/** Session-scoped Workspace directory browser used by the Workbench. */
import { useEffect, useRef, useState } from 'react'
import { Button, IconShareOutline16, IconBrowseOutline16, IconDownloadOutline16, IconPlusOutline16, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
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
/** Download one Workspace file to the local browser. */
export type DownloadWorkspaceFile = (owner: WorkspaceBrowserOwner, entry: WorkspaceFileEntry) => Promise<void>
/** Save one Workspace file into My Documents via the destination picker. */
export type SaveWorkspaceFileToDocuments = (owner: WorkspaceBrowserOwner, entry: WorkspaceFileEntry) => void
/** Upload one local browser file into the displayed Workspace directory. */
export type UploadWorkspaceFile = (owner: WorkspaceBrowserOwner, directory: string, file: File, signal: AbortSignal) => Promise<void>

/** Browse direct children without treating the directory as a User Document.
 * @param props - Session identity, target runtime, bounded list reader, opener, close action, and labels.
 * @returns a modal directory browser.
 */
export function WorkspaceFileBrowser({
  sessionId, runtimeTarget, cwd, list, open, insert, download, share, saveToDocuments, upload, close, labels,
}: {
  sessionId: import('@deepseek-ai/dsh-client-connection/client').SessionId
  runtimeTarget: WorkspaceResourceTarget
  cwd?: string | undefined
  insert?: InsertWorkspaceFile | undefined
  download?: DownloadWorkspaceFile | undefined
  share?: SaveWorkspaceFileToDocuments | undefined
  saveToDocuments?: SaveWorkspaceFileToDocuments | undefined
  upload?: UploadWorkspaceFile | undefined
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
    download?: string
    downloadFailed?: string
    share?: string
    saveToDocuments?: string
    upload?: string
    uploading?: string
    uploadFailed?: string
  }
}) {
  const [path, setPath] = useState('.')
  const [entries, setEntries] = useState<readonly WorkspaceFileEntry[]>([])
  const [truncated, setTruncated] = useState(false)
  const [pending, setPending] = useState(true)
  const [error, setError] = useState<string>()
  const [reload, setReload] = useState(0)
  const [uploading, setUploading] = useState(false)
  const uploadInputRef = useRef<HTMLInputElement>(null)
  const ownerKey = runtimeTarget.kind === 'base' ? 'base' : runtimeTargetKey(runtimeTarget)
  const insertion = useRef<AbortController | null>(null)
  const uploadAbort = useRef<AbortController | null>(null)
  const [inserting, setInserting] = useState(false)
  useEffect(() => {
    setInserting(false)
    return () => {
      insertion.current?.abort()
      insertion.current = null
      uploadAbort.current?.abort()
      uploadAbort.current = null
    }
  }, [sessionId, ownerKey, cwd, path, reload])
  const ownerOf = (): WorkspaceBrowserOwner => ({ sessionId, runtimeTarget, ...(cwd === undefined ? {} : { cwd }) })
  const append = async (entry: WorkspaceFileEntry): Promise<void> => {
    if (insert === undefined || insertion.current !== null) return
    const lifetime = new AbortController()
    insertion.current = lifetime
    setInserting(true)
    const owner = ownerOf()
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
  const handleUpload = async (files: FileList | null): Promise<void> => {
    if (upload === undefined || files === null || files.length === 0 || uploading) return
    const controller = new AbortController()
    uploadAbort.current = controller
    setUploading(true)
    setError(undefined)
    const owner = ownerOf()
    try {
      for (const file of Array.from(files)) {
        await upload(owner, path, file, controller.signal)
      }
      if (!controller.signal.aborted) setReload(value => value + 1)
    } catch {
      if (!controller.signal.aborted) setError(labels.uploadFailed ?? labels.error)
    } finally {
      if (uploadAbort.current === controller) {
        uploadAbort.current = null
        setUploading(false)
      }
    }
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
  const footerControls = (labels.reload !== undefined || (upload !== undefined && labels.upload !== undefined)) ? (
    <div className={css.filePreviewActions}>
      {upload !== undefined && labels.upload !== undefined && (
        <>
          <input
            ref={uploadInputRef}
            type="file"
            multiple
            hidden
            onChange={(event) => {
              const selected = event.currentTarget.files
              void handleUpload(selected)
              event.currentTarget.value = ''
            }}
          />
          <Button size="sm" disabled={pending || uploading} onClick={() => { uploadInputRef.current?.click() }}>
            <IconPlusOutline16 size={14} />
            {uploading ? (labels.uploading ?? labels.upload) : labels.upload}
          </Button>
        </>
      )}
      {labels.reload !== undefined && (
        <Button size="sm" disabled={pending} onClick={() => { setReload(value => value + 1) }}>{labels.reload}</Button>
      )}
    </div>
  ) : undefined
  return (
    <Modal open title={labels.title} closeLabel={labels.close} onClose={close}
      className={browserClass}
      footer={footerControls}>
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
            {entry.type === 'file' && download !== undefined && labels.download !== undefined && (
              <Button size="sm" aria-label={`${labels.download} ${entry.name}`}
                onClick={() => {
                  setError(undefined)
                  void download(ownerOf(), entry).catch(() => { setError(labels.downloadFailed ?? labels.error) })
                }}>
                <IconDownloadOutline16 size={14} />
              </Button>
            )}
            {entry.type === 'file' && share && labels.share && (
              <Button size="sm" aria-label={labels.share + ' ' + entry.name} title={labels.share} onClick={() => { share(ownerOf(), entry) }}>
                <IconShareOutline16 size={14} />
              </Button>
            )}
            {entry.type === 'file' && saveToDocuments !== undefined && labels.saveToDocuments !== undefined && (
              <Button size="sm" aria-label={`${labels.saveToDocuments} ${entry.name}`}
                onClick={() => { saveToDocuments(ownerOf(), entry) }}>
                <IconBrowseOutline16 size={14} />
              </Button>
            )}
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
