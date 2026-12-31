/**
 * State owner and upload orchestrator for the global "Save to My Documents"
 * dialog (`ctx.userDocSave`). Reuses the existing `ui-documents` HTTP client,
 * multi-computer location directory, and `resumable-v1` upload pipeline.
 */

import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import {
  createSnapshotStore,
  isAttachmentResponse,
  workspaceFileDownloadUrl,
  type DeploymentContextSnapshot,
  type SaveToDocumentsSource,
  type SnapshotStore,
  type UserDocSaveService,
} from '@deepseek-ai/dsh-client-runtime/client'
import type { UserDocLocationPage } from '@deepseek-ai/dsh-userdoc'
import {
  createUserDocClient,
  readDocumentLocations,
  readDocumentProjectNames,
  readDocumentsScopeResult,
  uploadErrorKey,
  type DocumentsWorkspaceScope,
  type UserDocDirectoryIdType,
  type UserDocScope,
  type UserDocUploadPhase,
} from './documents-client.ts'
import type { DocumentsKey } from './locales.ts'
import type { UserDocClient } from './userdoc-client.ts'

const ROOT_DIRECTORY_ID = '' as UserDocDirectoryIdType

/** One writable target space shown in the destination dialog. */
export interface SaveDestinationScopeOption {
  readonly key: string
  readonly kind: 'personal' | 'project'
  readonly label: string
  readonly description?: string
  readonly scope: UserDocScope
}

/** One target folder inside the selected space. */
export interface SaveDestinationFolderOption {
  readonly id: UserDocDirectoryIdType
  readonly label: string
}

/** Progress stage while transferring content into My Documents. */
export interface SaveToDocumentsProgress {
  readonly stage: 'reading-source' | UserDocUploadPhase
  readonly percent: number
}

/** Snapshot rendered by {@link SaveToDocumentsDialog}. */
export interface SaveToDocumentsState {
  readonly open: boolean
  readonly source: SaveToDocumentsSource | null
  readonly fileName: string
  readonly fileNameError: boolean
  readonly loadingScopes: boolean
  readonly moreScopes: boolean
  readonly scopePageFailed: boolean
  readonly scopes: readonly SaveDestinationScopeOption[]
  readonly selectedScopeKey: string | null
  readonly readOnlyFallback: boolean
  readonly noWritableScope: boolean
  readonly loadingFolders: boolean
  readonly foldersError: boolean
  readonly folders: readonly SaveDestinationFolderOption[]
  readonly selectedDirectoryId: UserDocDirectoryIdType
  readonly newFolderOpen: boolean
  readonly newFolderName: string
  readonly newFolderError: boolean
  readonly creatingFolder: boolean
  readonly saving: boolean
  readonly progress: SaveToDocumentsProgress | null
  readonly error: string | { readonly key: DocumentsKey } | null
}

/** Transient app-wide toast published after a save completes. */
export interface SaveToDocumentsToast {
  readonly seq: number
  readonly fileName: string
  readonly destinationLabel: string
}

/** Injected I/O and host-context dependencies for {@link SaveToDocumentsStore}. */
export interface SaveToDocumentsDeps {
  readonly connection: Pick<ConnectionHandle, 'privateResourceUrl'>
  readonly getDeployment: () => DeploymentContextSnapshot
  readonly createClient?: (privateResourceUrl: (url: string) => string) => Pick<
    UserDocClient,
    'capabilities' | 'listDirectories' | 'listScopeDirectories' | 'createDirectory' | 'createScopeDirectory' | 'upload' | 'uploadToScope'
  >
  readonly readLocations?: (signal: AbortSignal, cursor?: string) => Promise<UserDocLocationPage | undefined>
  readonly readProjectNames?: (nodeId: string, projectIds: readonly number[], signal: AbortSignal) => Promise<Map<number, string>>
  readonly readScope?: (signal: AbortSignal) => Promise<{ readonly scope: DocumentsWorkspaceScope; readonly available: boolean }>
  readonly fetcher?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  readonly onSaved?: () => void
  readonly labels: {
    readonly personalScope: () => string
    readonly projectPending: (id: number) => string
    readonly rootFolder: () => string
    readonly sourceUnavailable: () => string
  }
}

