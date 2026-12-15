/** Background browser upload implementation for Blob and byte-stream bodies. */

import { Service, type Context } from '@deepseek-ai/cordis'
import { bytesToBase64 } from '@deepseek-ai/dsh-util-crypto'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { addressRuntimeUrl, parseClientSessionKey } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { FILE_UPLOAD_ROUTE } from '../protocol.ts'
import type {
  ClientFileUploadHooks, EncodedFileUploadRequest, FileUploadFetch, FileUploadValue,
} from '../types.ts'
import type { FileUploadBody, FileUploadService } from './contract.ts'

interface FileUploadRequest {
  /** Document-relative app-owned upload route, query string included. */
  readonly path: string
  readonly body: FileUploadBody
  readonly headers?: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
  readonly onProgress?: (progress: { readonly loaded: number; readonly total?: number }) => void
}

interface FileUploadResponse {
  readonly status: number
  readonly body: string
}

type FileUploadRemoteContext = Context & {
  readonly remote: {
    readonly fileUploads: {
      upload(
        sessionId: SessionId,
        request: EncodedFileUploadRequest,
        signal?: AbortSignal,
      ): Promise<RemoteResult<FileUploadValue>>
    }
  }
}

interface UploadWorkerStart {
  readonly url: string
  readonly body: FileUploadBody
  readonly headers: Readonly<Record<string, string>>
}

type UploadWorkerOutput =
  | { readonly kind: 'progress'; readonly loaded: number; readonly total?: number }
  | { readonly kind: 'complete'; readonly status: number; readonly body: string }
  | { readonly kind: 'error'; readonly message: string }

interface UploadWorkerScope {
  onmessage: ((event: MessageEvent<UploadWorkerStart>) => void) | null
  postMessage(message: UploadWorkerOutput): void
}

interface UploadXhr {
  readonly upload: { onprogress: ((event: ProgressEvent) => void) | null }
  status: number
  responseText: string
  withCredentials: boolean
  onload: ((event: ProgressEvent) => void) | null
  onerror: ((event: ProgressEvent) => void) | null
  open(method: string, url: string): void
  setRequestHeader(name: string, value: string): void
  send(body: Blob): void
}

type UploadWorkerFetch = (
  input: string,
  init: RequestInit & { readonly duplex: 'half' },
) => Promise<Response>

/**
 * Self-contained Worker body; its string form becomes the Blob Worker source.
 * @param scope - Worker global used for requests and progress messages.
 * @param createXhr - XMLHttpRequest factory used for Blob progress.
 * @param doFetch - Fetch carrier used for one-shot ReadableStream bodies.
 */
export function fileUploadWorker(
  scope: UploadWorkerScope = self,
  createXhr: () => UploadXhr = () => new XMLHttpRequest(),
  doFetch: UploadWorkerFetch = (input, init) => fetch(input, init),
): void {
  scope.onmessage = (event: MessageEvent<UploadWorkerStart>) => {
    const request = event.data
    if (request.body instanceof Blob) {
      const xhr = createXhr()
      xhr.open('POST', request.url)
      xhr.withCredentials = true
      for (const [name, value] of Object.entries(request.headers)) xhr.setRequestHeader(name, value)
      xhr.upload.onprogress = (progress) => {
        scope.postMessage({
          kind: 'progress',
          loaded: progress.loaded,
          ...(progress.lengthComputable ? { total: progress.total } : {}),
        } satisfies UploadWorkerOutput)
      }
      xhr.onload = () => {
        scope.postMessage({ kind: 'complete', status: xhr.status, body: xhr.responseText } satisfies UploadWorkerOutput)
      }
      xhr.onerror = () => {
        scope.postMessage({ kind: 'error', message: 'background upload transport failed' } satisfies UploadWorkerOutput)
      }
      xhr.send(request.body)
      return
    }
    if (!(request.body instanceof ReadableStream)) {
      scope.postMessage({ kind: 'error', message: 'background upload worker received an invalid body' })
      return
    }
    const source = request.body
    void (async () => {
      const reader = source.getReader()
      let loaded = 0
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const item = await reader.read()
          if (item.done) {
            controller.close()
            return
          }
          if (!(item.value instanceof Uint8Array)) {
            throw new TypeError('background upload stream produced a non-Uint8Array chunk')
          }
          loaded += item.value.byteLength
          scope.postMessage({ kind: 'progress', loaded })
          controller.enqueue(item.value)
        },
        async cancel(reason) {
          await reader.cancel(reason)
        },
      })
      const response = await doFetch(request.url, {
        method: 'POST',
        headers: request.headers,
        credentials: 'include',
        body,
        duplex: 'half',
      })
      scope.postMessage({
        kind: 'complete',
        status: response.status,
        body: await response.text(),
      })
    })().catch((error: unknown) => {
      scope.postMessage({
        kind: 'error',
        message: error instanceof Error ? error.message : String(error),
      })
    })
  }
}

