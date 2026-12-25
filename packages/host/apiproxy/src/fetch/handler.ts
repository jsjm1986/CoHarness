import { desktopStatusRequestSchema, desktopConfirmRequestSchema } from '../api/desktop.schema.ts'
import { workspaceFilesRenderOfficeRequestSchema } from '../api/workspace-files.schema.ts'
/**
 * Server side of the fetch carrier: maps an ApiProxy onto a pure
 * WHATWG Request->Response function. Two-level parse: full form (type/rpcId/method +
 * path==method) -> payload dispatched per method. HTTP status expresses only the carrier
 * (404 unknown path / 415 non-JSON media type / 400 non-JSON body / 500 handler crash);
 * business errors are always 200 + ServerResponse.
 */

import { workspaceChangesSummaryRequestSchema, workspaceChangesDiffRequestSchema } from '../api/workspace-changes.schema.ts'
import { randomUUID } from 'node:crypto'
import type { z } from 'zod'
import type { ApiProxy, MuxFrame, HostFrame } from '../api/index.ts'
import { sessionLogQuerySchema, workspaceFileDownloadQuerySchema, workspaceFileUploadQuerySchema } from '../api/downloads.schema.ts'
import type { RequestPayload, ResponseValue, RpcMethodMap } from '../api/rpc-map.ts'
import type { ClientRequest, RpcError, RpcRequest, RpcResponse, ServerResponse } from '../api/rpc.ts'
import { RpcId, serverRequestJson } from '../api/rpc.ts'
import { cancelBody } from './cancel-body.ts'
import type { Wire } from '../api/rpc.schema.ts'
import { clientRequestSchema, clientResponseSchema } from '../api/rpc.schema.ts'
import type { PromptAdmissionObserver, PromptAdmissionPhase } from '../api/sessions.ts'
import {
  sessionActivateRequestSchema,
  sessionAttachmentRequestSchema,
  sessionCancelRequestSchema,
  sessionCreateRequestSchema,
  sessionForkRequestSchema,
  sessionHistoryRequestSchema,
  sessionHistoryIndexRequestSchema,
  sessionListRequestSchema,
  sessionModelsRequestSchema,
  sessionPromptRequestSchema, sessionPromptStatusRequestSchema,
  sessionRenameRequestSchema,
  sessionSearchRequestSchema,
  sessionSelectModelRequestSchema,
  sessionUpdateQueueRequestSchema,
} from '../api/sessions.schema.ts'
import {
  hostCreateDirectoryRequestSchema, hostDescribeRequestSchema,
  hostFileApplicationsRequestSchema, hostListDirectoryRequestSchema, hostOpenPathRequestSchema,
  hostPickDirectoryRequestSchema,
} from '../api/host.schema.ts'
import {
  workspaceArchiveSessionRequestSchema,
  workspacePinSessionRequestSchema,
  workspaceUnarchiveSessionRequestSchema,
  workspaceUnpinSessionRequestSchema,
  workspaceCreateRequestSchema,
  workspaceDeleteRequestSchema,
  workspaceInsertBeforeRequestSchema,
  workspaceInsertSessionBeforeRequestSchema,
  workspaceListRequestSchema,
  workspaceRenameRequestSchema,
} from '../api/workspace.schema.ts'
import {
  workspaceFilesListRequestSchema,
  workspaceFilesReadBytesRequestSchema,
  workspaceFilesReadRequestSchema,
  workspaceFilesStatRequestSchema,
} from '../api/workspace-files.schema.ts'
import { jobsKillRequestSchema, jobsOutputRequestSchema } from '../api/jobs.schema.ts'
import { skillGetRequestSchema, skillListRequestSchema } from '../api/skills.schema.ts'
import { agentPresetOpenDocumentRequestSchema } from '../api/agent-presets.schema.ts'
import {
  settingsDescribeRequestSchema, settingsMutateRequestSchema, settingsOpenDocumentRequestSchema,
  settingsReplaceRequestSchema, settingsUpdateRequestSchema,
} from '../api/settings.schema.ts'
import {
  credentialsDescribeRequestSchema, credentialsSetRequestSchema, credentialsUnsetRequestSchema,
} from '../api/credentials.schema.ts'
import { llmDiscoverModelsRequestSchema, llmModelsRequestSchema, llmProvidersRequestSchema } from '../api/llm.schema.ts'
import { subagentHistoryRequestSchema } from '../api/subagents.schema.ts'
import {
  DEFAULT_HISTORY_PAGE_TARGET_BYTES,
  encodeHistoryServerResponse,
} from './history-wire.ts'

