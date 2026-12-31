/**
 * The file tree's body: the session's workspace root, listed one level at a time.
 *
 * Everything the tree keeps lives in its store, keyed by tab; everything it asks
 * for goes through its injected face. The component itself only decides what to
 * draw for each absolute path and what a click means: a directory toggles, a
 * file opens through the owner's `tabActions` for a `file:` viewer to claim, and
 * anything else is shown but refuses to open. The header uses the shared
 * PathLabel for the root, followed by reload and workspace directory actions.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { RpcError } from '@deepseek-ai/dsh-client-connection/client'
import type {
  PropsLocale, PropsRenderSlots, PropsRuntime, PropsStore, TranslateNS,
} from '@deepseek-ai/dsh-client-ui-slots'
import {
  FileTypeIcon,
  IconBrowseOutline16,
  IconCopyOutline16,
  IconDownloadOutline16, IconShareOutline16,
  IconEllipsisOutline16,
  IconFolderClose16,
  IconFolderOpen16,
  IconPlusOutline16,
  IconRefreshOutline16,
  Menu,
  Tooltip,
  classifyFileType,
  writeClipboard,
  IconPauseOutline16,
  IconPlayOutline16,
  PathLabel,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { workspaceEntryPath, workspaceResourceAddress } from '@deepseek-ai/dsh-client-runtime/client'
import { fileAddressFor } from '@deepseek-ai/dsh-util-workspace-path'
import type { WorkspaceFileEntry } from '@deepseek-ai/dsh-client-connection/client'
import { childPath, directoryRelative } from './face.ts'
import type { FilesInjected } from './face.ts'
import type {} from './locales.ts'
import type { FilesTabState, createFilesStore } from './store.ts'
import css from './FilesBody.module.css'

/** The body's composed props: the tab it draws, its store, its face, and its copy. */
export type FilesBodyProps =
  & PropsRuntime<'sidebar.right.pane.tab'>
  & PropsRenderSlots<'sidebar.right.tab.files.actions'>
  & PropsStore<ReturnType<typeof createFilesStore>>
  & FilesInjected
  & PropsLocale<'sidebarFiles'>

/** Natural, case-insensitive name order, so `file2` precedes `file10`. */
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/**
 * Order one level's entries for display: directories first, then everything
 * else, each group by name. The endpoint's order is a listing fact; this is the
 * reader's.
 * @param entries - the listing as the endpoint returned it.
 * @returns a new array, directories first, then by name within each group.
 */
export function orderEntries(entries: readonly WorkspaceFileEntry[]): WorkspaceFileEntry[] {
  return [...entries].sort((left, right) => {
    const group = Number(right.type === 'directory') - Number(left.type === 'directory')
    return group !== 0 ? group : byName.compare(left.name, right.name)
  })
}

/**
 * Say why a directory could not be listed, in terms of the directory.
 * @param t - namespace-bound translate.
 * @param failure - the settled Remote failure.
 * @returns the line to show under the directory.
 */
export function failureLine(t: TranslateNS<'sidebarFiles'>, failure: RpcError): string {
  switch (failure.code) {
    case 'workspace-file/not-found': return t('error.notFound')
    case 'workspace-file/outside-workspace': return t('error.outsideWorkspace')
    case 'workspace-file/not-directory': return t('error.notDirectory')
    // Carrier and unclassified host failures reach the reader as themselves:
    // this tree knows nothing useful to add to a transport-level message.
    default: return t('error.unavailable', { message: failure.message })
  }
}

/** What every level shares: the tab's tree and the gestures. */
interface TreeContext {
  readonly state: FilesTabState
  readonly onToggle: (parent: string, path: string) => void
  readonly onOpen: (path: string) => void
  readonly onDownload?: ((path: string) => void) | undefined
  readonly onShare?: ((path: string) => void) | undefined
  readonly onSaveToDocuments?: ((path: string) => void) | undefined
  readonly onCopyPath: (path: string) => void
  readonly t: TranslateNS<'sidebarFiles'>
}

