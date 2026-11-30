// Test-local programmable IApiClient fake (NOT the fixture: fixture is a demo
// data source on a real clock; behavior tests need per-case responses and
// deferred-controlled timing). Streams are hand pumps: pushMux/pushHost.
import type {
  ClientResponse, HistoryEntry, HostFrame, IApiClient, ModelSelection, MuxFrame,
  RpcError, RpcReceipt, RpcRequest, RpcResponse, SessionId, SessionModels, SessionSearchItem, SkillEntry,
  WorkspaceId, WorkspaceView,
} from '@deepseek-ai/dsh-api-remotes/client'
import { RpcId } from '@deepseek-ai/dsh-client-connection/client'
import type { SessionHistoryIndex } from '@deepseek-ai/dsh-client-connection/client'
import type { SessionRemotes } from '../src/client/sessions/remotes.ts'
import type { SubagentPromptRequest } from '@deepseek-ai/dsh-api-remotes/client'

/** Programmable-default workspace row (branded id, ISO-ish times). */
function fakeWorkspace(id: string, over: Partial<WorkspaceView> = {}): WorkspaceView {
  return {
    workspaceId: id as WorkspaceId,
    path: '/f/ws',
    title: 'ws',
    sessionIds: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  }
}

export interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

/** Test-held settlement: the case decides when an RPC lands (history-pending injections etc.). */
export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

let nextRpc = 0

export function ok<T>(value: T): RpcResponse<T> {
  return { rpcId: RpcId(`fake-${nextRpc++}`), result: { ok: true, value } }
}

export function err<T>(error: RpcError): RpcResponse<T> {
  return { rpcId: RpcId(`fake-${nextRpc++}`), result: { ok: false, error } }
}

type StreamItem<F> = { kind: 'frame'; envelope: RpcRequest<F> } | { kind: 'end' } | { kind: 'fail'; error: unknown }

interface StreamConn<F> {
  feed(item: StreamItem<F>): void
}

/**
 * Remote double: the generated face delivers the carrier's outcome, so a test
 * that programs nothing sees an empty catalog and an unmatched line. When the
 * bench's FakeApiClient is passed, the subagent namespace bridges to its
 * programmable handlers and call record — the session's Remote call is the
 * same host conversation the domain endpoint carried.
 * @param api - the bench client whose subagent handlers answer Remote calls.
 * @returns the Remote namespaces the session cluster calls.
 */
export function fakeRemote(api?: FakeApiClient): SessionRemotes {
  return {
    commands: {
      list: () => Promise.resolve({ ok: true, value: [] }),
      execute: () => Promise.resolve({ ok: true, value: undefined }),
    },
    subagents: api === undefined ? {
      list: () => Promise.resolve({ ok: true, value: { entries: [], parentAvailable: false } }),
      prompt: () => Promise.resolve({ ok: true, value: { messageId: 'fk-mid' } }),
      interruptByParent: () => Promise.resolve({ ok: true, value: { accepted: true } }),
    } : {
      list: (parentSessionId: SessionId) =>
        api.subagents.list({ parentSessionId }).then(({ result }) => result as never),
      prompt: (request: SubagentPromptRequest) =>
        api.subagents.prompt({ ...request, content: [...request.content] }).then(({ result }) => result as never),
      interruptByParent: (childSessionId: SessionId, parentSessionId: SessionId, mode: 'continuable') =>
        api.subagents.interrupt({ childSessionId, parentSessionId, mode }).then(({ result }) => result as never),
    },
  } as SessionRemotes
}

export class FakeApiClient implements IApiClient {
  readonly desktop: IApiClient['desktop'] = {
    status: async () => ok(null),
    confirm: async () => ({ rpcId: RpcId('desktop-unavailable'), result: { ok: false, error: { code: 'internal', message: 'No desktop configured.', details: {} } } }),
  }
  /** Chronological call record: [method, payload]. */
  readonly calls: { method: string; payload: unknown }[] = []