/** Raised before JSON.parse when an in-process request body exceeds its budget. */
class RequestBodyTooLargeError extends Error {}

/** Default UTF-8 byte budget for one unary RPC request body. */
const DEFAULT_REQUEST_BODY_MAX_BYTES = 4 * 1024 * 1024

/** Ask a stream iterator to run its cleanup after a Response body is cancelled. */
async function closeFrameIterator(iterator: AsyncIterator<unknown>, reason?: unknown): Promise<void> {
  await Promise.resolve(iterator.return?.(reason)).catch(() => {})
}

/**
 * Unary dispatch table, keyed by (and compiler-locked to) RpcMethodMap: a map row without a
 * route row fails to compile, and each row's schema/invoke pair is checked against that row's
 * payload type — a schema pasted onto the wrong row is a type error, not a runtime surprise.
 * Schemas anchor to the Wire<> widening (the repo-wide exactOptionalPropertyTypes accommodation
 * documented on Wire); the dispatch point carries the one Wire→exact cast.
 * Every invoke receives the carrier Request's signal; routes whose contract
 * declares a signal parameter forward it, and the rest ignore it.
 */
type UnaryRoutes = {
  [K in keyof RpcMethodMap]: {
    schema: z.ZodType<Wire<RequestPayload<K>>>
    invoke(api: ApiProxy, request: RpcRequest<RequestPayload<K>>, signal: AbortSignal,
      options?: VersionedUnary): Promise<RpcResponse<ResponseValue<K>>>
  }
}

