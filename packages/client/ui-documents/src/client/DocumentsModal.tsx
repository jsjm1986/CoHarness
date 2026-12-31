import { browserDownloadNotice, downloadBrowserFile, parseClientSessionKey, type ClientRuntimeTarget } from '@deepseek-ai/dsh-client-runtime/client'
import { useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type FC, type FocusEvent, type PointerEvent, type SyntheticEvent } from 'react'
import {
  Button,
  IconBrowseOutline16,
  IconCheckOutline16,
  IconChevronDownOutline14,
  IconChevronLeftOutline14,
  IconChevronRightOutline14,
  IconCloseOutline16,
  IconCopyOutline16,
  IconDownloadOutline16, IconShareOutline16,
  IconEditOutline16,
  IconEllipsisOutline16,
  IconFolderClose16,
  IconFolderOpenOutline16,
  IconInfoOutline16,
  IconInspectOutline12,
  IconPaperclipOutline16,
  IconPlusOutline16,
  IconRefreshOutline16,
  IconSearchOutline16,
  IconTrashOutline16,
  Input,
  Modal,
  Menu,
  MenuItemButton,
  Tooltip,
  ComputerBadge,
  useMediaQuery,
} from '@deepseek-ai/dsh-client-ui-primitives'
import {
  createUserDocClient, readDocumentsScopeResult, readDocumentLocations, readDocumentProjectNames, uploadErrorKey,
  UserDocHttpError, UserDocServiceUnavailableError,
  type DocumentsWorkspaceScope, type UserDocDirectoryIdType, type UserDocDirectoryRef, type UserDocIdType,
  type UserDocCatalogHistoryItem, type UserDocCatalogOverview, type UserDocCatalogRow, type UserDocLimits,
  type UserDocRef, type UserDocScope,
  type UserDocListQuery,
  type UserDocUploadPhase,
  type UserDocTransferListedDocument, type UserDocTransferResponse,
  type UserDocTrashRef,
} from './documents-client.ts'
import type { UserDocLocationPage } from '@deepseek-ai/dsh-userdoc'
import type { PropsRenderFactories } from '@deepseek-ai/dsh-client-ui-slots'
import { useFileTypeIcon } from './use-file-type-icon.tsx'
import { DocumentDestinationPicker } from './DocumentDestinationPicker.tsx'
import { DocumentSortControl } from './DocumentSortControl.tsx'
import { DocumentPreview } from './DocumentPreview.tsx'
import { DocumentsMobileSheet } from './DocumentsMobileSheet.tsx'
import { formatBytes, getDateGroup } from './format.ts'
import {
  PAGE_SIZE,
  clampPage,
  documentTypeBucket,
  filterDocuments,
  groupDocumentsByDate,
  pageCount,
  pageSelectionState,
  pageSlice,
  pruneSelection,
  sortDocuments,
  type DocumentSort,
  type DocumentSortDir,
  type DocumentSortKey,
  type DocumentTypeFilter,
} from './listing.ts'
import type { DocumentsKey } from './locales.ts'
import css from './DocumentsModal.module.css'

function revealDialogError(element: HTMLDivElement | null): void {
  const body = element?.closest<HTMLElement>('[data-documents-sheet-scrollport]')
  if (body !== undefined && body !== null) body.scrollTop = 0
}

export interface DocumentsModalProps extends Partial<PropsRenderFactories> {
  /** Presentation comes from the browser entry, while document identities remain fully qualified. */
  showComputer?: boolean
  allowDownloads?: boolean
  /** Gateway cadence for permission checks while the document manager is visible. */
  permissionRefreshMs?: number | undefined
  /** Local entries restrict all location choices to their own computer. */
  allowedNodeId?: UserDocScope['nodeId'] | undefined
  /** Captured conversation identity; changing it clears attachment retry state. */
  attachmentTargetId?: string | undefined
  /** Document destination captured from the addressed composer, independent of the manager's browsing scope. */
  attachmentScope?: ClientRuntimeTarget | undefined
  /** Pin private downloads and previews to the document’s verified account. */
  onShare?: (url?: string, name?: string) => void
  privateResourceUrl?: ((url: string) => string) | undefined
  open: boolean
  onClose: () => void
  t: (key: DocumentsKey, params?: Record<string, string>) => string
  /** Presentation intent: full management or choosing documents for a draft. */
  mode?: 'manage' | 'select'
  /** Attach one existing durable document to the current conversation. */
  onAttachDocument?: (document: UserDocRef) => boolean
  /** Live preflight for the captured conversation, called before copying and again before attachment. */
  canAttachDocument?: () => boolean
}

interface UploadProgress {
  current: number
  total: number
  percent: number
  phase?: UserDocUploadPhase
  fileName?: string
}

interface UploadBatch {
  readonly viewKey: string
  generation: number
  readonly directoryId: UserDocDirectoryIdType
  readonly scope: UserDocScope | undefined
  readonly listingScope: UserDocScope
  readonly page: number
  readonly total: number
  published: number
}

interface UploadBatchFeedback {
  readonly viewKey: string
  readonly generation: number
  readonly published: number
  readonly total: number
  readonly reconciling: boolean
  readonly reconciled: boolean
}

function documentErrorMessage(error: unknown, t: (key: DocumentsKey) => string): string {
  if (error instanceof UserDocHttpError) {
    if (error.status === 403 && error.code === 'COLLABORATION_FORBIDDEN') return t('scope.permissionPending')
    if (error.code === 'DOCUMENT_ATTACHMENT_TARGET_UNAVAILABLE') return t('action.attach.error')
    if (error.code === 'INSTANCE_STARTING') return t('error.runtimeStarting')
    if (error.code === 'INSTANCE_UNREACHABLE' || error.code === 'COLLABORATION_UNAVAILABLE'
      || error.code === 'DOCUMENT_SCOPE_TIMEOUT') {
      return t('error.runtimeUnavailable')
    }
    if (error.code === 'DOCUMENT_LIST_QUERY') return t('error.listQuery')
    if (error.code === 'DOCUMENT_TRASH_NOT_FOUND') return t('error.trashUnavailable')
    if (error.code === 'DOCUMENT_TRASH_CONFLICT') return t('error.trashConflict')
    if (error.code === 'DOCUMENT_RESTORE_CONFLICT') return t('trash.restore.error')
    if (error.status >= 500 && /<(!doctype|html)\b/iu.test(error.message)) return t('error.runtimeUnavailable')
  }
  return error instanceof Error ? error.message : String(error)
}

/** Whether a rejected listing belongs to a superseded or disposed request. */
function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true
    || (error instanceof Error && error.name === 'AbortError')
}

/** Link a component-lifetime signal to one listing controller and return its disposer. */
function linkAbortSignal(primary: AbortSignal | undefined, controller: AbortController): () => void {
  if (primary === undefined) return () => {}
  const abort = (): void => {
    controller.abort((primary as AbortSignal & { reason?: unknown }).reason)
  }
  if (primary.aborted) {
    abort()
    return () => {}
  }
  primary.addEventListener('abort', abort, { once: true })
  return () => { primary.removeEventListener('abort', abort) }
}

type FolderEditor =
  | { mode: 'create'; parentDirectoryId: UserDocDirectoryIdType }
  | { mode: 'rename'; directory: UserDocDirectoryRef }

interface Breadcrumb {
  directoryId: UserDocDirectoryIdType
  name: string
}

interface CopyTargetOption {
  value: string
  label: string
  target: UserDocScope
}

interface SourceOption {
  value: string
  label: string
  scope: UserDocScope
  mode: 'ro' | 'rw'
}

type MobileScopeOption =
  | { value: string; label: string; description: string; kind: 'all' | 'personal' | 'source' }
  | { value: string; label: string; description: string; kind: 'project'; projectId: number }

interface OverviewCopyTarget {
  readonly row: UserDocCatalogRow
  readonly source: UserDocScope
}

interface FailedCopyItem {
  readonly docId: UserDocIdType
  readonly name: string
  readonly source: UserDocScope
  readonly target: UserDocScope
  readonly directory?: UserDocDirectoryIdType
  readonly attachGeneration?: number
}

interface ServerPageInfo {
  readonly totalDocuments?: number | null
  readonly totalDirectories?: number
  readonly nextCursor?: string
}

interface ServerPageRecord extends ServerPageInfo {
  readonly documents: readonly UserDocRef[]
  readonly directories: readonly UserDocDirectoryRef[]
  readonly directoryId: UserDocDirectoryIdType
  readonly parentDirectoryId?: UserDocDirectoryIdType
  readonly limits: UserDocLimits | null
  readonly totalDocuments: number | null
  /** Timestamp when this metadata page entered the mounted manager's cache. */
  readonly cachedAt?: number
}

/**
 * Assemble one cached metadata page from a listing response's paging fields.
 * @param response - browse response carrying paging metadata.
 * @param body - resolved row fields for the page.
 * @returns the cache record.
 */
function serverPageRecordFrom(
  response: {
    readonly parentDirectoryId?: UserDocDirectoryIdType
    readonly limits?: UserDocLimits
    readonly totalDocuments?: number
    readonly totalDirectories?: number
    readonly nextCursor?: string
  },
  body: Pick<ServerPageRecord, 'documents' | 'directories' | 'directoryId'>,
): ServerPageRecord {
  return {
    ...body,
    ...(response.parentDirectoryId === undefined ? {} : { parentDirectoryId: response.parentDirectoryId }),
    limits: response.limits ?? null,
    totalDocuments: typeof response.totalDocuments === 'number' ? response.totalDocuments : null,
    ...(response.totalDirectories === undefined ? {} : { totalDirectories: response.totalDirectories }),
    ...(response.nextCursor === undefined ? {} : { nextCursor: response.nextCursor }),
  }
}

interface LegacyListingRecord {
  readonly documents: readonly UserDocRef[]
  readonly directories: readonly UserDocDirectoryRef[]
  readonly directoryId: UserDocDirectoryIdType
  readonly limits: UserDocLimits | null
  /** Timestamp when this metadata listing entered the mounted manager's cache. */
  readonly cachedAt?: number
}

interface ScopeListingResponse {
  readonly documents: readonly (UserDocTransferListedDocument | UserDocRef)[]
  readonly directories?: readonly UserDocDirectoryRef[]
  readonly directoryId?: UserDocDirectoryIdType
  readonly parentDirectoryId?: UserDocDirectoryIdType
  readonly limits?: UserDocLimits
  readonly totalDocuments?: number
  readonly totalDirectories?: number
  readonly nextCursor?: string
}

type CacheFreshness = 'fresh' | 'stale'

interface CachedListing<T> {
  readonly value: T
  readonly freshness: CacheFreshness
  readonly paged: boolean
}

type MobileSheetState =
  | { kind: 'scope'; mode: 'view' | 'source' | 'upload'; query: string }
  | { kind: 'more' }
  | { kind: 'document'; document: UserDocRef }
  | { kind: 'directory'; directory: UserDocDirectoryRef }
  | { kind: 'overview'; row: UserDocCatalogRow }
  | { kind: 'selection' }

const MAX_PREVIEW_TEXT_BYTES = 256 * 1024
const ROOT_DIRECTORY_ID = '' as UserDocDirectoryIdType
const MAX_SERVER_PAGE_CACHE_KEYS = 24
const MAX_SERVER_PAGES_PER_KEY = 8
const MAX_LEGACY_LISTING_CACHE_ENTRIES = 24
/** Metadata remains immediately reusable during normal manager interactions. */
const DOCUMENT_LISTING_FRESH_TTL_MS = 30_000
/** Stale metadata is retained briefly so a slow runtime never blanks the UI. */
const DOCUMENT_LISTING_MAX_AGE_MS = 5 * 60_000

const DEFAULT_SORT: DocumentSort = { key: 'date', dir: 'desc' }

/** Wire sort value used by the paged document endpoint. */
function wireSort(sort: DocumentSort): NonNullable<UserDocListQuery['sort']> {
  const key = sort.key === 'date' ? 'date' : sort.key === 'name' ? 'name' : 'size'
  return `${key}-${sort.dir}`
}

/** Stable key for a scope so page caches never cross an authorization context. */
function scopeCacheKey(value: UserDocScope): string {
  const owner = value.kind === 'personal' ? 'personal' : `project:${String(value.projectId)}`
  return value.nodeId === undefined ? owner : `${owner}@${value.nodeId}`
}

/** Stable cache key for one scope, directory, and listing request. */
function documentListingCacheKey(
  target: UserDocScope,
  directoryId: UserDocDirectoryIdType,
  query: string,
  type: DocumentTypeFilter,
  sort: NonNullable<UserDocListQuery['sort']>,
): string {
  return JSON.stringify({
    scope: scopeCacheKey(target),
    directory: String(directoryId),
    query,
    type,
    sort,
  })
}

/** Compare scope identities without depending on display labels or modes. */
function sameDocumentScope(left: UserDocScope, right: UserDocScope): boolean {
  if (left.kind !== right.kind || left.nodeId !== right.nodeId) return false
  return left.kind === 'personal' || (right.kind === 'project' && left.projectId === right.projectId)
}

function documentScopeOf(value: DocumentsWorkspaceScope): UserDocScope {
  const owner: UserDocScope = value.kind === 'project' && value.projectId !== undefined
    ? { kind: 'project', projectId: value.projectId }
    : { kind: 'personal' }
  return { ...owner, ...(value.nodeId === undefined ? {} : { nodeId: value.nodeId }),
    ...(value.nodeName === undefined ? {} : { nodeName: value.nodeName }) }
}

function catalogRowScope(row: UserDocCatalogRow): UserDocScope {
  const owner: UserDocScope = row.scope.kind === 'project' && row.scope.id !== undefined
    ? { kind: 'project', projectId: row.scope.id }
    : { kind: 'personal' }
  return { ...owner, ...(row.scope.nodeId === undefined ? {} : { nodeId: row.scope.nodeId }) }
}

const SORT_OPTIONS: readonly { value: string; key: DocumentSortKey; dir: DocumentSortDir; label: DocumentsKey }[] = [
  { value: 'date:desc', key: 'date', dir: 'desc', label: 'modal.sort.dateDesc' },
  { value: 'date:asc', key: 'date', dir: 'asc', label: 'modal.sort.dateAsc' },
  { value: 'name:asc', key: 'name', dir: 'asc', label: 'modal.sort.nameAsc' },
  { value: 'name:desc', key: 'name', dir: 'desc', label: 'modal.sort.nameDesc' },
  { value: 'size:desc', key: 'size', dir: 'desc', label: 'modal.sort.sizeDesc' },
  { value: 'size:asc', key: 'size', dir: 'asc', label: 'modal.sort.sizeAsc' },
]

const TYPE_OPTIONS: readonly { value: DocumentTypeFilter; label: DocumentsKey }[] = [
  { value: 'all', label: 'modal.type.all' },
  { value: 'image', label: 'modal.type.image' },
  { value: 'pdf', label: 'modal.type.pdf' },
  { value: 'text', label: 'modal.type.text' },
  { value: 'other', label: 'modal.type.other' },
]

function fileListOf(list: FileList | readonly File[]): File[] {
  return Array.from(list)
}

function parseSort(value: string): DocumentSort {
  const option = SORT_OPTIONS.find(entry => entry.value === value)
  /* v8 ignore next -- the sort <select> only emits SORT_OPTIONS values */
  return option === undefined ? DEFAULT_SORT : { key: option.key, dir: option.dir }
}

function projectModeLabel(mode: 'ro' | 'rw', t: (key: DocumentsKey) => string): string {
  return t(mode === 'rw' ? 'scope.project.mode.editable' : 'scope.project.mode.readOnly')
}

function documentMetaLabel(
  document: Pick<UserDocRef, 'bytes' | 'modifiedAt'>,
  t: (key: DocumentsKey, params?: Record<string, string>) => string,
  includeDate: boolean,
): string {
  const size = formatBytes(document.bytes)
  if (!includeDate) return size
  return t('document.meta', {
    size,
    date: getDateGroup(document.modifiedAt, t('date.unknown')),
  })
}

function overviewMetaLabel(
  row: UserDocCatalogRow,
  t: (key: DocumentsKey, params?: Record<string, string>) => string,
): string {
  return t('overview.meta', {
    scope: row.scope.label,
    size: formatBytes(row.bytes),
    owner: row.owner?.displayName ?? t('scope.owner.unknown'),
  })
}

function trashMetaLabel(
  document: UserDocTrashRef,
  t: (key: DocumentsKey, params?: Record<string, string>) => string,
): string {
  const days = Math.max(0, Math.ceil((document.purgeAfter - Date.now()) / 86_400_000))
  return t('trash.meta', { date: getDateGroup(document.trashedAt, t('date.unknown')), days: String(days) })
}

function sameTrashEntry(left: UserDocTrashRef, right: UserDocTrashRef): boolean {
  if (left.trashId !== undefined || right.trashId !== undefined) return left.trashId === right.trashId
  if (left.identity !== undefined || right.identity !== undefined) {
    return left.docId === right.docId && left.identity?.incarnationId === right.identity?.incarnationId
  }
  return left.docId === right.docId && left.trashedAt === right.trashedAt
}

function breadcrumbs(directoryId: UserDocDirectoryIdType, rootName: string): Breadcrumb[] {
  const result: Breadcrumb[] = [{ directoryId: ROOT_DIRECTORY_ID, name: rootName }]
  const path: string[] = []
  for (const segment of String(directoryId).split('/').filter(Boolean)) {
    path.push(segment)
    result.push({ directoryId: path.join('/') as UserDocDirectoryIdType, name: segment })
  }
  return result
}

function parentDirectory(directoryId: UserDocDirectoryIdType): UserDocDirectoryIdType {
  const segments = String(directoryId).split('/').filter(Boolean)
  segments.pop()
  return segments.join('/') as UserDocDirectoryIdType
}

function normalizeDirectoryRef(value: {
  readonly directoryId: string
  readonly name: string
  readonly path?: string
  readonly modifiedAt?: number
}): UserDocDirectoryRef {
  return {
    directoryId: value.directoryId as UserDocDirectoryIdType,
    name: value.name,
    path: value.path ?? '',
    modifiedAt: value.modifiedAt ?? 0,
  }
}

/**
 * Workspace document manager dialog: folder navigation and management plus
 * document search, sort, paging, upload, preview, move, download, and delete.
 * @param props.open - whether the dialog is showing.
 * @param props.onClose - Escape, mask click, or the header close control.
 * @param props.t - localized documents dictionary.
 * @param props.onAttachDocument - optional callback for adding an existing document to the composer.
 * @returns the manager dialog plus nested delete-confirm and preview dialogs.
 */