/** How a file row's action menu was opened; the keyboard path moves focus into the menu and back to the row. */
type RowMenuState = 'closed' | 'pointer' | 'keyboard'

function FileRowMenu({ name, path, tree, state, setState }: {
  name: string
  path: string
  tree: TreeContext
  state: RowMenuState
  setState: (state: RowMenuState) => void
}): ReactNode {
  const open = state !== 'closed'
  const items: MenuEntry[] = [
    ...(tree.onDownload === undefined ? [] : [{ id: 'download', label: tree.t('action.download'), icon: <IconDownloadOutline16 size={15} /> }]),
    ...(tree.onShare === undefined ? [] : [{ id: 'share', label: tree.t('action.share'), icon: <IconShareOutline16 size={15} /> }]),
    ...(tree.onSaveToDocuments === undefined ? [] : [{ id: 'save', label: tree.t('action.saveToDocuments'), icon: <IconBrowseOutline16 size={15} /> }]),
    { id: 'copy', label: tree.t('action.copyPath'), icon: <IconCopyOutline16 size={15} /> },
  ]
  return (
    <Menu
      open={open}
      autoFocus={state === 'keyboard'}
      onClose={() => { setState('closed') }}
      align="end"
      portal
      dense
      items={items}
      onSelect={(id) => {
        setState('closed')
        if (id === 'download') tree.onDownload?.(path)
        else if (id === 'share') tree.onShare?.(path)
        else if (id === 'save') tree.onSaveToDocuments?.(path)
        else tree.onCopyPath(path)
      }}
      anchor={(
        <button
          type="button"
          // Tab moves from file to file; Shift+F10 on the row opens this menu.
          tabIndex={-1}
          className={css.rowMore}
          aria-label={tree.t('action.more', { name })}
          aria-haspopup="menu"
          aria-expanded={open}
          data-files-row-more
          onClick={(event) => {
            event.stopPropagation()
            setState(open ? 'closed' : 'pointer')
          }}
        >
          <IconEllipsisOutline16 size={14} />
        </button>
      )}
    />
  )
}

/** One entry's row, and its children when it is an expanded directory. */
function Entry({ parent, entry, tree }: { parent: string; entry: WorkspaceFileEntry; tree: TreeContext }): ReactNode {
  const path = childPath(parent, entry.name)
  if (entry.type === 'directory') {
    const expanded = tree.state.expanded.includes(path)
    return (
      <li className={css.item} data-files-entry="directory" data-files-path={path}>
        <button type="button" className={css.row} aria-expanded={expanded} onClick={() => { tree.onToggle(parent, path) }}>
          {expanded ? <IconFolderOpen16 className={css.icon} /> : <IconFolderClose16 className={css.icon} />}
          <span className={css.name}>{entry.name}</span>
        </button>
        {expanded && <ul className={css.level}><Level path={path} tree={tree} /></ul>}
      </li>
    )
  }
  return <FileEntry name={entry.name} path={path} tree={tree} />
}

/** One file's row and its action menu, reachable by pointer and from the focused row. */
function FileEntry({ name, path, tree }: { name: string; path: string; tree: TreeContext }): ReactNode {
  const [menu, setMenu] = useState<RowMenuState>('closed')
  const itemRef = useRef<HTMLLIElement>(null)
  const rowRef = useRef<HTMLButtonElement>(null)
  const previous = useRef<RowMenuState>('closed')
  useEffect(() => {
    const returning = previous.current === 'keyboard' && menu === 'closed'
    previous.current = menu
    if (!returning) return
    // An action that opened its own surface keeps the focus it took.
    const active = document.activeElement
    if (active === document.body || itemRef.current?.contains(active) === true) rowRef.current?.focus()
  }, [menu])
  return (
    <li ref={itemRef} className={`${css.item} ${css.fileItem}`} data-files-entry="file" data-files-path={path}>
      <button
        ref={rowRef}
        type="button"
        className={css.row}
        aria-keyshortcuts="Shift+F10"
        onClick={() => { tree.onOpen(path) }}
        onContextMenu={(event) => {
          event.preventDefault()
          setMenu('pointer')
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
          if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return
          event.preventDefault()
          setMenu('keyboard')
        }}
      >
        <FileTypeIcon kind={classifyFileType(name)} size={16} className={css.fileIcon} />
        <span className={css.name}>{name}</span>
      </button>
      <FileRowMenu name={name} path={path} tree={tree} state={menu} setState={setMenu} />
    </li>
  )
}