const UNARY_ROUTES: UnaryRoutes = {
  'session.list': { schema: sessionListRequestSchema, invoke: (api, r) => api.sessions.list(r) },
  'session.search': { schema: sessionSearchRequestSchema, invoke: (api, r, signal) => api.sessions.search(r, signal) },
  'session.create': { schema: sessionCreateRequestSchema, invoke: (api, r) => api.sessions.create(r) },
  'session.history': { schema: sessionHistoryRequestSchema, invoke: (api, r, signal, options) => {
    const limit = options?.preparation?.historyMessages
    const payload = r.payload
    if (limit === undefined || payload.beforeSeq !== undefined || payload.detail !== 'conversation') return api.sessions.history(r, signal)
    const maxMessages = Math.min(payload.maxMessages ?? limit, limit)
    return api.sessions.history({ ...r, payload: { ...payload, maxMessages } }, signal)
  } },
  'session.historyIndex': { schema: sessionHistoryIndexRequestSchema, invoke: (api, r, signal) => api.sessions.historyIndex(r, signal) },
  'session.models': { schema: sessionModelsRequestSchema, invoke: (api, r) => api.sessions.models(r) },
  'session.selectModel': { schema: sessionSelectModelRequestSchema, invoke: (api, r) => api.sessions.selectModel(r) },
  'session.rename': { schema: sessionRenameRequestSchema, invoke: (api, r) => api.sessions.rename(r) },
  'session.fork': { schema: sessionForkRequestSchema, invoke: (api, r) => api.sessions.fork(r) },
  'session.promptStatus': { schema: sessionPromptStatusRequestSchema, invoke: (api, r, signal) => api.sessions.promptStatus(r, signal) },
  'session.prompt': { schema: sessionPromptRequestSchema, invoke: (api, r, _signal, options) => api.sessions.prompt(r, options?.observe) },
  'session.attachment': { schema: sessionAttachmentRequestSchema, invoke: (api, r) => api.sessions.attachment(r) },
  'session.updateQueue': { schema: sessionUpdateQueueRequestSchema, invoke: (api, r) => api.sessions.updateQueue(r) },
  'session.cancel': { schema: sessionCancelRequestSchema, invoke: (api, r) => api.sessions.cancel(r) },
  'session.activate': { schema: sessionActivateRequestSchema, invoke: (api, r) => api.sessions.activate(r) },
  'subagent.history': { schema: subagentHistoryRequestSchema, invoke: (api, r, signal) => api.subagents.history(r, signal) },
  'jobs.output': { schema: jobsOutputRequestSchema, invoke: (api, r) => api.jobs.output(r) },
  'jobs.kill': { schema: jobsKillRequestSchema, invoke: (api, r) => api.jobs.kill(r) },
  'desktop.status': { schema: desktopStatusRequestSchema, invoke: (api, r, signal) => api.desktop.status(r, signal) },
  'desktop.confirm': { schema: desktopConfirmRequestSchema, invoke: (api, r, signal) => api.desktop.confirm(r, signal) },
  'host.describe': { schema: hostDescribeRequestSchema, invoke: (api, r) => api.host.describe(r) },
  'host.pickDirectory': { schema: hostPickDirectoryRequestSchema, invoke: (api, r, signal) => api.host.pickDirectory(r, signal) },
  'host.listDirectory': { schema: hostListDirectoryRequestSchema, invoke: (api, r, signal) => api.host.listDirectory(r, signal) },
  'host.createDirectory': { schema: hostCreateDirectoryRequestSchema, invoke: (api, r) => api.host.createDirectory(r) },
  'host.openPath': { schema: hostOpenPathRequestSchema, invoke: (api, r, signal) => api.host.openPath(r, signal) },
  'host.fileApplications': { schema: hostFileApplicationsRequestSchema, invoke: (api, r, signal) => api.host.fileApplications(r, signal) },
  'workspace.list': { schema: workspaceListRequestSchema, invoke: (api, r) => api.workspace.list(r) },
  'workspace.create': { schema: workspaceCreateRequestSchema, invoke: (api, r) => api.workspace.create(r) },
  'workspace.rename': { schema: workspaceRenameRequestSchema, invoke: (api, r) => api.workspace.rename(r) },
  'workspace.delete': { schema: workspaceDeleteRequestSchema, invoke: (api, r) => api.workspace.delete(r) },
  'workspace.insertBefore': { schema: workspaceInsertBeforeRequestSchema, invoke: (api, r) => api.workspace.insertBefore(r) },
  'workspace.insertSessionBefore': { schema: workspaceInsertSessionBeforeRequestSchema, invoke: (api, r) => api.workspace.insertSessionBefore(r) },
  'workspace.archiveSession': { schema: workspaceArchiveSessionRequestSchema, invoke: (api, r) => api.workspace.archiveSession(r) },
  'workspace.unarchiveSession': { schema: workspaceUnarchiveSessionRequestSchema, invoke: (api, r) => api.workspace.unarchiveSession(r) },
  'workspace.pinSession': { schema: workspacePinSessionRequestSchema, invoke: (api, r) => api.workspace.pinSession(r) },
  'workspace.unpinSession': { schema: workspaceUnpinSessionRequestSchema, invoke: (api, r) => api.workspace.unpinSession(r) },
  'workspaceChanges.summary': { schema: workspaceChangesSummaryRequestSchema, invoke: (api, r, signal) => api.workspaceChanges.summary(r, signal) },
  'workspaceChanges.diff': { schema: workspaceChangesDiffRequestSchema, invoke: (api, r, signal) => api.workspaceChanges.diff(r, signal) },
  'workspaceFiles.list': { schema: workspaceFilesListRequestSchema, invoke: (api, r, signal) => api.workspaceFiles.list(r, signal) },
  'workspaceFiles.renderOffice': { schema: workspaceFilesRenderOfficeRequestSchema, invoke: (api, r, signal) => api.workspaceFiles.renderOffice(r, signal) },
  'workspaceFiles.stat': { schema: workspaceFilesStatRequestSchema, invoke: (api, r, signal) => api.workspaceFiles.stat(r, signal) },
  'workspaceFiles.read': { schema: workspaceFilesReadRequestSchema, invoke: (api, r, signal) => api.workspaceFiles.read(r, signal) },
  'workspaceFiles.readBytes': { schema: workspaceFilesReadBytesRequestSchema, invoke: (api, r, signal) => api.workspaceFiles.readBytes(r, signal) },
  'skill.list': { schema: skillListRequestSchema, invoke: (api, r, signal) => api.skills.list(r, signal) },
  'skill.get': { schema: skillGetRequestSchema, invoke: (api, r, signal) => api.skills.get(r, signal) },
  'agentPreset.openDocument': { schema: agentPresetOpenDocumentRequestSchema, invoke: (api, r, signal) => api.agentPresets.openDocument(r, signal) },
  'settings.describe': { schema: settingsDescribeRequestSchema, invoke: (api, r) => api.settings.describe(r) },
  'settings.openDocument': { schema: settingsOpenDocumentRequestSchema, invoke: (api, r, signal) => api.settings.openDocument(r, signal) },
  'settings.update': { schema: settingsUpdateRequestSchema, invoke: (api, r) => api.settings.update(r) },
  'settings.replace': { schema: settingsReplaceRequestSchema, invoke: (api, r) => api.settings.replace(r) },
  'settings.mutate': { schema: settingsMutateRequestSchema, invoke: (api, r) => api.settings.mutate(r) },
  'credentials.describe': { schema: credentialsDescribeRequestSchema, invoke: (api, r) => api.credentials.describe(r) },
  'credentials.set': { schema: credentialsSetRequestSchema, invoke: (api, r) => api.credentials.set(r) },
  'credentials.unset': { schema: credentialsUnsetRequestSchema, invoke: (api, r) => api.credentials.unset(r) },
  'llm.providers': { schema: llmProvidersRequestSchema, invoke: (api, r) => api.llm.providers(r) },
  'llm.models': { schema: llmModelsRequestSchema, invoke: (api, r) => api.llm.models(r) },
  'llm.discoverModels': { schema: llmDiscoverModelsRequestSchema, invoke: (api, r, signal) => api.llm.discoverModels(r, signal) },
}