const INITIAL_STATE: SaveToDocumentsState = {
  open: false,
  source: null,
  fileName: '',
  fileNameError: false,
  loadingScopes: false,
  moreScopes: false,
  scopePageFailed: false,
  scopes: [],
  selectedScopeKey: null,
  readOnlyFallback: false,
  noWritableScope: false,
  loadingFolders: false,
  foldersError: false,
  folders: [],
  selectedDirectoryId: ROOT_DIRECTORY_ID,
  newFolderOpen: false,
  newFolderName: '',
  newFolderError: false,
  creatingFolder: false,
  saving: false,
  progress: null,
  error: null,
}

/**
 * Validate a single-segment filename or folder name.
 * @param raw - candidate filename or folder name entered by the user.
 * @returns `true` when the trimmed name is a valid non-empty single path segment.
 */
export function isValidDocumentEntryName(raw: string): boolean {
  const trimmed = raw.trim()
  return trimmed.length > 0
    && trimmed.length <= 255
    && trimmed !== '.'
    && trimmed !== '..'
    && !/[/\\\u0000-\u001f\u007f]/u.test(trimmed)
}

function scopeKey(scope: UserDocScope): string {
  const node = scope.nodeId ?? ''
  return scope.kind === 'personal' ? `personal:${node}` : `project:${String(scope.projectId)}:${node}`
}

function defaultFileNameFor(source: SaveToDocumentsSource): string {
  const raw = source.kind === 'workspace-file'
    ? (source.suggestedName ?? source.path.slice(source.path.lastIndexOf('/') + 1))
    : source.fileName
  return raw.trim() || 'document'
}