  // Programmable slots (defaults answer OK-empty); reassign per case.
  onList: (payload: unknown) => ReturnType<IApiClient['sessions']['list']> = () => Promise.resolve(ok({ items: [] }))
  onSearch: (payload: unknown) => Promise<RpcResponse<{ items: SessionSearchItem[]; hasMore: boolean }>> =
    () => Promise.resolve(ok({ items: [], hasMore: false }))
  onCreate: (payload: unknown) => Promise<RpcResponse<{ sessionId: SessionId }>> = () => Promise.resolve(ok({ sessionId: 'fk-new' as SessionId }))
  readonly defaultModel: ModelSelection = { provider: 'deepseek-official', model: 'deepseek-v4-flash' }
  onRename: (payload: unknown) => Promise<RpcResponse<{ title: string; seq: number }>> = () => Promise.resolve(ok({ title: 'fk-renamed', seq: 0 }))
  onFork: (payload: unknown) => Promise<RpcResponse<{ sessionId: SessionId }>> = () => Promise.resolve(ok({ sessionId: 'fk-fork' as SessionId }))
  onHistory: (payload: {
    sessionId: SessionId
    beforeSeq?: number
    maxMessages?: number
    detail?: 'conversation' | 'full'
  })
  => Promise<RpcResponse<{
    events: HistoryEntry[]
    hasMore: boolean
    omittedSpans?: readonly { startSeq: number; endSeq: number }[]
  }>> =
    () => Promise.resolve(ok({ events: [], hasMore: false }))

  onHistoryIndex: (payload: { sessionId: SessionId; maxItems?: number })
  => Promise<RpcResponse<SessionHistoryIndex>> = () => Promise.resolve(ok({
    asOfSeq: -1, totalTurns: 0, items: [], truncated: false,
  }))
  lastHistoryIndexSignal: AbortSignal | undefined