/** Route lookup that narrows an arbitrary path segment to a map key (single cast point for the string→key refinement). */
function methodFor(path: string): keyof RpcMethodMap | undefined {
  return Object.hasOwn(UNARY_ROUTES, path) ? path as keyof RpcMethodMap : undefined
}

/**
 * Sentinel rpcId for error responses to envelopes whose own rpcId is unreadable: the response
 * must still be a valid ServerResponse (a self-violating shape would turn the server's explicit
 * bad-request report into a client-side parse failure). Fixed value, documented here as wire contract.
 */
const INVALID_REQUEST_RPC_ID = RpcId('invalid-request')

/** Wrap a business error as a ServerResponse full form (rpcId backfilled; an unreadable rpcId uses the invalid-request sentinel). */
function errorResponse(rpcId: RpcId, error: RpcError): Response {
  const body: ServerResponse = { type: 'server-response', rpcId, result: { ok: false, error } }
  return Response.json(body)
}

/** Complete the impl's narrow form into a ServerResponse full form. */
function fullResponse(narrow: RpcResponse<unknown>): Response {
  const body: ServerResponse = { type: 'server-response', rpcId: narrow.rpcId, result: narrow.result }
  return Response.json(body)
}

/** Preserve a committed create receipt when its authorized tail cannot fit in the bounded response. */
async function preparedCreateResponse(api: ApiProxy, rpcId: RpcId, created: ResponseValue<'session.create'>,
  requested: RequestPayload<'session.create'>, signal: AbortSignal, limit: number, historyMessages?: number): Promise<Response> {
  if (created.sessionId !== requested.sessionId || !created.workspace
    || requested.workspaceId !== undefined && created.workspace.workspaceId !== requested.workspaceId) {
    return errorResponse(rpcId, { code: 'bad-request', message: 'Prepared Session did not confirm its requested destination', details: { issues: [] } })
  }
  const history = await api.sessions.history({ rpcId, payload: { sessionId: created.sessionId, detail: 'conversation', onlyActive: true,
    ...(historyMessages === undefined ? {} : { maxMessages: historyMessages }) } }, signal)
  if (!history.result.ok) return fullResponse(history)
  const encoder = new TextEncoder()
  const overhead = encoder.encode(JSON.stringify({ ...created, initialHistory: null })).byteLength - 'null'.length
  const packed = encodeHistoryServerResponse(rpcId, history.result.value, Math.max(1, limit - overhead))
  if (!packed.result.ok) return Response.json(packed)
  const text = JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value: { ...created, initialHistory: packed.result.value } } })
  if (encoder.encode(text).byteLength > limit) return fullResponse({ rpcId, result: { ok: true, value: created } })
  return new Response(text, { headers: { 'content-type': 'application/json' } })
}

interface PreparationTimings {
  bodyMs: number
  sessionMs?: number
  initialHistoryMs?: number
}

interface VersionedUnary {
  observe: PromptAdmissionObserver | undefined
  preparation: { historyMessages: number | undefined; timings: PreparationTimings | undefined } | undefined
}

/**
 * Parse the payload and invoke one unary route. Generic over the map key so
 * the row's schema/invoke pairing typechecks; the request cast collapses the
 * Wire<> widening back to the exact payload (undefined-valued properties and
 * absent ones are indistinguishable after JSON transport). Successful history
 * rows use a separate value assertion because comparing a generic key does not
 * narrow its mapped response type.
 */