/** One directory's rows: its state while listing, its entries once listed. */
function Level({ path, tree }: { path: string; tree: TreeContext }): ReactNode {
  const { state, t } = tree
  const level = state.levels[path]
  const listed = level?.kind === 'ready' ? level.level.entries : undefined
  const entries = useMemo(() => listed === undefined ? [] : orderEntries(listed), [listed])
  if (level === undefined || level.kind === 'loading') {
    return <li className={css.note} data-files-row="loading">{t('loading')}</li>
  }
  if (level.kind === 'failed') {
    return (
      <li className={css.note} data-files-row="failed" data-files-code={level.failure.code}>
        {failureLine(t, level.failure)}
      </li>
    )
  }
  return (
    <>
      {level.failure !== undefined && <li className={css.note} data-files-row="failed">{failureLine(t, level.failure)}</li>}
      {entries.length === 0 && <li className={css.note} data-files-row="empty">{t('empty')}</li>}
      {entries.map(entry => <Entry key={entry.name} parent={path} entry={entry} tree={tree} />)}
      {level.level.truncated && <li className={css.note} data-files-row="truncated">{t('truncated')}</li>}
    </>
  )
}

/** The file tree's body: the workspace root and whatever the reader has opened under it. */
export function FilesBody({
  useTabInfo, sessionId, useSessions, useStore, actions,
  start, refresh, setAutoRefresh, toggle, downloadFile, shareFile, saveFileToDocuments, uploadFiles, t, renderSlot,
}: FilesBodyProps): ReactNode {
  const { tab } = useTabInfo()
  useEffect(() => tab.actions.bindCommands({ refresh: () => { refresh(tab.id) } }), [tab.actions, tab.id, refresh])
  const { signal, actions: tabActions } = tab
  const cwd = useSessions(sessions => sessions.byId[sessionId]?.cwd)
  const state = useStore(store => store.byTab[tab.id])
  const bodyRef = useRef<HTMLDivElement>(null)
  const uploadInputRef = useRef<HTMLInputElement>(null)
  const scrollTopRef = useRef(0)
  const [uploading, setUploading] = useState(false)
  const [transferError, setTransferError] = useState<'download.failed' | 'upload.failed' | null>(null)
  const [activeDirectory, setActiveDirectory] = useState<string | undefined>()
  // Come back where the reader was: loaded levels outlive the body in the
  // store, so a remounted tree lays out at its full height before this runs
  // and the stored offset re-lands exactly. A fresh tree stores 0.
  const seeded = state !== undefined
  useLayoutEffect(() => {
    const body = bodyRef.current
    if (seeded && body !== null) {
      body.scrollTop = state.scrollTop
      scrollTopRef.current = body.scrollTop
    }
  }, [seeded])
  // Scrolling only moves the ref; the store hears about it once, on unmount,
  // so a scroll neither re-renders the tree nor writes after the owner's
  // abort has forgotten the bucket.
  useEffect(() => () => {
    if (seeded && !signal.aborted) actions.scrolled(tab.id, scrollTopRef.current)
  }, [seeded, signal, tab.id, actions])
  useEffect(() => {
    // A bucket gone because the record aborted must not be re-seeded by a
    // component that has not unmounted yet.
    if (state !== undefined || cwd === undefined || signal.aborted) return
    start(tab.id, cwd, signal)
  }, [state, cwd, tab.id, signal, start])

  if (cwd === undefined) {
    return (
      <div className={css.status} data-files-state="no-workspace">
        <p className={css.statusLine}>{t('noWorkspace')}</p>
      </div>
    )
  }
  if (state === undefined) return null
  const tree: TreeContext = {
    state,
    onToggle: (parent, path) => {
      setActiveDirectory(state.expanded.includes(path) ? parent : path)
      toggle(tab.id, parent, path, state.expanded, signal)
    },
    onOpen: (path) => {
      const relative = directoryRelative(path, state.root)
      if (relative === undefined) return
      const entry = workspaceEntryPath(relative)
      tabActions.openResource(entry === relative
        ? fileAddressFor(sessionId, state.root, path)
        : workspaceResourceAddress(sessionId, entry))
    },
    onDownload: downloadFile === undefined ? undefined : (path) => {
      setTransferError(null)
      void downloadFile(path).catch(() => {
        if (!signal.aborted) setTransferError('download.failed')
      })
    },
    onShare: shareFile,
    onSaveToDocuments: saveFileToDocuments,
    onCopyPath: (path) => {
      const relative = directoryRelative(path, state.root) ?? path
      void writeClipboard(relative)
    },
    t,
  }
  const reload = (): void => {
    refresh(tab.id)
  }
  const handleUploadSelection = (files: FileList | null): void => {
    if (uploadFiles === undefined || files === null || files.length === 0 || uploading) return
    const targetDir = activeDirectory !== undefined && state.expanded.includes(activeDirectory)
      ? activeDirectory
      : state.root
    setUploading(true)
    setTransferError(null)
    void uploadFiles(targetDir, Array.from(files), signal).then(() => {
      if (!signal.aborted) refresh(tab.id)
    }, () => {
      if (!signal.aborted) setTransferError('upload.failed')
    }).finally(() => {
      if (!signal.aborted) setUploading(false)
    })
  }
  return (
    <div className={css.root} data-files-state="tree" data-files-root={state.root}>
      <div className={css.header}>
        <PathLabel path={state.root} className={css.path} data-files-path />
        <span hidden>
          <button type="button" className={css.tool} aria-label={t('autoRefresh')}
            aria-pressed={state.autoRefresh} data-files-auto-refresh
            title={t(state.autoRefresh ? 'autoRefresh.disable' : 'autoRefresh.enable')}
            onClick={() => { setAutoRefresh(tab.id, !state.autoRefresh) }}>
            {state.autoRefresh ? <IconPauseOutline16 /> : <IconPlayOutline16 />}
          </button>
        </span>
        {uploadFiles !== undefined && (
          <>
            <input
              ref={uploadInputRef}
              type="file"
              multiple
              hidden
              data-files-upload-input
              onChange={(event) => {
                const selected = event.currentTarget.files
                handleUploadSelection(selected)
                event.currentTarget.value = ''
              }}
            />
            <Tooltip label={t(uploading ? 'upload.uploading' : 'upload.label')} side="bottom" delayMs={500}>
              <button
                type="button"
                className={css.tool}
                aria-label={t('upload.label')}
                disabled={uploading}
                data-files-upload
                onClick={() => { uploadInputRef.current?.click() }}
              >
                <IconPlusOutline16 />
              </button>
            </Tooltip>
          </>
        )}
        <Tooltip label={t('reload')} shortcutKeys={tab.refreshShortcut?.keys} side="bottom" delayMs={500}>
          <button
            type="button"
            className={css.tool}
            aria-label={t('reload')}
            aria-keyshortcuts={tab.refreshShortcut?.aria}
            data-files-reload
            onClick={reload}
          >
            <IconRefreshOutline16 />
          </button>
        </Tooltip>
        {renderSlot('sidebar.right.tab.files.actions', {
          absolutePath: state.root,
        })}
      </div>
      {transferError !== null && (
        <div className={css.uploadNotice} role="alert">
          <span>{t(transferError)}</span>
        </div>
      )}
      <div
        ref={bodyRef}
        className={css.body}
        data-files-body
        onScroll={(event) => { scrollTopRef.current = event.currentTarget.scrollTop }}
      >
        <ul className={css.level}><Level path={state.root} tree={tree} /></ul>
      </div>
    </div>
  )
}