  onModels: (payload: unknown) => Promise<RpcResponse<SessionModels>> = () => Promise.resolve(ok({
    current: this.defaultModel,
    routable: true,
    groups: [{
      id: 'deepseek-official',
      name: 'DeepSeek',
      models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }],
    }],
    failures: [],
  }))
  onSelectModel: (payload: { provider: string; model: string }) =>
  Promise<RpcResponse<{ selected: ModelSelection }>> =
    payload => Promise.resolve(ok({ selected: { provider: payload.provider, model: payload.model } }))
  onPrompt: (payload: unknown) => Promise<RpcResponse<{ accepted: true }>> = () => Promise.resolve(ok({ accepted: true as const }))
  onAttachment: (payload: unknown) => Promise<RpcResponse<{ attachment: { attachmentId: never; mediaType: 'image/png'; bytes: number; width: number; height: number }; data: string }>> =
    () => Promise.resolve(ok({ attachment: { attachmentId: 'a' as never, mediaType: 'image/png', bytes: 1, width: 1, height: 1 }, data: 'AA==' }))
  onUpdateQueue: (payload: unknown) => Promise<RpcResponse<{ accepted: true }>> = () => Promise.resolve(ok({ accepted: true as const }))
  onCancel: (payload: unknown) => Promise<RpcResponse<{ accepted: true }>> = () => Promise.resolve(ok({ accepted: true as const }))
  onActivate: (payload: unknown) => Promise<RpcResponse<{ accepted: true }>> = () => Promise.resolve(ok({ accepted: true as const }))

  onDescribe: (payload: unknown) => Promise<RpcResponse<{
    version: string
    cwd: string
    attachedSessions: number
    home: string
    canOpenPath: boolean
    fileManager?: 'finder' | 'explorer' | 'directory' | null
  }>> =
    () => Promise.resolve(ok({
      version: '0-fake', cwd: '/f', attachedSessions: 0, home: '/h', canOpenPath: true, fileManager: 'directory',
    }))
  onPickDirectory: (payload: unknown) => Promise<RpcResponse<{ path: string | null }>> =
    () => Promise.resolve(ok({ path: null }))
  onOpenPath: (payload: unknown) => Promise<RpcResponse<{ opened: true }>> =
    () => Promise.resolve(ok({ opened: true as const }))
  onFileApplications: (payload: unknown) => Promise<RpcResponse<{
    applications: { id: string; name: string; default: boolean; icon: string | null }[]
  }>> =
    () => Promise.resolve(ok({ applications: [] }))

  onListDirectory: (payload: unknown) => Promise<RpcResponse<{
    path: string
    home: string
    crumbs: { name: string; path: string; hidden: boolean }[]
    entries: { name: string; path: string; hidden: boolean }[]
    truncated: boolean
  }>> =
    () => Promise.resolve(ok({ path: '/home/fake', home: '/home/fake', crumbs: [{ name: '/', path: '/', hidden: false }], entries: [], truncated: false }))

  onCreateDirectory: (payload: unknown) => Promise<RpcResponse<{ path: string }>> =
    () => Promise.resolve(ok({ path: '/home/fake/new' }))

  private readonly muxConns: StreamConn<MuxFrame>[] = []
  private readonly hostConns: StreamConn<HostFrame>[] = []
  lastSearchSignal: AbortSignal | undefined
  lastHistorySignal: AbortSignal | undefined
  lastPromptSignal: AbortSignal | undefined

  // Parameters carry local structural annotations: the CI lint lane runs
  // without built lib/, so IApiClient's indexed-access types collapse to any
  // and inferred parameters would trip no-unsafe-argument.
  readonly sessions: IApiClient['sessions'] = {
    list: (payload: unknown) => this.record('session.list', payload, this.onList(payload)),
    search: (payload: unknown, signal?: AbortSignal) => {
      this.lastSearchSignal = signal
      return this.record('session.search', payload, this.onSearch(payload))
    },
    create: (payload: unknown) => this.record('session.create', payload, this.onCreate(payload)),
    history: (payload: {
      sessionId: SessionId
      beforeSeq?: number
      maxMessages?: number
      detail?: 'conversation' | 'full'
    }, signal?: AbortSignal) => {
      this.lastHistorySignal = signal
      return this.record('session.history', payload, this.onHistory(payload))
    },
    historyIndex: (payload: { sessionId: SessionId; maxItems?: number }, signal?: AbortSignal) => {
      this.lastHistoryIndexSignal = signal
      return this.record('session.historyIndex', payload, this.onHistoryIndex(payload))
    },
    models: (payload: unknown) => this.record('session.models', payload, this.onModels(payload)),
    selectModel: (payload: { provider: string; model: string }) =>
      this.record('session.selectModel', payload, this.onSelectModel(payload)),
    rename: (payload: unknown) => this.record('session.rename', payload, this.onRename(payload)),
    fork: (payload: unknown) => this.record('session.fork', payload, this.onFork(payload)),
    promptStatus: payload => this.record('session.promptStatus', payload, Promise.resolve(ok({ state: 'unknown' as const }))),
    prompt: (payload: unknown, signal?: AbortSignal) => {
      this.lastPromptSignal = signal
      return this.record('session.prompt', payload, this.onPrompt(payload))
    },
    attachment: (payload: unknown) => this.record('session.attachment', payload, this.onAttachment(payload)),
    updateQueue: (payload: unknown) => this.record('session.updateQueue', payload, this.onUpdateQueue(payload)),
    cancel: (payload: unknown) => this.record('session.cancel', payload, this.onCancel(payload)),
    activate: (payload: unknown) => this.record('session.activate', payload, this.onActivate(payload)),
  }

  onSubagentList: (payload: unknown) => Promise<RpcResponse<{ entries: never[]; parentAvailable: boolean }>>
    = () => Promise.resolve(ok({ entries: [], parentAvailable: true }))
  onSubagentHistory: (payload: unknown) => Promise<RpcResponse<{ events: never[]; hasMore: boolean }>>
    = () => Promise.resolve(ok({ events: [], hasMore: false }))
  onSubagentPrompt: (payload: unknown) => Promise<RpcResponse<{ messageId: never }>>
    = () => Promise.resolve(ok({ messageId: 'fake-message' as never }))

  onSubagentInterrupt: (payload: unknown) => Promise<RpcResponse<{ accepted: true }>>
    = () => Promise.resolve(ok({ accepted: true as const }))

  // Programmable handlers keep the Remote-bridged methods beside the
  // domain's remaining `history` endpoint.
  readonly subagents: IApiClient['subagents'] & {
    list: (payload: unknown) => Promise<RpcResponse<{ entries: never[]; parentAvailable: boolean }>>
    prompt: (payload: unknown) => Promise<RpcResponse<{ messageId: never }>>
    interrupt: (payload: unknown) => Promise<RpcResponse<{ accepted: true }>>
  } = {
    list: (payload: unknown) => this.record('subagent.list', payload, this.onSubagentList(payload)),
    history: (payload: unknown, signal?: AbortSignal) => {
      this.lastHistorySignal = signal
      return this.record('subagent.history', payload, this.onSubagentHistory(payload))
    },
    prompt: (payload: unknown) => this.record('subagent.prompt', payload, this.onSubagentPrompt(payload)),
    interrupt: (payload: unknown) => this.record('subagent.interrupt', payload, this.onSubagentInterrupt(payload)),
  }

  onJobsOutput: (payload: { sessionId?: SessionId; jobId: string; from?: number }, signal?: AbortSignal) => Promise<RpcResponse<{
    job: { id: never; kind: string; label: string; status: 'completed'; startedAt: number; output: { total: number; earliest: number } }
    output: { total: number; earliest: number }
    chunks: { at: number; text: string }[]
    next: number
    lossy?: true
  }>> = payload => Promise.resolve(ok({
    job: { id: payload.jobId as never, kind: 'fake', label: 'fake', status: 'completed', startedAt: 0, output: { total: 0, earliest: 0 } },
    output: { total: 0, earliest: 0 },
    chunks: [],
    next: 0,
  }))
  onJobsKill: (payload: { sessionId: SessionId; jobId: string }) => Promise<RpcResponse<{ outcome: 'requested' | 'already-finished' }>> =
    () => Promise.resolve(ok({ outcome: 'already-finished' as const }))
  lastJobsOutputSignal: AbortSignal | undefined

  readonly jobs: IApiClient['jobs'] = {
    output: (payload: unknown, signal?: AbortSignal) => {
      this.lastJobsOutputSignal = signal
      return this.record('jobs.output', payload, this.onJobsOutput(payload as { jobId: string }, signal))
    },
    kill: (payload: unknown) =>
      this.record('jobs.kill', payload, this.onJobsKill(payload as { sessionId: SessionId; jobId: string })),
  }

  readonly host: IApiClient['host'] = {
    describe: (payload: unknown) => this.record('host.describe', payload, this.onDescribe(payload)),
    pickDirectory: (payload: unknown) => this.record('host.pickDirectory', payload, this.onPickDirectory(payload)),
    listDirectory: (payload: unknown) => this.record('host.listDirectory', payload, this.onListDirectory(payload)),
    createDirectory: (payload: unknown) => this.record('host.createDirectory', payload, this.onCreateDirectory(payload)),
    openPath: (payload: unknown) => this.record('host.openPath', payload, this.onOpenPath(payload)),
    fileApplications: (payload: unknown) => this.record('host.fileApplications', payload, this.onFileApplications(payload)),
  }

  // The archive/pin-set fields default at the binding below so list stubs
  // keep the pre-archive `{ items }` shape; a stub carrying the field wins.
  onWorkspaceList: (payload: unknown) => Promise<RpcResponse<{
    items: WorkspaceView[]
    archivedSessionIds?: SessionId[]
    archiveRevision?: number
    pinnedSessionIds?: SessionId[]
  }>> =
    () => Promise.resolve(ok({ items: [] }))
  onWorkspaceCreate: (payload: unknown) => Promise<RpcResponse<{ workspace: WorkspaceView; created: boolean }>> =
    () => Promise.resolve(ok({ workspace: fakeWorkspace('fk-ws'), created: true }))

  onWorkspaceRename: (payload: unknown) => Promise<RpcResponse<{ workspace: WorkspaceView }>> =
    () => Promise.resolve(ok({ workspace: fakeWorkspace('fk-ws') }))

  onWorkspaceDelete: (payload: unknown) => Promise<RpcResponse<{ deleted: true }>> =
    () => Promise.resolve(ok({ deleted: true }))

  onWorkspaceInsertBefore: (payload: unknown) => Promise<RpcResponse<{ workspaceIds: WorkspaceId[] }>> =
    () => Promise.resolve(ok({ workspaceIds: [] }))

  onWorkspaceInsertSessionBefore: (payload: unknown) => Promise<RpcResponse<{ workspace: WorkspaceView }>> =
    () => Promise.resolve(ok({ workspace: fakeWorkspace('fk-ws') }))

  onWorkspaceArchiveSession: (payload: unknown) => Promise<RpcResponse<{ archivedSessionIds: SessionId[] }>> =
    payload => Promise.resolve(ok({ archivedSessionIds: [(payload as { sessionId: SessionId }).sessionId] }))

  onWorkspaceUnarchiveSession: (payload: unknown) => Promise<RpcResponse<{ archivedSessionIds: SessionId[] }>> =
    () => Promise.resolve(ok({ archivedSessionIds: [] }))

  onWorkspacePinSession: (payload: unknown) => Promise<RpcResponse<{ pinnedSessionIds: SessionId[] }>> =
    payload => Promise.resolve(ok({ pinnedSessionIds: [(payload as { sessionId: SessionId }).sessionId] }))

  onWorkspaceUnpinSession: (payload: unknown) => Promise<RpcResponse<{ pinnedSessionIds: SessionId[] }>> =
    () => Promise.resolve(ok({ pinnedSessionIds: [] }))

  readonly workspace: IApiClient['workspace'] = {
    list: (payload: unknown) => this.record('workspace.list', payload, this.onWorkspaceList(payload).then(response => (
      response.result.ok
        ? {
          ...response,
          result: {
            ok: true as const,
            value: { archivedSessionIds: [] as SessionId[], pinnedSessionIds: [] as SessionId[], ...response.result.value },
          },
        }
        : response
    )) as ReturnType<IApiClient['workspace']['list']>),
    create: (payload: unknown) => this.record('workspace.create', payload, this.onWorkspaceCreate(payload)),
    rename: (payload: unknown) => this.record('workspace.rename', payload, this.onWorkspaceRename(payload)),
    delete: (payload: unknown) => this.record('workspace.delete', payload, this.onWorkspaceDelete(payload)),
    insertBefore: (payload: unknown) =>
      this.record('workspace.insertBefore', payload, this.onWorkspaceInsertBefore(payload)),
    insertSessionBefore: (payload: unknown) =>
      this.record('workspace.insertSessionBefore', payload, this.onWorkspaceInsertSessionBefore(payload)),
    archiveSession: (payload: unknown) =>
      this.record('workspace.archiveSession', payload, this.onWorkspaceArchiveSession(payload)),
    unarchiveSession: (payload: unknown) =>
      this.record('workspace.unarchiveSession', payload, this.onWorkspaceUnarchiveSession(payload)),
    pinSession: (payload: unknown) =>
      this.record('workspace.pinSession', payload, this.onWorkspacePinSession(payload)),
    unpinSession: (payload: unknown) =>
      this.record('workspace.unpinSession', payload, this.onWorkspaceUnpinSession(payload)),
  }

  readonly workspaceChanges: IApiClient['workspaceChanges'] = {
    summary: (payload: unknown) => this.record('workspaceChanges.summary', payload, Promise.resolve(ok(null))),
    diff: (payload: unknown) => this.record('workspaceChanges.diff', payload, Promise.resolve(ok(null))),
  }

  readonly workspaceFiles: IApiClient['workspaceFiles'] = {
    renderOffice: async () => { throw new Error('Office preview is not configured in this fake') },
    list: (payload: unknown) => this.record('workspaceFiles.list', payload, Promise.resolve(ok({ path: '', entries: [], truncated: false }))),
    stat: (payload: unknown) => this.record('workspaceFiles.stat', payload, Promise.resolve(ok({ path: (payload as { path: string }).path, type: 'file' as const, bytes: 0, version: 'fake' }))),
    read: (payload: unknown) => this.record('workspaceFiles.read', payload, Promise.resolve(ok({ path: (payload as { path: string }).path, offset: 1, limit: 1, text: '', eof: true, version: 'fake' }))),
    readBytes: (payload: unknown) => this.record('workspaceFiles.readBytes', payload, Promise.resolve(ok({ path: (payload as { path: string }).path, offset: 0, bytes: '', eof: true, version: 'fake' }))),
  }

  // Payloads stay `unknown` (lint-lane note above); response rows are the real
  // wire shapes so cases can program requires-bearing catalogs and dual-address
  // skill lists without casts.
  onSkillList: (payload: unknown) => Promise<RpcResponse<{ skills: SkillEntry[] }>>
    = () => Promise.resolve(ok({ skills: [] }))


  readonly agentPresets: IApiClient['agentPresets'] = {
    openDocument: (payload: { agentPreset: string }) =>
      this.record('agentPreset.openDocument', payload, Promise.resolve(ok({ opened: true as const }))),
  }

  readonly skills: IApiClient['skills'] = {
    list: (payload: unknown) => this.record('skill.list', payload, this.onSkillList(payload)),
    get: payload => this.record('skill.get', payload, Promise.resolve(ok({}))),
  }

  readonly settings: IApiClient['settings'] = {
    describe: payload => this.record('settings.describe', payload, Promise.resolve(ok({ writable: true, hasDocument: false, namespaces: [] }))),
    openDocument: payload => this.record('settings.openDocument', payload, Promise.resolve(ok({ opened: true as const }))),
    update: payload => this.record('settings.update', payload, Promise.resolve(ok({ ns: 'fake', schema: {}, value: {}, applies: 'live' as const, secrets: [], revision: 0 }))),
    replace: payload => this.record('settings.replace', payload, Promise.resolve(ok({ ns: 'fake', schema: {}, value: {}, applies: 'live' as const, secrets: [], revision: 0 }))),
    mutate: payload => this.record('settings.mutate', payload, Promise.resolve(ok({ ns: 'fake', schema: {}, value: {}, applies: 'live' as const, secrets: [], revision: 0 }))),
  }

  readonly credentials: IApiClient['credentials'] = {
    describe: payload => this.record('credentials.describe', payload, Promise.resolve(ok({ credentials: {} }))),
    set: payload => this.record('credentials.set', payload, Promise.resolve(ok({}))),
    unset: payload => this.record('credentials.unset', payload, Promise.resolve(ok({}))),
  }

  readonly llm: IApiClient['llm'] = {
    providers: payload => this.record('llm.providers', payload, Promise.resolve(ok({ providers: [] }))),
    models: payload => this.record('llm.models', payload, Promise.resolve(ok({ groups: [], failures: [] }))),
    discoverModels: payload => this.record('llm.discoverModels', payload, Promise.resolve(ok({ models: [] }))),
  }

  /** When true, streams never fire onOpen (misbehaving-carrier material for the handshake timeout guard). */
  suppressStreamOpen = false

  /** When true, onOpen callbacks are parked instead of fired; releaseStreamOpens() fires them.
   *  Lets a case hold the readiness handshake open (describe done, streams not yet "established"). */
  holdStreamOpen = false
  private heldOpens: (() => void)[] = []

  releaseStreamOpens(): void {
    const held = this.heldOpens
    this.heldOpens = []
    for (const fire of held) fire()
  }

  readonly events: IApiClient['events'] = {
    mux: (_payload: unknown, signal: AbortSignal, onOpen?: () => void) => this.openStream(this.muxConns, signal, onOpen),
    host: (_payload: unknown, signal: AbortSignal, onOpen?: () => void) => this.openStream(this.hostConns, signal, onOpen),
  }

  onRespond: (message: ClientResponse) => Promise<RpcReceipt> = () => Promise.resolve({ accepted: true })

  respond(message: ClientResponse): Promise<RpcReceipt> {
    return this.record('respond', message, this.onRespond(message))
  }

  /** Push one mux frame to every open mux stream (rpcId minted unless pinned by the case). */
  pushMux(frame: MuxFrame, rpcId?: string): void {
    for (const conn of [...this.muxConns]) conn.feed({ kind: 'frame', envelope: { rpcId: RpcId(rpcId ?? `push-${nextRpc++}`), payload: frame } })
  }

  pushHost(frame: HostFrame, rpcId?: string): void {
    for (const conn of [...this.hostConns]) conn.feed({ kind: 'frame', envelope: { rpcId: RpcId(rpcId ?? `push-${nextRpc++}`), payload: frame } })
  }

  /** End (clean close) or fail (throw) every open stream — reconnect-path material. */
  endStreams(): void {
    for (const conn of [...this.muxConns, ...this.hostConns]) conn.feed({ kind: 'end' })
  }

  failStreams(error: unknown): void {
    for (const conn of [...this.muxConns, ...this.hostConns]) conn.feed({ kind: 'fail', error })
  }

  get openMuxCount(): number {
    return this.muxConns.length
  }

  callsOf(method: string): unknown[] {
    return this.calls.filter(c => c.method === method).map(c => c.payload)
  }

  private record<T>(method: string, payload: unknown, response: Promise<T>): Promise<T> {
    this.calls.push({ method, payload })
    return response
  }

  private async *openStream<F>(registry: StreamConn<F>[], signal: AbortSignal, onOpen?: () => void): AsyncGenerator<RpcRequest<F>> {
    const inbox: StreamItem<F>[] = []
    let wake: (() => void) | null = null
    const conn: StreamConn<F> = {
      feed: (item) => {
        inbox.push(item)
        wake?.()
      },
    }
    registry.push(conn)
    if (this.holdStreamOpen && onOpen !== undefined) this.heldOpens.push(onOpen)
    else if (!this.suppressStreamOpen) onOpen?.()
    try {
      while (!signal.aborted) {
        while (inbox.length > 0) {
          const item = inbox.shift() as StreamItem<F>
          if (item.kind === 'end') return
          if (item.kind === 'fail') throw item.error
          yield item.envelope
        }
        await new Promise<void>((resolve) => {
          wake = resolve
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
        wake = null
      }
    } finally {
      registry.splice(registry.indexOf(conn), 1)
    }
  }
}