// K appears once in the signature but ties the UNARY_ROUTES[K] row lookup to its own
// schema/invoke pairing; a union parameter degrades the row to an uninvokable intersection.
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters
async function handleUnary<K extends keyof RpcMethodMap>(
  api: ApiProxy,
  method: K,
  message: ClientRequest,
  signal: AbortSignal,
  historyPageTargetBytes: number,
  options?: VersionedUnary,
): Promise<Response> {
  const route = UNARY_ROUTES[method]
  const payload = route.schema.safeParse(message.payload)
  if (!payload.success) {
    return errorResponse(message.rpcId, { code: 'bad-request', message: `invalid payload for ${method}`, details: { issues: payload.error.issues } })
  }
  const cancelled = (): boolean => signal.aborted
  if (cancelled()) {
    return errorResponse(message.rpcId, { code: 'cancelled', message: 'Request cancelled before dispatch.', details: {} })
  }
  const preparation = options?.preparation
  const timings = preparation?.timings
  const creation = preparation !== undefined && method === 'session.create' ? payload.data as RequestPayload<'session.create'> : undefined
  const initial = creation?.includeInitialHistory === true
  if (initial && (!creation.sessionId || !creation.draftId ||
    !creation.defaultWorkspace && !(creation.workspaceId && creation.includeWorkspace))) {
    return errorResponse(message.rpcId, { code: 'bad-request', message: 'A prepared tail requires a reserved Session and workspace', details: { issues: [] } })
  }
  try {
    const sessionStart = timings === undefined ? 0 : performance.now()
    const response = await route.invoke(api, { rpcId: message.rpcId, payload: payload.data }, signal, options)
    if (timings !== undefined) timings.sessionMs = Math.round((performance.now() - sessionStart) * 100) / 100
    if (initial && response.result.ok) {
      const historyStart = timings === undefined ? 0 : performance.now()
      const result = await preparedCreateResponse(api, response.rpcId, response.result.value as ResponseValue<'session.create'>,
        creation, signal, historyPageTargetBytes, preparation?.historyMessages)
      if (timings !== undefined) timings.initialHistoryMs = Math.round((performance.now() - historyStart) * 100) / 100
      return result
    }
    if (
      response.result.ok
      && (method === 'session.history' || method === 'subagent.history')
    ) {
      return Response.json(encodeHistoryServerResponse(
        response.rpcId,
        response.result.value as ResponseValue<'session.history'>,
        // A call-addressed turn is indivisible: dropping its prefix can remove
        // the requested call while returning an apparently successful read.
        'toolCallId' in payload.data && payload.data.toolCallId !== undefined
          ? Number.MAX_SAFE_INTEGER : historyPageTargetBytes,
      ))
    }
    return fullResponse(response)
  } catch {
    if (cancelled()) return errorResponse(message.rpcId, { code: 'cancelled', message: 'Request cancelled.', details: {} })
    return new Response('Host request failed.', { status: 500 })
  }
}

/**
 * Wrap a frame stream as an SSE Response; stops when req.signal aborts. An
 * impl throw mid-stream emits one stream/error frame and then closes.
 */
function sseResponse(
  frames: AsyncIterable<RpcRequest<MuxFrame | HostFrame>>,
  abortStream: (reason?: unknown) => void,
): Response {
  const encoder = new TextEncoder()
  const iterator = frames[Symbol.asyncIterator]()
  let cancelled = false
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // Send an SSE comment line on open so clients/proxies see a live channel (the host
      // stream has no baseline frames and would otherwise emit zero bytes while idle;
      // a comment line is not a frame, so client frame parsing skips it naturally).
      controller.enqueue(encoder.encode(': connected\n\n'))
    },
    async pull(controller) {
      try {
        const next = await iterator.next()
        if (cancelled) return
        if (next.done) {
          controller.close()
          return
        }
        controller.enqueue(encoder.encode(`data: ${serverRequestJson(next.value)}\n\n`))
      } catch {
        // Mid-stream impl failure → one stream/error frame, then close: the client must see
        // the failure instead of a silent end (which reads as a normal disconnect). A fresh
        // rpcId is minted — this is a server-initiated push like any other frame.
        if (cancelled) return
        const failure: MuxFrame | HostFrame = { type: 'stream/error', error: { code: 'internal', message: 'Host event stream failed.', details: {} } }
        controller.enqueue(encoder.encode(`data: ${serverRequestJson({ rpcId: RpcId(randomUUID()), payload: failure })}\n\n`))
        controller.close()
      }
    },
    async cancel(reason) {
      cancelled = true
      abortStream(reason)
      await closeFrameIterator(iterator, reason)
    },
  })
  return new Response(stream, {
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
  })
}