function formatFolders(
  directories: readonly { readonly directoryId: UserDocDirectoryIdType }[],
  rootLabel: string,
): SaveDestinationFolderOption[] {
  const sorted = [...directories].sort((a, b) => String(a.directoryId).localeCompare(String(b.directoryId)))
  return [
    { id: ROOT_DIRECTORY_ID, label: rootLabel },
    ...sorted.map(dir => ({
      id: dir.directoryId,
      label: String(dir.directoryId).split('/').join(' / '),
    })),
  ]
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function pickDefaultScope(
  fallback: SaveDestinationScopeOption,
  options: readonly SaveDestinationScopeOption[],
  current: DocumentsWorkspaceScope,
  currentReadOnly: boolean,
): SaveDestinationScopeOption {
  if (!currentReadOnly && current.kind === 'project' && current.projectId !== undefined) {
    const exactProject = options.find(opt =>
      opt.scope.kind === 'project'
      && opt.scope.projectId === current.projectId
      && (current.nodeId === undefined || opt.scope.nodeId === current.nodeId),
    )
    if (exactProject !== undefined) return exactProject
  }
  const personalOnNode = options.find(opt =>
    opt.scope.kind === 'personal'
    && (current.nodeId === undefined || opt.scope.nodeId === current.nodeId),
  )
  return personalOnNode ?? fallback
}

/** Pure state store backing `ctx.userDocSave` and the global Save to My Documents dialog. */
export class SaveToDocumentsStore implements UserDocSaveService {
  /** Reactive dialog state for the global Save to My Documents overlay. */
  readonly state: SnapshotStore<SaveToDocumentsState> = createSnapshotStore(INITIAL_STATE)
  /** Transient confirmation toast published after a save succeeds. */
  readonly toast: SnapshotStore<SaveToDocumentsToast | null> = createSnapshotStore<SaveToDocumentsToast | null>(null)

  private toastSeq = 0
  private scopeGeneration = 0
  private folderGeneration = 0
  private nextScopeCursor: string | undefined
  private createAbort: AbortController | undefined
  private scopeAbort: AbortController | undefined
  private folderAbort: AbortController | undefined
  private saveAbort: AbortController | undefined

  private readonly client: Pick<
    UserDocClient,
    'capabilities' | 'listDirectories' | 'listScopeDirectories' | 'createDirectory' | 'createScopeDirectory' | 'upload' | 'uploadToScope'
  >

  constructor(private readonly deps: SaveToDocumentsDeps) {
    const pin = (url: string): string => deps.connection.privateResourceUrl?.(url) ?? url
    this.client = deps.createClient ? deps.createClient(pin) : createUserDocClient(pin)
  }

  /** Open the destination dialog for one content source and load writable scopes/folders. */
  open(source: SaveToDocumentsSource): void {
    this.cancelInFlight()
    const fileName = defaultFileNameFor(source)
    this.state.set({
      ...INITIAL_STATE,
      open: true,
      source,
      fileName,
      loadingScopes: true,
      loadingFolders: true,
    })
    void this.loadScopes()
  }

  /** Close the dialog and cancel location reads, folder creation and uploads. */
  close(): void {
    this.cancelInFlight()
    this.state.set(INITIAL_STATE)
  }

  /** Dismiss the active success toast. */
  dismissToast(): void {
    this.toast.set(null)
  }

  private patchState(patch: Partial<SaveToDocumentsState>): void {
    this.state.set({ ...this.state.getSnapshot(), ...patch })
  }

  /**
   * Update the editable target filename.
   * @param fileName - draft filename entered by the user.
   */
  setFileName(fileName: string): void {
    this.patchState({ fileName, fileNameError: false, error: null })
  }

  /**
   * Switch the destination space and reload its folders.
   * @param key - scope option key from `state.scopes`.
   */
  selectScope(key: string): void {
    const current = this.state.getSnapshot()
    if (current.saving || current.selectedScopeKey === key) return
    const target = current.scopes.find(item => item.key === key)
    if (target === undefined) return
    this.createAbort?.abort()
    this.patchState({
      creatingFolder: false,
      selectedScopeKey: key,
      selectedDirectoryId: ROOT_DIRECTORY_ID,
      newFolderOpen: false,
      newFolderName: '',
      newFolderError: false,
      error: null,
    })
    void this.loadFolders(target.scope)
  }

  /**
   * Select a target folder within the current space.
   * @param directoryId - destination directory id (`''` for root).
   */
  selectFolder(directoryId: UserDocDirectoryIdType): void {
    this.createAbort?.abort()
    this.patchState({ creatingFolder: false, selectedDirectoryId: directoryId, error: null })
  }

  /**
   * Toggle the inline "New folder" form.
   * @param open - whether the inline folder creation row is visible.
   */
  setNewFolderOpen(open: boolean): void {
    this.patchState({
      newFolderOpen: open,
      newFolderName: '',
      newFolderError: false,
      error: null,
    })
  }

  /**
   * Update the draft name for the inline new folder.
   * @param name - draft folder name entered by the user.
   */
  setNewFolderName(name: string): void {
    this.patchState({ newFolderName: name, newFolderError: false })
  }

  /** Retry loading folders for the active destination scope. */
  retryFolders(): void {
    const current = this.state.getSnapshot()
    const scope = current.scopes.find(item => item.key === current.selectedScopeKey)?.scope
    void this.loadFolders(scope)
  }

  /** Create a new folder under the currently selected directory and select it. */
  async createFolder(): Promise<void> {
    const current = this.state.getSnapshot()
    if (!current.open || current.creatingFolder || current.saving || current.noWritableScope
      || (current.scopes.length === 0 && (current.scopePageFailed || current.loadingScopes))) return
    const name = current.newFolderName.trim()
    if (!isValidDocumentEntryName(name)) {
      this.patchState({ newFolderError: true })
      return
    }
    const scope = current.scopes.find(item => item.key === current.selectedScopeKey)?.scope
    const parentId = current.selectedDirectoryId
    const controller = new AbortController()
    this.createAbort = controller
    this.patchState({ creatingFolder: true, error: null })
    try {
      const request = scope === undefined
        ? this.client.createDirectory(parentId, name, controller.signal)
        : this.client.createScopeDirectory(scope, parentId, name, controller.signal)
      const created = await request
      if (controller.signal.aborted) return
      this.patchState({
        creatingFolder: false,
        newFolderOpen: false,
        newFolderName: '',
        newFolderError: false,
        selectedDirectoryId: created.directoryId,
      })
      await this.loadFolders(scope, created.directoryId)
    } catch (error: unknown) {
      if (!controller.signal.aborted) this.patchState({ creatingFolder: false, error: messageOf(error) })
    } finally {
      if (this.createAbort === controller) this.createAbort = undefined
    }
  }

  /** Cancel an in-flight save while keeping the dialog open so the user can adjust or close. */
  cancelSave(): void {
    this.saveAbort?.abort()
    this.saveAbort = undefined
    this.patchState({ saving: false, progress: null })
  }

  /** Transfer the source into the chosen destination space & folder via `resumable-v1`. */
  async submit(): Promise<void> {
    const current = this.state.getSnapshot()
    if (!current.open || current.source === null || current.saving || current.creatingFolder || current.noWritableScope
      || current.loadingScopes || (current.scopePageFailed && current.scopes.length === 0)) return
    const trimmedName = current.fileName.trim()
    if (!isValidDocumentEntryName(trimmedName)) {
      this.patchState({ fileNameError: true })
      return
    }
    const selectedScope = current.scopes.find(item => item.key === current.selectedScopeKey)
    const selectedFolder = current.folders.find(item => item.id === current.selectedDirectoryId)
    const controller = new AbortController()
    this.saveAbort = controller
    this.patchState({
      saving: true,
      error: null,
      progress: { stage: 'reading-source', percent: 0 },
    })
    try {
      const file = await this.materializeFile(current.source, trimmedName, controller.signal)
      controller.signal.throwIfAborted()
      const onProgress = (uploaded: number, total: number, phase: UserDocUploadPhase = 'uploading'): void => {
        const percent = total > 0 ? Math.min(100, Math.round((uploaded / total) * 100)) : 0
        this.patchState({ progress: { stage: phase, percent } })
      }
      if (selectedScope !== undefined) {
        await this.client.uploadToScope(selectedScope.scope, file, current.selectedDirectoryId, controller.signal, onProgress)
      } else {
        await this.client.upload(file, current.selectedDirectoryId, controller.signal, onProgress)
      }
      if (this.saveAbort !== controller) return
      this.saveAbort = undefined
      const folderLabel = selectedFolder?.label ?? this.deps.labels.rootFolder()
      const destinationLabel = selectedScope === undefined
        ? folderLabel
        : `${selectedScope.label} / ${folderLabel}`
      this.state.set(INITIAL_STATE)
      this.toast.set({
        seq: ++this.toastSeq,
        fileName: trimmedName,
        destinationLabel,
      })
      this.deps.onSaved?.()
    } catch (error: unknown) {
      if (this.saveAbort !== controller) return
      this.saveAbort = undefined
      const key = uploadErrorKey(error)
      this.patchState({
        saving: false,
        progress: null,
        error: key === undefined ? messageOf(error) : { key },
      })
    }
  }

  /** Abort all pending work on plugin unload. */
  dispose(): void {
    this.cancelInFlight()
    this.state.set(INITIAL_STATE)
    this.toast.set(null)
  }

  private cancelInFlight(): void {
    this.nextScopeCursor = undefined
    this.createAbort?.abort()
    this.createAbort = undefined
    this.scopeAbort?.abort()
    this.scopeAbort = undefined
    this.folderAbort?.abort()
    this.folderAbort = undefined
    this.saveAbort?.abort()
    this.saveAbort = undefined
  }

  /** Continue from the first unread page, retaining the chosen directory when appending. */
  loadMoreScopes(): void {
    const current = this.state.getSnapshot()
    if (!current.open || current.loadingScopes || !current.moreScopes || current.saving || current.creatingFolder) return
    this.patchState({
      loadingScopes: true, scopePageFailed: false,
      loadingFolders: current.scopes.length === 0 || current.loadingFolders,
    })
    void this.loadScopes()
  }

  private async loadScopes(): Promise<void> {
    const controller = new AbortController()
    this.scopeAbort = controller
    const generation = ++this.scopeGeneration
    const isStale = (): boolean => generation !== this.scopeGeneration || controller.signal.aborted
    const deployment = this.deps.getDeployment()
    const allowedNodeId = deployment.aggregateComputers ? undefined : deployment.context?.entry.nodeId

    const readPage = this.deps.readLocations ?? readDocumentLocations
    const [initialPage, scopeRead] = await Promise.all([
      readPage(controller.signal, this.nextScopeCursor).catch(() => undefined),
      (this.deps.readScope ?? readDocumentsScopeResult)(controller.signal).catch(() => ({ scope: { kind: 'personal' as const }, available: false })),
    ])
    if (isStale()) return

    const currentScope = scopeRead.scope
    const currentReadOnly = currentScope.kind === 'project' && currentScope.mode === 'ro'

    if (initialPage !== undefined || this.nextScopeCursor !== undefined) {
      let page = initialPage
      const seen = new Set<string>()
      const writable = (item: UserDocLocationPage['items'][number]): boolean =>
        item.mode === 'rw' && (allowedNodeId === undefined || item.scope.nodeId === allowedNodeId)
      // Skip read-only pages. Once there is a choice the user controls further reads.
      while (page !== undefined && !page.items.some(writable) && page.nextCursor !== null) {
        const cursor = page.nextCursor
        if (seen.has(cursor)) { page = undefined; break }
        seen.add(cursor)
        this.nextScopeCursor = cursor
        page = await readPage(controller.signal, cursor).catch(() => undefined)
        if (isStale()) return
      }
      if (page === undefined) {
        this.patchState({ loadingScopes: false, loadingFolders: false, moreScopes: true, scopePageFailed: true })
        return
      }
      this.nextScopeCursor = page.nextCursor ?? undefined
      const moreScopes = this.nextScopeCursor !== undefined
      const filtered = page.items.filter(writable)
      const pendingByNode = new Map<string, number[]>()
      for (const item of filtered) {
        if (item.metadataOnNode === true && item.scope.kind === 'project' && item.scope.nodeId !== undefined) {
          const list = pendingByNode.get(item.scope.nodeId) ?? []
          list.push(item.scope.projectId)
          pendingByNode.set(item.scope.nodeId, list.slice(0, 32))
        }
      }
      const resolvedNames = new Map<string | undefined, Map<number, string>>()
      await Promise.all([...pendingByNode.entries()].map(async ([nodeId, ids]) => {
        try {
          const names = await (this.deps.readProjectNames ?? readDocumentProjectNames)(nodeId, ids, controller.signal)
          resolvedNames.set(nodeId, names)
        } catch {
          // Keep fallback project labels if node metadata lookup fails.
        }
      }))
      if (isStale()) return

      const options: SaveDestinationScopeOption[] = filtered.map((item) => {
        const scope = item.scope
        const label = scope.kind === 'personal'
          ? this.deps.labels.personalScope()
          : resolvedNames.get(scope.nodeId)?.get(scope.projectId)
            ?? (item.metadataOnNode === true ? this.deps.labels.projectPending(scope.projectId) : item.name)
        return {
          key: scopeKey(scope),
          kind: scope.kind,
          label,
          ...(deployment.showComputer ? { description: item.nodeName } : {}),
          scope,
        }
      })
      const previous = this.state.getSnapshot().scopes
      if (previous.length > 0) {
        const existing = new Set(previous.map(option => option.key))
        this.patchState({ loadingScopes: false, moreScopes, scopes: [...previous, ...options.filter(option => !existing.has(option.key))] })
        return
      }
      const [first] = options
      if (first === undefined) {
        this.patchState({
          loadingScopes: false,
          loadingFolders: false,
          noWritableScope: true,
          moreScopes: false,
          scopes: [],
          selectedScopeKey: null,
        })
        return
      }
      const preferred = pickDefaultScope(first, options, currentScope, currentReadOnly)
      this.patchState({
        loadingScopes: false,
        moreScopes,
        scopes: options,
        selectedScopeKey: preferred.key,
        readOnlyFallback: currentReadOnly,
        noWritableScope: false,
      })
      await this.loadFolders(preferred.scope)
      return
    }

    const caps = await this.client.capabilities(controller.signal).catch(() => undefined)
    if (isStale()) return

    if (caps !== undefined && caps.targets.length > 0) {
      const options: SaveDestinationScopeOption[] = []
      for (const target of caps.targets) {
        if (!target.canWrite) continue
        const label = target.scope.kind === 'personal' ? this.deps.labels.personalScope() : target.label
        options.push({ key: scopeKey(target.scope), kind: target.scope.kind, label, scope: target.scope })
      }
      const [first] = options
      if (first !== undefined) {
        const preferred = pickDefaultScope(first, options, currentScope, currentReadOnly)
        this.patchState({
          loadingScopes: false,
          scopes: options,
          selectedScopeKey: preferred.key,
          readOnlyFallback: currentReadOnly,
          noWritableScope: false,
        })
        await this.loadFolders(preferred.scope)
        return
      }
    }

    this.patchState({
      loadingScopes: false,
      scopes: [],
      selectedScopeKey: null,
      readOnlyFallback: false,
      noWritableScope: false,
    })
    await this.loadFolders(undefined)
  }

  private async loadFolders(
    scope: UserDocScope | undefined,
    preferredDirectoryId: UserDocDirectoryIdType = ROOT_DIRECTORY_ID,
  ): Promise<void> {
    this.folderAbort?.abort()
    const controller = new AbortController()
    this.folderAbort = controller
    const generation = ++this.folderGeneration
    const isStale = (): boolean => generation !== this.folderGeneration || controller.signal.aborted
    this.patchState({ loadingFolders: true, foldersError: false })
    try {
      const response = scope === undefined
        ? await this.client.listDirectories(controller.signal)
        : await this.client.listScopeDirectories(scope, controller.signal)
      if (isStale()) return
      const folders = formatFolders(response.directories, this.deps.labels.rootFolder())
      const nextDirectory = folders.some(item => item.id === preferredDirectoryId)
        ? preferredDirectoryId
        : ROOT_DIRECTORY_ID
      this.patchState({
        loadingFolders: false,
        foldersError: false,
        folders,
        selectedDirectoryId: nextDirectory,
      })
    } catch {
      if (isStale()) return
      this.patchState({
        loadingFolders: false,
        foldersError: true,
        folders: [{ id: ROOT_DIRECTORY_ID, label: this.deps.labels.rootFolder() }],
        selectedDirectoryId: ROOT_DIRECTORY_ID,
      })
    }
  }

  private async materializeFile(
    source: SaveToDocumentsSource,
    fileName: string,
    signal: AbortSignal,
  ): Promise<File> {
    const runFetch = this.deps.fetcher ?? globalThis.fetch
    if (source.kind === 'text') {
      return new File([source.text], fileName, { type: source.mediaType })
    }
    if (source.kind === 'blob') {
      const bytes = await source.loadBytes(signal)
      return new File([bytes as BlobPart], fileName, { type: source.mediaType })
    }
    const request = { method: 'GET', credentials: 'same-origin', headers: { accept: 'application/octet-stream, */*' }, signal } as const
    let response: Response
    if (source.kind === 'workspace-file') {
      try {
        const url = workspaceFileDownloadUrl(this.deps.connection, source.sessionId, source.path, source.runtimeTarget)
        response = await runFetch(url, { ...request, mode: 'same-origin', redirect: 'error' })
      } catch (cause) {
        signal.throwIfAborted()
        throw new Error(this.deps.labels.sourceUnavailable(), { cause })
      }
      if (!isAttachmentResponse(response)) throw new Error(this.deps.labels.sourceUnavailable())
    } else {
      const url = /^(?:blob:|data:|https?:)/iu.test(source.url)
        ? source.url : (this.deps.connection.privateResourceUrl?.(source.url) ?? source.url)
      response = await runFetch(url, request)
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
    }
    const blob = await response.blob()
    const mediaType = source.kind === 'url' && source.mediaType !== undefined
      ? source.mediaType
      : (blob.type || 'application/octet-stream')
    return new File([blob], fileName, { type: mediaType })
  }
}