interface ClientFileUploadGlobal {
  __DSH_FILE_UPLOAD__?: ClientFileUploadHooks
}

interface FileUploadTransport {
  post(request: FileUploadRequest & { readonly signal: AbortSignal }): Promise<FileUploadResponse>
}

/** Cordis service that owns one background carrier per upload operation. */
export class FileUploadRuntime extends Service implements FileUploadService {
  private readonly transport: FileUploadTransport
  private readonly lifetime = new AbortController()

  /** @param ctx - providing Client context. */
  constructor(ctx: Context) {
    super(ctx, 'fileUpload')
    ctx.effect(() => () => { this.lifetime.abort() }, 'file-upload: active browser uploads')
    const hook = (globalThis as ClientFileUploadGlobal).__DSH_FILE_UPLOAD__
    this.transport = hook === undefined ? workerTransport() : customTransport(hook.fetch)
  }

  /**
   * Post one body with the carrier selected before Cordis boot.
   * @param request - target, body, cancellation, and progress observer.
   * @returns the response status and text body.
   */
  async post(request: FileUploadRequest): Promise<FileUploadResponse> {
    const signal = this.uploadSignal(request.signal)
    signal.throwIfAborted()
    return this.transport.post({ ...request, signal })
  }

  private uploadSignal(signal?: AbortSignal): AbortSignal {
    return signal === undefined ? this.lifetime.signal : AbortSignal.any([signal, this.lifetime.signal])
  }

  /**
   * Store one file for a Session.
   * @param sessionId - Session that owns the staged receipt.
   * @param data - browser Blob, exact bytes, or a one-shot byte stream.
   * @param name - optional display name.
   * @param signal - optional cancellation for the active upload.
   * @param onProgress - optional byte-progress observer for background bodies.
   * @returns the staged receipt and durable file reference, or a business error.
   */
  async upload(
    sessionId: SessionId,
    data: Blob | Uint8Array | ReadableStream<Uint8Array>,
    name?: string,
    signal?: AbortSignal,
    onProgress?: (progress: { readonly loaded: number; readonly total?: number }) => void,
  ): Promise<RemoteResult<FileUploadValue>> {
    if (!(data instanceof Uint8Array)) {
      const address = parseClientSessionKey(sessionId)
      const query = new URLSearchParams({ sessionId: address?.sessionId ?? sessionId })
      if (name !== undefined) query.set('name', name)
      const url = new URL(FILE_UPLOAD_ROUTE + '?' + query.toString(), 'http://dsh.internal/')
      if (address !== undefined) addressRuntimeUrl(url, address.runtime)
      const connection = this.ctx.get('connection') as ConnectionHandle | undefined
      const owner = address === undefined ? connection?.forSession?.(sessionId) ?? connection
        : connection?.forTarget?.(address.runtime) ?? connection
      const path = FILE_UPLOAD_ROUTE + url.search
      const pinned = new URL(owner?.privateResourceUrl?.(path) ?? path, 'http://dsh.internal/')
      const response = await this.post({
        // The Worker resolves the route against document.baseURI, including a proxy mount.
        path: FILE_UPLOAD_ROUTE + pinned.search,
        body: data,
        headers: { 'content-type': 'application/octet-stream' },
        ...(signal === undefined ? {} : { signal }),
        ...(onProgress === undefined ? {} : { onProgress }),
      })
      if (response.status !== 200) {
        throw new Error(`file upload transport failed with HTTP ${String(response.status)}`)
      }
      return parseFileUploadResult(response.body)
    }
    const operation = this.uploadSignal(signal)
    operation.throwIfAborted()
    return (this.ctx as FileUploadRemoteContext).remote.fileUploads.upload(
      sessionId,
      {
        data: bytesToBase64(data),
        ...(name === undefined ? {} : { name }),
      },
      operation,
    )
  }
}