/** Construction options for the Fetch carrier handler. */
export interface FetchHandlerOptions {
  /** Include unary processing time in Server-Timing; disabled by default. */
  serverTiming?: boolean
  /** Complete history response target in uncompressed UTF-8 JSON bytes. */
  historyPageTargetBytes?: number
  /** Maximum append-origin messages in a prepared conversation tail. Unset preserves the caller's existing size. */
  preparedHistoryMessages?: number
  /** Maximum UTF-8 bytes accepted for one unary JSON request body. */
  requestBodyMaxBytes?: number
}

/** Read one Request body with a byte budget before parsing JSON. */
const ABORTED_REQUEST_BODY_GRACE_MS = 25

function requestAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('request body read was cancelled', { cause: signal.reason })
}

/** Read one body chunk while allowing an already-buffered envelope to finish. */
function readRequestChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  const pending = reader.read()
  return new Promise((resolve, reject) => {
    let settled = false
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort)
      if (graceTimer !== undefined) clearTimeout(graceTimer)
    }
    const finish = (callback: () => void): void => {
      if (settled) return
      settled = true
      cleanup()
      callback()
    }
    const rejectAborted = (): void => {
      cancelBody(reader)
      finish(() => { reject(requestAbortError(signal)) })
    }
    const onAbort = (): void => {
      if (settled || graceTimer !== undefined) return
      // Fetch bodies are frequently already buffered when the caller aborts.
      // Keep the in-flight read for a short bounded grace period so the Host
      // can parse its rpcId and return a structured cancellation envelope.
      graceTimer = setTimeout(rejectAborted, ABORTED_REQUEST_BODY_GRACE_MS)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    void pending.then(
      (value) => { finish(() => { resolve(value) }) },
      (error: unknown) => {
        finish(() => { reject(error instanceof Error ? error : new Error(String(error), { cause: error })) })
      },
    )
  })
}