export const DocumentsModal: FC<DocumentsModalProps> = ({
  open, onClose, t, mode = 'manage', showComputer = false, allowDownloads = true, permissionRefreshMs, allowedNodeId, onAttachDocument, canAttachDocument, privateResourceUrl, onShare, attachmentScope, attachmentTargetId,
  renderFactorySlot,
}) => {
  const phone = useMediaQuery('(max-width: 767px)')
  const shortViewport = useMediaQuery('(max-width: 1100px) and (max-height: 480px)')
  const fullScreenPreview = phone || shortViewport
  const [searchEditing, setSearchEditing] = useState(false)
  const touch = useMediaQuery('(pointer: coarse)')
  const compactNavigation = useMediaQuery('(max-width: 1100px)')
  const FileTypeIcon = useFileTypeIcon(open)
  const [documents, setDocuments] = useState<UserDocRef[]>([])
  const [directories, setDirectories] = useState<UserDocDirectoryRef[]>([])
  const [currentDirectoryId, setCurrentDirectoryId] = useState<UserDocDirectoryIdType>(ROOT_DIRECTORY_ID)
  const directoryNavigation = useRef<{ directoryId: UserDocDirectoryIdType } | null>(null)
  const [limits, setLimits] = useState<UserDocLimits | null>(null)
  const [totalDocuments, setTotalDocuments] = useState<number | null>(null)
  const [scope, setScope] = useState<DocumentsWorkspaceScope>({ kind: 'personal' })
  const [allLocations, setLocations] = useState<UserDocLocationPage | undefined>()
  const locations = useMemo(() => allLocations === undefined ? undefined : allowedNodeId === undefined ? allLocations
    : { ...allLocations, items: allLocations.items.filter(item => item.scope.nodeId === allowedNodeId) }, [allLocations, allowedNodeId])
  const recheckAfterWriteDenied = useRef<(() => void) | null>(null)
  const [locationsPage, setLocationsPage] = useState<{ cursor: string }>()
  const [locationsError, setLocationsError] = useState(false)
  const [locationsLoading, setLocationsLoading] = useState(false)
  const [deniedScopes, setDeniedScopes] = useState<ReadonlySet<string>>(() => new Set())
  const permissionVersion = useRef(0)
  const deniedAt = useRef(new Map<string, number>())
  const locationNames = useRef({ epoch: 0, requests: new Map<string, AbortController>() })
  useEffect(() => {
    const owner = locationNames.current
    owner.epoch++
    return () => {
      owner.epoch++
      for (const request of owner.requests.values()) request.abort()
      owner.requests.clear()
    }
  }, [open, scope.nodeId, scope.accountId, allowedNodeId])
  useEffect(() => { setLocationsPage(undefined) }, [allowedNodeId])
  useEffect(() => {
    if (!open || scope.nodeId === undefined) return
    const controller = new AbortController()
    const locationsCursor = locationsPage?.cursor
    setLocationsLoading(true)
    const authorizedAt = permissionVersion.current
    void readDocumentLocations(controller.signal, locationsCursor).then((page) => {
      if (!controller.signal.aborted) {
        setLocations((previous) => {
          if (page === undefined || locationsCursor === undefined) return page
          const items = new Map((previous?.items ?? []).map(item => [scopeCacheKey(item.scope), item]))
          for (const item of page.items) items.set(scopeCacheKey(item.scope), item)
          return { items: [...items.values()], nextCursor: page.nextCursor }
        })
        setLocationsError(false)
        if (page !== undefined) confirmScopePermissions(page.items.map(item => scopeCacheKey(item.scope)), authorizedAt)
        const groups = new Map<string, number[]>()
        for (const item of page?.items ?? []) {
          if (item.metadataOnNode && item.scope.kind === 'project' && item.scope.nodeId) {
            const ids = groups.get(item.scope.nodeId) ?? []
            ids.push(item.scope.projectId)
            groups.set(item.scope.nodeId, ids)
          }
        }
        const owner = locationNames.current, epoch = owner.epoch
        for (const [nodeId, ids] of groups) for (let start = 0; start < ids.length; start += 32) {
          const batch = ids.slice(start, start + 32), key = JSON.stringify([nodeId, batch])
          if (owner.requests.has(key)) continue
          const namesRequest = new AbortController()
          owner.requests.set(key, namesRequest)
          void readDocumentProjectNames(nodeId, batch, namesRequest.signal).then((names) => {
            if (namesRequest.signal.aborted || owner.epoch !== epoch) return
            setLocations(previous => previous === undefined ? previous : { ...previous, items: previous.items.map((item) => {
              if (item.scope.nodeId !== nodeId || item.scope.kind !== 'project'
                || (deniedAt.current.get(scopeCacheKey(item.scope)) ?? 0) > authorizedAt) return item
              const name = names.get(item.scope.projectId)
              if (name === undefined) return item
              const { metadataOnNode: _pending, ...location } = item
              return { ...location, name }
            }) })
          }, () => {
            if (!namesRequest.signal.aborted && owner.epoch === epoch) setLocationsError(true)
          }).finally(() => {
            if (owner.requests.get(key) === namesRequest) owner.requests.delete(key)
          })
        }
      }
    }, () => { if (!controller.signal.aborted) setLocationsError(true) }).finally(() => {
      if (!controller.signal.aborted) setLocationsLoading(false)
    })
    return () => { controller.abort() }
  }, [open, locationsPage, scope.nodeId, scope.accountId, allowedNodeId])
  const [scopeStatus, setScopeStatus] = useState<'loading' | 'ready' | 'stale'>('loading')
  const displayedScope = useRef<UserDocScope>({ kind: 'personal' })
  const [scopeView, setScopeView] = useState<SourceOption | null>(null)
  const [alternateSource, setAlternateSource] = useState<SourceOption | null>(null)
  const [sourcePickerOpen, setSourcePickerOpen] = useState(false)
  const [sourcePickerValue, setSourcePickerValue] = useState('')
  const [sourcePickerQuery, setSourcePickerQuery] = useState('')
  const [sourcePickerLoading, setSourcePickerLoading] = useState(false)
  const [uploadScopePickerOpen, setUploadScopePickerOpen] = useState(false)
  const [uploadScopePickerValue, setUploadScopePickerValue] = useState('')
  const [uploadScopePickerQuery, setUploadScopePickerQuery] = useState('')
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [pendingScopeLabel, setPendingScopeLabel] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [pendingAttachments, setPendingAttachments] = useState<UserDocRef[]>([])
  const copiedAttachments = useRef(new Map<string, UserDocRef>())
  const attachmentGeneration = useRef(0)
  useLayoutEffect(() => {
    attachmentGeneration.current++
    copiedAttachments.current = new Map()
    setPendingAttachments([])
  }, [attachmentTargetId, scope.accountId])
  useEffect(() => {
    if (!open && pendingAttachments.length === 0) copiedAttachments.current.clear()
  }, [open, pendingAttachments.length])
  const [modalError, setModalError] = useState('')
  const [query, setQuery] = useState('')
  const [typeFilter, setTypeFilter] = useState<DocumentTypeFilter>('all')
  const [sortValue, setSortValue] = useState('date:desc')
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [selectedRecords, setSelectedRecords] = useState<Map<string, UserDocRef>>(() => new Map())
  const [uploading, setUploading] = useState(false)
  const [progress, setProgress] = useState<UploadProgress | null>(null)
  const [uploadFeedback, setUploadFeedback] = useState<UploadBatchFeedback | null>(null)
  const uploadBatch = useRef<UploadBatch | null>(null)
  const [dropActive, setDropActive] = useState(false)
  const [deleteTargets, setDeleteTargets] = useState<UserDocRef[] | null>(null)
  const [folderEditor, setFolderEditor] = useState<FolderEditor | null>(null)
  const [folderName, setFolderName] = useState('')
  const [deleteDirectory, setDeleteDirectory] = useState<UserDocDirectoryRef | null>(null)
  const [moveTargets, setMoveTargets] = useState<UserDocRef[] | null>(null)
  const [moveDirectories, setMoveDirectories] = useState<UserDocDirectoryRef[]>([])
  const [moveDirectoryId, setMoveDirectoryId] = useState<UserDocDirectoryIdType>(ROOT_DIRECTORY_ID)
  const [moveLoading, setMoveLoading] = useState(false)
  const [copySourceScope, setCopySourceScope] = useState<UserDocScope | null>(null)
  const [copyTargets, setCopyTargets] = useState<CopyTargetOption[] | null>(null)
  const [singleCopyDocument, setSingleCopyDocument] = useState<UserDocRef | null>(null)
  const [copyTarget, setCopyTarget] = useState<string>('personal')
  const [copyLoading, setCopyLoading] = useState(false)
  const [copyDirectories, setCopyDirectories] = useState<Array<{ directoryId: UserDocDirectoryIdType; name: string }>>([])
  const [copyDirectory, setCopyDirectory] = useState<UserDocDirectoryIdType>(ROOT_DIRECTORY_ID)
  const [copyDirectoryStatus, setCopyDirectoryStatus] = useState<'loading' | 'failed' | 'ready'>('loading')
  const [copyDirectoryAttempt, setCopyDirectoryAttempt] = useState(0)
  const [copyFolderName, setCopyFolderName] = useState('')
  const [copyFolderCreating, setCopyFolderCreating] = useState(false)
  const [failedCopyItems, setFailedCopyItems] = useState<FailedCopyItem[]>([])
  const [retryingCopyId, setRetryingCopyId] = useState<string | null>(null)
  const [previewDoc, setPreviewDoc] = useState<UserDocRef | null>(null)
  const [previewContext, setPreviewContext] = useState('')
  const [rowMenuId, setRowMenuId] = useState<string | null>(null)
  const [scopeFilter, setScopeFilter] = useState('')
  const [limitsOpen, setLimitsOpen] = useState(false)
  const [toolsOpen, setToolsOpen] = useState(false)
  const previewTriggers = useRef(new Map<string, HTMLButtonElement>())
  const actionReturnTarget = useRef<HTMLButtonElement | null>(null)
  const captureActionAnchor = (button: HTMLButtonElement) => {
    actionReturnTarget.current = button
    button.focus({ preventScroll: true })
  }
  const focusActionAnchor = () => {
    if (actionReturnTarget.current?.isConnected === true) actionReturnTarget.current.focus({ preventScroll: true })
  }
  const overlayGeneration = useRef(0)
  const pendingDownloads = useRef(new Map<AbortController, string>())
  const trashReturnFocusPending = useRef(false)
  const copyDialogGeneration = useRef(0)
  useEffect(() => {
    return () => { overlayGeneration.current += 1 }
  }, [open])
  useLayoutEffect(() => {
    const pending = pendingDownloads.current
    return () => {
      for (const controller of pending.keys()) controller.abort()
      pending.clear()
    }
  }, [scope.accountId])
  useEffect(() => {
    copyDialogGeneration.current += 1
    setCopyFolderCreating(false)
    setRetryingCopyId(null)
  }, [copyTargets])
  const [overviewMode, setOverviewMode] = useState(false)
  const [overviewRows, setOverviewRows] = useState<UserDocCatalogRow[]>([])
  const [overviewPage, setOverviewPage] = useState(1)
  const [overviewServerPaging, setOverviewServerPaging] = useState(false)
  const [overviewEntry, setOverviewEntry] = useState(allowedNodeId)
  const [overviewTotalDocuments, setOverviewTotalDocuments] = useState<number | null>(null)
  const [overviewNextCursor, setOverviewNextCursor] = useState<string | undefined>()
  const overviewCursors = useRef<string[]>([])
  const [overviewLoading, setOverviewLoading] = useState(false)
  const [overviewCopyRow, setOverviewCopyRow] = useState<OverviewCopyTarget | null>(null)
  const [overviewError, setOverviewError] = useState('')
  const [unavailableDocumentComputers, setUnavailableDocumentComputers] = useState(0)
  const [overviewCompleting, setOverviewCompleting] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyItems, setHistoryItems] = useState<UserDocCatalogHistoryItem[]>([])
  const historyController = useRef<AbortController | null>(null)
  const [mobileSheet, setMobileSheet] = useState<MobileSheetState | null>(null)
  const [trashMode, setTrashMode] = useState(false)
  const [trashDocuments, setTrashDocuments] = useState<UserDocTrashRef[]>([])
  const [trashLoading, setTrashLoading] = useState(false)
  const [trashNextCursor, setTrashNextCursor] = useState<string | undefined>()
  const [trashPage, setTrashPage] = useState(1)
  const trashCursors = useRef<string[]>([])
  const [purgeTarget, setPurgeTarget] = useState<UserDocTrashRef | null>(null)
  /** Whether the current provider answered with the cursor-based listing contract. */
  const [serverPaging, setServerPaging] = useState(false)
  const [serverPageInfo, setServerPageInfo] = useState<ServerPageInfo | null>(null)
  const serverNextCursor = serverPageInfo?.nextCursor
  const serverTotalDirectories = serverPageInfo?.totalDirectories
  const serverTotalEntries = typeof serverPageInfo?.totalDocuments === 'number'
    ? serverPageInfo.totalDocuments + (serverTotalDirectories ?? 0)
    : null
  const serverPagingRef = useRef(false)
  const listingReadyRef = useRef(false)
  const serverPages = useRef(new Map<string, Map<number, ServerPageRecord>>())
  const serverRequestGeneration = useRef(0)
  const serverLoadedKey = useRef<string | null>(null)
  const pendingRuntimePages = useRef<{
    readonly generation: number
    readonly directoryId: UserDocDirectoryIdType
    readonly query: string
    readonly type: DocumentTypeFilter
    readonly sort: NonNullable<UserDocListQuery['sort']>
    readonly pages: Map<number, ServerPageRecord>
  } | null>(null)
  const pendingRuntimeLegacy = useRef<{
    readonly generation: number
    readonly directoryId: UserDocDirectoryIdType
    readonly query: string
    readonly type: DocumentTypeFilter
    readonly sort: NonNullable<UserDocListQuery['sort']>
    readonly listing: LegacyListingRecord
  } | null>(null)
  /** True while a refreshed account context is still deciding the runtime scope. */
  const scopeResolutionPending = useRef(false)
  const listingController = useRef<AbortController | null>(null)
  const overviewRequestGeneration = useRef(0)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const dragDepth = useRef(0)
  const loadGeneration = useRef(0)
  const scopeNavigation = useRef<number | null>(null)
  const requestScope = useRef(attachmentScope)
  requestScope.current = attachmentScope ?? documentScopeOf(scope)
  const userDocs = useRef(createUserDocClient(privateResourceUrl, () => requestScope.current))
  const listingCache = useRef(new Map<string, LegacyListingRecord>())
  const scopeCache = useRef<DocumentsWorkspaceScope | null>(null)
  const overviewCache = useRef<{ readonly key: string; readonly response: UserDocCatalogOverview } | null>(null)
  const overviewLoadedKey = useRef<string | null>(null)

  const [saveRevision, setSaveRevision] = useState(0)
  const clearListings = useCallback(() => {
    // Saving a document can change both the count and the cursor chain.
    listingCache.current.clear()
    serverPages.current.clear()
    serverLoadedKey.current = null
    overviewCache.current = null
  }, [])
  useEffect(() => {
    const saved = (): void => {
      clearListings()
      setSaveRevision(value => value + 1)
    }
    window.addEventListener('dsh-documents-changed', saved)
    return () => { window.removeEventListener('dsh-documents-changed', saved) }
  }, [clearListings])

  const beginListingRequest = (): { controller: AbortController; signal: AbortSignal } => {
    listingController.current?.abort()
    const controller = new AbortController()
    listingController.current = controller
    return { controller, signal: controller.signal }
  }

  const finishListingRequest = (controller: AbortController): void => {
    if (listingController.current === controller) listingController.current = null
  }

  const cacheFreshness = (cachedAt: number | undefined, now = Date.now()): CacheFreshness | 'expired' => {
    if (cachedAt === undefined || !Number.isFinite(cachedAt)) return 'expired'
    const age = Math.max(0, now - cachedAt)
    if (age > DOCUMENT_LISTING_MAX_AGE_MS) return 'expired'
    return age <= DOCUMENT_LISTING_FRESH_TTL_MS ? 'fresh' : 'stale'
  }

  const rememberLegacyListing = (key: string, value: LegacyListingRecord): void => {
    const now = Date.now()
    const stored: LegacyListingRecord = {
      ...value,
      cachedAt: value.cachedAt ?? now,
    }
    serverPages.current.delete(key)
    listingCache.current.delete(key)
    listingCache.current.set(key, stored)
    while (listingCache.current.size > MAX_LEGACY_LISTING_CACHE_ENTRIES) {
      const oldestKey = listingCache.current.keys().next().value
      if (oldestKey === undefined) break
      listingCache.current.delete(oldestKey)
    }
  }

  const readCachedLegacyListing = (key: string): CachedListing<LegacyListingRecord> | undefined => {
    const record = listingCache.current.get(key)
    if (record === undefined) return undefined
    const freshness = cacheFreshness(record.cachedAt)
    if (freshness === 'expired') {
      listingCache.current.delete(key)
      return undefined
    }
    listingCache.current.delete(key)
    listingCache.current.set(key, record)
    return { value: record, freshness, paged: false }
  }

  const remoteListingKey = (target: UserDocScope): string => documentListingCacheKey(
    target, ROOT_DIRECTORY_ID, '', typeFilter, wireSort(parseSort(sortValue)),
  )

  const readCachedServerPage = (key: string, pageNumber: number): CachedListing<ServerPageRecord> | undefined => {
    const pages = serverPages.current.get(key)
    const record = pages?.get(pageNumber)
    if (record === undefined) return undefined
    const freshness = cacheFreshness(record.cachedAt)
    if (freshness === 'expired') {
      pages?.delete(pageNumber)
      if (pages !== undefined && pages.size === 0) serverPages.current.delete(key)
      return undefined
    }
    pages?.delete(pageNumber)
    pages?.set(pageNumber, record)
    if (pages !== undefined) {
      serverPages.current.delete(key)
      serverPages.current.set(key, pages)
    }
    return { value: record, freshness, paged: true }
  }

  const readCachedListing = (key: string, pageNumber = 1): CachedListing<ServerPageRecord> | undefined => {
    const server = readCachedServerPage(key, pageNumber)
    if (server !== undefined) return server
    const legacy = readCachedLegacyListing(key)
    if (legacy === undefined) return undefined
    return {
      value: {
        documents: legacy.value.documents,
        directories: legacy.value.directories,
        directoryId: legacy.value.directoryId,
        limits: legacy.value.limits,
        totalDocuments: legacy.value.documents.length,
        ...(legacy.value.cachedAt === undefined ? {} : { cachedAt: legacy.value.cachedAt }),
      },
      freshness: legacy.freshness,
      paged: false,
    }
  }

  const cachedRemoteListing = (target: UserDocScope): CachedListing<ServerPageRecord> | undefined => {
    return readCachedListing(remoteListingKey(target))
  }

  const rememberServerPage = (key: string, pageNumber: number, record: ServerPageRecord): void => {
    const now = Date.now()
    const stored: ServerPageRecord = {
      ...record,
      cachedAt: record.cachedAt ?? now,
    }
    listingCache.current.delete(key)
    let pages = serverPages.current.get(key)
    if (pages === undefined) {
      pages = new Map<number, ServerPageRecord>()
      serverPages.current.set(key, pages)
    }
    pages.delete(pageNumber)
    pages.set(pageNumber, stored)
    serverPages.current.delete(key)
    serverPages.current.set(key, pages)
    while (pages.size > MAX_SERVER_PAGES_PER_KEY) {
      const keys = [...pages.keys()]
      const oldest = keys.find(value => value !== 1) ?? keys[0]
      if (oldest === undefined) break
      pages.delete(oldest)
    }
    while (serverPages.current.size > MAX_SERVER_PAGE_CACHE_KEYS) {
      const oldestKey = serverPages.current.keys().next().value
      if (oldestKey === undefined) break
      serverPages.current.delete(oldestKey)
    }
  }

  /** Remove expired metadata opportunistically so it does not consume cache capacity. */
  const pruneDocumentCaches = (): void => {
    for (const [key, record] of listingCache.current) {
      if (cacheFreshness(record.cachedAt) === 'expired') listingCache.current.delete(key)
    }
    for (const [key, pages] of serverPages.current) {
      for (const [pageNumber, record] of pages) {
        if (cacheFreshness(record.cachedAt) === 'expired') pages.delete(pageNumber)
      }
      if (pages.size === 0) serverPages.current.delete(key)
    }
  }

  /** Expire freshness without discarding visible or scope-pending continuation chains. */
  const markDocumentCachesStale = (): void => {
    const staleAt = Date.now() - DOCUMENT_LISTING_FRESH_TTL_MS - 1
    const stale = <T extends { readonly cachedAt?: number }>(record: T): T => ({
      ...record, cachedAt: Math.min(record.cachedAt ?? staleAt, staleAt),
    })
    for (const [key, record] of listingCache.current) listingCache.current.set(key, stale(record))
    for (const pages of serverPages.current.values()) {
      for (const [number, record] of pages) pages.set(number, stale(record))
    }
    const pending = pendingRuntimePages.current
    if (pending !== null) {
      for (const [number, record] of pending.pages) pending.pages.set(number, stale(record))
    }
    const legacy = pendingRuntimeLegacy.current
    if (legacy !== null) pendingRuntimeLegacy.current = { ...legacy, listing: stale(legacy.listing) }
  }

  const pendingRuntimePageMatches = (
    pending: {
      readonly generation: number
      readonly directoryId: UserDocDirectoryIdType
      readonly query: string
      readonly type: DocumentTypeFilter
      readonly sort: NonNullable<UserDocListQuery['sort']>
      readonly pages: Map<number, ServerPageRecord>
    },
    generation: number,
    directoryId: UserDocDirectoryIdType,
  ): boolean => pending.generation === generation
    && pending.directoryId === directoryId
    && pending.query === query.trim()
    && pending.type === typeFilter
    && pending.sort === wireSort(parseSort(sortValue))

  const rememberPendingRuntimePage = (
    pending: {
      readonly pages: Map<number, ServerPageRecord>
    },
    pageNumber: number,
    record: ServerPageRecord,
  ): void => {
    pending.pages.set(pageNumber, record)
    while (pending.pages.size > MAX_SERVER_PAGES_PER_KEY) {
      const keys = [...pending.pages.keys()]
      const oldest = keys.find(value => value !== 1) ?? keys[0]
      if (oldest === undefined) break
      pending.pages.delete(oldest)
    }
  }

  /** Move an initial runtime page chain into the scope-qualified cache. */
  const settlePendingRuntimePages = (target: UserDocScope, generation: number): string | null => {
    const pending = pendingRuntimePages.current
    if (pending !== null && pending.generation === generation) {
      const key = documentListingCacheKey(target, pending.directoryId, pending.query, pending.type, pending.sort)
      for (const [pageNumber, record] of pending.pages) rememberServerPage(key, pageNumber, record)
      pendingRuntimePages.current = null
      return key
    }
    const legacy = pendingRuntimeLegacy.current
    if (legacy !== null && legacy.generation === generation) {
      const key = documentListingCacheKey(target, legacy.directoryId, legacy.query, legacy.type, legacy.sort)
      rememberLegacyListing(key, legacy.listing)
      pendingRuntimeLegacy.current = null
      return key
    }
    return null
  }

  const runtimeListingScopePending = (): boolean => (scopeCache.current === null || scopeResolutionPending.current)
    && scopeView === null
    && alternateSource === null

  const discardPendingRuntimePages = (): void => {
    pendingRuntimePages.current = null
    pendingRuntimeLegacy.current = null
    scopeResolutionPending.current = false
  }

  const runtimeScope = (): UserDocScope => documentScopeOf(scope)
  const locate = (target: UserDocScope): UserDocScope => {
    if (target.nodeId !== undefined) return target
    const match = target.kind === 'project' ? locations?.items.find(item => item.scope.kind === 'project' && item.scope.projectId === target.projectId) : undefined
    if (match !== undefined) return match.scope
    const nodeId = attachmentScope?.nodeId ?? scope.nodeId
    const nodeName = attachmentScope?.nodeName ?? scope.nodeName
    return target.kind === 'personal' && nodeId !== undefined ? { ...target, nodeId, ...(nodeName === undefined ? {} : { nodeName }) } : target
  }

  const cachedRuntimeScope = (): UserDocScope => scopeCache.current === null
    ? { kind: 'personal' }
    : documentScopeOf(scopeCache.current)

  const listingScope = (): UserDocScope => scopeView?.scope ?? alternateSource?.scope ?? runtimeScope()
  displayedScope.current = listingScope()
  const historyScope = scopeCacheKey(displayedScope.current)
  useLayoutEffect(() => {
    setHistoryOpen(false)
    setHistoryLoading(false)
    setHistoryItems([])
    return () => { historyController.current?.abort() }
  }, [open, historyScope, scope.accountId, overviewMode])

  const confirmScopePermissions = (keys: readonly string[], authorizedAt: number): void => {
    const verified = new Set(keys)
    setDeniedScopes(previous => new Set([...previous].filter(key => !verified.has(key)
      || (deniedAt.current.get(key) ?? 0) > authorizedAt)))
  }

  const confirmLegacyScopePermissions = (current: DocumentsWorkspaceScope, authorizedAt: number): void => {
    if (current.nodeId !== undefined && allLocations !== undefined) return
    confirmScopePermissions((current.projects ?? []).map(project => scopeCacheKey({ kind: 'project', projectId: project.projectId,
      ...(current.nodeId === undefined ? {} : { nodeId: current.nodeId }) })), authorizedAt)
  }

  const forgetDeniedScope = (target: UserDocScope): void => {
    const key = scopeCacheKey(target)
    deniedAt.current.set(key, ++permissionVersion.current)
    for (const [controller, scopeKey] of pendingDownloads.current) {
      if (scopeKey === key) controller.abort()
    }
    setDeniedScopes(previous => new Set([...previous, key]))
    const prefix = `{"scope":${JSON.stringify(key)},`
    for (const cachedKey of listingCache.current.keys()) if (cachedKey.startsWith(prefix)) listingCache.current.delete(cachedKey)
    for (const cachedKey of serverPages.current.keys()) if (cachedKey.startsWith(prefix)) serverPages.current.delete(cachedKey)
    overviewCache.current = null
    setOverviewRows(previous => previous.filter(row => !sameDocumentScope(catalogRowScope(row), target)))
    if (!sameDocumentScope(displayedScope.current, target)) return
    clearSelection()
    setTrashMode(false)
    setUploadFeedback(null)
    setMobileSheet(null)
    setCopyTargets(null)
    setNotice('')
    setDocuments([])
    setDirectories([])
    setTrashDocuments([])
    setPreviewDoc(null)
    setDeleteTargets(null)
    setDeleteDirectory(null)
    setFolderEditor(null)
    setMoveTargets(null)
    setPurgeTarget(null)
    historyController.current?.abort()
    setHistoryLoading(false)
    setHistoryItems([])
    setHistoryOpen(false)
    setTotalDocuments(null)
    setServerPageInfo(null)
    setTrashNextCursor(undefined)
    serverLoadedKey.current = null
  }

  // A partial page cannot prove removal. Refresh modes separately so node-owned
  // names and the user's pagination cursor survive a permission change.
  const applyPermissions = useEffectEvent((modes: ReadonlyMap<string, 'ro' | 'rw'>, complete: boolean, version: number) => {
    if (version !== permissionVersion.current || allLocations === undefined) return
    for (const { scope: target } of allLocations.items) {
      const key = scopeCacheKey(target)
      if (complete && !modes.has(key) && !deniedScopes.has(key)) {
        if (sameDocumentScope(displayedScope.current, target)) listingController.current?.abort()
        forgetDeniedScope(target)
      }
    }
    if (allLocations.items.some((item) => {
      const mode = modes.get(scopeCacheKey(item.scope))
      return mode !== undefined && mode !== item.mode
    })) {
      setLocations(previous => previous && { ...previous, items: previous.items.map(item => ({
        ...item, mode: modes.get(scopeCacheKey(item.scope)) ?? item.mode,
      })) })
    }
    if (deniedScopes.size === 0) return
    confirmScopePermissions([...modes.keys()], version)
    const current = scopeCacheKey(displayedScope.current)
    if (!overviewMode && deniedScopes.has(current) && modes.has(current)) {
      setError('')
      void refreshDisplayed(true)
    }
  })
  const loadedLocations = allLocations?.items.length ?? 0
  useEffect(() => {
    if (!open || locationsLoading || loadedLocations === 0 || scope.nodeId === undefined) return
    let request: AbortController | undefined
    const refresh = (): void => {
      if (document.hidden || request !== undefined) return
      const version = permissionVersion.current
      const controller = new AbortController()
      request = controller
      void (async () => {
        const modes = new Map<string, 'ro' | 'rw'>()
        let cursor: string | undefined
        let remaining = loadedLocations
        do {
          const page = await readDocumentLocations(controller.signal, cursor)
          if (controller.signal.aborted || page === undefined) return
          for (const item of page.items) modes.set(scopeCacheKey(item.scope), item.mode)
          if (page.items.length === 0 && page.nextCursor !== null) return
          remaining -= page.items.length
          cursor = page.nextCursor ?? undefined
        } while (cursor !== undefined && remaining > 0)
        applyPermissions(modes, cursor === undefined, version)
        setLocationsError(false)
      })().catch(() => {
        if (!controller.signal.aborted) setLocationsError(true)
      }).finally(() => { if (request === controller) request = undefined })
    }
    recheckAfterWriteDenied.current = () => {
      // An earlier directory read may still report write access.
      request?.abort()
      request = undefined
      refresh()
    }
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    const timer = permissionRefreshMs === undefined ? undefined : window.setInterval(refresh, permissionRefreshMs)
    return () => {
      recheckAfterWriteDenied.current = null
      request?.abort()
      window.clearInterval(timer)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [open, permissionRefreshMs, locationsLoading, loadedLocations, scope.nodeId, scope.accountId, allowedNodeId])

  const overviewFilterKey = JSON.stringify({
    entry: allowedNodeId,
    aggregate: showComputer && allowedNodeId === undefined,
    query: query.trim(),
    type: typeFilter,
    sort: wireSort(parseSort(sortValue)),
  })
  const currentOverviewFilter = useRef(overviewFilterKey)
  currentOverviewFilter.current = overviewFilterKey

  const clearSelection = (): void => {
    setSelected(new Set())
    setSelectedRecords(new Map())
  }

  const dropSelection = (docId: string): void => {
    setSelected((prev) => {
      const next = new Set(prev)
      next.delete(docId)
      return next
    })
    setSelectedRecords((prev) => {
      if (!prev.has(docId)) return prev
      const next = new Map(prev)
      next.delete(docId)
      return next
    })
  }

  const selectedDocumentList = (): UserDocRef[] => {
    const result: UserDocRef[] = []
    for (const id of selected) {
      const document = selectedRecords.get(id) ?? documents.find(candidate => candidate.docId === id)
      if (document !== undefined) result.push(document)
    }
    return result
  }

  const listingKeyFor = (target: UserDocScope, directoryId: UserDocDirectoryIdType): string => documentListingCacheKey(
    target, directoryId, query.trim(), typeFilter, wireSort(parseSort(sortValue)),
  )

  const emptyListingKey = (target: UserDocScope, directoryId: UserDocDirectoryIdType): string => documentListingCacheKey(
    target, directoryId, '', typeFilter, wireSort(parseSort(sortValue)),
  )

  const listingKey = (directoryId: UserDocDirectoryIdType): string => listingKeyFor(
    scopeView?.scope ?? alternateSource?.scope ?? cachedRuntimeScope(), directoryId,
  )

  const queryForPage = (cursor?: string): UserDocListQuery => ({
    limit: PAGE_SIZE,
    query: query.trim(),
    type: typeFilter,
    sort: wireSort(parseSort(sortValue)),
    ...(cursor === undefined ? {} : { cursor }),
  })

  const fetchScopeListing = async (
    target: UserDocScope,
    directoryId: UserDocDirectoryIdType,
    listingQuery: UserDocListQuery,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    try {
      const result = await userDocs.current.browseScope(target, directoryId, signal, listingQuery)
      return result
    } catch (cause) {
      if (!signal?.aborted && cause instanceof UserDocHttpError && cause.status === 403) forgetDeniedScope(target)
      throw cause
    }
  }

  const isServerPage = (value: unknown): value is {
    readonly documents: readonly UserDocRef[]
    readonly directories?: readonly UserDocDirectoryRef[]
    readonly directoryId?: UserDocDirectoryIdType
    readonly parentDirectoryId?: UserDocDirectoryIdType
    readonly limits?: UserDocLimits
    readonly totalDocuments?: number
    readonly totalDirectories?: number
    readonly nextCursor?: string
  } => {
    if (value === null || typeof value !== 'object') return false
    const candidate = value as Record<string, unknown>
    return Array.isArray(candidate.documents)
      && (Object.hasOwn(candidate, 'totalDocuments') || Object.hasOwn(candidate, 'totalDirectories') || Object.hasOwn(candidate, 'nextCursor'))
  }

  const fetchListingPage = async (
    directoryId: UserDocDirectoryIdType,
    listingQuery: UserDocListQuery,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    const target = listingScope()
    const remote = scopeView !== null || alternateSource !== null
    if (!remote) return userDocs.current.browse(directoryId, signal, listingQuery)
    return fetchScopeListing(target, directoryId, listingQuery, signal)
  }

  const applyServerPage = (pageRecord: ServerPageRecord): void => {
    setDocuments([...pageRecord.documents])
    setDirectories([...pageRecord.directories])
    setCurrentDirectoryId(pageRecord.directoryId)
    setLimits(pageRecord.limits)
    setTotalDocuments(pageRecord.totalDocuments)
    setServerPageInfo(pageRecord)
  }

  const applyScopeListingResponse = (
    response: ScopeListingResponse,
    fallbackDirectoryId: UserDocDirectoryIdType,
    scope: UserDocScope,
  ): void => {
    const nextDirectoryId = response.directoryId ?? fallbackDirectoryId
    const nextDocuments = response.documents.map(document => ({ ...document, path: '' }))
    const nextDirectories = response.directories?.map(normalizeDirectoryRef) ?? []
    const key = emptyListingKey(scope, nextDirectoryId)
    setDocuments(nextDocuments)
    setDirectories(nextDirectories)
    setCurrentDirectoryId(nextDirectoryId)
    setLimits(response.limits ?? null)
    setTotalDocuments(typeof response.totalDocuments === 'number' ? response.totalDocuments : nextDocuments.length)
    if (isServerPage(response)) {
      const pageRecord = serverPageRecordFrom(response, {
        documents: nextDocuments,
        directories: nextDirectories,
        directoryId: nextDirectoryId,
      })
      rememberServerPage(key, 1, pageRecord)
      serverLoadedKey.current = key
      setServerPaging(true)
      setServerPageInfo(pageRecord)
      serverPagingRef.current = true
    } else {
      rememberLegacyListing(key, {
        documents: nextDocuments,
        directories: nextDirectories,
        directoryId: nextDirectoryId,
        limits: response.limits ?? null,
      })
      setServerPaging(false)
      setServerPageInfo(null)
      serverPagingRef.current = false
    }
  }

  const applyCachedListing = (cached: CachedListing<ServerPageRecord>): void => {
    applyServerPage(cached.value)
    setServerPaging(cached.paged)
    setServerPageInfo(cached.paged ? cached.value : null)
    serverPagingRef.current = cached.paged
    listingReadyRef.current = true
    setLoading(false)
  }

  const loadServerPage = async (
    requestedPage: number,
    directoryId: UserDocDirectoryIdType = currentDirectoryId,
    force = false,
  ): Promise<boolean> => {
    pruneDocumentCaches()
    const generation = serverRequestGeneration.current + 1
    serverRequestGeneration.current = generation
    const listingRequest = beginListingRequest()
    const requestSignal = listingRequest.signal
    const key = listingKey(directoryId)
    const runtimeScopePending = runtimeListingScopePending()
    let pagesForKey: Map<number, ServerPageRecord>
    if (runtimeScopePending) {
      // The first runtime listing can finish before account context tells us
      // which scope owns it. Keep its cursor chain out of the scope cache.
      let pending = pendingRuntimePages.current
      if (pending === null || !pendingRuntimePageMatches(pending, loadGeneration.current, directoryId) || force) {
        pending = {
          generation: loadGeneration.current,
          directoryId,
          query: query.trim(),
          type: typeFilter,
          sort: wireSort(parseSort(sortValue)),
          pages: new Map(),
        }
        pendingRuntimePages.current = pending
      }
      pagesForKey = pending.pages
      if (force) pagesForKey.clear()
    } else {
      serverLoadedKey.current = key
      pagesForKey = serverPages.current.get(key) ?? new Map<number, ServerPageRecord>()
      if (force) pagesForKey.clear()
      serverPages.current.set(key, pagesForKey)
    }
    const cachedLookup = force
      ? undefined
      : runtimeScopePending
        ? (() => {
          const pendingRecord = pagesForKey.get(requestedPage)
          return pendingRecord === undefined
            ? undefined
            : { value: pendingRecord, freshness: 'fresh' as const, paged: true as const }
        })()
        : readCachedServerPage(key, requestedPage)
    const cached = cachedLookup?.value
    const shouldRevalidate = force || cached === undefined || cachedLookup?.freshness === 'stale'
    const keepVisibleListing = listingReadyRef.current || cached !== undefined
    if (cached !== undefined) {
      applyServerPage(cached)
      setPage(requestedPage)
      serverPagingRef.current = true
      setServerPaging(true)
      listingReadyRef.current = true
    }
    setPendingScopeLabel('')
    setRefreshing(shouldRevalidate && keepVisibleListing)
    if (!keepVisibleListing) setLoading(true)
    else setLoading(false)
    setError('')
    setNotice('')
    try {
      let pageRecord = shouldRevalidate ? undefined : cached
      if (pageRecord === undefined) {
        let cursor: string | undefined
        if (requestedPage > 1) {
          // Walk from the nearest retained predecessor when the bounded cache
          // evicted earlier pages. Opaque cursors cannot be computed from totals.
          let previous = requestedPage - 1
          while (previous > 0 && !pagesForKey.has(previous)) previous--
          cursor = pagesForKey.get(previous)?.nextCursor
          for (let number = previous + 1; number < requestedPage; number++) {
            if (number > 1 && cursor === undefined) return false
            const prior = await fetchListingPage(directoryId, queryForPage(cursor), requestSignal)
            if (generation !== serverRequestGeneration.current || !isServerPage(prior)) return false
            cursor = prior.nextCursor
          }
          if (cursor === undefined) return false
        }
        const response = await fetchListingPage(directoryId, queryForPage(cursor), requestSignal) as {
          readonly documents: readonly UserDocRef[]
          readonly directories?: readonly UserDocDirectoryRef[]
          readonly directoryId?: UserDocDirectoryIdType
          readonly parentDirectoryId?: UserDocDirectoryIdType
          readonly limits?: UserDocLimits
          readonly totalDocuments?: number
          readonly totalDirectories?: number
          readonly nextCursor?: string
        }
        if (generation !== serverRequestGeneration.current) return false
        if (!isServerPage(response)) {
          if (serverLoadedKey.current === key) serverLoadedKey.current = null
          return false
        }
        const existingDirectories = response.totalDirectories === undefined ? pagesForKey.get(1)?.directories : undefined
        pageRecord = {
          ...serverPageRecordFrom(response, {
            documents: response.documents,
            directories: response.directories ?? existingDirectories ?? [],
            directoryId: response.directoryId ?? directoryId,
          }),
          limits: response.limits ?? (scopeView === null && alternateSource === null ? limits : null),
        }
        if (runtimeListingScopePending()) {
          const activePending = pendingRuntimePages.current
          if (activePending !== null && pendingRuntimePageMatches(activePending, loadGeneration.current, directoryId)) {
            rememberPendingRuntimePage(activePending, requestedPage, pageRecord)
          } else if (requestedPage === 1) {
            pendingRuntimePages.current = {
              generation: loadGeneration.current,
              directoryId,
              query: query.trim(),
              type: typeFilter,
              sort: wireSort(parseSort(sortValue)),
              pages: new Map(),
            }
            rememberPendingRuntimePage(pendingRuntimePages.current, requestedPage, pageRecord)
          }
        } else {
          rememberServerPage(key, requestedPage, pageRecord)
        }
      }
      if (generation !== serverRequestGeneration.current) return false
      applyServerPage(pageRecord)
      setPage(requestedPage)
      serverPagingRef.current = true
      setServerPaging(true)
      listingReadyRef.current = true
      return true
    } catch (cause) {
      if (generation !== serverRequestGeneration.current) return false
      if (serverLoadedKey.current === key) serverLoadedKey.current = null
      if (!isAbortError(cause, requestSignal)) setError(documentErrorMessage(cause, t))
      return false
    } finally {
      if (generation === serverRequestGeneration.current) {
        setLoading(false)
        setRefreshing(false)
        finishListingRequest(listingRequest.controller)
      }
    }
  }

  const load = async (
    directoryId: UserDocDirectoryIdType = currentDirectoryId,
    signal?: AbortSignal,
    options: { readonly refreshScope?: boolean } = {},
  ) => {
    const refreshScope = options.refreshScope === true
    setMobileSheet(null)
    clearSelection()
    overviewRequestGeneration.current += 1
    overviewLoadedKey.current = null
    const generation = loadGeneration.current + 1
    loadGeneration.current = generation
    const listingRequest = beginListingRequest()
    const unlinkAbortSignal = linkAbortSignal(signal, listingRequest.controller)
    const requestSignal = listingRequest.signal
    discardPendingRuntimePages()
    pruneDocumentCaches()
    const shouldReadScope = scopeCache.current === null || refreshScope
    scopeResolutionPending.current = shouldReadScope
    // `load` is always the active runtime path. State setters below do not
    // change the closure synchronously when the user leaves an alternate
    // scope, so bypass the selected-scope dispatcher here explicitly.
    const cachedScope = scopeCache.current
    const cachedListing = cachedScope === null
      ? undefined
      : readCachedListing(listingKeyFor(documentScopeOf(cachedScope), directoryId))
    if (cachedListing !== undefined) applyCachedListing(cachedListing)
    const shouldFetchListing = cachedListing === undefined || cachedListing.freshness === 'stale'
    const keepVisibleListing = listingReadyRef.current || cachedListing !== undefined
    setPendingScopeLabel('')
    setRefreshing(shouldFetchListing && keepVisibleListing)
    if (!keepVisibleListing) setLoading(true)
    else setLoading(false)
    setError('')
    setNotice('')
    setOverviewMode(false)
    setTrashMode(false)
    setScopeView(null)
    setAlternateSource(null)
    setUploadScopePickerOpen(false)
    serverRequestGeneration.current += 1
    if (!keepVisibleListing) {
      serverPagingRef.current = false
      setServerPaging(false)
      setServerPageInfo(null)
    }
    if (scopeStatus !== 'ready') setScopeStatus('loading')
    if (scopeCache.current !== null) {
      setScope(scopeCache.current)
      setScopeStatus('ready')
    }
    const authorizedAt = permissionVersion.current
    const scopeRequest = (shouldReadScope || cachedScope === null
      ? readDocumentsScopeResult(requestSignal)
      : Promise.resolve({ scope: cachedScope, available: true as const })).then((result) => {
      if (requestSignal.aborted || generation !== loadGeneration.current) {
        return { changed: false, confirmed: false }
      }
      if (result.available) {
        const previousScope = scopeCache.current
        const changed = previousScope !== null
          && !sameDocumentScope(documentScopeOf(previousScope), documentScopeOf(result.scope))
        scopeResolutionPending.current = false
        const settledKey = settlePendingRuntimePages(documentScopeOf(result.scope), generation)
        if (settledKey !== null) serverLoadedKey.current = settledKey
        setScope(result.scope)
        if (shouldReadScope) confirmLegacyScopePermissions(result.scope, authorizedAt)
        scopeCache.current = result.scope
        setScopeStatus('ready')
        return { changed, confirmed: true }
      } else {
        setScopeStatus('stale')
        return { changed: false, confirmed: false }
      }
    }).catch((cause: unknown) => {
      if (isAbortError(cause, requestSignal) || generation !== loadGeneration.current) {
        return { changed: false, confirmed: false }
      }
      setScopeStatus('stale')
      if (cause instanceof UserDocHttpError) setError(documentErrorMessage(cause, t))
      return { changed: false, confirmed: false }
    })
    if (!shouldFetchListing) {
      const scopeResult = await scopeRequest
      unlinkAbortSignal()
      if (generation === loadGeneration.current) {
        scopeResolutionPending.current = !scopeResult.confirmed
        setLoading(false)
        setRefreshing(false)
        finishListingRequest(listingRequest.controller)
      }
      if (scopeResult.changed && !requestSignal.aborted && generation === loadGeneration.current) {
        await load(directoryId, signal)
      }
      return
    }
    try {
      const response = await userDocs.current.browse(directoryId, requestSignal, queryForPage()) as {
        readonly documents: readonly UserDocRef[]
        readonly directories?: readonly UserDocDirectoryRef[]
        readonly directoryId?: UserDocDirectoryIdType
        readonly parentDirectoryId?: UserDocDirectoryIdType
        readonly limits?: UserDocLimits
        readonly totalDocuments?: number
        readonly totalDirectories?: number
        readonly nextCursor?: string
      }
      if (requestSignal.aborted || generation !== loadGeneration.current) return
      if (isServerPage(response)) {
        const requestQuery = query.trim()
        const requestSort = wireSort(parseSort(sortValue))
        const pageRecord = serverPageRecordFrom(response, {
          documents: response.documents,
          directories: response.directories ?? [],
          directoryId: response.directoryId ?? directoryId,
        })
        const resolvedScope = scopeResolutionPending.current || scopeCache.current === null
          ? undefined
          : documentScopeOf(scopeCache.current)
        if (resolvedScope !== undefined) {
          const key = documentListingCacheKey(resolvedScope, directoryId, requestQuery, typeFilter, requestSort)
          rememberServerPage(key, 1, pageRecord)
          serverLoadedKey.current = key
          pendingRuntimePages.current = null
          pendingRuntimeLegacy.current = null
        } else {
          pendingRuntimeLegacy.current = null
          pendingRuntimePages.current = {
            generation,
            directoryId,
            query: requestQuery,
            type: typeFilter,
            sort: requestSort,
            pages: new Map([[1, pageRecord]]),
          }
          serverLoadedKey.current = null
        }
        applyServerPage(pageRecord)
        setPage(1)
        setServerPaging(true)
        serverPagingRef.current = true
      } else {
        const legacyResponse = response as unknown as {
          readonly documents: readonly UserDocRef[]
          readonly directories: readonly UserDocDirectoryRef[]
          readonly directoryId: UserDocDirectoryIdType
          readonly limits?: UserDocLimits
        }
        const legacyRecord: LegacyListingRecord = {
          documents: [...legacyResponse.documents],
          directories: [...legacyResponse.directories],
          directoryId: legacyResponse.directoryId,
          limits: legacyResponse.limits ?? null,
        }
        setDocuments([...legacyResponse.documents])
        setDirectories([...legacyResponse.directories])
        setCurrentDirectoryId(legacyResponse.directoryId)
        setLimits(legacyResponse.limits ?? null)
        setTotalDocuments(legacyResponse.documents.length)
        const resolvedScope = scopeResolutionPending.current || scopeCache.current === null
          ? undefined
          : documentScopeOf(scopeCache.current)
        if (resolvedScope !== undefined) {
          pendingRuntimePages.current = null
          pendingRuntimeLegacy.current = null
          rememberLegacyListing(listingKeyFor(resolvedScope, legacyResponse.directoryId), legacyRecord)
        } else {
          pendingRuntimePages.current = null
          pendingRuntimeLegacy.current = {
            generation,
            directoryId: legacyResponse.directoryId,
            query: query.trim(),
            type: typeFilter,
            sort: wireSort(parseSort(sortValue)),
            listing: legacyRecord,
          }
        }
      }
      setScopeView(null)
      setAlternateSource(null)
      listingReadyRef.current = true
    } catch (cause) {
      if (isAbortError(cause, requestSignal) || generation !== loadGeneration.current) return
      if (cause instanceof UserDocHttpError && cause.status === 403) {
        await scopeRequest
        if (requestSignal.aborted || generation !== loadGeneration.current) return
        if (scopeCache.current !== null) forgetDeniedScope(documentScopeOf(scopeCache.current))
      }
      if (cause instanceof UserDocServiceUnavailableError) {
        setError(t('error.unavailable'))
      } else {
        setError(documentErrorMessage(cause, t))
      }
    } finally {
      // A superseded load still owns the component-lifetime listener even
      // though it no longer owns loading state or the active controller.
      unlinkAbortSignal()
      if (generation === loadGeneration.current) {
        setLoading(false)
        setRefreshing(false)
        finishListingRequest(listingRequest.controller)
      }
    }
    const scopeResult = await scopeRequest
    if (generation === loadGeneration.current) {
      scopeResolutionPending.current = !scopeResult.confirmed
    }
  }

  const progressiveOverview = showComputer && allowedNodeId === undefined
    ? userDocs.current.overviewProgress?.bind(userDocs.current)
    : undefined

  const readOverview = (options: UserDocListQuery, signal: AbortSignal,
    onProgress: (page: UserDocCatalogOverview) => void): Promise<UserDocCatalogOverview> => {
    const client = userDocs.current
    if (progressiveOverview !== undefined) return progressiveOverview(options, signal, onProgress)
    return client.overviewPage === undefined ? client.overview(signal) : client.overviewPage(options, signal)
  }

  const applyOverviewPage = (response: UserDocCatalogOverview, page: number, completing: boolean) => {
    setUnavailableDocumentComputers(response.unavailableNodes?.length ?? 0)
    setOverviewRows([...response.documents])
    setOverviewEntry(allowedNodeId)
    setOverviewPage(page)
    setOverviewNextCursor(completing ? undefined : response.nextCursor)
    setOverviewTotalDocuments(completing ? null : response.totalDocuments ?? null)
    setOverviewServerPaging(completing || response.totalDocuments !== undefined || response.nextCursor !== undefined)
    setOverviewCompleting(completing)
  }

  const reportOverviewFailure = (cause: unknown): void => {
    if (cause instanceof UserDocHttpError && (cause.status === 401 || cause.status === 403)) {
      overviewCache.current = null
      setOverviewRows([])
      setOverviewNextCursor(undefined)
      setOverviewTotalDocuments(null)
      setUnavailableDocumentComputers(0)
    }
    const message = cause instanceof UserDocHttpError && (cause.status === 401 || cause.status === 403 || cause.code === 'DOCUMENT_DIRECTORY_CHANGED')
      ? t('overview.changed')
      : cause instanceof UserDocHttpError && cause.code === 'DOCUMENT_SCOPE_UNAVAILABLE' ? t('error.runtimeUnavailable') : documentErrorMessage(cause, t)
    setOverviewError(message)
  }

  const openOverview = async (force = false, onReady?: () => void): Promise<boolean> => {
    discardPendingRuntimePages()
    const key = overviewFilterKey
    const generation = overviewRequestGeneration.current + 1
    overviewRequestGeneration.current = generation
    const listingRequest = beginListingRequest()
    const requestSignal = listingRequest.signal
    loadGeneration.current += 1
    serverRequestGeneration.current += 1
    setPendingScopeLabel('')
    setRefreshing(false)
    clearSelection()
    setOverviewLoading(true)
    setOverviewError('')
    setOverviewCompleting(false)
    const ownsOverview = (): boolean => !requestSignal.aborted && generation === overviewRequestGeneration.current
      && key === currentOverviewFilter.current
    let entered = false
    const hasEntered = () => entered
    const enter = (): void => {
      if (hasEntered()) return
      entered = true
      overviewCursors.current = []
      setOverviewMode(true)
      setTrashMode(false)
      setTrashNextCursor(undefined)
      setTrashPage(1)
      serverPagingRef.current = false
      setServerPaging(false)
      setServerPageInfo(null)
      setScopeView(null)
      setAlternateSource(null)
      setUploadScopePickerOpen(false)
      onReady?.()
    }
    try {
      const cached = !force && overviewCache.current?.key === key ? overviewCache.current.response : undefined
      const response = cached ?? await readOverview(queryForPage(), requestSignal, (page) => {
        if (!ownsOverview()) return
        overviewLoadedKey.current = key
        applyOverviewPage(page, 1, true)
        setOverviewLoading(false)
        enter()
      })
      if (!ownsOverview()) return false
      overviewCache.current = response.partial ? null : { key, response }
      overviewLoadedKey.current = key
      applyOverviewPage(response, 1, false)
      enter()
      return true
    } catch (cause) {
      if (ownsOverview() && !isAbortError(cause, requestSignal)) {
        if (!hasEntered()) overviewLoadedKey.current = null
        reportOverviewFailure(cause)
        if (!hasEntered()) setError(documentErrorMessage(cause, t))
      }
      return false
    } finally {
      if (generation === overviewRequestGeneration.current) {
        setOverviewLoading(false)
        setOverviewCompleting(false)
      }
      finishListingRequest(listingRequest.controller)
    }
  }

  const loadOverviewPage = async (requestedPage: number, cursor?: string): Promise<void> => {
    discardPendingRuntimePages()
    if (userDocs.current.overviewPage === undefined) {
      setOverviewPage(requestedPage)
      return
    }
    if (progressiveOverview !== undefined) setOverviewCompleting(true)
    else setOverviewLoading(true)
    setOverviewError('')
    const generation = overviewRequestGeneration.current + 1
    overviewRequestGeneration.current = generation
    const listingRequest = beginListingRequest()
    const requestSignal = listingRequest.signal
    serverRequestGeneration.current += 1
    const key = overviewFilterKey
    try {
      const response = await readOverview(queryForPage(cursor), requestSignal, () => {})
      if (requestSignal.aborted || generation !== overviewRequestGeneration.current || key !== currentOverviewFilter.current) return
      applyOverviewPage(response, requestedPage, false)
      overviewCache.current = null
      overviewLoadedKey.current = key
    } catch (cause) {
      if (generation === overviewRequestGeneration.current && key === currentOverviewFilter.current
        && !isAbortError(cause, requestSignal)) {
        reportOverviewFailure(cause)
      }
    } finally {
      if (generation === overviewRequestGeneration.current) {
        setOverviewLoading(false)
        setOverviewCompleting(false)
      }
      finishListingRequest(listingRequest.controller)
    }
  }

  const openHistory = async () => {
    historyController.current?.abort()
    const controller = new AbortController()
    historyController.current = controller
    setHistoryLoading(true)
    setError('')
    try {
      const response = await userDocs.current.history(controller.signal, listingScope())
      if (controller.signal.aborted) return
      setHistoryItems([...response.items])
      setHistoryOpen(true)
    } catch (cause) {
      if (!controller.signal.aborted) setError(documentErrorMessage(cause, t))
    } finally {
      if (historyController.current === controller) {
        historyController.current = null
        setHistoryLoading(false)
      }
    }
  }

  const openTrash = async (cursor?: string, pageNumber = 1): Promise<boolean> => {
    discardPendingRuntimePages()
    setTrashLoading(true)
    setError('')
    const generation = loadGeneration.current + 1
    loadGeneration.current = generation
    const listingRequest = beginListingRequest()
    const requestSignal = listingRequest.signal
    serverRequestGeneration.current += 1
    setPendingScopeLabel('')
    setRefreshing(false)
    clearSelection()
    if (cursor === undefined && pageNumber === 1) trashCursors.current = []
    try {
      const clientRecord = userDocs.current as unknown as Record<string, unknown>
      const pageMethod = remoteScopeView ? clientRecord.listTrashInScopePage : clientRecord.listTrashPage
      const response = typeof pageMethod === 'function'
        ? remoteScopeView
          ? await (pageMethod as (
            scope: UserDocScope,
            query?: UserDocListQuery,
            signal?: AbortSignal,
          ) => Promise<{ documents: readonly UserDocTrashRef[]; nextCursor?: string }>).call(userDocs.current, selectedScope, {
            limit: PAGE_SIZE,
            ...(cursor === undefined ? {} : { cursor }),
            state: 'trash',
          }, requestSignal)
          : await (pageMethod as (
            query?: UserDocListQuery,
            signal?: AbortSignal,
          ) => Promise<{ documents: readonly UserDocTrashRef[]; nextCursor?: string }>).call(userDocs.current, {
            limit: PAGE_SIZE,
            ...(cursor === undefined ? {} : { cursor }),
            state: 'trash',
          }, requestSignal)
        : remoteScopeView
          ? await userDocs.current.listTrashInScope(selectedScope, requestSignal)
          : await userDocs.current.listTrash(requestSignal)
      if (requestSignal.aborted || generation !== loadGeneration.current) return false
      setTrashDocuments([...response.documents])
      setTrashNextCursor('nextCursor' in response ? response.nextCursor : undefined)
      setTrashPage(pageNumber)
      setTrashMode(true)
      setOverviewMode(false)
      serverPagingRef.current = false
      setServerPaging(false)
      setServerPageInfo(null)
      clearSelection()
      setMobileSheet(null)
      return true
    } catch (cause) {
      if (generation === loadGeneration.current && !isAbortError(cause, requestSignal)) {
        setError(documentErrorMessage(cause, t))
      }
      return false
    } finally {
      if (generation === loadGeneration.current) setTrashLoading(false)
      finishListingRequest(listingRequest.controller)
    }
  }

  const openScopeView = async (target: UserDocScope, label: string): Promise<boolean> => {
    target = locate(target)
    discardPendingRuntimePages()
    pruneDocumentCaches()
    overviewRequestGeneration.current += 1
    overviewLoadedKey.current = null
    const generation = loadGeneration.current + 1
    loadGeneration.current = generation
    if (sameDocumentScope(target, runtimeScope())) {
      await load(ROOT_DIRECTORY_ID)
      return true
    }
    const project = target.kind === 'project'
      ? scope.projects?.find(candidate => candidate.projectId === target.projectId)
      : undefined
    const mode = locations?.items.find(item => sameDocumentScope(item.scope, target))?.mode ?? project?.mode ?? (target.kind === 'project' && scope.kind === 'project' && scope.projectId === target.projectId
      ? scope.mode ?? 'rw'
      : 'rw')
    const nextScopeView: SourceOption = {
      value: scopeCacheKey(target),
      label,
      scope: target,
      mode,
    }
    scopeNavigation.current = generation
    setQuery('')
    const cached = cachedRemoteListing(target)
    const shouldFetchListing = cached === undefined || cached.freshness === 'stale'
    const listingRequest = beginListingRequest()
    const requestSignal = listingRequest.signal
    const keepVisibleListing = listingReadyRef.current || cached !== undefined
    setPendingScopeLabel(shouldFetchListing ? label : '')
    setRefreshing(shouldFetchListing && keepVisibleListing)
    clearSelection()
    if (!keepVisibleListing) setLoading(true)
    else setLoading(false)
    setError('')
    serverRequestGeneration.current += 1
    if (cached !== undefined) {
      applyCachedListing(cached)
      if (cached.paged) serverLoadedKey.current = remoteListingKey(target)
      setScopeView({ ...nextScopeView })
      setAlternateSource(null)
      setOverviewMode(false)
      setTrashMode(false)
      clearSelection()
      setPage(1)
    }
    if (!shouldFetchListing) {
      scopeNavigation.current = null
      setRefreshing(false)
      finishListingRequest(listingRequest.controller)
      return true
    }
    try {
      const initialQuery: UserDocListQuery = {
        limit: PAGE_SIZE,
        query: '',
        type: typeFilter,
        sort: wireSort(parseSort(sortValue)),
      }
      const response = await fetchScopeListing(target, ROOT_DIRECTORY_ID, initialQuery, requestSignal)
      if (requestSignal.aborted || generation !== loadGeneration.current) return false
      const listed = response as {
        readonly documents: readonly (UserDocTransferListedDocument | UserDocRef)[]
        readonly directories?: readonly UserDocDirectoryRef[]
        readonly directoryId?: UserDocDirectoryIdType
        readonly parentDirectoryId?: UserDocDirectoryIdType
        readonly limits?: UserDocLimits
        readonly totalDocuments?: number
        readonly totalDirectories?: number
        readonly nextCursor?: string
      }
      const nextDocuments: UserDocRef[] = listed.documents.map((document: UserDocTransferListedDocument | UserDocRef) => ({ ...document, path: '' }))
      setDocuments(nextDocuments)
      const listedDirectories = listed.directories?.map(normalizeDirectoryRef) ?? []
      setDirectories(listedDirectories)
      setLimits(listed.limits ?? null)
      setTotalDocuments(typeof listed.totalDocuments === 'number' ? listed.totalDocuments : nextDocuments.length)
      if (isServerPage(listed)) {
        setServerPaging(true)
        setServerPageInfo(listed)
        serverPagingRef.current = true
      } else {
        setServerPaging(false)
        setServerPageInfo(null)
        serverPagingRef.current = false
      }
      setCurrentDirectoryId(ROOT_DIRECTORY_ID)
      setScopeView(nextScopeView)
      if (isServerPage(listed)) {
        const pageRecord = serverPageRecordFrom(listed, {
          documents: nextDocuments,
          directories: listedDirectories,
          directoryId: listed.directoryId ?? ROOT_DIRECTORY_ID,
        })
        const key = emptyListingKey(target, ROOT_DIRECTORY_ID)
        rememberServerPage(key, 1, pageRecord)
        serverLoadedKey.current = key
      } else {
        rememberLegacyListing(emptyListingKey(target, ROOT_DIRECTORY_ID), {
          documents: nextDocuments,
          directories: listedDirectories,
          directoryId: listed.directoryId ?? ROOT_DIRECTORY_ID,
          limits: listed.limits ?? null,
        })
      }
      setAlternateSource(null)
      setOverviewMode(false)
      setTrashMode(false)
      clearSelection()
      setPage(1)
      listingReadyRef.current = true
      return true
    } catch (cause) {
      if (generation === loadGeneration.current && !isAbortError(cause, requestSignal)) {
        setError(documentErrorMessage(cause, t))
      }
      return cached !== undefined
    } finally {
      if (scopeNavigation.current === generation) scopeNavigation.current = null
      if (generation === loadGeneration.current) {
        setLoading(false)
        setRefreshing(false)
        setPendingScopeLabel('')
        finishListingRequest(listingRequest.controller)
      }
    }
  }

  useEffect(() => {
    /* v8 ignore next -- modal is always open in tests */
    if (!open) return
    // The manager stays mounted between opens. Keep the last committed scope
    // and listing visible immediately, then re-read account context in the
    // background so project switches made elsewhere still update labels and
    // permissions without turning the dialog into a blank loading state.
    const controller = new AbortController()
    const previous = scopeCache.current
    if (previous === null) {
      // First open and every reopen before the scope settles share this path;
      // the destination folder survives in component state, so refresh that
      // listing rather than the root folder.
      void load(currentDirectoryId, controller.signal, { refreshScope: true })
    } else {
      void (async () => {
        try {
          const authorizedAt = permissionVersion.current
          const result = await readDocumentsScopeResult(controller.signal)
          if (controller.signal.aborted) return
          if (!result.available) {
            setScopeStatus('stale')
            setLoading(false)
            return
          }
          const changed = previous.accountId !== result.scope.accountId
            || !sameDocumentScope(documentScopeOf(previous), documentScopeOf(result.scope))
          scopeCache.current = result.scope
          setScope(result.scope)
          confirmLegacyScopePermissions(result.scope, authorizedAt)
          setScopeStatus('ready')
          if (changed) {
            clearListings()
            setDocuments([])
            setDirectories([])
            setOverviewRows([])
            setTrashDocuments([])
            setLocations(undefined)
            setLocationsPage(undefined)
            setQuery('')
            await load(ROOT_DIRECTORY_ID, controller.signal)
          } else if (overviewMode) {
            await openOverview(true)
          } else if (trashMode || scopeView !== null || alternateSource !== null) {
            await refreshDisplayed(true)
          } else {
            // The manager stays mounted between opens, so the destination
            // folder and its search survive; refresh that listing rather than
            // bouncing the user back to the root folder.
            await load(currentDirectoryId, controller.signal)
          }
        } catch (cause) {
          if (!controller.signal.aborted) {
            setScopeStatus('stale')
            setLoading(false)
            setError(documentErrorMessage(cause, t))
          }
        }
      })()
    }
    return () => {
      controller.abort()
      listingController.current?.abort()
      listingController.current = null
    }
  }, [open, saveRevision])

  useEffect(() => {
    if (!open) {
      setMobileSheet(null)
      setSearchEditing(false)
      listingController.current?.abort()
      listingController.current = null
      listingReadyRef.current = false
      setLoading(true)
      setRefreshing(false)
      setPendingScopeLabel('')
      setPreviewDoc(null)
      setDeleteTargets(null)
      setFolderEditor(null)
      setDeleteDirectory(null)
      setMoveTargets(null)
      setCopyTargets(null)
      setPurgeTarget(null)
      setLimitsOpen(false)
      setToolsOpen(false)
      setRowMenuId(null)
      setUploadScopePickerOpen(false)
      setSourcePickerOpen(false)
    }
  }, [open])

  useEffect(() => {
    if (copyTargets === null) return
    const option = copyTargets.find(candidate => candidate.value === copyTarget)
    if (option === undefined
      || allowedNodeId !== undefined && option.target.nodeId !== undefined && option.target.nodeId !== allowedNodeId) {
      setCopyDirectoryStatus('ready')
      return
    }
    setCopyDirectories([])
    setCopyDirectory(ROOT_DIRECTORY_ID)
    if (typeof userDocs.current.listScopeDirectories !== 'function') {
      setCopyDirectoryStatus('ready')
      return
    }
    const controller = new AbortController()
    setCopyDirectoryStatus('loading')
    void userDocs.current.listScopeDirectories(option.target, controller.signal).then((response) => {
      if (controller.signal.aborted) return
      setCopyDirectories([...response.directories])
      setCopyDirectoryStatus('ready')
    }, () => {
      if (!controller.signal.aborted) setCopyDirectoryStatus('failed')
    })
    return () => { controller.abort() }
  }, [copyTarget, copyTargets, allowedNodeId, copyDirectoryAttempt])

  useEffect(() => {
    setPage(1)
    setOverviewPage(1)
  }, [query, typeFilter, sortValue, currentDirectoryId])

  useEffect(() => {
    if (!open || overviewMode || trashMode || !listingReadyRef.current || !serverPagingRef.current) return
    // Filters entered during a scope switch belong to its destination. Keep
    // the committed listing intact until that navigation has a result.
    if (scopeNavigation.current === loadGeneration.current) return
    // Keep filter reads behind a pending folder change so they address its
    // committed destination instead of cancelling it to reload the old folder.
    if (directoryNavigation.current !== null && directoryNavigation.current.directoryId !== currentDirectoryId) return
    // The initial local page may arrive before account context. Its cursor
    // chain is held separately until the scope is known; do not start a
    // duplicate first-page request while that hand-off is pending.
    const pending = pendingRuntimePages.current
    if (pending !== null && pendingRuntimePageMatches(pending, loadGeneration.current, currentDirectoryId)) return
    const key = listingKey(currentDirectoryId)
    if (serverLoadedKey.current === key) return
    serverLoadedKey.current = key
    clearSelection()
    void loadServerPage(1, currentDirectoryId, true)
  }, [open, overviewMode, trashMode, currentDirectoryId, query, typeFilter, sortValue, scopeView])

  useEffect(() => {
    if (!open || !overviewMode) return
    const key = overviewFilterKey
    if (overviewLoadedKey.current === key) return
    overviewLoadedKey.current = key
    overviewCursors.current = []
    void openOverview(true)
  }, [open, overviewMode, query, typeFilter, sortValue, allowedNodeId, showComputer])

  const sort = parseSort(sortValue)
  const filtered = useMemo(
    () => sortDocuments(filterDocuments(documents, query, typeFilter), parseSort(sortValue)),
    [documents, query, typeFilter, sortValue],
  )
  const filteredDirectories = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return directories.filter(directory => needle === '' || directory.name.toLowerCase().includes(needle))
  }, [directories, query])

  const overviewVisibleRows = useMemo(() => overviewRows.filter(row => (allowedNodeId === undefined || row.scope.nodeId === allowedNodeId)
    && !deniedScopes.has(scopeCacheKey(catalogRowScope(row)))), [overviewRows, allowedNodeId, deniedScopes])
  const overviewPaging = overviewServerPaging && overviewEntry === allowedNodeId
  const overviewFiltered = useMemo(
    () => overviewPaging ? [...overviewVisibleRows]
      : sortDocuments(filterDocuments(overviewVisibleRows, query, typeFilter), parseSort(sortValue)),
    [overviewVisibleRows, overviewPaging, query, typeFilter, sortValue],
  )
  const overviewPages = overviewPaging
    ? overviewTotalDocuments === null
      ? Math.max(overviewPage, overviewNextCursor === undefined ? overviewPage : overviewPage + 1)
      : pageCount(overviewTotalDocuments)
    : pageCount(overviewFiltered.length)
  const overviewLength = overviewPaging
    ? overviewTotalDocuments ?? overviewFiltered.length
    : overviewFiltered.length
  const overviewCurrentPage = overviewPaging && overviewTotalDocuments === null
    ? Math.max(1, overviewPage)
    : clampPage(overviewPage, overviewLength)
  const overviewPageRows = overviewPaging ? overviewVisibleRows : pageSlice(overviewFiltered, overviewCurrentPage)

  useEffect(() => {
    if (serverPagingRef.current) return
    const visibleIds = filtered.map(doc => doc.docId)
    const visibleIdSet = new Set(visibleIds.map(String))
    setSelected((prev) => {
      const next = pruneSelection(prev, visibleIds)
      if (next.size === prev.size) return prev
      return next
    })
    setSelectedRecords((prev) => {
      let changed = false
      const next = new Map(prev)
      for (const id of prev.keys()) {
        if (!visibleIdSet.has(id)) {
          next.delete(id)
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [filtered])

  const pages = serverPaging
    ? serverTotalEntries === null
      ? Math.max(page, serverNextCursor === undefined ? page : page + 1)
      : pageCount(serverTotalEntries)
    : pageCount(filtered.length)
  const currentPage = serverPaging && serverTotalEntries === null
    ? Math.max(1, page)
    : clampPage(page, serverPaging ? serverTotalEntries ?? documents.length : filtered.length)
  const pageDocs = serverPaging ? documents : pageSlice(filtered, currentPage)
  const pageIds = pageDocs.map(doc => doc.docId)
  const headerState = pageSelectionState(pageIds, selected)
  const setPageCheckbox = (node: HTMLInputElement | null): void => {
    if (node !== null) node.indeterminate = headerState === 'some'
  }
  const groups = sort.key === 'date' ? groupDocumentsByDate(pageDocs, t('date.unknown')) : null

  useEffect(() => {
    if (page !== currentPage) setPage(currentPage)
  }, [page, currentPage])

  const uploadFiles = async (list: FileList | readonly File[]) => {
    if (!open || uploadBatch.current !== null || uploading || uploadLocked || alternateSource !== null) return
    const files = fileListOf(list)
    if (files.length === 0) return
    const batch: UploadBatch = {
      viewKey: uploadView.current.key,
      generation: loadGeneration.current,
      directoryId: currentDirectoryId,
      scope: scopeView?.scope,
      listingScope: selectedScope,
      page,
      total: files.length,
      published: 0,
    }
    uploadBatch.current = batch
    const client = userDocs.current
    const input = fileInputRef.current
    const ownsView = (): boolean => uploadBatch.current === batch && uploadView.current.open
      && loadGeneration.current === batch.generation && uploadView.current.key === batch.viewKey
    const publishFeedback = (reconciling = false, reconciled = false): void => {
      if (ownsView()) setUploadFeedback({
        viewKey: batch.viewKey, generation: batch.generation, published: batch.published,
        total: batch.total, reconciling, reconciled,
      })
    }
    setUploading(true)
    setError('')
    setProgress({ current: 0, total: files.length, percent: 0 })
    publishFeedback()
    let failure = ''
    let currentFileName = ''
    try {
      for (const [index, file] of files.entries()) {
        currentFileName = file.name
        const report = (loaded: number, total: number, phase?: UserDocUploadPhase): void => {
          if (!ownsView() || index !== batch.published) return
          setProgress({
            current: index + 1,
            total: files.length,
            percent: total === 0 ? 0 : Math.round((loaded / total) * 100),
            fileName: file.name,
            ...(phase === undefined ? {} : { phase }),
          })
        }
        if (batch.scope !== undefined) {
          await client.uploadToScope(batch.scope, file, batch.directoryId, undefined, report)
        } else {
          await client.upload(file, batch.directoryId, undefined, report)
        }
        batch.published += 1
        publishFeedback()
      }
    } catch (cause) {
      if (cause instanceof UserDocHttpError && cause.status === 403) recheckAfterWriteDenied.current?.()
      const unstarted = files.length - batch.published - 1
      const errorKey = uploadErrorKey(cause) ?? 'modal.upload.error'
      failure = unstarted > 0
        ? `${t(errorKey)}\n${t(errorKey === 'modal.upload.error.catalog' ? 'modal.upload.paused' : 'modal.upload.incomplete', {
          name: currentFileName, remaining: String(unstarted),
        })}`
        : t(errorKey)
    } finally {
      let reconciled = batch.published === 0
      let listingError = ''
      if (batch.published > 0) {
        overviewCache.current = null
        if (ownsView()) {
          discardPendingRuntimePages()
          listingCache.current.clear()
          serverPages.current.clear()
          serverLoadedKey.current = null
          batch.generation = ++loadGeneration.current
          serverRequestGeneration.current += 1
          const request = beginListingRequest()
          setRefreshing(true)
          publishFeedback(true)
          try {
            const key = listingKeyFor(batch.listingScope, batch.directoryId)
            let cursor: string | undefined
            for (let number = 1; number <= batch.page; number++) {
              const response = await fetchListingPage(batch.directoryId, queryForPage(cursor), request.signal) as ScopeListingResponse
              if (!ownsView() || request.signal.aborted) break
              const paged = isServerPage(response)
              const record = serverPageRecordFrom(response, {
                documents: batch.scope === undefined ? response.documents as readonly UserDocRef[]
                  : response.documents.map(document => ({ ...document, path: '' })),
                directories: response.directories?.map(normalizeDirectoryRef) ?? [],
                directoryId: response.directoryId ?? batch.directoryId,
              })
              if (paged) rememberServerPage(key, number, record)
              else rememberLegacyListing(key, record)
              if (!paged || number === batch.page || response.nextCursor === undefined) {
                applyServerPage(record)
                setTotalDocuments(record.totalDocuments ?? record.documents.length)
                setPage(paged ? number : batch.page)
                setServerPaging(paged)
                serverPagingRef.current = paged
                if (!paged) {
                  setServerPageInfo(null)
                }
                serverLoadedKey.current = key
                listingReadyRef.current = true
                reconciled = true
                break
              }
              cursor = response.nextCursor
            }
          } catch (cause) {
            if (ownsView() && !isAbortError(cause, request.signal)) listingError = documentErrorMessage(cause, t)
          } finally {
            if (ownsView()) setRefreshing(false)
            finishListingRequest(request.controller)
          }
        } else markDocumentCachesStale()
      }
      if (ownsView()) {
        setError([failure, listingError].filter(Boolean).join(' '))
        if (reconciled && (failure === '' || batch.published === 0)) setUploadFeedback(null)
        else publishFeedback(false, reconciled)
      }
      if (input !== null) input.value = ''
      if (uploadBatch.current === batch) {
        uploadBatch.current = null
        setUploading(false)
        setProgress(null)
      }
    }
  }

  const handleDelete = async () => {
    if (writeLocked) return
    /* v8 ignore next -- only called when deleteTargets is set */
    if (deleteTargets === null || deleteTargets.length === 0) return
    const targets = deleteTargets
    setUploading(true)
    setError('')
    setModalError('')
    setProgress({ current: 0, total: targets.length, percent: 0 })
    let completed = 0
    try {
      for (const [index, doc] of targets.entries()) {
        const clientRecord = userDocs.current as unknown as Record<string, unknown>
        if (remoteScopeView && typeof clientRecord.trashInScope === 'function') {
          await userDocs.current.trashInScope(selectedScope, doc.docId)
        } else if (!remoteScopeView && typeof clientRecord.trash === 'function') {
          await userDocs.current.trash(doc.docId)
        } else if (remoteScopeView) {
          await userDocs.current.removeInScope(selectedScope, doc.docId)
        } else {
          await userDocs.current.remove(doc.docId)
        }
        completed++
        dropSelection(doc.docId)
        setProgress({
          current: index + 1,
          total: targets.length,
          percent: Math.round(((index + 1) / targets.length) * 100),
        })
      }
      setDeleteTargets(null)
      clearSelection()
      await refreshDisplayed()
    } catch (cause) {
      if (completed > 0) setDeleteTargets(current => current === targets ? targets.slice(completed) : current)
      await refreshDisplayed()
      setModalError(cause instanceof UserDocHttpError && cause.code === 'DOCUMENT_TRASH_CONFLICT'
        ? documentErrorMessage(cause, t) : t('delete.error'))
    } finally {
      setUploading(false)
      setProgress(null)
    }
  }

  const restoreTrashDocument = async (document: UserDocTrashRef) => {
    if (writeLocked) return
    setUploading(true)
    setError('')
    setNotice('')
    try {
      const restored = remoteScopeView
        ? document.trashId === undefined
          ? await userDocs.current.restoreInScope(selectedScope, document.docId)
          : await userDocs.current.restoreInScope(selectedScope, document.docId, undefined, undefined, undefined, document.trashId)
        : document.trashId === undefined
          ? await userDocs.current.restore(document.docId)
          : await userDocs.current.restore(document.docId, undefined, undefined, undefined, document.trashId)
      listingCache.current.clear()
      serverPages.current.clear()
      serverLoadedKey.current = null
      setTrashDocuments(previous => previous.filter(item => !sameTrashEntry(item, document)))
      if (restored.catalogSyncPending === true) setNotice(t('trash.restore.pending'))
    } catch (cause) {
      setError(documentErrorMessage(cause, t))
    } finally {
      setUploading(false)
    }
  }

  const purgeTrashDocument = (document: UserDocTrashRef): void => {
    if (!writeLocked) {
      setError('')
      setPurgeTarget(document)
    }
  }

  const confirmPurgeTrash = async () => {
    if (purgeTarget === null || writeLocked) return
    const document = purgeTarget
    setUploading(true)
    setError('')
    try {
      if (remoteScopeView) {
        if (document.trashId === undefined) await userDocs.current.purgeInScope(selectedScope, document.docId)
        else await userDocs.current.purgeInScope(selectedScope, document.docId, undefined, document.trashId)
      } else if (document.trashId === undefined) await userDocs.current.purge(document.docId)
      else await userDocs.current.purge(document.docId, undefined, document.trashId)
      setTrashDocuments(previous => previous.filter(item => !sameTrashEntry(item, document)))
      setPurgeTarget(null)
    } catch (cause) {
      setError(documentErrorMessage(cause, t))
    } finally {
      setUploading(false)
    }
  }

  const returnFromTrash = (): void => {
    trashReturnFocusPending.current = true
    setTrashMode(false)
    setMobileSheet(null)
    navigate(currentDirectoryId)
  }

  const focusTrashReturn = (element: HTMLDivElement | null): void => {
    if (trashMode || !trashReturnFocusPending.current || element === null) return
    const manager = element.closest('[role="dialog"]')
    if (manager === null) return
    const target = manager.querySelector<HTMLButtonElement>(compactNavigation
      ? '[data-documents-toolbar-more]'
      : '[data-documents-trash-toggle]')
    if (target === null) return
    trashReturnFocusPending.current = false
    target.focus({ preventScroll: true })
  }

  const navigate = (directoryId: UserDocDirectoryIdType) => {
    clearSelection()
    setQuery('')
    setPage(1)
    const navigation = { directoryId }
    directoryNavigation.current = navigation
    const finishNavigation = (): void => {
      if (directoryNavigation.current === navigation) directoryNavigation.current = null
    }
    if (!remoteScopeView) {
      void load(directoryId).finally(finishNavigation)
      return
    }
    pruneDocumentCaches()
    const key = emptyListingKey(selectedScope, directoryId)
    const cached = readCachedListing(key)
    const shouldFetchListing = cached === undefined || cached.freshness === 'stale'
    const listingRequest = beginListingRequest()
    const requestSignal = listingRequest.signal
    const keepVisibleListing = listingReadyRef.current || cached !== undefined
    setPendingScopeLabel('')
    setRefreshing(shouldFetchListing && keepVisibleListing)
    if (!keepVisibleListing) setLoading(true)
    else setLoading(false)
    setError('')
    const generation = loadGeneration.current + 1
    loadGeneration.current = generation
    serverRequestGeneration.current += 1
    if (cached !== undefined) {
      applyCachedListing(cached)
      if (cached.paged) serverLoadedKey.current = key
    }
    if (!shouldFetchListing) {
      setRefreshing(false)
      finishListingRequest(listingRequest.controller)
      finishNavigation()
      return
    }
    void fetchScopeListing(selectedScope, directoryId, {
      limit: PAGE_SIZE, query: '', type: typeFilter, sort: wireSort(parseSort(sortValue)),
    }, requestSignal).then((rawResponse) => {
      if (requestSignal.aborted || generation !== loadGeneration.current) return
      const response = rawResponse as ScopeListingResponse
      const nextDirectoryId = response.directoryId ?? directoryId
      const nextKey = emptyListingKey(selectedScope, nextDirectoryId)
      serverLoadedKey.current = nextKey
      applyScopeListingResponse(response, directoryId, selectedScope)
      listingReadyRef.current = true
    }).catch((cause: unknown) => {
      if (generation === loadGeneration.current && !isAbortError(cause, requestSignal)) {
        setError(documentErrorMessage(cause, t))
      }
    }).finally(() => {
      finishNavigation()
      if (generation === loadGeneration.current) {
        setLoading(false)
        setRefreshing(false)
        finishListingRequest(listingRequest.controller)
      }
    })
  }

  const openCreateDirectory = () => {
    setModalError('')
    setFolderName('')
    setFolderEditor({ mode: 'create', parentDirectoryId: currentDirectoryId })
  }

  const openRenameDirectory = (directory: UserDocDirectoryRef) => {
    setModalError('')
    setFolderName(directory.name)
    setFolderEditor({ mode: 'rename', directory })
  }

  const handleFolderSubmit = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (writeLocked) return
    if (folderEditor === null || folderName.trim() === '') return
    let catalogSyncPending = false
    setNotice('')
    setUploading(true)
    setModalError('')
    try {
      if (folderEditor.mode === 'create') {
        if (remoteScopeView) await userDocs.current.createDirectoryInScope(selectedScope, folderEditor.parentDirectoryId, folderName.trim())
        else await userDocs.current.createDirectory(folderEditor.parentDirectoryId, folderName.trim())
      } else {
        if (remoteScopeView) {
          await userDocs.current.renameDirectoryInScope(
            selectedScope, folderEditor.directory.directoryId, folderName.trim(),
          )
        } else {
          const renamed = await userDocs.current.renameDirectory(folderEditor.directory.directoryId, folderName.trim())
          catalogSyncPending = renamed.catalogSyncPending === true
        }
      }
      setFolderEditor(null)
      await refreshDisplayed()
      if (catalogSyncPending) setNotice(t('folder.rename.pending'))
    } catch {
      setModalError(t(folderEditor.mode === 'create' ? 'folder.create.error' : 'folder.rename.error'))
    } finally {
      setUploading(false)
    }
  }

  const handleDeleteDirectory = async () => {
    if (writeLocked) return
    if (deleteDirectory === null) return
    setUploading(true)
    setModalError('')
    try {
      if (remoteScopeView) await userDocs.current.removeDirectoryInScope(selectedScope, deleteDirectory.directoryId)
      else await userDocs.current.removeDirectory(deleteDirectory.directoryId)
      setDeleteDirectory(null)
      await refreshDisplayed()
    } catch {
      setModalError(t('folder.delete.error'))
    } finally {
      setUploading(false)
    }
  }

  const openMove = async (targets: UserDocRef[]) => {
    if (writeLocked) return
    if (targets.length === 0) return
    setMoveTargets(targets)
    setMoveDirectories([])
    setMoveDirectoryId(ROOT_DIRECTORY_ID)
    setMoveLoading(true)
    setError('')
    setModalError('')
    try {
      const response = remoteScopeView
        ? await userDocs.current.listScopeDirectories(selectedScope)
        : await userDocs.current.listDirectories()
      const available: UserDocDirectoryRef[] = response.directories.map(directory => ({
        ...directory,
        path: 'path' in directory ? directory.path : '',
        modifiedAt: 'modifiedAt' in directory ? directory.modifiedAt : 0,
      }))
      setMoveDirectories(available)
      if (currentDirectoryId === ROOT_DIRECTORY_ID) {
        setMoveDirectoryId(available[0]?.directoryId ?? ROOT_DIRECTORY_ID)
      }
    } catch {
      setMoveTargets(null)
      setError(t('move.destinations.error'))
    } finally {
      setMoveLoading(false)
    }
  }

  const attachmentReady = (): boolean => !deniedScopes.has(scopeCacheKey(listingScope()))
    && onAttachDocument !== undefined && (canAttachDocument?.() ?? true)

  const addToCapturedConversation = (documents: readonly UserDocRef[]): UserDocRef[] => {
    const remaining: UserDocRef[] = []
    for (const document of documents) {
      try {
        if (!attachmentReady() || onAttachDocument?.(document) !== true) remaining.push(document)
      } catch {
        // A removed Session can invalidate the composer while a transfer finishes; the durable copy remains available.
        remaining.push(document)
      }
    }
    return remaining
  }

  const retryPendingAttachments = (): void => {
    const remaining = addToCapturedConversation(pendingAttachments)
    setPendingAttachments(remaining)
    if (remaining.length === 0) onClose()
    else setError(t('copy.attachPending', { names: remaining.map(document => document.name).join('、') }))
  }

  const attachDocument = (doc: UserDocRef) => {
    setError('')
    if (!attachmentReady()) { setError(t('action.attach.error')); return }
    if (!sameDocumentScope(listingScope(), currentScopeDescriptor())) {
      void copyRemoteDocumentsToConversation([doc])
      return
    }
    if (addToCapturedConversation([doc]).length === 0) onClose()
    else setError(t('action.attach.error'))
  }

  const copyRemoteDocumentsToConversation = async (targets: readonly UserDocRef[]): Promise<void> => {
    if (!attachmentReady()) {
      setError(t('action.attach.error'))
      return
    }
    const generation = attachmentGeneration.current
    const source = listingScope()
    const target = currentScopeDescriptor()
    const address = attachmentTargetId === undefined ? undefined : parseClientSessionKey(attachmentTargetId)
    const runtimeId = attachmentScope?.runtimeId ?? address?.runtime.runtimeId
    if (address && (address.runtime.kind !== target.kind
      || address.runtime.runtimeId !== undefined && address.runtime.runtimeId !== runtimeId
      || address.runtime.kind === 'project' && target.kind === 'project' && address.runtime.projectId !== target.projectId)) {
      setError(t('action.attach.error'))
      return
    }
    const keyOf = (doc: UserDocRef): string => `${scopeCacheKey(source)}:${doc.docId}`
    const missing = targets.filter(document => !copiedAttachments.current.has(keyOf(document)))
    setUploading(true)
    setCopyLoading(true)
    setError('')
    setModalError('')
    setProgress({ current: 0, total: targets.length, percent: 0 })
    try {
      const response = missing.length === 0 ? undefined : await userDocs.current.transfer({
        version: 1, source, target: { ...target, ...(runtimeId === undefined ? {} : { runtimeId }) },
        ...(attachmentTargetId && runtimeId && target.nodeId
          ? { targetSessionId: address?.sessionId ?? attachmentTargetId } : {}),
        documents: missing.map(document => ({ docId: document.docId })),
      })
      if (generation !== attachmentGeneration.current) return
      for (const [index, item] of (response?.items ?? []).entries()) {
        const original = missing[index]
        if (item.status === 'copied' && original !== undefined) copiedAttachments.current.set(keyOf(original), { ...item.target, path: '' })
      }
      const copied = targets.flatMap((document) => {
        const ref = copiedAttachments.current.get(keyOf(document))
        return ref === undefined ? [] : [ref]
      })
      const historyUnconfirmed=response?.items.some(item=>item.status==='copied'&&item.historyUnconfirmed)
      const failedNames = response?.items.flatMap(item => item.status === 'failed' ? [item.source.name] : []) ?? []
      if (copied.length === 0) {
        setError(t('copy.partial', { count: String(failedNames.length) }))
        return
      }
      setProgress({ current: targets.length, total: targets.length, percent: 100 })
      const remaining = addToCapturedConversation(copied)
      setPendingAttachments(previous => [...new Map([...previous, ...remaining].map(document => [document.docId, document])).values()]
        .filter(document => !copied.some(ref => ref.docId === document.docId) || remaining.some(ref => ref.docId === document.docId)))
      if (remaining.length > 0) {
        setError(t('copy.attachPending', { names: remaining.map(document => document.name).join('、') })
          + (failedNames.length === 0 ? '' : ` ${t('copy.partialAttached', { names: failedNames.join('、') })}`))
      } else if (failedNames.length > 0) {
        clearSelection()
        setError(t('copy.partialAttached', { names: failedNames.join('、') }))
      } else if(historyUnconfirmed){clearSelection();setNotice(t('copy.historyUnconfirmed'))} else onClose()
    } catch (cause) {
      if (generation === attachmentGeneration.current) setError(documentErrorMessage(cause, t))
    } finally {
      setCopyLoading(false)
      setUploading(false)
      setProgress(null)
    }
  }

  const attachSelectedDocuments = async (): Promise<void> => {
    const targets = selectedDocumentList()
    setMobileSheet(null)
    if (targets.length === 0 || !attachmentReady()) { setError(t('action.attach.error')); return }
    if (!sameDocumentScope(listingScope(), currentScopeDescriptor())) {
      await copyRemoteDocumentsToConversation(targets)
      return
    }
    if (addToCapturedConversation(targets).length === 0) onClose()
    else setError(t('action.attach.error'))
  }

  const handleMove = async () => {
    if (writeLocked) return
    if (moveTargets === null || moveTargets.length === 0 || moveDirectoryId === currentDirectoryId) return
    const targets = moveTargets
    let catalogSyncPending = false
    setNotice('')
    setUploading(true)
    setModalError('')
    setProgress({ current: 0, total: targets.length, percent: 0 })
    try {
      for (const [index, doc] of targets.entries()) {
        if (remoteScopeView) await userDocs.current.moveInScope(selectedScope, doc.docId, moveDirectoryId)
        else {
          const moved = await userDocs.current.move(doc.docId, moveDirectoryId)
          if (moved.catalogSyncPending === true) catalogSyncPending = true
        }
        dropSelection(doc.docId)
        const remaining = targets.slice(index + 1)
        setMoveTargets(remaining.length === 0 ? null : remaining)
        setProgress({
          current: index + 1,
          total: targets.length,
          percent: Math.round(((index + 1) / targets.length) * 100),
        })
      }
      setMoveTargets(null)
      clearSelection()
      await refreshDisplayed()
    } catch {
      await refreshDisplayed()
      setModalError(catalogSyncPending ? [t('move.pending'), t('move.error')].join(' ') : t('move.error'))
    } finally {
      if (catalogSyncPending) setNotice(t('move.pending'))
      setUploading(false)
      setProgress(null)
    }
  }

  const openCopy = (targets: UserDocRef[], single = false) => {
    if (targets.length === 0) return
    setSingleCopyDocument(single ? targets[0] ?? null : null)
    setOverviewCopyRow(null)
    const source = listingScope()
    const current = currentScopeDescriptor()
    const options: CopyTargetOption[] = uploadScopeOptions
      .filter(item => !sameDocumentScope(item.scope, source) && (mode !== 'select' || sameDocumentScope(item.scope, current)))
      .map(item => ({ value: item.value, label: item.label, target: locate(item.scope) }))
    if (options.length === 0) {
      setError(t('copy.unavailable'))
      return
    }
    setCopySourceScope(source)
    setCopyTargets(options)
    setCopyTarget(options[0]?.value ?? '')
    setCopyDirectory(ROOT_DIRECTORY_ID)
    setCopyFolderName('')
    setFailedCopyItems([])
    setMoveTargets(null)
    setModalError('')
  }

  const currentScopeDescriptor = (): UserDocScope => locate(attachmentScope ?? runtimeScope())

  const legacyProjects = (scope.projects ?? []).filter(project => !deniedScopes.has(scopeCacheKey({
    kind: 'project', projectId: project.projectId, ...(scope.nodeId === undefined ? {} : { nodeId: scope.nodeId }),
  })))
  const locationOptions: SourceOption[] = locations?.items.filter(item => !deniedScopes.has(scopeCacheKey(item.scope))).map(item => ({
    value: scopeCacheKey(item.scope),
    label: `${item.scope.kind === 'personal' ? t('copy.target.personal') : item.metadataOnNode ? t('scope.projectPending', { id: String(item.scope.projectId) }) : item.name}${showComputer ? ` · ${item.nodeName}` : ''}`,
    scope: item.scope, mode: item.mode,
  })) ?? []

  const sourceOptions: SourceOption[] = locations !== undefined
    ? locationOptions.filter(item => !sameDocumentScope(item.scope, currentScopeDescriptor())) : [
      ...((scope.kind !== 'personal' || scopeView?.scope.kind === 'project') && scopeView?.scope.kind !== 'personal'
        ? [{ value: 'personal', label: t('copy.target.personal'), scope: { kind: 'personal' } as const, mode: 'rw' as const }]
        : []),
      ...legacyProjects
        .filter(project => !(scope.kind === 'project' && scope.projectId === project.projectId)
        && !(scopeView?.scope.kind === 'project' && scopeView.scope.projectId === project.projectId))
        .map(project => ({
          value: `project:${String(project.projectId)}`,
          label: project.name,
          scope: { kind: 'project', projectId: project.projectId } as const,
          mode: project.mode,
        })),
    ]
  const uploadScopeOptions: SourceOption[] = locations !== undefined ? locationOptions.filter(item => item.mode === 'rw') : [
    { value: 'personal', label: t('copy.target.personal'), scope: { kind: 'personal' }, mode: 'rw' },
    ...legacyProjects.filter(project => project.mode === 'rw').map(project => ({
      value: `project:${String(project.projectId)}`,
      label: project.name,
      scope: { kind: 'project', projectId: project.projectId } as const,
      mode: project.mode,
    })),
  ]

  const mobileViewOptions = useMemo<MobileScopeOption[]>(() => locations !== undefined ? [
    { value: 'all', label: t('scope.all'), description: t('scope.all.description'), kind: 'all' },
    ...locationOptions.map(item => ({ value: item.value, label: item.label, description: item.mode === 'ro' ? t('scope.readOnly') : t('scope.manage.editable'), kind: 'source' as const })),
  ] : [
    {
      value: 'all',
      label: t('scope.all'),
      description: t('scope.all.description'),
      kind: 'all',
    },
    {
      value: 'personal',
      label: t('copy.target.personal'),
      description: t('scope.personal.description'),
      kind: 'personal',
    },
    ...legacyProjects.map(project => ({
      value: `project:${String(project.projectId)}`,
      label: project.name,
      description: t('scope.project.meta', {
        mode: projectModeLabel(project.mode, t),
        description: t('scope.project.description'),
      }),
      kind: 'project' as const,
      projectId: project.projectId,
    })),
  ], [scope, locations, deniedScopes, showComputer, t])

  const mobileScopeValue = overviewMode ? 'all' : scopeView?.value ?? scopeCacheKey(currentScopeDescriptor())

  const uploadMobileScopeOptions: MobileScopeOption[] = (
    uploadScopeOptions.reduce<MobileScopeOption[]>((result, option) => {
      if (option.scope.kind === 'project') {
        result.push({
          value: option.value,
          label: option.label,
          description: `${t('scope.project.mode.editable')} · ${t('scope.upload.root')}`,
          kind: 'project',
          projectId: option.scope.projectId,
        })
      } else {
        result.push({
          value: option.value,
          label: option.label,
          description: `${t('scope.project.mode.editable')} · ${t('scope.upload.root')}`,
          kind: 'personal',
        })
      }
      return result
    }, [])
  )

  const mobileScopeOptions: MobileScopeOption[] = mobileSheet?.kind === 'scope' && mobileSheet.mode === 'source'
    ? sourceOptions.map(option => ({
      value: option.value,
      label: option.label,
      description: `${option.mode === 'rw' ? t('scope.project.mode.editable') : t('scope.project.mode.readOnly')} · ${t('scope.source.readOnly')}`,
      kind: 'source' as const,
    }))
    : mobileSheet?.kind === 'scope' && mobileSheet.mode === 'upload'
      ? uploadMobileScopeOptions
      : mobileViewOptions

  const mobileScopeQuery = mobileSheet?.kind === 'scope' ? mobileSheet.query.trim().toLowerCase() : ''
  const filteredMobileScopeOptions = mobileScopeOptions.filter(option => (
    mobileScopeQuery === '' || option.label.toLowerCase().includes(mobileScopeQuery)
  ))

  const selectMobileScope = async (value: string) => {
    if (mobileSheet?.kind !== 'scope') return
    const option = mobileScopeOptions.find(candidate => candidate.value === value)
    const location = locationOptions.find(item => item.value === value)
    if (option === undefined) return
    let succeeded = false
    if (mobileSheet.mode === 'source') {
      succeeded = await browseSource(value)
    } else if (mobileSheet.mode === 'upload') {
      const uploadOption = uploadScopeOptions.find(candidate => candidate.value === value)
      if (uploadOption !== undefined) succeeded = await openScopeView(uploadOption.scope, uploadOption.label)
      if (succeeded) setUploadScopePickerOpen(false)
      if (succeeded) setMobileSheet(null)
      return
    } else if (option.kind === 'all') {
      const selection = mobileSheet
      await openOverview(false, () =>{  setMobileSheet(current => current === selection ? null : current) })
      return
    } else if (location !== undefined) {
      succeeded = await openScopeView(location.scope, location.label)
    } else if (option.kind === 'personal') {
      succeeded = await openScopeView({ kind: 'personal' }, option.label)
    } else if (option.kind === 'project') {
      succeeded = await openScopeView({ kind: 'project', projectId: option.projectId }, option.label)
    }
    if (succeeded) setMobileSheet(null)
  }

  const browseSource = async (value = sourcePickerValue): Promise<boolean> => {
    const option = sourceOptions.find(candidate => candidate.value === value)
    if (option === undefined) return false
    discardPendingRuntimePages()
    pruneDocumentCaches()
    setError('')
    const generation = loadGeneration.current + 1
    loadGeneration.current = generation
    const cached = cachedRemoteListing(option.scope)
    const shouldFetchListing = cached === undefined || cached.freshness === 'stale'
    const listingRequest = beginListingRequest()
    const requestSignal = listingRequest.signal
    const keepVisibleListing = listingReadyRef.current || cached !== undefined
    setSourcePickerLoading(shouldFetchListing)
    setPendingScopeLabel(shouldFetchListing ? option.label : '')
    setRefreshing(shouldFetchListing && keepVisibleListing)
    clearSelection()
    if (!keepVisibleListing) setLoading(true)
    else setLoading(false)
    serverRequestGeneration.current += 1
    if (cached !== undefined) {
      applyCachedListing(cached)
      if (cached.paged) serverLoadedKey.current = remoteListingKey(option.scope)
      setScopeView(null)
      setAlternateSource(option)
      setTrashMode(false)
      clearSelection()
      setQuery('')
      setPage(1)
    }
    if (!shouldFetchListing) {
      setSourcePickerOpen(false)
      setSourcePickerLoading(false)
      setRefreshing(false)
      finishListingRequest(listingRequest.controller)
      return true
    }
    try {
      const initialQuery: UserDocListQuery = {
        limit: PAGE_SIZE,
        query: '',
        type: typeFilter,
        sort: wireSort(parseSort(sortValue)),
      }
      const response = await fetchScopeListing(option.scope, ROOT_DIRECTORY_ID, initialQuery, requestSignal)
      if (requestSignal.aborted || generation !== loadGeneration.current) return false
      const listed = response as {
        readonly documents: readonly (UserDocTransferListedDocument | UserDocRef)[]
        readonly directories?: readonly UserDocDirectoryRef[]
        readonly directoryId?: UserDocDirectoryIdType
        readonly limits?: UserDocLimits
        readonly totalDocuments?: number
        readonly totalDirectories?: number
        readonly nextCursor?: string
      }
      const documents: UserDocRef[] = listed.documents.map((document: UserDocTransferListedDocument | UserDocRef) => ({
        ...document,
        path: '',
      }))
      setDocuments(documents)
      const listedDirectories = listed.directories?.map(normalizeDirectoryRef) ?? []
      setDirectories(listedDirectories)
      setLimits(listed.limits ?? null)
      setTotalDocuments(typeof listed.totalDocuments === 'number' ? listed.totalDocuments : documents.length)
      if (isServerPage(listed)) {
        const pageRecord = serverPageRecordFrom(listed, {
          documents,
          directories: listedDirectories,
          directoryId: listed.directoryId ?? ROOT_DIRECTORY_ID,
        })
        const key = emptyListingKey(option.scope, ROOT_DIRECTORY_ID)
        rememberServerPage(key, 1, pageRecord)
        serverLoadedKey.current = key
        setServerPaging(true)
        setServerPageInfo(pageRecord)
        serverPagingRef.current = true
      } else {
        rememberLegacyListing(emptyListingKey(option.scope, ROOT_DIRECTORY_ID), {
          documents,
          directories: listedDirectories,
          directoryId: listed.directoryId ?? ROOT_DIRECTORY_ID,
          limits: listed.limits ?? null,
        })
        setServerPaging(false)
        setServerPageInfo(null)
        serverPagingRef.current = false
      }
      setCurrentDirectoryId(ROOT_DIRECTORY_ID)
      setScopeView(null)
      setAlternateSource(option)
      setTrashMode(false)
      clearSelection()
      setQuery('')
      setPage(1)
      listingReadyRef.current = true
      setSourcePickerOpen(false)
      return true
    } catch (error) {
      if (generation === loadGeneration.current && !isAbortError(error, requestSignal)) {
        setError(documentErrorMessage(error, t))
      }
      return cached !== undefined
    } finally {
      if (generation === loadGeneration.current) {
        setSourcePickerLoading(false)
        setRefreshing(false)
        setPendingScopeLabel('')
        finishListingRequest(listingRequest.controller)
      }
    }
  }

  const refreshDisplayed = async (preserveQuery = false): Promise<void> => {
    discardPendingRuntimePages()
    clearListings()
    if (trashMode) {
      await openTrash()
      return
    }
    if (remoteScopeView) {
      const generation = loadGeneration.current + 1
      loadGeneration.current = generation
      const listingRequest = beginListingRequest()
      const requestSignal = listingRequest.signal
      setRefreshing(true)
      serverRequestGeneration.current += 1
      try {
        const target = selectedScope
        const response = await fetchScopeListing(target, currentDirectoryId, {
          limit: PAGE_SIZE, query: preserveQuery ? query.trim() : '', type: typeFilter, sort: wireSort(parseSort(sortValue)),
        }, requestSignal) as ScopeListingResponse
        if (requestSignal.aborted || generation !== loadGeneration.current) return
        applyScopeListingResponse(response, currentDirectoryId, target)
        listingReadyRef.current = true
        clearSelection()
        if (!preserveQuery) setQuery('')
        setPage(1)
      } catch (cause) {
        if (generation === loadGeneration.current && !isAbortError(cause, requestSignal)) {
          setError(documentErrorMessage(cause, t))
        }
      } finally {
        if (generation === loadGeneration.current) {
          setRefreshing(false)
          finishListingRequest(listingRequest.controller)
        }
      }
      return
    }
    // An explicit refresh is also the user's way to reconcile membership and
    // project labels while this long-lived dialog remains mounted.
    scopeCache.current = null
    await load(currentDirectoryId)
  }

  const openSourcePicker = () => {
    if (sourceOptions.length === 0) {
      setError(t('copy.source.unavailable'))
      return
    }
    setError('')
    setSourcePickerValue(sourceOptions[0]?.value ?? '')
    setSourcePickerQuery('')
    setSourcePickerOpen(true)
    setModalError('')
  }

  const openUploadScopePicker = () => {
    if (uploadScopeOptions.length === 0) {
      setError(t('scope.upload.unavailable'))
      return
    }
    setError('')
    if (phone) {
      setUploadScopePickerValue(uploadScopeOptions[0]?.value ?? '')
      setUploadScopePickerOpen(true)
      setMobileSheet({ kind: 'scope', mode: 'upload', query: '' })
      return
    }
    setUploadScopePickerValue(uploadScopeOptions[0]?.value ?? '')
    setUploadScopePickerQuery('')
    setUploadScopePickerOpen(true)
    setModalError('')
  }

  const chooseUploadScope = async () => {
    const option = uploadScopeOptions.find(candidate => candidate.value === uploadScopePickerValue)
    if (option === undefined) return
    const succeeded = await openScopeView(option.scope, option.label)
    if (succeeded) setUploadScopePickerOpen(false)
  }

  const openMobileScopeSheet = (mode: 'view' | 'source') => {
    if (mode === 'source' && sourceOptions.length === 0) {
      setError(t('copy.source.unavailable'))
      return
    }
    if (mode === 'source') setSourcePickerValue(sourceOptions[0]?.value ?? '')
    setError('')
    setMobileSheet({ kind: 'scope', mode, query: '' })
  }

  const openOverviewCopy = async (row: UserDocCatalogRow) => {
    const generation = overlayGeneration.current
    const source = catalogRowScope(row)
    if (mode === 'select' && !attachmentReady()) { setOverviewError(t('action.attach.error')); return }
    if (mode === 'select' && sameDocumentScope(source, currentScopeDescriptor())) {
      try {
        if (onAttachDocument?.({
          docId: row.docId,
          path: '',
          name: row.name,
          bytes: row.bytes,
          mediaType: row.mediaType,
          modifiedAt: row.modifiedAt,
        }) === true) {
          onClose()
          return
        }
      } catch {
        // Session teardown can race the overview click; keep the manager open.
      }
      setOverviewError(t('action.attach.error'))
      return
    }
    try {
      const capabilities = await userDocs.current.capabilities()
      if (generation !== overlayGeneration.current) return
      const candidates = locations !== undefined
        ? locationOptions.map(item => ({ scope: item.scope, label: item.label, canWrite: item.mode === 'rw' }))
        : capabilities.targets
      const options = candidates
        .filter(target => target.canWrite && !sameDocumentScope(target.scope, source)
          && (mode !== 'select' || sameDocumentScope(target.scope, currentScopeDescriptor())))
        .map(target => ({ value: scopeCacheKey(target.scope), label: target.label, target: target.scope }))
      if (options.length === 0) {
        setOverviewError(t('copy.unavailable'))
        return
      }
      setOverviewCopyRow({ row, source })
      setSingleCopyDocument(null)
      setCopySourceScope(source)
      setCopyTargets(options)
      setCopyTarget(options[0]?.value ?? '')
      setCopyDirectory(ROOT_DIRECTORY_ID)
      setCopyFolderName('')
      setFailedCopyItems([])
      setModalError('')
    } catch (cause) {
      if (generation === overlayGeneration.current) setOverviewError(documentErrorMessage(cause, t))
    }
  }

  const openOverviewView = async (row: UserDocCatalogRow): Promise<void> => {
    const target = catalogRowScope(row)
    await openScopeView(target, row.scope.label)
  }

  const handleCopy = async () => {
    if (mode === 'select' && !attachmentReady()) { setModalError(t('action.attach.error')); return }
    if (copyTargets === null || (overviewCopyRow === null && singleCopyDocument === null && selected.size === 0)) return
    const option = copyTargets.find(candidate => candidate.value === copyTarget)
    if (option === undefined) return
    const capturedSource = copySourceScope ?? overviewCopyRow?.source ?? listingScope()
    if (allowedNodeId !== undefined && [capturedSource, option.target].some(target => target.nodeId !== undefined && target.nodeId !== allowedNodeId)) { setModalError(t('scope.entryUnavailable')); return }
    const targets = overviewCopyRow === null
      ? singleCopyDocument === null ? selectedDocumentList() : [singleCopyDocument]
      : [{
        docId: overviewCopyRow.row.docId,
        path: '',
        name: overviewCopyRow.row.name,
        bytes: overviewCopyRow.row.bytes,
        mediaType: overviewCopyRow.row.mediaType,
        modifiedAt: overviewCopyRow.row.modifiedAt,
      } satisfies UserDocRef]
    if (targets.length === 0) return
    setCopyLoading(true)
    setUploading(true)
    setModalError('')
    setNotice('')
    setProgress({ current: 0, total: targets.length, percent: 0 })
    let noticeAfterCopy: string | undefined
    try {
      const source: UserDocScope = copySourceScope ?? overviewCopyRow?.source ?? listingScope()
      const resolvedTarget = option.target
      const attachGeneration = onAttachDocument !== undefined && sameDocumentScope(resolvedTarget, currentScopeDescriptor())
        ? attachmentGeneration.current : undefined
      const transferRequest = {
        version: 1,
        source,
        target: resolvedTarget,
        ...(copyDirectory === ROOT_DIRECTORY_ID ? {} : { directory: copyDirectory }),
        documents: targets.map(doc => ({ docId: doc.docId })),
      } as const
      const clientRecord = userDocs.current as unknown as Record<string, unknown>
      const planMethod = clientRecord.plan
      const commitMethod = clientRecord.commit
      let response: UserDocTransferResponse
      if (typeof planMethod === 'function' && typeof commitMethod === 'function') {
        const plan = await (planMethod as (request: typeof transferRequest) => Promise<{ planId: string }>)(transferRequest)
        response = await (commitMethod as (request: typeof transferRequest & { planId: string }) => Promise<UserDocTransferResponse>)({
          ...transferRequest,
          planId: plan.planId,
        })
      } else {
        response = await userDocs.current.transfer(transferRequest)
      }
      const historyUnconfirmed=response.items.some(item=>item.status==='copied'&&item.historyUnconfirmed)
      const copied = response.items.flatMap(item => item.status === 'copied' ? [item.target] : [])
      const failedItems = response.items.flatMap((item, index) => item.status === 'failed' && targets[index] !== undefined
        ? [{
          docId: targets[index].docId,
          name: targets[index].name,
          source,
          target: resolvedTarget,
          ...(transferRequest.directory === undefined ? {} : { directory: transferRequest.directory }),
          ...(attachGeneration === undefined ? {} : { attachGeneration }),
        }]
        : [])
      const failed = failedItems.length
      setFailedCopyItems(failedItems)
      if (copied.length === 0 && failed === 0) {
        setModalError(t('copy.error'))
        return
      }
      const attachToCurrent = copied.length > 0 && attachGeneration === attachmentGeneration.current
      if (attachToCurrent) {
        const remaining = addToCapturedConversation(copied.map(ref => ({ ...ref, path: '' })))
        setPendingAttachments(remaining)
        if (remaining.length === 0 && failed === 0 && !historyUnconfirmed) onClose()
        else if (remaining.length > 0) setError(t('copy.attachPending', { names: remaining.map(ref => ref.name).join('、') }))
      }
      if (failed > 0) setModalError(t('copy.partial', { count: String(failed) }))
      else {
        setCopyTargets(null)
        if(historyUnconfirmed)noticeAfterCopy=t('copy.historyUnconfirmed')
        else if (!attachToCurrent && copied.length > 0) noticeAfterCopy = t('copy.success', { target: option.label })
      }
      clearSelection()
      if (overviewCopyRow !== null) {
        setOverviewCopyRow(null)
        overviewCache.current = null
        await openOverview(true)
      } else if (remoteScopeView) {
        await refreshDisplayed()
      } else {
        await load(currentDirectoryId)
      }
      if (noticeAfterCopy !== undefined) setNotice(noticeAfterCopy)
    } catch (error) {
      setModalError(error instanceof Error ? error.message : t('copy.error'))
    } finally {
      setCopyLoading(false)
      setUploading(false)
      setProgress(null)
      setOverviewCopyRow(null)
    }
  }

  const retryCopy = async (item: FailedCopyItem) => {
    const generation = copyDialogGeneration.current
    setRetryingCopyId(item.docId)
    try {
      const response = await userDocs.current.retry({
        version: 1,
        source: item.source,
        target: item.target,
        ...(item.directory === undefined ? {} : { directory: item.directory }),
        documents: [{ docId: item.docId }],
      })
      if (generation !== copyDialogGeneration.current) return
      const copied = response.items.find(result => result.status === 'copied')
      if (copied === undefined) {
        setModalError(t('copy.retry.failed'))
        return
      }
      const failed = failedCopyItems.filter(candidate => candidate.docId !== item.docId)
      setFailedCopyItems(failed)
      setModalError(failed.length === 0 ? '' : t('copy.partial', { count: String(failed.length) }))
      if (failed.length === 0) setCopyTargets(null)
      if (item.attachGeneration === attachmentGeneration.current) {
        const remaining = addToCapturedConversation([{ ...copied.target, path: '' }])
        if (remaining.length > 0) setPendingAttachments(previous => [...previous, ...remaining])
        else if (pendingAttachments.length === 0 && failed.length === 0 && !copied.historyUnconfirmed) {
          onClose()
          return
        }
      }
      if (overviewMode) await openOverview(true)
      else if (remoteScopeView) await refreshDisplayed()
      else await load(currentDirectoryId)
      if (copied.historyUnconfirmed) setNotice(t('copy.historyUnconfirmed'))
    } catch (cause) {
      if (generation === copyDialogGeneration.current) setModalError(cause instanceof Error ? cause.message : t('copy.retry.failed'))
    } finally {
      if (generation === copyDialogGeneration.current) setRetryingCopyId(null)
    }
  }

  const createCopyFolder = async () => {
    const generation = copyDialogGeneration.current
    if (copyTargets === null || copyFolderName.trim() === '') return
    const option = copyTargets.find(candidate => candidate.value === copyTarget)
    if (option === undefined || typeof userDocs.current.createScopeDirectory !== 'function') return
    if (allowedNodeId !== undefined && option.target.nodeId !== undefined && option.target.nodeId !== allowedNodeId) { setModalError(t('scope.entryUnavailable')); return }
    setCopyFolderCreating(true)
    setModalError('')
    try {
      const created = await userDocs.current.createScopeDirectory(option.target, copyDirectory, copyFolderName.trim())
      if (generation !== copyDialogGeneration.current) return
      setCopyDirectories(prev => [...prev, { directoryId: created.directoryId, name: created.name }])
      setCopyDirectory(created.directoryId)
      setCopyFolderName('')
    } catch (cause) {
      if (generation === copyDialogGeneration.current) setModalError(cause instanceof Error ? cause.message : t('folder.create.error'))
    } finally {
      if (generation === copyDialogGeneration.current) setCopyFolderCreating(false)
    }
  }

  const toggleId = (id: string) => {
    const document = documents.find(candidate => candidate.docId === id)
    const wasSelected = selected.has(id)
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
    setSelectedRecords((prev) => {
      const next = new Map(prev)
      if (wasSelected) next.delete(id)
      else if (document !== undefined) next.set(id, document)
      return next
    })
  }

  const togglePage = () => {
    const shouldSelect = headerState !== 'all'
    setSelected((prev) => {
      const next = new Set(prev)
      if (headerState === 'all') {
        for (const id of pageIds) next.delete(id)
      } else {
        for (const id of pageIds) next.add(id)
      }
      return next
    })
    setSelectedRecords((prev) => {
      const next = new Map(prev)
      for (const document of pageDocs) {
        if (shouldSelect) next.set(document.docId, document)
        else next.delete(document.docId)
      }
      return next
    })
  }

  const limitsText = limits === null
    ? ''
    : limits.maxFileBytes === null
      ? t('modal.limits.unlimited', { count: String(limits.maxFilesPerMessage) })
      : t('modal.limits', { size: formatBytes(limits.maxFileBytes), count: String(limits.maxFilesPerMessage) })

  const closeDelete = () => {
    setDeleteTargets(null)
    setModalError('')
  }

  const displayLocationLabel = (target: UserDocScope, captured: string): string => locationOptions
    .find(item => sameDocumentScope(item.scope, target))?.label
    ?? (showComputer ? captured : target.kind === 'personal' ? t('copy.target.personal')
      : scope.projects?.find(project => project.projectId === target.projectId)?.name ?? t('selection.currentSpace'))
  const scopeViewLabel = scopeView === null ? '' : displayLocationLabel(scopeView.scope, scopeView.label)
  const alternateSourceLabel = alternateSource === null ? '' : displayLocationLabel(alternateSource.scope, alternateSource.label)
  const selectedCopyTarget = copyTargets?.find(option => option.value === copyTarget)
  const copyUnavailable = allowedNodeId !== undefined
    && [copySourceScope, selectedCopyTarget?.target].some(target => target?.nodeId !== undefined && target.nodeId !== allowedNodeId)
  const selectedScope = listingScope()
  const scopeDenied = deniedScopes.has(scopeCacheKey(selectedScope))
  const title = !scopeDenied && scopeView === null && alternateSource === null && scope.kind === 'project'
    ? t('modal.title.project', { name: scope.projectName })
    : t('modal.title')
  const directoryTrail = breadcrumbs(currentDirectoryId, (scopeViewLabel || alternateSourceLabel) || t('breadcrumb.root'))
  const readOnlyProject = scope.kind === 'project' && scope.mode === 'ro'
  const selectedScopeMode = locations?.items.find(item => sameDocumentScope(item.scope, selectedScope))?.mode
    ?? (selectedScope.kind === 'project' ? scope.projects?.find(project => project.projectId === selectedScope.projectId)?.mode : undefined)
    ?? scopeView?.mode ?? alternateSource?.mode
    ?? (readOnlyProject ? 'ro' : 'rw')
  const unavailableScope = allowedNodeId !== undefined && listingScope().nodeId !== undefined && listingScope().nodeId !== allowedNodeId
  const canUpload = !scopeDenied && selectedScopeMode === 'rw'
  const writeLocked = unavailableScope || overviewMode || !canUpload
  const uploadLocked = writeLocked
  const remoteScopeView = scopeView !== null || alternateSource !== null
  const uploadView = useRef({ open, key: '' })
  uploadView.current = {
    open,
    key: JSON.stringify([listingKeyFor(selectedScope, currentDirectoryId), page, overviewMode, trashMode]),
  }
  const visibleUploadFeedback = open && !scopeDenied && uploadFeedback !== null
    && uploadFeedback.generation === loadGeneration.current && uploadFeedback.viewKey === uploadView.current.key
    ? uploadFeedback : null
  const selectedScopeUrl = remoteScopeView ? selectedScope : undefined
  const documentContentUrl = (docId: UserDocIdType, inline = false): string => {
    const url = selectedScopeUrl === undefined ? userDocs.current.contentUrl(docId, inline)
      : userDocs.current.scopedContentUrl(selectedScopeUrl, docId, inline)
    return privateResourceUrl?.(url) ?? url
  }
  const shareDocument = onShare && canUpload && mode === 'manage' && !trashMode
    ? (doc: UserDocRef): void => { onShare(userDocs.current.scopedContentUrl(selectedScope, doc.docId), doc.name) }
    : undefined
  const downloadDocument = async (doc: UserDocRef): Promise<void> => {
    setError('')
    setNotice('')
    const generation = overlayGeneration.current
    const controller = new AbortController()
    pendingDownloads.current.set(controller, scopeCacheKey(selectedScope))
    const outcome = await downloadBrowserFile(() => documentContentUrl(doc.docId), { fileName: doc.name, signal: controller.signal })
    pendingDownloads.current.delete(controller)
    if (controller.signal.aborted || generation !== overlayGeneration.current) return
    if (!outcome.ok && outcome.status === 403) {
      if (sameDocumentScope(displayedScope.current, selectedScope)) listingController.current?.abort()
      forgetDeniedScope(selectedScope)
    }
    if (!sameDocumentScope(displayedScope.current, selectedScope)) return
    const message = t(browserDownloadNotice(outcome))
    if (outcome.ok) setNotice(message)
    else setError(message)
  }

  const projectExtra = scope.kind === 'project' ? t('delete.confirm.project.extra') : ''
  const visibility = scope.kind === 'project'
    ? t('modal.visibility.project')
    : t('modal.visibility.personal')
  const visibleScope = scopeDenied ? t('scope.accessUnavailable') : scopeView !== null
    ? canUpload
      ? t('scope.upload.target', { name: scopeViewLabel })
      : t('scope.viewing', { name: scopeViewLabel })
    : alternateSource === null
      ? visibility
      : t('copy.source.viewing', { name: alternateSourceLabel })
  const trashScope = scopeView === null ? visibleScope : t('scope.viewing', { name: scopeViewLabel })
  const mobileScopeLabel = overviewMode
    ? t('scope.all')
    : scopeDenied ? t('scope.accessUnavailable')
      : alternateSource !== null ? t('copy.source.viewing', { name: alternateSourceLabel })
        : scopeView !== null ? scopeViewLabel
          : scope.kind === 'project' ? scope.projectName : t('copy.target.personal')

  const onDragEnter = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    dragDepth.current += 1
    if (uploadBatch.current === null && !uploading) setDropActive(true)
  }

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
  }

  const onDragLeave = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    dragDepth.current -= 1
    if (dragDepth.current <= 0) {
      dragDepth.current = 0
      setDropActive(false)
    }
  }

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    dragDepth.current = 0
    setDropActive(false)
    void uploadFiles(event.dataTransfer.files)
  }

  const folderFormId = useId()
  const busy = unavailableScope || uploading
  const trashDisabled = busy || scopeDenied || trashLoading || overviewMode
  const historyDisabled = busy || scopeDenied || historyLoading || overviewMode
  const displayedProgress = uploadBatch.current === null || visibleUploadFeedback !== null ? progress : null
  const uploadLabel = visibleUploadFeedback?.reconciling === true ? t('modal.refreshing')
    : displayedProgress !== null
      ? visibleUploadFeedback === null
        ? t('modal.operation.progress', { current: String(displayedProgress.current), total: String(displayedProgress.total) })
        : displayedProgress.current === 0 ? t('modal.upload.progress')
          : t(displayedProgress.phase === 'verifying' || displayedProgress.percent === 100 ? 'modal.upload.verifyingCount' : 'modal.upload.progressCount', {
            current: String(displayedProgress.current),
            total: String(displayedProgress.total),
            percent: String(displayedProgress.percent),
          })
      : t('modal.upload')

  const uploadButton = (
    <Button
      className={css.upload}
      type="button"
      variant="soft"
      size="toolbar"
      disabled={busy || uploadLocked}
      aria-label={t('modal.upload')}
      title={scopeView !== null && !scopeDenied && !canUpload ? t('scope.upload.readOnly', { name: scopeViewLabel }) : undefined}
      icon={<IconPlusOutline16 size={16} />}
      onClick={() => fileInputRef.current?.click()}
    >
      {phone ? t('modal.upload.compact') : t('modal.upload')}
    </Button>
  )

  const selectionLabel = t('selection.selected', { count: String(selected.size) })
  const clearSelectionButton = (
    <Button
      type="button"
      variant="ghost"
      size="toolbar"
      aria-label={t('selection.clear')}
      onClick={clearSelection}
    >
      {phone ? t('selection.clear.compact') : t('selection.clear')}
    </Button>
  )

  const confirmMessage = deleteTargets !== null && deleteTargets.length > 1
    ? t('delete.confirm.message.many', { count: String(deleteTargets.length), projectExtra })
    : t('delete.confirm.message', { projectExtra })

  const showPager = serverPaging
    ? serverTotalEntries === null ? serverNextCursor !== undefined || currentPage > 1 : pages > 1
    : filtered.length > PAGE_SIZE
  const hasEntries = directories.length > 0 || documents.length > 0
  const hasActiveFilters = query.trim() !== '' || typeFilter !== 'all'
  const showFilterIndicator = shortViewport && hasActiveFilters && !trashMode
  const moreLabel = showFilterIndicator ? `${t('action.more')} · ${t('modal.filters.active')}` : t('action.more')
  const showCaption = hasEntries || hasActiveFilters
  const showFilters = hasEntries || hasActiveFilters
    || (serverPaging && (serverTotalEntries ?? 0) > 0)
  const emptyReadPending = !hasEntries && (loading || refreshing)
  const emptyUploadPending = !hasEntries && visibleUploadFeedback !== null && !visibleUploadFeedback.reconciled
  const hasVisibleEntries = filteredDirectories.length > 0 || filtered.length > 0
    || (serverPaging && (serverTotalEntries ?? 0) > 0)
  const moveOptions = [
    { directoryId: ROOT_DIRECTORY_ID, name: t('breadcrumb.root') },
    ...moveDirectories.map(directory => ({
      directoryId: directory.directoryId,
      name: directory.name,
    })),
  ].filter(directory => directory.directoryId !== currentDirectoryId)

  const viewContext = `${scopeCacheKey(listingScope())}:${String(currentDirectoryId)}`
  const previewVisible = open && previewDoc !== null && previewContext === viewContext && !overviewMode && !trashMode
    && documents.some(document => document.docId === previewDoc.docId)
  const attachmentDestination = currentScopeDescriptor()
  const attachmentLocation = locationOptions.find(item => sameDocumentScope(item.scope, attachmentDestination))
  const attachmentDestinationLabel = attachmentLocation?.label ?? [
    attachmentDestination.kind === 'personal' ? t('copy.target.personal')
      : scope.kind === 'project' && scope.projectId === attachmentDestination.projectId ? scope.projectName : t('selection.currentSpace'),
    showComputer ? attachmentDestination.nodeName : undefined,
  ].filter(value => value !== undefined).join(' · ')
  const attachmentSourceLabel = locationOptions.find(item => sameDocumentScope(item.scope, listingScope()))?.label
    ?? (scopeViewLabel || alternateSourceLabel || mobileScopeLabel)
  const crossScopeAttachment = !sameDocumentScope(listingScope(), currentScopeDescriptor())
  const nextLocationCursor = locations?.nextCursor
  const moreLocations = nextLocationCursor !== null && nextLocationCursor !== undefined && (
    <Button type="button" size="toolbar" variant="ghost" disabled={locationsLoading}
      onClick={() => { setLocationsPage({ cursor: nextLocationCursor }) }}>{t('computer.more')}</Button>
  )
  const displayedDocumentScope = listingScope()
  const displayedComputerName = displayedDocumentScope.nodeName
    ?? locations?.items.find(item => item.scope.nodeId === displayedDocumentScope.nodeId)?.nodeName
  const attachLabel = crossScopeAttachment ? t('scope.copyAndAttach') : t('action.attach')
  const batchAttachLabel = t(crossScopeAttachment ? 'selection.copyAttachCount' : 'selection.attachCount', { count: String(selected.size) })
  const openPreview = (document: UserDocRef) => {
    setPreviewContext(viewContext)
    setPreviewDoc(document)
    setRowMenuId(null)
  }
  const closePreview = () => {
    setPreviewDoc(null)
    if (previewDoc !== null) previewTriggers.current.get(previewDoc.docId)?.focus({ preventScroll: true })
  }
  const renderDirectory = (directory: UserDocDirectoryRef) => (
    <div key={directory.directoryId} className={`${css.row} ${css.folderRow}`} role="listitem" data-documents-row-kind="folder">
      <span className={css.folderAlign} aria-hidden="true" />
      <button type="button" className={css.folderOpen} aria-label={t('folder.openNamed', { name: directory.name })} onClick={() => { navigate(directory.directoryId) }}>
        <span className={css.fileIcon} aria-hidden="true"><IconFolderClose16 size={16} /></span>
        <span className={css.name} title={directory.name}>{directory.name}</span>
      </button>
      {phone ? <Button className={css.rowMore} data-documents-row-more="folder" type="button" variant="ghost" aria-label={t('action.moreFolderNamed', { name: directory.name })} aria-haspopup="dialog" onClick={(event) => { captureActionAnchor(event.currentTarget); setMobileSheet({ kind: 'directory', directory }) }}><IconEllipsisOutline16 size={16} /></Button> :
        <Menu open={rowMenuId === `folder:${directory.directoryId}`} portal autoFocus compact={!touch} align="end" onClose={() => { setRowMenuId(null) }}
          anchor={<Button className={css.rowMore} size="toolbar" type="button" variant="ghost" aria-label={t('action.moreFolderNamed', { name: directory.name })} aria-haspopup="menu" aria-expanded={rowMenuId === `folder:${directory.directoryId}`} onClick={(event) => { captureActionAnchor(event.currentTarget); setRowMenuId(rowMenuId === `folder:${directory.directoryId}` ? null : `folder:${directory.directoryId}`) }}><IconEllipsisOutline16 size={16} /></Button>}>
          <MenuItemButton icon={<IconEditOutline16 size={16} />} disabled={busy || writeLocked} onSelect={() => { focusActionAnchor(); setRowMenuId(null); openRenameDirectory(directory) }}>{t('folder.rename')}</MenuItemButton>
          <MenuItemButton icon={<IconTrashOutline16 size={16} />} danger disabled={busy || writeLocked} onSelect={() => { focusActionAnchor(); setRowMenuId(null); setDeleteDirectory(directory) }}>{t('folder.delete')}</MenuItemButton>
        </Menu>}
    </div>
  )

  const rowMetaLabel = (doc: UserDocRef): string => {
    const includeDate = sort.key !== 'date' || shortViewport
    if (phone) return documentMetaLabel(doc, t, includeDate)
    const type = t(`modal.type.${documentTypeBucket(doc.mediaType)}`)
    if (compactNavigation) return `${type} · ${documentMetaLabel(doc, t, includeDate)}`
    return includeDate ? `${type} · ${getDateGroup(doc.modifiedAt, t('date.unknown'))}` : type
  }

  const renderRow = (doc: UserDocRef) => (
    <div key={doc.docId} className={`${css.row}${selected.has(doc.docId) ? ` ${css.rowSelected}` : ''}${previewVisible && previewDoc.docId === doc.docId ? ` ${css.rowPreviewing}` : ''}`} role="listitem" data-documents-row-kind="document">
      <label className={css.check}><input type="checkbox" checked={selected.has(doc.docId)} aria-label={doc.name} onChange={() => { toggleId(doc.docId) }} /></label>
      <button type="button" className={css.documentName} aria-label={t('action.previewNamed', { name: doc.name })} aria-current={previewVisible && previewDoc.docId === doc.docId ? 'true' : undefined}
        ref={(element) => {
          if (element === null) previewTriggers.current.delete(doc.docId)
          else previewTriggers.current.set(doc.docId, element)
        }} onClick={() => { openPreview(doc) }}>
        <span className={css.fileIcon} aria-hidden="true"><FileTypeIcon name={doc.name} mediaType={doc.mediaType} /></span>
        <span className={css.meta}>
          <span className={css.name} title={doc.name}>{doc.name}</span><span className={css.size}>{rowMetaLabel(doc)}</span>
        </span>
      </button>
      <span className={css.rowBytes}>{formatBytes(doc.bytes)}</span>
      <span className={css.rowPrimaryActions}>
        {(onAttachDocument !== undefined || mode === 'select') && <Button className={css.quickAttach} type="button" size="toolbar" variant="soft" aria-label={t('action.attachNamed', { name: doc.name })} disabled={busy || onAttachDocument === undefined} onClick={() => { attachDocument(doc) }}>{attachLabel}</Button>}
        {phone ? <Button className={css.rowMore} data-documents-row-more="document" type="button" variant="ghost" aria-label={t('action.moreNamed', { name: doc.name })} aria-haspopup="dialog" onClick={(event) => { captureActionAnchor(event.currentTarget); setMobileSheet({ kind: 'document', document: doc }) }}><IconEllipsisOutline16 size={16} /></Button> :
          <Menu open={rowMenuId === `document:${doc.docId}`} portal autoFocus compact={!touch} align="end" onClose={() => { setRowMenuId(null) }}
            anchor={<Button className={css.rowMore} size="toolbar" type="button" variant="ghost" aria-label={t('action.moreNamed', { name: doc.name })} aria-haspopup="menu" aria-expanded={rowMenuId === `document:${doc.docId}`} onClick={(event) => { captureActionAnchor(event.currentTarget); setRowMenuId(rowMenuId === `document:${doc.docId}` ? null : `document:${doc.docId}`) }}><IconEllipsisOutline16 size={16} /></Button>}>
            <MenuItemButton icon={<IconInspectOutline12 size={16} />} onSelect={() => { focusActionAnchor(); openPreview(doc) }}>{t('action.preview')}</MenuItemButton>
            <MenuItemButton icon={<IconFolderOpenOutline16 size={16} />} disabled={busy || writeLocked} onSelect={() => { focusActionAnchor(); setRowMenuId(null); void openMove([doc]) }}>{t('action.move')}</MenuItemButton>
            <MenuItemButton icon={<IconCopyOutline16 size={16} />} disabled={busy} onSelect={() => { focusActionAnchor(); setRowMenuId(null); openCopy([doc], true) }}>{t('scope.copy')}</MenuItemButton>
            {allowDownloads && <MenuItemButton icon={<IconDownloadOutline16 size={16} />} onSelect={() => {
              setRowMenuId(null)
              void downloadDocument(doc)
            }}>{t('action.download')}</MenuItemButton>}
            {shareDocument && <MenuItemButton icon={<IconShareOutline16 size={16} />} disabled={busy} onSelect={() => {
              focusActionAnchor(); setRowMenuId(null); shareDocument(doc)
            }}>{t('share.title')}</MenuItemButton>}
            <MenuItemButton icon={<IconTrashOutline16 size={16} />} danger separatorBefore disabled={busy || writeLocked} onSelect={() => { focusActionAnchor(); setRowMenuId(null); setDeleteTargets([doc]) }}>{t('action.delete')}</MenuItemButton>
          </Menu>}
      </span>
    </div>
  )

  const closeMobileSheet = () => {
    focusActionAnchor()
    if (mobileSheet?.kind === 'scope' && mobileSheet.mode === 'upload') setUploadScopePickerOpen(false)
    setMobileSheet(null)
  }

  const performMobileDocumentAction = (action: 'attach' | 'preview' | 'move' | 'download' | 'delete', doc: UserDocRef) => {
    closeMobileSheet()
    switch (action) {
      case 'attach':
        attachDocument(doc)
        return
      case 'preview':
        openPreview(doc)
        return
      case 'move':
        void openMove([doc])
        return
      case 'download':
        void downloadDocument(doc)
        return
      case 'delete':
        setDeleteTargets([doc])
        return
      default:
        /* v8 ignore next -- action is a closed local union. */
        return
    }
  }

  const performMobileDirectoryAction = (action: 'rename' | 'delete', directory: UserDocDirectoryRef) => {
    closeMobileSheet()
    if (action === 'rename') openRenameDirectory(directory)
    else setDeleteDirectory(directory)
  }

  const performMobileBatchAction = (action: 'move' | 'copy' | 'delete') => {
    const targets = selectedDocumentList()
    closeMobileSheet()
    if (action === 'move') void openMove(targets)
    else if (action === 'copy') openCopy(targets)
    else setDeleteTargets(targets)
  }

  const renderOperationDocuments = (items: readonly Pick<UserDocRef, 'docId' | 'name' | 'mediaType' | 'bytes'>[]) => (
    <ul className={css.operationFiles} aria-label={t('operation.documents')}>
      {items.map(item => <li key={item.docId}>
        <FileTypeIcon name={item.name} mediaType={item.mediaType} />
        <span>{item.name}</span><small>{formatBytes(item.bytes)}</small>
      </li>)}
    </ul>
  )

  const trashNavigation = <Button
    className={css.sheetAction}
    type="button"
    variant="ghost"
    disabled={trashDisabled}
    onClick={() => { closeMobileSheet(); if (trashMode) returnFromTrash(); else void openTrash() }}
  >
    {trashMode ? t('trash.back') : t('trash.button')}
  </Button>

  const mobileSheetContent = mobileSheet?.kind === 'scope' ? (
    <DocumentsMobileSheet
      open
      key={`scope-${mobileSheet.mode}`}
      kind={`scope-${mobileSheet.mode}`}
      title={mobileSheet.mode === 'source' ? t('copy.source.title') : mobileSheet.mode === 'upload' ? t('scope.upload.choose') : t('scope.switch.title')}
      closeLabel={t('modal.close')}
      onClose={closeMobileSheet}
    >
      <p className={css.sheetDescription}>
        {mobileSheet.mode === 'source' ? t('copy.source.message') : mobileSheet.mode === 'upload' ? t('scope.upload.root') : t('scope.switch.message')}
      </p>
      {mobileScopeOptions.length > 1 && (
        <Input
          className={css.sheetSearch as string}
          icon={<IconSearchOutline16 size={16} />}
          aria-label={t('scope.switch.search')}
          placeholder={t('scope.switch.search')}
          value={mobileSheet.query}
          onChange={(event) => {
            setMobileSheet(previous => previous?.kind === 'scope'
              ? { ...previous, query: event.target.value }
              : previous)
          }}
        />
      )}
      {(loading || refreshing || overviewLoading || sourcePickerLoading) && (
        <p className={css.sheetStatus} aria-live="polite">{pendingScopeLabel === '' ? t('modal.loading') : t('scope.switch.loading', { name: pendingScopeLabel })}</p>
      )}
      {error !== '' && <div className={css.sheetError} role="alert">{error}</div>}
      {overviewError !== '' && mobileSheet.mode === 'view' && <div className={css.sheetError} role="alert">{overviewError}</div>}
      <div className={css.sheetOptions} role="group" aria-label={t('scope.rail.label')}>
        {filteredMobileScopeOptions.length === 0 ? (
          <p className={css.sheetStatus}>{t('modal.noResults')}</p>
        ) : filteredMobileScopeOptions.map((option) => {
          const selectedOption = mobileSheet.mode === 'source'
            ? option.value === sourcePickerValue
            : mobileSheet.mode === 'upload'
              ? option.value === uploadScopePickerValue
              : option.value === mobileScopeValue
          const disabled = busy || overviewLoading || sourcePickerLoading
          return (
            <button
              key={option.value}
              type="button"
              aria-current={selectedOption ? 'true' : undefined}
              className={`${css.sheetOption} ${selectedOption ? css.sheetOptionSelected : ''}`}
              disabled={disabled}
              onClick={() => { void selectMobileScope(option.value) }}
            >
              <span className={css.scopeItemIcon} aria-hidden="true">
                {option.kind === 'project' ? <IconFolderClose16 size={18} /> : <IconBrowseOutline16 size={18} />}
              </span>
              <span className={css.sheetOptionCopy}>
                <strong>{option.label}</strong>
                <small>{option.description}</small>
              </span>
              {selectedOption && <span className={css.sheetCheck} aria-hidden="true"><IconCheckOutline16 size={16} /></span>}
            </button>
          )
        })}
      </div>
      {locationsError && <div className={css.sheetError} role="status">{t('computer.locationsFailed')}</div>}
      {moreLocations}
    </DocumentsMobileSheet>
  ) : mobileSheet?.kind === 'more' ? (
    <DocumentsMobileSheet
      open
      key="toolbar-more"
      kind="toolbar-more"
      title={t('action.more')}
      closeLabel={t('modal.close')}
      onClose={closeMobileSheet}
    >
      {trashMode && trashNavigation}
      {!trashMode && <>
        <section className={css.sheetSection} aria-label={t('modal.filters')}>
          <h3 className={css.sheetSectionTitle}>{t('modal.filters')}</h3>
          <Input
            icon={<IconSearchOutline16 size={16} />}
            aria-label={t('modal.search')}
            placeholder={t('modal.search')}
            value={query}
            onChange={(event) => { setQuery(event.currentTarget.value) }}
          />
          <label className={css.sheetLabel} htmlFor="documents-mobile-type">{t('modal.type')}</label>
          <select
            id="documents-mobile-type"
            className={css.sheetSelect}
            value={typeFilter}
            disabled={busy}
            onChange={(event) => { setTypeFilter(event.currentTarget.value as DocumentTypeFilter) }}
          >
            {TYPE_OPTIONS.map(option => <option key={option.value} value={option.value}>{t(option.label)}</option>)}
          </select>
          <DocumentSortControl sort={sort} onChange={setSortValue} t={t} inline disabled={busy} />
        </section>
        {shortViewport && !overviewMode && showCaption && <div className={css.sheetSection}>
          <p>{t('listing.entries', { folders: String(serverTotalDirectories ?? filteredDirectories.length), documents: String(totalDocuments ?? filtered.length) })}</p>
          {pageDocs.length > 0 && <label className={css.sheetPageSelection}>
            <input ref={setPageCheckbox} type="checkbox" checked={headerState === 'all'} onChange={togglePage} />
            <span>{t('selection.selectPage')}</span>
          </label>}
        </div>}
        <div className={css.sheetActions} role="list">
          <Button
            className={css.sheetAction}
            type="button"
            variant="ghost"
            disabled={busy || writeLocked}
            icon={<IconFolderClose16 size={18} />}
            onClick={() => { closeMobileSheet(); openCreateDirectory() }}
          >
            {t('folder.create')}
          </Button>
          <Button
            className={css.sheetAction}
            type="button"
            variant="ghost"
            disabled={busy || (overviewMode && overviewLoading)}
            icon={<IconRefreshOutline16 size={18} />}
            onClick={() => {
              closeMobileSheet()
              if (overviewMode) void openOverview(true)
              else void refreshDisplayed()
            }}
          >
            {t('modal.refresh')}
          </Button>
          <Button
            className={css.sheetAction}
            type="button"
            variant="ghost"
            disabled={historyDisabled}
            onClick={() => { closeMobileSheet(); void openHistory() }}
          >
            {t('history.button')}
          </Button>
          {trashNavigation}
          {scopeView === null && alternateSource === null && sourceOptions.length > 0 && (
            <Button
              className={css.sheetAction}
              type="button"
              variant="ghost"
              disabled={busy}
              icon={<IconBrowseOutline16 size={18} />}
              onClick={() => { openMobileScopeSheet('source') }}
            >
              {t('copy.source')}
            </Button>
          )}
          {(scopeView !== null || alternateSource !== null) && (
            <Button
              className={css.sheetAction}
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => { closeMobileSheet(); void load(ROOT_DIRECTORY_ID) }}
            >
              {t('copy.source.current')}
            </Button>
          )}
        </div>
      </>}
    </DocumentsMobileSheet>
  ) : mobileSheet?.kind === 'document' ? (
    <DocumentsMobileSheet
      open
      key={`document-${mobileSheet.document.docId}`}
      kind="document-actions"
      title={t('action.more')}
      closeLabel={t('modal.close')}
      onClose={closeMobileSheet}
    >
      <div className={css.sheetEntity}>
        <strong>{mobileSheet.document.name}</strong>
        <small>{formatBytes(mobileSheet.document.bytes)} · {getDateGroup(mobileSheet.document.modifiedAt, t('date.unknown'))}</small>
      </div>
      <div className={css.sheetActions} role="list">
        {(onAttachDocument !== undefined || mode === 'select') && <Button className={css.sheetAction} type="button" variant="soft" disabled={busy || onAttachDocument === undefined} icon={<IconPaperclipOutline16 size={18} />} onClick={() => { performMobileDocumentAction('attach', mobileSheet.document) }}>{attachLabel}</Button>}
        <Button className={css.sheetAction} type="button" variant="ghost" disabled={busy} icon={<IconInspectOutline12 size={18} />} onClick={() => { performMobileDocumentAction('preview', mobileSheet.document) }}>{t('action.preview')}</Button>
        <Button className={css.sheetAction} type="button" variant="ghost" disabled={busy || writeLocked} icon={<IconFolderOpenOutline16 size={18} />} onClick={() => { performMobileDocumentAction('move', mobileSheet.document) }}>{t('action.move')}</Button>
        {allowDownloads && <a
          className={css.sheetActionLink}
          href={documentContentUrl(mobileSheet.document.docId)}
          download={mobileSheet.document.name}
          aria-label={t('action.downloadNamed', { name: mobileSheet.document.name })}
          onClick={(event) => { event.preventDefault(); performMobileDocumentAction('download', mobileSheet.document) }}
        >
          <IconDownloadOutline16 size={18} />{t('action.download')}
        </a>}
        {shareDocument && <Button className={css.sheetAction} type="button" variant="ghost" disabled={busy} icon={<IconShareOutline16 size={18} />}
          onClick={() => { closeMobileSheet(); shareDocument(mobileSheet.document) }}>{t('share.title')}</Button>}
        <Button className={css.sheetAction} type="button" variant="ghost" disabled={busy} icon={<IconCopyOutline16 size={18} />} onClick={() => { const document = mobileSheet.document; closeMobileSheet(); openCopy([document], true) }}>{t('scope.copy')}</Button>
        <Button className={`${css.sheetAction} ${css.sheetDanger}`} type="button" variant="ghost" disabled={busy || writeLocked} icon={<IconTrashOutline16 size={18} />} onClick={() => { performMobileDocumentAction('delete', mobileSheet.document) }}>{t('action.delete')}</Button>
      </div>
    </DocumentsMobileSheet>
  ) : mobileSheet?.kind === 'directory' ? (
    <DocumentsMobileSheet
      open
      key={`directory-${mobileSheet.directory.directoryId}`}
      kind="directory-actions"
      title={t('action.more')}
      closeLabel={t('modal.close')}
      onClose={closeMobileSheet}
    >
      <div className={css.sheetEntity}><strong>{mobileSheet.directory.name}</strong></div>
      <div className={css.sheetActions} role="list">
        <Button className={css.sheetAction} type="button" variant="ghost" disabled={busy || writeLocked} icon={<IconEditOutline16 size={18} />} onClick={() => { performMobileDirectoryAction('rename', mobileSheet.directory) }}>{t('folder.rename')}</Button>
        <Button className={`${css.sheetAction} ${css.sheetDanger}`} type="button" variant="ghost" disabled={busy || writeLocked} icon={<IconTrashOutline16 size={18} />} onClick={() => { performMobileDirectoryAction('delete', mobileSheet.directory) }}>{t('folder.delete')}</Button>
      </div>
    </DocumentsMobileSheet>
  ) : mobileSheet?.kind === 'overview' ? (
    <DocumentsMobileSheet
      open
      key={`overview-${mobileSheet.row.catalogId}`}
      kind="overview-actions"
      title={t('action.more')}
      closeLabel={t('modal.close')}
      onClose={closeMobileSheet}
    >
      <div className={css.sheetEntity}>
        <strong>{mobileSheet.row.name}</strong>
        <small>{mobileSheet.row.scope.label} · {formatBytes(mobileSheet.row.bytes)} · {mobileSheet.row.owner?.displayName ?? t('scope.owner.unknown')}</small>
      </div>
      <Button className={css.sheetAction} type="button" variant="outline" disabled={overviewLoading} onClick={() => { closeMobileSheet(); void openOverviewView(mobileSheet.row) }}>{t('scope.view')}</Button>
      <Button className={css.sheetAction} type="button" variant="soft" disabled={overviewLoading} icon={<IconCopyOutline16 size={18} />} onClick={() => { closeMobileSheet(); void openOverviewCopy(mobileSheet.row) }}>{mode === 'select' && sameDocumentScope(catalogRowScope(mobileSheet.row), currentScopeDescriptor()) ? t('action.attach') : mode === 'select' ? t('scope.copyAndAttach') : t('scope.copy')}</Button>
    </DocumentsMobileSheet>
  ) : mobileSheet?.kind === 'selection' ? (
    <DocumentsMobileSheet
      open
      key="batch-actions"
      kind="batch-actions"
      title={t('selection.actions')}
      closeLabel={t('modal.close')}
      onClose={closeMobileSheet}
    >
      <p className={css.sheetDescription}>{t('selection.selected', { count: String(selected.size) })}</p>
      <div className={css.sheetActions} role="list">
        {mode === 'select' && (
          <Button className={css.sheetAction} type="button" variant="soft" disabled={busy || onAttachDocument === undefined} icon={<IconPaperclipOutline16 size={18} />} onClick={() => { void attachSelectedDocuments() }}>{t('selection.attach')}</Button>
        )}
        <Button className={css.sheetAction} type="button" variant="ghost" disabled={busy || writeLocked} icon={<IconFolderOpenOutline16 size={18} />} onClick={() => { performMobileBatchAction('move') }}>{t('selection.move')}</Button>
        <Button className={css.sheetAction} type="button" variant="ghost" disabled={busy} icon={<IconCopyOutline16 size={18} />} onClick={() => { performMobileBatchAction('copy') }}>{t('selection.copy')}</Button>
        <Button className={`${css.sheetAction} ${css.sheetDanger}`} type="button" variant="ghost" disabled={busy || writeLocked} icon={<IconTrashOutline16 size={18} />} onClick={() => { performMobileBatchAction('delete') }}>{t('selection.delete')}</Button>
      </div>
    </DocumentsMobileSheet>
  ) : null

  const pager = showPager
    ? (
      <div className={css.pager}>
        <Button
          type="button"
          variant="outline"
          aria-label={t('pager.prev')}
          disabled={currentPage <= 1 || busy}
          onClick={() => {
            const next = currentPage - 1
            if (serverPaging) void loadServerPage(next)
            else setPage(next)
          }}
        >
          {phone ? <IconChevronLeftOutline14 size={18} aria-hidden="true" /> : t('pager.prev')}
        </Button>
        <span>{t('pager.status', {
          page: String(currentPage), pages: serverPaging && serverTotalEntries === null ? '…' : String(pages),
        })}</span>
        <Button
          type="button"
          variant="outline"
          aria-label={t('pager.next')}
          disabled={busy || (serverPaging
            ? serverNextCursor === undefined
            : currentPage >= pages)}
          onClick={() => {
            const next = currentPage + 1
            if (serverPaging) void loadServerPage(next)
            else setPage(next)
          }}
        >
          {phone ? <IconChevronRightOutline14 size={18} aria-hidden="true" /> : t('pager.next')}
        </Button>
      </div>
    )
    : undefined

  const finishFilterEditing = (event: FocusEvent<HTMLElement>): void => {
    if (event.relatedTarget instanceof Element && event.relatedTarget.closest('[data-documents-inline-filters], [data-documents-toolbar-more], [data-documents-overview-more]') !== null) return
    setSearchEditing(false)
  }

  const preserveFilterFocusOnPress = (event: PointerEvent<HTMLButtonElement>): void => {
    // On WebKit a button press can move focus to the dialog, collapsing the scrolled filters before click.
    if (shortViewport && searchEditing && event.button === 0) event.preventDefault()
  }

  const filterControls = (
    <>
      <Input
        className={css.search as string}
        icon={<IconSearchOutline16 size={16} />}
        aria-label={t('modal.search')}
        placeholder={t('modal.search')}
        value={query}
        onChange={(event) => { setQuery(event.target.value) }}
      />
      {!phone && (
        <>
          <select className={css.select} aria-label={t('modal.type')} value={typeFilter} onChange={(event) => { setTypeFilter(event.currentTarget.value as DocumentTypeFilter) }}>
            {TYPE_OPTIONS.map(option => <option key={option.value} value={option.value}>{t(option.label)}</option>)}
          </select>
          <DocumentSortControl sort={sort} onChange={setSortValue} t={t} disabled={busy} />
        </>
      )}
    </>
  )

  return (
    <>
      <Modal
        open={open}
        onClose={onClose}
        title={title}
        headless
        mobilePresentation="page"
        className={css.dialog as string}
        overlayClassName={css.overlay as string}
        onKeyDownCapture={(event) => {
          if (!fullScreenPreview && previewVisible && event.key === 'Escape' && event.target instanceof Element && event.target.closest('[data-document-preview]') !== null) {
            event.preventDefault(); event.stopPropagation(); closePreview()
          }
        }}
      >
        <div className={css.shell}>
          <header className={css.managerHeader}>
            <h2>{title}</h2>
            {showComputer && !overviewMode && displayedComputerName !== undefined && <ComputerBadge name={displayedComputerName} label={t('computer.source')} />}
            <div className={css.managerHeaderActions}>
              {mode === 'manage' && onShare && <Tooltip label={t('share.manage')}><Button size="toolbar" variant="ghost" aria-label={t('share.manage')} onClick={() => { onShare() }}><IconShareOutline16 size={18} /></Button></Tooltip>}
              {limitsText !== '' && <Tooltip label={t('manager.info')} disabled={phone}><Button className={css.infoButton} size="toolbar" type="button" variant="ghost" aria-label={t('manager.info')} onClick={() => { setLimitsOpen(true) }}><IconInfoOutline16 size={18} /></Button></Tooltip>}
              <Button className={css.managerClose} type="button" variant="ghost" aria-label={t('modal.close')} onClick={onClose}><IconCloseOutline16 size={18} /></Button>
            </div>
          </header>
          {unavailableScope && <p role="alert" className={css.error}>{t('scope.entryUnavailable')}</p>}
          <div className={css.workbench} ref={focusTrashReturn}>
            <aside className={css.scopeRail} aria-label={t('scope.rail.label')}>
              <Input className={css.scopeSearch as string} icon={<IconSearchOutline16 size={14} />} aria-label={t(showComputer ? 'scope.search' : 'scope.searchLocal')} placeholder={t(showComputer ? 'scope.searchHint' : 'scope.searchLocal')} value={scopeFilter} onChange={(event) => { setScopeFilter(event.currentTarget.value) }} />
              {scopeStatus === 'stale' && <div className={css.scopeStale} role="status"><span>{t('scope.stale')}</span><button type="button" onClick={() => { scopeCache.current = null; void load(ROOT_DIRECTORY_ID) }}>{t('scope.retry')}</button></div>}
              {locationsError && <div className={css.scopeStale} role="status">{t('computer.locationsFailed')}</div>}
              <button type="button" className={`${css.scopeItem} ${overviewMode ? css.scopeItemActive : ''}`} onClick={() => { void openOverview() }} disabled={busy || overviewLoading}>
                <span className={css.scopeItemIcon} aria-hidden="true"><IconBrowseOutline16 size={16} /></span>
                <span><strong>{t('scope.all')}</strong><small>{t('scope.all.description')}</small></span>
              </button>
              {locationOptions.filter(item => item.scope.kind === 'personal' && item.label.toLowerCase().includes(scopeFilter.trim().toLowerCase())).map(item => <button key={item.value} type="button"
                className={`${css.scopeItem} ${!overviewMode && sameDocumentScope(item.scope, listingScope()) ? css.scopeItemActive : ''}`}
                onClick={() => { void openScopeView(item.scope, item.label) }} disabled={busy || overviewLoading}>
                <span className={css.scopeItemIcon} aria-hidden="true"><IconBrowseOutline16 size={16} /></span>
                <span><strong>{t('copy.target.personal')}</strong>{showComputer && <small>{item.scope.nodeName}</small>}</span>
              </button>)}
              {locations === undefined && <button type="button" className={`${css.scopeItem} ${!overviewMode && alternateSource === null && (scopeView?.scope.kind === 'personal' || (scopeView === null && scope.kind === 'personal')) ? css.scopeItemActive : ''}`} onClick={() => { void openScopeView({ kind: 'personal' }, t('copy.target.personal')) }} disabled={busy || overviewLoading}>
                <span className={css.scopeItemIcon} aria-hidden="true"><IconPaperclipOutline16 size={16} /></span>
                <span><strong>{t('copy.target.personal')}</strong><small>{t('scope.personal.description')}</small></span>
              </button>}
              {(locations === undefined ? legacyProjects.length > 0 : locationOptions.some(item => item.scope.kind === 'project')) && (
                <div className={css.scopeRailHeading}>{t('scope.rail.title')}</div>
              )}
              {locationOptions.filter(item => item.scope.kind === 'project' && item.label.toLowerCase().includes(scopeFilter.trim().toLowerCase())).map(item => <button
                key={item.value} type="button" className={`${css.scopeItem} ${!overviewMode && sameDocumentScope(item.scope, listingScope()) ? css.scopeItemActive : ''}`}
                onClick={() => { void openScopeView(item.scope, item.label) }} disabled={busy || overviewLoading}>
                <span className={css.scopeItemIcon} aria-hidden="true"><IconFolderClose16 size={16} /></span>
                <span><strong>{locations?.items.find(location => sameDocumentScope(location.scope, item.scope))?.name}</strong>
                  <small>{showComputer ? `${item.scope.nodeName} · ` : ''}{projectModeLabel(item.mode, t)}</small></span>
              </button>)}
              {legacyProjects
                .filter(() => locations === undefined)
                .filter(project => project.name.toLowerCase().includes(scopeFilter.trim().toLowerCase()))
                .map((project) => {
                  const isCurrent = !overviewMode && alternateSource === null && ((scopeView?.scope.kind === 'project' && scopeView.scope.projectId === project.projectId) || (scopeView === null && scope.kind === 'project' && scope.projectId === project.projectId))
                  return <button key={project.projectId} type="button" className={`${css.scopeItem} ${isCurrent ? css.scopeItemActive : ''}`} onClick={() => { void openScopeView({ kind: 'project', projectId: project.projectId }, project.name) }} disabled={busy || overviewLoading}>
                    <span className={css.scopeItemIcon} aria-hidden="true"><IconFolderClose16 size={16} /></span>
                    <span><strong>{project.name}</strong><small>{t('scope.project.meta', { mode: projectModeLabel(project.mode, t), description: t('scope.project.description') })}</small></span>
                  </button>
                })}
              {moreLocations}
              <div className={css.railBottom}>
                <Button type="button" size="toolbar" variant="ghost" data-documents-trash-toggle="" disabled={trashDisabled} icon={<IconTrashOutline16 size={16} />} onClick={() => { if (trashMode) returnFromTrash(); else void openTrash() }}>{trashMode ? t('trash.back') : t('trash.button')}</Button>
                <Button type="button" size="toolbar" variant="ghost" disabled={historyDisabled} onClick={() => { void openHistory() }}>{t('history.button')}</Button>
              </div>
            </aside>
            <div className={css.workbenchContent}>
              {mode === 'select' && <div className={css.selectionModeNotice} role="status">
                {t('selection.destination', { name: attachmentDestinationLabel })}
                {crossScopeAttachment && !overviewMode && <span className={css.attachmentSource}>
                  {t('selection.copySource', { name: attachmentSourceLabel })}
                </span>}
              </div>}
              {compactNavigation && (
                <div className={css.compactScopeHeader}>
                  <button
                    type="button"
                    className={css.scopeTrigger}
                    data-documents-scope-trigger=""
                    data-testid="documents-scope-trigger"
                    aria-haspopup="dialog"
                    aria-expanded={mobileSheet?.kind === 'scope' && mobileSheet.mode === 'view'}
                    disabled={busy || overviewLoading}
                    onClick={(event) => { captureActionAnchor(event.currentTarget); openMobileScopeSheet('view') }}
                  >
                    <span className={css.scopeItemIcon} aria-hidden="true"><IconBrowseOutline16 size={18} /></span>
                    <span className={css.scopeTriggerCopy}>
                      <strong>{mobileScopeLabel}</strong>
                      {overviewMode ? <small>{t('scope.all.description')}</small> : !scopeDenied && scopeView === null && alternateSource === null && <small>{visibility}</small>}
                    </span>
                    <IconChevronDownOutline14 className={css.scopeTriggerChevron} size={14} />
                  </button>
                  {scopeStatus === 'stale' && <div className={css.scopeStaleMobile} role="status"><span title={t('scope.stale')}>{t('scope.stale.short')}</span><button type="button" onClick={() => { scopeCache.current = null; void load(ROOT_DIRECTORY_ID) }}>{t('scope.retry')}</button></div>}
                </div>
              )}
              <div
                className={`${css.panel}${dropActive ? ` ${css.dropActive}` : ''}${overviewMode ? ` ${css.overviewPanel}` : ''}${trashMode ? ` ${css.trashPanel}` : ''}`}
                data-documents-panel=""
                onDragEnter={onDragEnter}
                onDragOver={onDragOver}
                onDragLeave={onDragLeave}
                onDrop={onDrop}
              >
                {error !== '' && <div className={css.error} role="alert">{error}</div>}
                {!overviewMode && scopeDenied && error === '' && <div role="status" className={css.error}>{t('scope.permissionPending')}</div>}
                {pendingAttachments.length > 0 && <div className={css.notice} role="status"><span>{t('copy.attachPending', { names: pendingAttachments.map(document => document.name).join('、') })}</span><Button type="button" variant="soft" disabled={busy} onClick={retryPendingAttachments}>{t('copy.retryAttachment')}</Button></div>}
                {mode === 'select' && onAttachDocument === undefined && <div className={css.notice} role="status">{t('action.attach.noTarget')}</div>}
                {notice !== '' && <div className={css.notice} role="status">{notice}</div>}
                {overviewMode && (
                  <section className={css.overview} aria-label={t('scope.all')}>
                    <header className={css.overviewHeader}>
                      {!phone && !shortViewport && <div><h2>{t('scope.all')}</h2><p>{t('scope.all.description')}</p></div>}
                      <div className={css.overviewActions}>
                        <Button size="toolbar" type="button" variant="soft" icon={<IconPlusOutline16 size={16} />} disabled={overviewLoading || busy} onClick={(event) => { captureActionAnchor(event.currentTarget); openUploadScopePicker() }}>{t('scope.upload.choose')}</Button>
                        <Button className={css.overviewRefresh} size="toolbar" type="button" variant="ghost" aria-label={t('modal.refresh')} icon={<IconRefreshOutline16 size={16} />} disabled={overviewLoading || busy} onClick={() => { void openOverview(true) }}>{phone ? null : t('modal.refresh')}</Button>
                        {(phone || shortViewport) && <Button className={`${css.rowMore}${showFilterIndicator ? ` ${css.moreFiltered}` : ''}`} size="toolbar" type="button" variant="ghost"
                          data-documents-overview-more="" aria-label={moreLabel} aria-haspopup="dialog" aria-expanded={mobileSheet?.kind === 'more'}
                          icon={<IconEllipsisOutline16 size={16} />}
                          onBlur={finishFilterEditing}
                          onPointerDown={preserveFilterFocusOnPress}
                          onClick={(event) => { captureActionAnchor(event.currentTarget); setMobileSheet({ kind: 'more' }); setSearchEditing(false) }}>
                          {showFilterIndicator ? <span>{t('modal.filters.active')}</span> : null}
                        </Button>}
                      </div>
                    </header>
                    {(!shortViewport || searchEditing) && <div className={css.overviewToolbar} data-documents-inline-filters="" role="group" aria-label={t('modal.filters')} onFocus={() => { setSearchEditing(true) }} onBlur={finishFilterEditing}>{filterControls}</div>}
                    {overviewCompleting ? <div className={css.notice} role="status">{t('overview.completing')}</div>
                      : unavailableDocumentComputers > 0 && <div className={css.notice} role="status">{t('overview.unavailable', { count: String(unavailableDocumentComputers) })}</div>}
                    {overviewError !== '' && <div className={css.error} role="alert">{overviewError}</div>}
                    {overviewLoading ? <p className={css.status}>{t('scope.all.loading')}</p> : overviewFiltered.length === 0 ? (
                      !overviewCompleting && overviewError === '' && unavailableDocumentComputers === 0 && (
                        <p className={css.empty}>{t(overviewVisibleRows.length > 0 ? 'modal.noResults' : 'scope.all.empty')}</p>
                      )
                    ) : (
                      <div className={css.overviewList} role="list" data-documents-scrollport="overview">
                        {overviewPageRows.map(row => <div key={row.catalogId} className={css.overviewRow} role="listitem">
                          <span className={css.fileIcon} aria-hidden="true"><FileTypeIcon name={row.name} mediaType={row.mediaType} /></span>
                          <div className={css.meta}>
                            <span className={css.name} title={row.name}>{row.name}</span>
                            <span className={css.size}>{overviewMetaLabel(row, t)}</span>{!showComputer || row.scope.nodeId === undefined ? null : <ComputerBadge label={t('computer.source')}
                              name={locations?.items.find(item => item.scope.nodeId === row.scope.nodeId)?.nodeName
                                ?? row.scope.nodeId.slice(0, 8)}
                              details={[]} />}
                          </div>
                          {mode === 'select' ? (
                            <Button className={css.overviewAttach} type="button" size="sm" variant="soft" disabled={overviewLoading} onClick={() => { void openOverviewCopy(row) }}>{sameDocumentScope(catalogRowScope(row), currentScopeDescriptor()) ? t('action.attach') : t('scope.copyAndAttach')}</Button>
                          ) : phone ? (
                            <Button
                              className={css.rowMore}
                              data-documents-row-more="overview"
                              type="button"
                              variant="ghost"
                              aria-label={t('action.moreNamed', { name: row.name })}
                              aria-haspopup="dialog"
                              disabled={overviewLoading}
                              onClick={(event) => { captureActionAnchor(event.currentTarget); setMobileSheet({ kind: 'overview', row }) }}
                            >
                              <IconEllipsisOutline16 size={20} />
                            </Button>
                          ) : (
                            <span className={css.overviewRowActions}>
                              <Button type="button" size="sm" variant="ghost" disabled={overviewLoading} onClick={() => { void openOverviewView(row) }}>{t('scope.view')}</Button>
                              <Button type="button" size="sm" variant="outline" disabled={overviewLoading} onClick={() => { void openOverviewCopy(row) }}>{t('scope.copy')}</Button>
                            </span>
                          )}
                        </div>)}
                      </div>
                    )}
                    {overviewPages > 1 && <div className={css.overviewPager}>
                      <Button type="button" variant="outline" aria-label={t('pager.prev')} disabled={overviewCurrentPage <= 1 || overviewLoading || overviewCompleting} onClick={() => {
                        const previous = overviewCurrentPage - 1
                        if (overviewPaging) {
                          void loadOverviewPage(
                            previous,
                            previous <= 1 ? undefined : overviewCursors.current[previous - 1],
                          )
                        }
                        else setOverviewPage(previous)
                      }}>{phone ? <IconChevronLeftOutline14 size={18} aria-hidden="true" /> : t('pager.prev')}</Button>
                      <span>{t('pager.status', {
                        page: String(overviewCurrentPage),
                        pages: overviewPaging && overviewTotalDocuments === null ? '…' : String(overviewPages),
                      })}</span>
                      <Button type="button" variant="outline" aria-label={t('pager.next')} disabled={overviewLoading || overviewCompleting || (overviewPaging ? overviewNextCursor === undefined : overviewCurrentPage >= overviewPages)} onClick={() => {
                        const next = overviewCurrentPage + 1
                        if (overviewPaging && overviewNextCursor !== undefined) {
                          overviewCursors.current[overviewCurrentPage] = overviewNextCursor
                          void loadOverviewPage(next, overviewNextCursor)
                        } else setOverviewPage(next)
                      }}>{phone ? <IconChevronRightOutline14 size={18} aria-hidden="true" /> : t('pager.next')}</Button>
                    </div>}
                  </section>
                )}
                {trashMode && (
                  <section className={css.trash} aria-label={t('trash.title')}>
                    <header className={css.trashHeader} data-documents-trash-header>
                      <div><h2>{t('trash.title')}</h2><p>{trashScope}</p></div>
                      <div className={css.trashActions}><Button type="button" variant="soft" disabled={busy || trashLoading} onClick={returnFromTrash}>{t('trash.back')}</Button>
                        <Button type="button" variant="ghost" disabled={busy || trashLoading} onClick={() => { void openTrash() }}>{t('modal.refresh')}</Button></div>
                    </header>
                    {trashLoading ? <p className={css.status}>{t('modal.loading')}</p> : trashDocuments.length === 0 ? <p className={css.empty}>{t('trash.empty')}</p> : (
                      <div className={css.trashList} role="list">
                        {trashDocuments.map(document => (
                          <div key={document.trashId ?? `${document.docId}:${document.identity?.incarnationId ?? document.trashedAt}`} className={css.trashRow} role="listitem">
                            <span className={css.fileIcon} aria-hidden="true"><FileTypeIcon name={document.name} mediaType={document.mediaType} /></span>
                            <div className={css.meta}>
                              <span className={css.name} title={document.name}>{document.name}</span>
                              <span className={css.size}>{formatBytes(document.bytes)} · {trashMetaLabel(document, t)}</span>
                            </div>
                            <div className={css.trashActions}>
                              <Button type="button" size="sm" variant="outline" aria-label={t('trash.restoreNamed', { name: document.name })} disabled={busy || writeLocked} onClick={() => { void restoreTrashDocument(document) }}>{t('trash.restore')}</Button>
                              <Button type="button" size="sm" variant="ghost" className={css.delete} aria-label={t('trash.purgeNamed', { name: document.name })} disabled={busy || writeLocked} onClick={() => { purgeTrashDocument(document) }}>{t('trash.purge')}</Button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                    {!trashLoading && (trashNextCursor !== undefined || trashPage > 1) && <div className={css.overviewPager}>
                      <Button type="button" variant="outline" aria-label={t('pager.prev')} disabled={trashPage <= 1 || busy} onClick={() => {
                        const previous = trashPage - 1
                        void openTrash(previous <= 1 ? undefined : trashCursors.current[previous - 1], previous)
                      }}>{phone ? <IconChevronLeftOutline14 size={18} aria-hidden="true" /> : t('pager.prev')}</Button>
                      <span>{t('pager.status', { page: String(trashPage), pages: trashNextCursor === undefined ? String(trashPage) : '…' })}</span>
                      <Button type="button" variant="outline" aria-label={t('pager.next')} disabled={trashNextCursor === undefined || busy} onClick={() => {
                        if (trashNextCursor === undefined) return
                        trashCursors.current[trashPage] = trashNextCursor
                        void openTrash(trashNextCursor, trashPage + 1)
                      }}>{phone ? <IconChevronRightOutline14 size={18} aria-hidden="true" /> : t('pager.next')}</Button>
                    </div>}
                  </section>
                )}

                <div className={css.directoryChrome} inert={overviewMode || trashMode} aria-hidden={overviewMode || trashMode}>
                  <div className={css.locationIdentity}>
                    {!compactNavigation && <h3 className={css.locationHeading}>{mobileScopeLabel}</h3>}
                    <div className={css.breadcrumbBar}>
                      {currentDirectoryId !== ROOT_DIRECTORY_ID && (
                        <button
                          type="button"
                          className={css.parentBack}
                          aria-label={t('breadcrumb.parent')}
                          title={t('breadcrumb.parent')}
                          disabled={loading && !listingReadyRef.current}
                          onClick={() => { navigate(parentDirectory(currentDirectoryId)) }}
                        >
                          {phone ? <IconChevronLeftOutline14 aria-hidden="true" size={18} /> : t('breadcrumb.parent')}
                        </button>
                      )}
                      <nav className={css.breadcrumbs} aria-label={t('breadcrumb.label')}>
                        {phone ? directoryTrail.slice(-1).map(crumb => (
                          <h3 key={crumb.directoryId || 'root'} className={css.mobileFolderTitle} aria-current="page">
                            {crumb.directoryId === ROOT_DIRECTORY_ID ? t('breadcrumb.root') : crumb.name}
                          </h3>
                        )) : directoryTrail.map((crumb, index) => (
                          <span key={crumb.directoryId || 'root'} className={css.crumbSeat}>
                            {index > 0 && <IconChevronRightOutline14 size={12} className={css.crumbChevron} />}
                            <button
                              type="button"
                              className={css.crumb}
                              aria-current={index === directoryTrail.length - 1 ? 'page' : undefined}
                              disabled={(loading && !listingReadyRef.current) || index === directoryTrail.length - 1}
                              onClick={() => { navigate(crumb.directoryId) }}
                            >
                              {crumb.directoryId === ROOT_DIRECTORY_ID ? t('breadcrumb.root') : crumb.name}
                            </button>
                          </span>
                        ))}
                      </nav>
                    </div>

                    {!scopeDenied && scopeView !== null && (
                      <div className={`${css.scopeNotice} ${canUpload ? css.scopeNoticeTarget : css.scopeNoticeReadOnly}`} role="status">
                        <span className={css.scopeNoticeIcon} aria-hidden="true"><IconFolderClose16 size={16} /></span>
                        <span className={css.scopeNoticeCopy}>
                          <strong>{canUpload
                            ? t('scope.upload.target', { name: scopeViewLabel })
                            : scopeViewLabel}</strong>
                          <small>{canUpload ? t('scope.manage.editable') : t('scope.upload.readOnly', { name: scopeViewLabel })}</small>
                        </span>
                      </div>
                    )}
                    {!scopeDenied && alternateSource !== null && (
                      <div className={`${css.scopeNotice} ${alternateSource.mode === 'rw' ? css.scopeNoticeTarget : css.scopeNoticeReadOnly}`} role="status">
                        <span className={css.scopeNoticeIcon} aria-hidden="true"><IconBrowseOutline16 size={16} /></span>
                        <span className={css.scopeNoticeCopy}>
                          <strong>{alternateSourceLabel}</strong>
                          <small>{canUpload ? t('scope.manage.editable') : t('scope.source.readOnly')}</small>
                        </span>
                      </div>
                    )}

                  </div>
                  <div className={css.toolbar}>
                    <div className={`${css.actionGroup}${phone ? ` ${css.mobileActionGroup}` : ''}`} role="group" aria-label={t('modal.actions')}>
                      <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        hidden
                        disabled={busy || uploadLocked}
                        onChange={(event) => {
                          const files = event.currentTarget.files
                          /* v8 ignore next -- the file input always exposes a FileList */
                          if (files !== null) void uploadFiles(files)
                        }}
                      />
                      {phone || shortViewport ? (
                        <>
                          {trashMode ? (
                            <Button size="toolbar"
                              type="button"
                              variant="ghost"
                              disabled={busy || trashLoading}
                              onClick={returnFromTrash}
                            >
                              {t('trash.back')}
                            </Button>
                          ) : alternateSource === null && !overviewMode && uploadButton}
                          <Button size="toolbar"
                            className={`${css.mobileMore}${showFilterIndicator ? ` ${css.moreFiltered}` : ''}`}
                            data-documents-toolbar-more=""
                            type="button"
                            variant="ghost"
                            aria-label={moreLabel}
                            aria-haspopup="dialog"
                            aria-expanded={mobileSheet?.kind === 'more'}
                            disabled={busy}
                            icon={<IconEllipsisOutline16 size={18} />}
                            onBlur={finishFilterEditing}
                            onPointerDown={preserveFilterFocusOnPress}
                            onClick={(event) => { captureActionAnchor(event.currentTarget); setMobileSheet({ kind: 'more' }); setSearchEditing(false) }}
                          >
                            {showFilterIndicator ? <span>{t('modal.filters.active')}</span> : null}
                          </Button>
                        </>
                      ) : (
                        <>
                          {!trashMode && <Button size="toolbar" className={css.newFolder} type="button" variant="ghost" disabled={busy || writeLocked} icon={<IconPlusOutline16 size={16} />} onClick={openCreateDirectory}>{t('folder.create')}</Button>}
                          {!trashMode && alternateSource === null && !overviewMode && uploadButton}
                          <Menu open={toolsOpen} onClose={() => { setToolsOpen(false) }} portal compact={!touch} autoFocus align="end"
                            anchor={<Button size="toolbar" className={css.desktopMore} data-documents-toolbar-more="" type="button" variant="ghost" aria-label={t('action.more')} aria-haspopup="menu" aria-expanded={toolsOpen} disabled={busy} onClick={(event) => { captureActionAnchor(event.currentTarget); setToolsOpen(!toolsOpen) }}><IconEllipsisOutline16 size={16} /></Button>}>
                            {compactNavigation && <MenuItemButton icon={<IconTrashOutline16 size={16} />} disabled={trashDisabled} onSelect={() => { setToolsOpen(false); if (trashMode) returnFromTrash(); else void openTrash() }}>{trashMode ? t('trash.back') : t('trash.button')}</MenuItemButton>}
                            {!trashMode && scopeView === null && alternateSource === null && sourceOptions.length > 0 && <MenuItemButton icon={<IconBrowseOutline16 size={16} />} disabled={busy} onSelect={() => { focusActionAnchor(); setToolsOpen(false); openSourcePicker() }}>{t('copy.source')}</MenuItemButton>}
                            {!trashMode && (scopeView !== null || alternateSource !== null) && <MenuItemButton disabled={busy} onSelect={() => { focusActionAnchor(); setToolsOpen(false); void load(ROOT_DIRECTORY_ID) }}>{t('copy.source.current')}</MenuItemButton>}
                            <MenuItemButton icon={<IconRefreshOutline16 size={16} />} disabled={busy} onSelect={() => { focusActionAnchor(); setToolsOpen(false); void refreshDisplayed() }}>{t('modal.refresh')}</MenuItemButton>
                            {compactNavigation && <MenuItemButton disabled={historyDisabled} onSelect={() => { focusActionAnchor(); setToolsOpen(false); void openHistory() }}>{t('history.button')}</MenuItemButton>}
                          </Menu>
                        </>
                      )}
                    </div>
                  </div>

                  {showFilters && (!shortViewport || searchEditing) && <div className={css.filterGroup} data-documents-inline-filters="" role="group" aria-label={t('modal.filters')} onFocus={() => { setSearchEditing(true) }} onBlur={finishFilterEditing}>{filterControls}</div>}

                  {showCaption && !shortViewport && <div className={css.caption}>
                    <span className={css.captionLeading}>
                      {pageDocs.length > 0 && (
                        <label className={css.check}>
                          <input
                            ref={setPageCheckbox}
                            type="checkbox"
                            checked={headerState === 'all'}
                            aria-label={t('selection.selectPage')}
                            onChange={togglePage}
                          />
                        </label>
                      )}
                      <span className={css.visibilityCaption}>{visibleScope}</span>
                      {refreshing && !emptyReadPending && visibleUploadFeedback === null && <span className={css.refreshingStatus} role="status" aria-live="polite">{pendingScopeLabel === '' ? t('modal.refreshing') : t('scope.switch.loading', { name: pendingScopeLabel })}</span>}
                    </span>
                    {!scopeDenied && !loading && !emptyReadPending && !emptyUploadPending && <span>{t('listing.entries', { folders: String(serverTotalDirectories ?? filteredDirectories.length), documents: String(totalDocuments ?? filtered.length) })}</span>}
                  </div>}

                </div>

                {shortViewport && refreshing && !emptyReadPending && visibleUploadFeedback === null && <span className={css.refreshingStatus} role="status" aria-live="polite">
                  {pendingScopeLabel === '' ? t('modal.refreshing') : t('scope.switch.loading', { name: pendingScopeLabel })}
                </span>}

                {displayedProgress !== null && (
                  <div className={css.operationProgress}>
                    <strong>{uploadLabel}</strong>
                    {displayedProgress.fileName !== undefined && <span className={css.uploadFileName}>{displayedProgress.fileName}</span>}
                    <progress className={css.progress}
                      aria-label={visibleUploadFeedback === null ? uploadLabel : t('modal.upload.overall')}
                      max={visibleUploadFeedback?.total ?? 100}
                      value={visibleUploadFeedback?.published ?? displayedProgress.percent} />
                    {visibleUploadFeedback !== null && <span role="status" aria-live="polite">{t('modal.upload.published', {
                      published: String(visibleUploadFeedback.published), total: String(visibleUploadFeedback.total),
                    })}</span>}
                  </div>
                )}

                {displayedProgress === null && visibleUploadFeedback !== null && (
                  <p className={css.uploadResult} role="status" aria-live="polite">{t('modal.upload.published', {
                    published: String(visibleUploadFeedback.published), total: String(visibleUploadFeedback.total),
                  })}</p>
                )}

                <div className={css.browseBody} data-documents-browse-body="" inert={overviewMode || trashMode} aria-hidden={overviewMode || trashMode}>
                  {!hasEntries && (busy || scopeDenied) ? null : emptyUploadPending ? null : emptyReadPending ? (
                    <div className={css.loadingState} role="status" aria-live="polite">
                      <span className={css.visuallyHidden}>{t('modal.loading')}</span>
                      {[0, 1, 2].map(index => <span key={index} className={css.loadingRow} aria-hidden="true" />)}
                    </div>
                  ) : !hasEntries && !hasActiveFilters ? (
                    <div className={css.emptyState}>
                      <span className={css.emptyIcon} aria-hidden="true"><IconBrowseOutline16 size={24} /></span>
                      <p className={css.empty}>{t('modal.empty')}</p>
                      {(phone || shortViewport) && !uploadLocked && (
                        <div className={css.emptyActions}>
                          <Button type="button" variant="outline" aria-label={t('folder.create')} disabled={busy} icon={<IconFolderClose16 size={16} />} onClick={openCreateDirectory}>
                            {t('folder.create')}
                          </Button>
                        </div>
                      )}
                    </div>
                  ) : !hasVisibleEntries ? (
                    <div className={css.emptyState}>
                      <span className={css.emptyIcon} aria-hidden="true"><IconSearchOutline16 size={24} /></span>
                      <p className={css.empty}>{t('modal.noResults')}</p>
                      <Button type="button" variant="ghost" onClick={() => {
                        setQuery('')
                        setTypeFilter('all')
                        setSortValue('date:desc')
                      }}>
                        {t('modal.clearFilters')}
                      </Button>
                    </div>
                  ) : (
                    <div className={css.list} role="list" aria-label={t('modal.title')} data-documents-list="" data-documents-scrollport="list">
                      {(serverTotalDirectories !== undefined || currentPage === 1) && filteredDirectories.map(renderDirectory)}
                      {groups === null
                        ? pageDocs.map(renderRow)
                        : groups.map(group => (
                          <div
                            key={group.date}
                            className={css.group}
                            role={shortViewport ? undefined : 'group'}
                            aria-label={shortViewport ? undefined : `${t('listing.date')} ${group.date}`}
                          >
                            <div className={css.groupDate}>{group.date}</div>
                            {group.documents.map(renderRow)}
                          </div>
                        ))}
                    </div>
                  )}
                  {previewVisible && <DocumentPreview
                    onDownload={allowDownloads ? () => { void downloadDocument(previewDoc) } : undefined}
                    doc={previewDoc}
                    {...(renderFactorySlot === undefined ? {} : { renderFactorySlot })}
                    privateResourceUrl={privateResourceUrl}
                    {...((scopeView?.scope ?? alternateSource?.scope) === undefined
                      ? {} : { scope: scopeView?.scope ?? alternateSource?.scope })}
                    maxTextBytes={MAX_PREVIEW_TEXT_BYTES}
                    embedded={!fullScreenPreview}
                    sourceLabel={mobileScopeLabel}
                    onClose={closePreview}
                    t={t}
                    actions={<>
                      {(onAttachDocument !== undefined || mode === 'select') && <p className={css.previewTarget}>{t('preview.destination')}{selected.size > 0 && <><br />{t('preview.singleHint')}</>}</p>}
                      {(onAttachDocument !== undefined || mode === 'select') && <Button className={css.previewAttach} size="toolbar" type="button" variant="soft" disabled={busy || onAttachDocument === undefined} icon={<IconPaperclipOutline16 size={16} />} onClick={() => { attachDocument(previewDoc) }}>{selected.size > 0 ? t(crossScopeAttachment ? 'preview.copyAttachOne' : 'preview.attachOne') : attachLabel}</Button>}
                      <div className={css.previewSecondary}>
                        {shareDocument && <Tooltip label={t('share.title')} disabled={phone}><Button size="toolbar" type="button" variant="ghost" aria-label={t('share.title')} disabled={busy}
                          onClick={() => { shareDocument(previewDoc) }}><IconShareOutline16 size={16} />{phone && t('share.title')}</Button></Tooltip>}
                        {allowDownloads && <a href={documentContentUrl(previewDoc.docId)} download={previewDoc.name}
                          onClick={(event) => { event.preventDefault(); void downloadDocument(previewDoc) }}>
                          <IconDownloadOutline16 size={16} />{t('action.download')}
                        </a>}
                        <Tooltip label={t('action.move')} disabled={phone}><Button size="toolbar" type="button" variant="ghost" aria-label={t('action.move')} disabled={busy || writeLocked} onClick={() => { void openMove([previewDoc]) }}><IconFolderOpenOutline16 size={16} />{phone && t('action.move')}</Button></Tooltip>
                        <Tooltip label={t('scope.copy')} disabled={phone}><Button size="toolbar" type="button" variant="ghost" aria-label={t('scope.copy')} disabled={busy} onClick={() => { openCopy([previewDoc], true) }}><IconCopyOutline16 size={16} />{phone && t('scope.copy')}</Button></Tooltip>
                        <Tooltip label={t('action.delete')} disabled={phone}><Button className={css.delete} size="toolbar" type="button" variant="ghost" aria-label={t('action.delete')} disabled={busy || writeLocked} onClick={() => { setDeleteTargets([previewDoc]) }}><IconTrashOutline16 size={16} />{phone && t('action.delete')}</Button></Tooltip>
                      </div>
                    </>}
                  />}
                </div>
                {selected.size > 0 && (
                  <div className={`${css.selectionBar} ${css.desktopSelectionBar}`}>
                    <span>{selectionLabel}</span>
                    {clearSelectionButton}
                    {onAttachDocument !== undefined && (
                      <Button
                        type="button"
                        variant="soft"
                        size="toolbar"
                        disabled={busy}
                        onClick={() => { void attachSelectedDocuments() }}
                      >
                        {batchAttachLabel}
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={busy || writeLocked}
                      onClick={() => { void openMove(selectedDocumentList()) }}
                    >
                      {t('selection.move')}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => { openCopy(selectedDocumentList()) }}
                    >
                      {t('selection.copy')}
                    </Button>
                    <Button
                      className={css.selectionDelete}
                      type="button"
                      variant="ghost"
                      disabled={busy || writeLocked}
                      onClick={() => {
                        setDeleteTargets(selectedDocumentList())
                      }}
                    >
                      {t('selection.delete')}
                    </Button>
                  </div>
                )}

                {phone && selected.size > 0 && (
                  <div className={css.mobileSelectionBar} data-documents-batch-bar="" data-testid="documents-batch-bar">
                    <span className={css.mobileSelectionCount}>{selectionLabel}</span>
                    {clearSelectionButton}
                    {onAttachDocument !== undefined && <Button type="button" variant="soft" className={css.mobileBatchAttach} disabled={busy} onClick={() => { void attachSelectedDocuments() }}>{batchAttachLabel}</Button>}
                    <Button
                      type="button"
                      variant="ghost"
                      aria-label={t('selection.actions')}
                      aria-haspopup="dialog"
                      onClick={(event) => { captureActionAnchor(event.currentTarget); setMobileSheet({ kind: 'selection' }) }}
                    >
                      {t('selection.actions.compact')}
                    </Button>
                  </div>
                )}
                <div className={css.drop} aria-hidden="true">{t('modal.drop')}</div>
              </div>
            </div>
          </div>
          {!overviewMode && !trashMode && pager}
        </div>
      </Modal>

      {open && <>
        {mobileSheetContent}
        {limitsOpen && <DocumentsMobileSheet open onClose={() => { setLimitsOpen(false) }} kind="upload-info"
          title={t('manager.info')} closeLabel={t('modal.close')}><p className={css.confirm}>{limitsText}</p></DocumentsMobileSheet>}

        {historyOpen && (
          <DocumentsMobileSheet
            open
            onClose={() => { if (!historyLoading) setHistoryOpen(false) }}
            kind="history"
            wide
            title={t('history.title')}
            closeLabel={t('modal.close')}
          >
            {historyLoading ? <p className={css.operationStatus} role="status">{t('history.loading')}</p> : historyItems.length === 0 ? <p className={css.operationStatus} role="status">{t('history.empty')}</p> : (
              <ol className={css.historyList}>
                {historyItems.map(item => (
                  <li key={item.id}>
                    <span><strong>{item.eventKind}</strong><small>{item.documentName ?? t('history.unknown')} · {item.actor?.displayName ?? t('history.system')}</small></span>
                    <time dateTime={new Date(item.createdAt).toISOString()}>{new Date(item.createdAt).toLocaleString()}</time>
                  </li>
                ))}
              </ol>
            )}
          </DocumentsMobileSheet>
        )}

        {purgeTarget !== null && (
          <DocumentsMobileSheet
            open
            onClose={() => { if (!busy) setPurgeTarget(null) }}
            kind="purge"
            title={t('trash.purge')}
            closeLabel={t('modal.close')}
            footer={(
              <>
                <Button type="button" variant="outline" disabled={busy} onClick={() => { setPurgeTarget(null) }}>
                  {t('modal.cancel')}
                </Button>
                <Button type="button" variant="soft" className={css.dangerAction} disabled={busy || writeLocked} onClick={() => { void confirmPurgeTrash() }}>
                  {t('trash.purge')}
                </Button>
              </>
            )}
          >
            <p className={css.confirm}>{t('trash.purge.confirm')}</p>
            {renderOperationDocuments([purgeTarget])}
            {error !== '' && <div className={css.error} role="alert">{error}</div>}
          </DocumentsMobileSheet>
        )}

        {deleteTargets !== null && deleteTargets.length > 0 && (
          <DocumentsMobileSheet
            open
            onClose={closeDelete}
            kind="delete"
            title={t('delete.confirm.title')}
            closeLabel={t('modal.close')}
            footer={(
              <>
                <Button type="button" variant="outline" onClick={closeDelete}>
                  {t('modal.cancel')}
                </Button>
                <Button type="button" variant="soft" className={css.dangerAction} disabled={busy || writeLocked} onClick={() => { void handleDelete() }}>
                  {t('delete.confirm.button')}
                </Button>
              </>
            )}
          >
            {modalError !== '' && <div ref={revealDialogError} className={css.error} role="alert">{modalError}</div>}
            {renderOperationDocuments(deleteTargets)}
            <p className={css.confirm}>{confirmMessage}</p>
          </DocumentsMobileSheet>
        )}

        {folderEditor !== null && (
          <DocumentsMobileSheet
            open
            onClose={() => {
              if (!busy) {
                setFolderEditor(null)
                setModalError('')
              }
            }}
            footer={(<>

              <Button type="button" variant="outline" disabled={busy} onClick={() => {
                setFolderEditor(null)
                setModalError('')
              }}>
                {t('modal.cancel')}
              </Button>
              <Button form={folderFormId} type="submit" variant="soft" disabled={busy || writeLocked || folderName.trim() === ''}>
                {t(folderEditor.mode === 'create' ? 'folder.create.confirm' : 'folder.rename.confirm')}
              </Button>

            </>)}
            kind="folder-editor"
            title={t(folderEditor.mode === 'create' ? 'folder.create.title' : 'folder.rename.title')}
            closeLabel={t('modal.close')}
          >
            <form id={folderFormId} className={css.form} onSubmit={(event) => { void handleFolderSubmit(event) }}>
              {modalError !== '' && <div ref={revealDialogError} className={css.error} role="alert">{modalError}</div>}
              <label className={css.formLabel} htmlFor="documents-folder-name">{t('folder.name')}</label>
              <Input
                id="documents-folder-name"
                className={css.operationInput as string}
                value={folderName}
                onChange={(event) => { setFolderName(event.target.value) }}
                data-modal-autofocus={phone ? undefined : true}
                maxLength={255}
                required
              />

            </form>
          </DocumentsMobileSheet>
        )}

        {deleteDirectory !== null && (
          <DocumentsMobileSheet
            open
            onClose={() => {
              if (!busy) {
                setDeleteDirectory(null)
                setModalError('')
              }
            }}
            kind="delete-folder"
            title={t('folder.delete.title')}
            closeLabel={t('modal.close')}
            footer={(
              <>
                <Button type="button" variant="outline" disabled={busy} onClick={() => {
                  setDeleteDirectory(null)
                  setModalError('')
                }}>
                  {t('modal.cancel')}
                </Button>
                <Button type="button" variant="soft" className={css.dangerAction} disabled={busy || writeLocked} onClick={() => { void handleDeleteDirectory() }}>
                  {t('folder.delete.confirm')}
                </Button>
              </>
            )}
          >
            {modalError !== '' && <div ref={revealDialogError} className={css.error} role="alert">{modalError}</div>}
            <p className={css.confirm}>{t('folder.delete.message', { name: deleteDirectory.name })}</p>
          </DocumentsMobileSheet>
        )}

        {moveTargets !== null && moveTargets.length > 0 && (
          <DocumentsMobileSheet
            open
            onClose={() => {
              if (!busy) {
                setMoveTargets(null)
                setModalError('')
              }
            }}
            kind="move"
            title={t('move.title')}
            closeLabel={t('modal.close')}
            footer={(
              <>
                <Button type="button" variant="outline" disabled={busy} onClick={() => {
                  setMoveTargets(null)
                  setModalError('')
                }}>
                  {t('modal.cancel')}
                </Button>
                <Button
                  type="button"
                  variant="soft"
                  disabled={busy || writeLocked || moveLoading || moveOptions.length === 0 || moveDirectoryId === currentDirectoryId}
                  onClick={() => { void handleMove() }}
                >
                  {t('move.confirm')}
                </Button>
              </>
            )}
          >
            <div className={css.form}>
              {modalError !== '' && <div ref={revealDialogError} className={css.error} role="alert">{modalError}</div>}
              <p className={css.confirm}>{t('move.message', { count: String(moveTargets.length) })}</p>
              {renderOperationDocuments(moveTargets)}
              {moveLoading ? (
                <p className={css.operationStatus} role="status">{t('move.loading')}</p>
              ) : moveOptions.length === 0 ? (
                <p className={css.operationStatus} role="status">{t('move.noDestinations')}</p>
              ) : (
                <DocumentDestinationPicker label={t('move.destination')}
                  options={moveOptions.map(option => ({ value: option.directoryId, label: option.name }))}
                  value={moveDirectoryId} onChange={(value) => { setMoveDirectoryId(value as UserDocDirectoryIdType) }}
                  searchPlaceholder={t('destination.searchFolders')} emptyLabel={t('destination.empty')}
                  selectedLabel={name => t('destination.selected', { name })} />
              )}
            </div>
          </DocumentsMobileSheet>
        )}

        {copyTargets !== null && (
          <DocumentsMobileSheet
            open
            onClose={() => {
              if (!busy) {
                setCopyTargets(null)
                setOverviewCopyRow(null)
                setModalError('')
              }
            }}
            kind="copy"
            wide
            title={t('copy.title')}
            closeLabel={t('modal.close')}
            footer={(
              <>
                <Button type="button" variant="outline" disabled={busy} onClick={() => {
                  setCopyTargets(null)
                  setOverviewCopyRow(null)
                  setModalError('')
                }}>
                  {t('modal.cancel')}
                </Button>
                <Button type="button" variant="soft" disabled={busy || copyUnavailable || copyDirectoryStatus !== 'ready' || copyFolderCreating || retryingCopyId !== null || copyTarget === '' || (overviewCopyRow === null && singleCopyDocument === null && selected.size === 0)} onClick={() => { void handleCopy() }}>
                  {t('copy.confirm')}
                </Button>
              </>
            )}
          >
            {modalError !== '' && <div ref={revealDialogError} className={css.error} role="alert">{modalError}</div>}
            {copyUnavailable && <p className={css.error} role="alert">{t('scope.entryUnavailable')}</p>}
            <div className={css.form}>
              {!showComputer || copySourceScope?.nodeId === undefined ? null : <p className={css.confirm}>{t('computer.source')}: <ComputerBadge label={t('computer.source')}
                name={copySourceScope.nodeName
                  ?? locations?.items.find(item => item.scope.nodeId === copySourceScope.nodeId)?.nodeName
                  ?? copySourceScope.nodeId.slice(0, 8)} /> </p>}
              <p className={css.confirm}>{t('copy.message', { count: String(overviewCopyRow !== null || singleCopyDocument !== null ? 1 : selected.size) })}</p>
              {renderOperationDocuments(overviewCopyRow !== null
                ? [overviewCopyRow.row] : singleCopyDocument !== null ? [singleCopyDocument] : selectedDocumentList())}
              <div className={css.destinationColumns}>
                <DocumentDestinationPicker label={t('copy.target')}
                  options={copyTargets.map(option => ({ value: option.value, label: displayLocationLabel(option.target, option.label), kind: 'scope' as const }))}
                  value={copyTarget} onChange={setCopyTarget} disabled={busy || copyFolderCreating || retryingCopyId !== null} searchPlaceholder={t('scope.switch.search')}
                  emptyLabel={t('destination.empty')} selectedLabel={name => t('destination.selected', { name })} />
                {copyDirectoryStatus === 'failed' ? (
                  <div className={css.error} role="alert">
                    <p>{t('copy.directory.failed')}</p>
                    <Button type="button" variant="outline" onClick={() => { setCopyDirectoryAttempt(value => value + 1) }}>{t('scope.retry')}</Button>
                  </div>
                ) : copyDirectoryStatus === 'loading' ? <p className={css.operationStatus} role="status">{t('copy.directory.loading')}</p> : (
                  <DocumentDestinationPicker key={copyTarget} label={t('copy.directory')}
                    options={[{ value: '', label: t('breadcrumb.root') }, ...copyDirectories.map(directory => ({
                      value: directory.directoryId, label: directory.name,
                    }))]}
                    value={copyDirectory} onChange={(value) => { setCopyDirectory(value as UserDocDirectoryIdType) }}
                    disabled={busy || copyFolderCreating || retryingCopyId !== null}
                    searchPlaceholder={t('destination.searchFolders')} emptyLabel={t('destination.empty')}
                    selectedLabel={name => t('destination.selected', { name })} />
                )}
              </div>
              {copyDirectoryStatus === 'ready' && typeof userDocs.current.createScopeDirectory === 'function' && (
                <div className={css.inlineForm}>
                  <Input className={css.operationInput as string} aria-label={t('copy.directory.new')} value={copyFolderName} placeholder={t('copy.directory.new')} onChange={(event) => { setCopyFolderName(event.target.value) }} disabled={copyFolderCreating || busy || retryingCopyId !== null} />
                  <Button type="button" variant="outline" disabled={copyFolderCreating || busy || retryingCopyId !== null || copyFolderName.trim() === ''} onClick={() => { void createCopyFolder() }}>{t('folder.create')}</Button>
                </div>
              )}
              {copyLoading && <p className={css.operationStatus} role="status">{t('copy.loading')}</p>}
              {failedCopyItems.length > 0 && (
                <div className={css.failedCopies}>
                  <span className={css.formLabel}>{t('copy.retry.title')}</span>
                  {failedCopyItems.map(item => (
                    <div key={item.docId} className={css.failedCopyRow}>
                      <span className={css.failedCopyName}>{item.name}</span>
                      <Button type="button" size="sm" variant="outline" disabled={copyLoading || retryingCopyId !== null} onClick={() => { void retryCopy(item) }}>
                        {retryingCopyId === item.docId ? t('copy.retry.loading') : t('copy.retry.button')}
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </DocumentsMobileSheet>
        )}

        {sourcePickerOpen && (
          <DocumentsMobileSheet
            open
            onClose={() => {
              if (!sourcePickerLoading) setSourcePickerOpen(false)
            }}
            kind="source"
            title={t('copy.source.title')}
            closeLabel={t('modal.close')}
            footer={(
              <>
                <Button type="button" variant="outline" disabled={sourcePickerLoading} onClick={() => { setSourcePickerOpen(false) }}>
                  {t('modal.cancel')}
                </Button>
                <Button type="button" variant="soft" disabled={sourcePickerLoading || sourcePickerValue === ''} onClick={() => { void browseSource() }}>
                  {t('copy.source.open')}
                </Button>
              </>
            )}
          >
            <div className={css.form}>
              <p className={css.confirm}>{t('copy.source.message')}</p>
              {error !== '' && <div className={css.error} role="alert">{error}</div>}
              <DocumentDestinationPicker label={t('copy.source.label')}
                options={sourceOptions.map(option => ({ value: option.value, label: option.label, kind: 'scope' as const,
                  description: `${option.mode === 'rw' ? t('scope.project.mode.editable') : t('scope.project.mode.readOnly')} · ${t('scope.source.readOnly')}` }))}
                value={sourcePickerValue} onChange={setSourcePickerValue} disabled={sourcePickerLoading}
                query={sourcePickerQuery} onQueryChange={setSourcePickerQuery} searchable={sourceOptions.length > 1}
                searchPlaceholder={t('scope.switch.search')} emptyLabel={t('destination.empty')}
                selectedLabel={name => t('destination.selected', { name })} />
              {sourcePickerLoading && <p className={css.operationStatus} role="status">{t('copy.source.loading')}</p>}
            </div>
          </DocumentsMobileSheet>
        )}

        {uploadScopePickerOpen && !phone && (
          <DocumentsMobileSheet
            open
            onClose={() => { if (!busy) setUploadScopePickerOpen(false) }}
            kind="upload-scope"
            title={t('scope.upload.choose')}
            closeLabel={t('modal.close')}
            footer={(
              <>
                <Button type="button" variant="outline" disabled={busy} onClick={() => { setUploadScopePickerOpen(false) }}>
                  {t('modal.cancel')}
                </Button>
                <Button type="button" variant="soft" disabled={busy || uploadScopePickerValue === ''} onClick={() => { void chooseUploadScope() }}>
                  {t('scope.upload.confirm')}
                </Button>
              </>
            )}
          >
            <div className={css.form}>
              <p className={css.confirm}>{t('scope.upload.root')}</p>
              {error !== '' && <div className={css.error} role="alert">{error}</div>}
              <DocumentDestinationPicker label={t('scope.upload.choose')}
                options={uploadScopeOptions.map(option => ({ value: option.value, label: option.label, kind: 'scope' as const,
                  description: `${t('scope.project.mode.editable')} · ${t('scope.upload.root')}` }))}
                value={uploadScopePickerValue} onChange={setUploadScopePickerValue} disabled={busy}
                query={uploadScopePickerQuery} onQueryChange={setUploadScopePickerQuery} searchable={uploadScopeOptions.length > 1}
                searchPlaceholder={t('scope.switch.search')} emptyLabel={t('destination.empty')}
                selectedLabel={name => t('destination.selected', { name })} />
            </div>
          </DocumentsMobileSheet>
        )}


      </>}
    </>
  )
}