function customTransport(customFetch: FileUploadFetch): FileUploadTransport {
  return {
    async post(request) {
      const { onProgress, signal } = request
      let body = request.body
      let stop: AbortController | undefined
      if (body instanceof ReadableStream && onProgress !== undefined) {
        let loaded = 0
        stop = new AbortController()
        body = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            loaded += chunk.byteLength
            controller.enqueue(chunk)
            onProgress({ loaded })
          },
        }), { signal: AbortSignal.any([signal, stop.signal]) })
      }
      const init: RequestInit & { duplex?: 'half' } = {
        method: 'POST',
        ...(request.headers === undefined ? {} : { headers: request.headers }),
        body,
        ...(body instanceof ReadableStream ? { duplex: 'half' as const } : {}),
        signal,
      }
      try {
        const response = await customFetch(request.path, init)
        const text = await response.text()
        // Fetch exposes no incremental Blob progress. Preserve the carrier's
        // Blob input and report the byte count once it accepts the upload.
        if (body instanceof Blob && response.ok && !signal.aborted) {
          onProgress?.({ loaded: body.size, total: body.size })
        }
        return { status: response.status, body: text }
      } finally {
        // A carrier can return or fail before it acquires the stream.
        stop?.abort()
      }
    },
  }
}

function workerTransport(): FileUploadTransport {
  return {
    async post(request) {
      if (typeof Worker !== 'function') {
        return Promise.reject(new Error('background upload requires Web Worker support'))
      }
      const workerUrl = URL.createObjectURL(new Blob([
        `(${fileUploadWorker.toString()})()`,
      ], { type: 'text/javascript' }))
      let worker: Worker
      try { worker = new Worker(workerUrl, { name: 'dsh-file-upload' }) }
      finally { URL.revokeObjectURL(workerUrl) }
      return new Promise((resolve, reject) => {
        let settled = false
        const abort = (): void => { finish(() => { reject(new DOMException('The operation was aborted.', 'AbortError')) }) }
        const finish = (settle: () => void): void => {
          if (settled) return
          settled = true
          request.signal.removeEventListener('abort', abort)
          worker.onmessage = null
          worker.onerror = null
          worker.terminate()
          settle()
        }
        worker.onmessage = (event: MessageEvent<UploadWorkerOutput>) => {
          const output = event.data
          if (output.kind === 'progress') {
            request.onProgress?.({
              loaded: output.loaded,
              ...(output.total === undefined ? {} : { total: output.total }),
            })
          } else if (output.kind === 'complete') {
            finish(() => { resolve({ status: output.status, body: output.body }) })
          } else {
            finish(() => { reject(new Error(output.message)) })
          }
        }
        worker.onerror = (event) => {
          finish(() => { reject(new Error(event.message || 'background upload worker failed')) })
        }
        if (request.signal.aborted) {
          abort()
          return
        }
        request.signal.addEventListener('abort', abort, { once: true })
        try {
          const message: UploadWorkerStart = {
            url: new URL(request.path, document.baseURI).href,
            body: request.body,
            headers: request.headers ?? {},
          }
          if (request.body instanceof ReadableStream) worker.postMessage(message, [request.body])
          else worker.postMessage(message)
        } catch (error) {
          finish(() => { reject(error instanceof Error ? error : new Error('Worker transfer failed', { cause: error })) })
        }
      })
    },
  }
}

function parseFileUploadResult(body: string): RemoteResult<FileUploadValue> {
  const value: unknown = JSON.parse(body)
  if (!isRecord(value) || typeof value.ok !== 'boolean') {
    throw new TypeError('file upload transport returned an invalid result')
  }
  if (!value.ok) {
    const error = value.error
    if (!isRecord(error) || typeof error.code !== 'string'
      || typeof error.message !== 'string' || !isRecord(error.details)) {
      throw new TypeError('file upload transport returned an invalid failure')
    }
    return {
      ok: false,
      error: new RemoteError(error.code as never, error.message, error.details as never),
    }
  }
  const result = value.value
  const file = isRecord(result) ? result.file : undefined
  if (!isRecord(result) || typeof result.receiptId !== 'string' || !isRecord(file)
    || typeof file.attachmentId !== 'string' || typeof file.name !== 'string'
    || typeof file.bytes !== 'number' || !Number.isSafeInteger(file.bytes) || file.bytes < 0) {
    throw new TypeError('file upload transport returned an invalid receipt')
  }
  return {
    ok: true,
    value: {
      receiptId: result.receiptId as FileUploadValue['receiptId'],
      file: {
        attachmentId: file.attachmentId as FileUploadValue['file']['attachmentId'],
        name: file.name,
        bytes: file.bytes,
      },
    },
  }
}

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