async function readRequestBody(request: Request, limit: number, signal: AbortSignal): Promise<string> {
  const declared = request.headers.get('content-length')
  if (declared !== null) {
    const length = Number(declared)
    if (!Number.isSafeInteger(length) || length < 0 || length > limit) {
      cancelBody(request.body)
      throw new RequestBodyTooLargeError('request body exceeds configured limit')
    }
  }
  if (request.body === null) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const next = await readRequestChunk(reader, signal)
      if (next.done) break
      total += next.value.byteLength
      if (total > limit) {
        cancelBody(reader)
        throw new RequestBodyTooLargeError('request body exceeds configured limit')
      }
      chunks.push(next.value)
      if (signal.aborted) {
        // Do not keep consuming a disconnected upload. The already-buffered
        // prefix is enough for the usual JSON envelope and the route receives
        // the same aborted signal for cooperative cancellation.
        cancelBody(reader)
        break
      }
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

/**
 * Wraps an ApiProxy into a pure fetch function (isomorphic point: feed the returned fetch straight to InProcessApiClient).
 * @param api - the host-side ApiProxy implementation.
 * @param options - carrier construction options.
 * @returns a Fetch handler applying standard RequestInit overrides to URLs and Requests. Paths outside /api/ return 404.
 */
export function toFetchHandler(
  api: ApiProxy,
  options: FetchHandlerOptions = {},
): { fetch: typeof fetch } {
  const historyPageTargetBytes = options.historyPageTargetBytes
    ?? DEFAULT_HISTORY_PAGE_TARGET_BYTES
  const requestBodyMaxBytes = options.requestBodyMaxBytes ?? DEFAULT_REQUEST_BODY_MAX_BYTES
  const preparedHistoryMessages = options.preparedHistoryMessages
  const serverTiming = options.serverTiming ?? false
  if (!Number.isSafeInteger(historyPageTargetBytes) || historyPageTargetBytes < 1) {
    throw new RangeError('historyPageTargetBytes must be a positive safe integer')
  }
  if (preparedHistoryMessages !== undefined && (!Number.isSafeInteger(preparedHistoryMessages) || preparedHistoryMessages < 1)) {
    throw new RangeError('preparedHistoryMessages must be a positive safe integer')
  }
  if (!Number.isSafeInteger(requestBodyMaxBytes) || requestBodyMaxBytes < 1) {
    throw new RangeError('requestBodyMaxBytes must be a positive safe integer')
  }
  return {
    // Signature matches global fetch: the isomorphic point hands this function to InProcessApiClient as its transport aspect,
    // Clients call in (url, init) form — normalize to Request before handling.
    async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const req = input instanceof Request && init === undefined ? input : new Request(input, init)
      const url = new URL(req.url)
      // Older Hosts reject this versioned route before they can create an unbound draft.
      const prepared = req.method === 'POST' && /^\/api\/prepare\/v1\/session\.(?:create|history)$/u.test(url.pathname)
      const durable = req.method === 'POST' && url.pathname === '/api/admit/v1/session.prompt'
      const status = req.method === 'POST' && url.pathname === '/api/admit/v1/session.status'
      const path = prepared ? url.pathname.replace('/prepare/v1/', '/')
        : durable ? '/api/session.prompt' : status ? '/api/session.promptStatus' : url.pathname

      // No-envelope read channels (SSE GET streams + host-only download):
      // physical routes that answer directly, without a wire envelope.
      if (path === '/api/events.mux' && req.method === 'GET') {
        const streamAbort = new AbortController()
        const signal = AbortSignal.any([req.signal, streamAbort.signal])
        const frames = api.events.mux({ rpcId: RpcId(randomUUID()), payload: {} }, signal)
        return sseResponse(frames, (reason) => { streamAbort.abort(reason) })
      }
      if (path === '/api/events.host' && req.method === 'GET') {
        const streamAbort = new AbortController()
        const signal = AbortSignal.any([req.signal, streamAbort.signal])
        const frames = api.events.host({ rpcId: RpcId(randomUUID()), payload: {} }, signal)
        return sseResponse(frames, (reason) => { streamAbort.abort(reason) })
      }
      if (path === '/api/session.export' && (req.method === 'GET' || req.method === 'HEAD')) {
        // Query params are a different boundary from the POST envelope, but
        // the request still casts its brands only through the domain schema.
        const parsed = sessionLogQuerySchema.safeParse(Object.fromEntries(url.searchParams))
        if (!parsed.success) {
          return new Response('missing or invalid sessionId query parameter', { status: 400 })
        }
        try {
          req.signal.throwIfAborted()
          const response = await api.downloads.sessionLog(parsed.data, req.signal)
          if (req.method === 'GET') return response
          await response.body?.cancel()
          return new Response(null, { status: response.status, headers: response.headers })
        } catch {
          return new Response(req.method === 'HEAD' ? null : 'Session export failed.', { status: req.signal.aborted ? 499 : 500 })
        }
      }
      if (path === '/api/workspaceFiles.download' && (req.method === 'GET' || req.method === 'HEAD')) {
        const parsed = workspaceFileDownloadQuerySchema.safeParse(Object.fromEntries(url.searchParams))
        if (!parsed.success) {
          return new Response('missing or invalid sessionId or path query parameter', { status: 400 })
        }
        if (api.downloads.workspaceFile === undefined) {
          return new Response('workspace file download is unavailable', { status: 501 })
        }
        try {
          req.signal.throwIfAborted()
          return await api.downloads.workspaceFile({ ...parsed.data, head: req.method === 'HEAD' }, req.signal)
        } catch {
          return new Response(req.method === 'HEAD' ? null : 'Workspace file download failed.', { status: req.signal.aborted ? 499 : 500 })
        }
      }
      if (path === '/api/workspaceFiles.upload' && req.method === 'POST') {
        const uploadMediaType = req.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
        if (uploadMediaType !== 'application/octet-stream') {
          return new Response('content type must be application/octet-stream', { status: 415 })
        }
        const parsed = workspaceFileUploadQuerySchema.safeParse(Object.fromEntries(url.searchParams))
        if (!parsed.success) {
          return new Response('missing or invalid sessionId, directory, or name query parameter', { status: 400 })
        }
        if (api.downloads.workspaceFileUpload === undefined) {
          return new Response('workspace file upload is unavailable', { status: 501 })
        }
        const declared = req.headers.get('content-length')
        const contentLength = declared === null ? undefined : Number(declared)
        if (contentLength !== undefined && (!Number.isSafeInteger(contentLength) || contentLength < 0)) {
          return new Response('invalid content-length header', { status: 400 })
        }
        try {
          req.signal.throwIfAborted()
          return await api.downloads.workspaceFileUpload({
            ...parsed.data,
            body: req.body,
            ...(contentLength === undefined ? {} : { contentLength }),
          }, req.signal)
        } catch {
          return new Response('Workspace file upload failed.', { status: req.signal.aborted ? 499 : 500 })
        }
      }

      if (req.method !== 'POST' || !path.startsWith('/api/')) {
        return new Response('not found', { status: 404 })
      }

      // Cross-site write fence: browsers send "simple" POSTs (text/plain,
      // form encodings) without a CORS preflight, so a malicious page could
      // otherwise execute side-effectful RPCs blind — the response stays
      // unreadable cross-origin, but session.prompt would still run. Only the
      // JSON media type is accepted; anything else is forced into a preflight
      // this server never answers. 415 = carrier layer, like the 400 below.
      const mediaType = req.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
      if (mediaType !== 'application/json') {
        return new Response('content type must be application/json', { status: 415 })
      }

      const trace = (prepared || durable || status)
        && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(req.headers.get('x-dsh-operation-id') ?? '')
      const bodyStart = prepared && trace ? performance.now() : undefined
      let body: unknown
      try {
        body = JSON.parse(await readRequestBody(req, requestBodyMaxBytes, req.signal)) as unknown
      } catch (error) {
        if (error instanceof RequestBodyTooLargeError) {
          return new Response('request body exceeds configured limit', { status: 413 })
        }
        if (req.signal.aborted) {
          return new Response('request was cancelled', { status: 499 })
        }
        // 400 = carrier layer (body is not even JSON); valid JSON with a bad shape goes 200 + bad-request.
        return new Response('body is not JSON', { status: 400 })
      }

      const timings: PreparationTimings | undefined = bodyStart === undefined ? undefined
        : { bodyMs: Math.round((performance.now() - bodyStart) * 100) / 100 }
      if (path === '/api/respond') {
        const parsed = clientResponseSchema.safeParse(body)
        if (!parsed.success) return Response.json({ accepted: false, reason: 'bad-response' })
        if (req.signal.aborted) return new Response('request was cancelled', { status: 499 })
        try { return Response.json(await api.respond(parsed.data)) }
        catch { return new Response('Host interaction response failed.', { status: 500 }) }
      }

      const method = methodFor(path.slice('/api/'.length))
      if (method === undefined) return new Response('not found', { status: 404 })

      const envelope = clientRequestSchema.safeParse(body)
      if (!envelope.success) {
        // Best effort at correlation: salvage a string rpcId from the raw body;
        // otherwise the fixed sentinel keeps the response a valid ServerResponse.
        const rawId = (body as { rpcId?: unknown } | null)?.rpcId
        const rpcId = typeof rawId === 'string' ? RpcId(rawId) : INVALID_REQUEST_RPC_ID
        return errorResponse(rpcId, { code: 'bad-request', message: 'invalid client-request message', details: { issues: envelope.error.issues } })
      }
      const message: ClientRequest = envelope.data
      if (message.method !== method) {
        return errorResponse(message.rpcId, { code: 'bad-request', message: `method "${message.method}" does not match path "${method}"`, details: { issues: [] } })
      }
      if (prepared || durable || status) {
        const start = performance.now()
        const admission: Partial<Record<PromptAdmissionPhase, number>> = {}
        const observe: PromptAdmissionObserver | undefined = trace && durable && method === 'session.prompt'
          ? (phase, elapsed) => { admission[phase] = Math.round(((admission[phase] ?? 0) + elapsed) * 100) / 100 }
          : undefined
        let timed = message
        if ((durable && method === 'session.prompt' || prepared && method === 'session.history') &&
          typeof message.payload === 'object' && message.payload !== null && !Array.isArray(message.payload)) {
          timed = { ...message, payload: { ...message.payload, ...(durable ? { durable: true } : { onlyActive: true }) } }
        }
        const result = await handleUnary(api, method, timed, req.signal, historyPageTargetBytes, {
          observe, preparation: prepared ? { timings, historyMessages: preparedHistoryMessages } : undefined,
        })
        if (trace) {
          result.headers.set('x-dsh-host-duration-ms', (performance.now() - start).toFixed(2))
          if (observe !== undefined) result.headers.set('x-dsh-host-admission-ms', JSON.stringify(admission))
          if (timings !== undefined) result.headers.set('x-dsh-host-prepare-ms', JSON.stringify(timings))
        }
        return result
      }
      if (!serverTiming) return handleUnary(api, method, message, req.signal, historyPageTargetBytes)
      const startedAt = performance.now()
      const response = await handleUnary(api, method, message, req.signal, historyPageTargetBytes)
      response.headers.append('server-timing', `dsh_rpc;dur=${(performance.now() - startedAt).toFixed(2)}`)
      return response
    },
  }
}
