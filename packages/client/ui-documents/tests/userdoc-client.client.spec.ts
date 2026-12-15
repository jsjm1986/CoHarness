// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createUserDocClient, UserDocHttpError, UserDocServiceUnavailableError,
} from '../src/client/userdoc-client.ts'
import { UserDocDirectoryId, type UserDocIdType, type UserDocScope } from '@deepseek-ai/dsh-userdoc'

const rootDirectoryId = UserDocDirectoryId('')

const ref = {
  docId: '2026-08-17/a.txt' as UserDocIdType,
  path: '',
  name: 'a.txt',
  bytes: 1,
  mediaType: 'text/plain',
  modifiedAt: 1,
}

interface MockXhr {
  status: number
  responseText: string
  upload: { onprogress: ((event: ProgressEvent) => void) | null }
  onload: (() => void) | null
  onerror: (() => void) | null
  onabort: (() => void) | null
  open: ReturnType<typeof vi.fn>
  setRequestHeader: ReturnType<typeof vi.fn>
  send: ReturnType<typeof vi.fn>
  abort: ReturnType<typeof vi.fn>
}

function installXhr(configure: (xhr: MockXhr) => void): void {
  vi.stubGlobal('XMLHttpRequest', vi.fn(function MockXMLHttpRequest(this: MockXhr) {
    this.status = 201
    this.responseText = JSON.stringify(ref)
    this.upload = { onprogress: null }
    this.onload = null
    this.onerror = null
    this.onabort = null
    this.open = vi.fn()
    this.setRequestHeader = vi.fn()
    this.abort = vi.fn()
    this.send = vi.fn()
    configure(this)
    return this
  }))
}

describe('createUserDocClient', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    globalThis.localStorage?.clear()
  })

  it('lists documents and builds a content URL', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      text: async () => JSON.stringify({ limits: { maxFileBytes: 8 }, documents: [ref] }),
    })))
    const client = createUserDocClient()
    expect(await client.list()).toMatchObject({ documents: [ref] })
    expect(client.contentUrl(ref.docId)).toBe('/api/documents/content?id=2026-08-17%2Fa.txt')
  })

  it('lists with an abort signal and empty JSON body', async () => {
    const signal = new AbortController().signal
    vi.stubGlobal('fetch', vi.fn(async (_url: RequestInfo, init?: RequestInit) => {
      expect(init?.signal).toBe(signal)
      return { ok: true, text: async () => '' }
    }))
    expect(await createUserDocClient().list(signal)).toBeUndefined()
  })

  it('publishes a fragmented overview frame before the terminal page and keeps the authorized URL', async () => {
    const nodeId = '10000000-0000-4000-8000-000000000001' as NonNullable<UserDocScope['nodeId']>
    const page = { version: 1, documents: [{ name: '文档.txt' }], totalDocuments: 1 }
    const frame = (type: string, fields: object) => new TextEncoder().encode(JSON.stringify({ type, ...fields }) + '\n')
    const bytes = frame('progress', { page, pending: 1 })
    const split = bytes.findIndex(byte => byte > 127) + 1
    const sent = Promise.withResolvers<undefined>()
    let body!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      body = controller
      controller.enqueue(bytes.subarray(0, split))
      controller.enqueue(bytes.subarray(split))
    } })
    const fetch = vi.fn(async () => new Response(stream, { headers: { 'content-type': 'application/x-ndjson' } }))
    vi.stubGlobal('fetch', fetch)
    const signal = new AbortController().signal
    const progress = vi.fn(() => { sent.resolve(undefined) })
    const client = createUserDocClient(url => `${url}&dshPrincipal=17`, () => ({ kind: 'personal', nodeId }))
    const read = client.overviewProgress!({ query: '文档', limit: 20 }, signal, progress)
    await sent.promise
    expect(progress).toHaveBeenCalledWith(page, 1)
    expect(fetch).toHaveBeenCalledWith('/account/api/documents/overview?limit=20&q=%E6%96%87%E6%A1%A3&dshPrincipal=17', {
      cache: 'no-store', signal, headers: { accept: 'application/x-ndjson' },
    })
    const final = { ...page, documents: [{ name: '远程.txt' }], totalDocuments: 2, nextCursor: 'next' }
    body.enqueue(frame('complete', { page: final }))
    body.close()
    expect(await read).toEqual(final)
  })

  it('cancels an unfinished overview stream when its request is superseded', async () => {
    const nodeId = '10000000-0000-4000-8000-000000000001' as NonNullable<UserDocScope['nodeId']>
    const cancelled = vi.fn()
    const started = Promise.withResolvers<undefined>()
    const response = new Response(new ReadableStream<Uint8Array>({ pull: () => { started.resolve(undefined) }, cancel: cancelled }),
      { headers: { 'content-type': 'application/x-ndjson' } })
    vi.stubGlobal('fetch', vi.fn(async () => response))
    const controller = new AbortController()
    const progress = vi.fn()
    const read = createUserDocClient(undefined, () => ({ kind: 'personal', nodeId })).overviewProgress!({}, controller.signal, progress)
    const rejected = expect(read).rejects.toMatchObject({ name: 'AbortError' })
    await started.promise
    controller.abort()
    await rejected
    expect(progress).not.toHaveBeenCalled()
    expect(cancelled).toHaveBeenCalledOnce()
  })

  it('maps an unstructured 404 to unavailable and preserves structured document errors', async () => {
    const client = createUserDocClient()
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, text: async () => '{}' })))
    await expect(client.list()).rejects.toBeInstanceOf(UserDocServiceUnavailableError)

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 404,
      text: async () => JSON.stringify({ error: { message: 'missing folder', code: 'DOCUMENT_DIRECTORY_NOT_FOUND' } }),
    })))
    await expect(client.browse(UserDocDirectoryId('missing'))).rejects.toMatchObject({
      name: 'UserDocHttpError',
      status: 404,
      code: 'DOCUMENT_DIRECTORY_NOT_FOUND',
    })

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 400,
      text: async () => JSON.stringify({ error: { message: 'bad', code: 'X' } }),
    })))
    await expect(client.list()).rejects.toMatchObject({ name: 'UserDocHttpError', message: 'bad', code: 'X' })

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 400,
      text: async () => JSON.stringify({ error: { code: 1 } }),
    })))
    await expect(client.list()).rejects.toMatchObject({ message: 'Document operation failed.' })

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 400,
      text: async () => JSON.stringify({ error: 'x' }),
    })))
    await expect(client.list()).rejects.toBeInstanceOf(UserDocHttpError)

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, text: async () => 'not-json' })))
    await expect(client.list()).rejects.toMatchObject({ message: 'not-json' })
  })

  it('recognizes a starting runtime and retries transient document reads', async () => {
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls += 1
      if (calls === 1) {
        return {
          ok: false,
          status: 503,
          headers: new Headers({ 'retry-after': '0' }),
          text: async () => JSON.stringify({ error: 'instance-starting' }),
        }
      }
      return { ok: true, text: async () => JSON.stringify({ limits: {}, documents: [ref] }) }
    }))

    await expect(createUserDocClient().list()).resolves.toMatchObject({ documents: [ref] })
    expect(calls).toBe(2)

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 503,
      headers: new Headers({ 'retry-after': '0' }),
      text: async () => JSON.stringify({ error: 'instance-starting' }),
    })))
    await expect(createUserDocClient().list()).rejects.toMatchObject({
      name: 'UserDocHttpError',
      status: 503,
      code: 'INSTANCE_STARTING',
      message: 'The document runtime is starting. Retry shortly.',
      retryAfterMs: 0,
    })
  })

  it('waits for a positive retry delay and aborts a delayed read', async () => {
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls += 1
      return calls === 1
        ? {
          ok: false,
          status: 503,
          headers: new Headers({ 'retry-after': '0.001' }),
          text: async () => JSON.stringify({ error: 'instance-starting' }),
        }
        : { ok: true, text: async () => JSON.stringify({ limits: {}, documents: [ref] }) }
    }))
    await expect(createUserDocClient().list()).resolves.toMatchObject({ documents: [ref] })
    expect(calls).toBe(2)

    const controller = new AbortController()
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 503,
      headers: new Headers({ 'retry-after': '1' }),
      text: async () => JSON.stringify({ error: 'instance-starting' }),
    })))
    vi.useFakeTimers()
    try {
      const pending = createUserDocClient().list(controller.signal)
      await vi.advanceTimersByTimeAsync(0)
      expect(vi.getTimerCount()).toBe(1)
      const reason = new Error('cancelled')
      controller.abort(reason)
      expect(vi.getTimerCount()).toBe(0)
      await expect(pending).rejects.toBe(reason)
      expect(fetch).toHaveBeenCalledOnce()
    } finally { vi.useRealTimers() }

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 502,
      headers: new Headers({ 'retry-after': '0' }),
      text: async () => JSON.stringify({ error: 'instance-unreachable' }),
    })))
    await expect(createUserDocClient().list()).rejects.toMatchObject({
      code: 'INSTANCE_UNREACHABLE',
      message: 'The document runtime is unavailable. Retry shortly.',
    })
  })

  it('rethrows fetch failures, including abort and non-Error throws', async () => {
    const abort = new DOMException('The operation was aborted.', 'AbortError')
    vi.stubGlobal('fetch', vi.fn(async () => { throw abort }))
    await expect(createUserDocClient().list()).rejects.toBe(abort)

    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    await expect(createUserDocClient().list()).rejects.toThrow('offline')

    vi.stubGlobal('fetch', vi.fn(async () => { throw 'nope' }))
    await expect(createUserDocClient().list()).rejects.toThrow('nope')
  })

  it('acknowledges deletion only for success or a confirmed missing document', async () => {
    const client = createUserDocClient()
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => '' })))
    await client.remove(ref.docId)

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, text: async () => '{}' })))
    await expect(client.remove(ref.docId)).rejects.toBeInstanceOf(UserDocServiceUnavailableError)

    for (const code of ['DOCUMENT_NOT_FOUND', 'DIRECTORY_NOT_FOUND']) {
      vi.stubGlobal('fetch', vi.fn(async () => ({
        ok: false, status: 404, text: async () => JSON.stringify({ error: { code } }),
      })))
      if (code === 'DOCUMENT_NOT_FOUND') await expect(client.remove(ref.docId)).resolves.toBeUndefined()
      else await expect(client.remove(ref.docId)).rejects.toMatchObject({ code })
    }

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 500,
      text: async () => JSON.stringify({ error: { message: 'nope' } }),
    })))
    await expect(client.remove(ref.docId)).rejects.toThrow('nope')
  })

  it('uses the directory routes for browsing, folder management, and moves', async () => {
    const calls: Array<{ url: string; method: string }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calls.push({ url, method: init?.method ?? 'GET' })
      return { ok: true, text: async () => JSON.stringify({ directories: [], documents: [] }) }
    }))
    const client = createUserDocClient()
    const reports = UserDocDirectoryId('reports')

    await client.browse(reports)
    await client.listDirectories()
    await client.createDirectory(rootDirectoryId, 'reports')
    await client.renameDirectory(reports, 'archive')
    await client.removeDirectory(reports)
    await client.move(ref.docId, reports)

    expect(calls).toEqual([
      { url: '/api/documents?directory=reports', method: 'GET' },
      { url: '/api/documents/directories', method: 'GET' },
      { url: '/api/documents/folders?directory=&name=reports', method: 'POST' },
      { url: '/api/documents/folders?id=reports&name=archive', method: 'PATCH' },
      { url: '/api/documents/folders?id=reports', method: 'DELETE' },
      { url: '/api/documents/move?id=2026-08-17%2Fa.txt&directory=reports', method: 'POST' },
    ])
  })

  it('addresses the exact trash action when restoring and purging', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calls.push(url)
      return { ok: true, text: async () => JSON.stringify({ version: 1, document: ref }) }
    }))
    const client = createUserDocClient()
    const trashId = '11111111-1111-4111-8111-111111111111'
    await client.restore(ref.docId, undefined, undefined, undefined, trashId)
    await client.purge(ref.docId, undefined, trashId)
    expect(calls).toEqual([
      `/api/documents/restore?id=${encodeURIComponent(ref.docId)}&trashId=${trashId}`,
      `/api/documents/purge?id=${encodeURIComponent(ref.docId)}&trashId=${trashId}`,
    ])
  })

  it('keeps the catalog notice on a committed restore in either scope', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true, text: async () => JSON.stringify({ version: 1, document: ref, catalogSyncPending: true }),
    })))
    const client = createUserDocClient()
    const restored = { ...ref, catalogSyncPending: true }
    expect(await client.restore(ref.docId)).toEqual(restored)
    expect(await client.restoreInScope({ kind: 'project', projectId: 41 }, ref.docId)).toEqual(restored)
  })

  it('uploads one resumable chunk and reports byte progress', async () => {
    const loaded: number[] = []
    const session = {
      uploadId: '00000000-0000-4000-8000-000000000000',
      name: 'a.txt', directoryId: '', bytes: 5, fingerprint: 'fingerprint', chunkBytes: 65536,
      receivedBytes: 0, expiresAt: Date.now() + 1000, state: 'uploading',
    }
    const uploaded = { ...ref, bytes: 5 }
    const complete = { ...session, receivedBytes: 5, state: 'complete', ref: uploaded }
    const calls: Array<{ url: string; method: string }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calls.push({ url, method: init?.method ?? 'GET' })
      const body = url.endsWith('/complete') ? complete : session
      return { ok: true, status: 200, text: async () => JSON.stringify(body) }
    }))
    installXhr((xhr) => {
      xhr.send = vi.fn(function send(this: MockXhr) {
        this.status = 200
        this.responseText = '{}'
        this.upload.onprogress?.({ lengthComputable: true, loaded: 4, total: 5 } as ProgressEvent)
        this.upload.onprogress?.({ lengthComputable: true, loaded: 5, total: 5 } as ProgressEvent)
        this.onload?.()
      })
    })
    const result = await createUserDocClient().upload(new File(['hello'], 'a.txt'), rootDirectoryId, undefined, (value) => {
      loaded.push(value)
    })
    expect(result).toEqual(uploaded)
    expect(loaded).toContain(4)
    expect(loaded.at(-1)).toBe(5)
    expect(calls.map(call => call.method)).toEqual(['POST', 'POST'])
  })

  it('uploads to a selected scope through the Gateway route', async () => {
    const session = {
      uploadId: '00000000-0000-4000-8000-000000000000',
      name: 'a.txt', directoryId: '', bytes: 1, fingerprint: 'fingerprint', chunkBytes: 65536,
      receivedBytes: 0, expiresAt: Date.now() + 1000, state: 'uploading',
    }
    const complete = { ...session, receivedBytes: 1, state: 'complete', ref: { ...ref, bytes: 1 } }
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      return { ok: true, status: 200, text: async () => JSON.stringify(url.includes('/complete?scope=project%3A41') ? complete : session) }
    }))
    installXhr((xhr) => {
      xhr.send = vi.fn(function send(this: MockXhr) { this.status = 200; this.responseText = '{}'; this.onload?.() })
    })
    await createUserDocClient().uploadToScope({ kind: 'project', projectId: 41 }, new File(['x'], 'a.txt'), rootDirectoryId)
    expect(calls).toEqual([
      'POST api/documents/transfer/uploads?scope=project%3A41',
      'POST api/documents/transfer/uploads/00000000-0000-4000-8000-000000000000/complete?scope=project%3A41',
    ])
  })

  it.each([false, true])('pins every HTTP and XHR upload request to its account and runtime (%s)', async (scoped) => {
    const session = {
      uploadId: '00000000-0000-4000-8000-000000000011',
      name: 'a.txt', directoryId: '', bytes: 1, fingerprint: 'fingerprint', chunkBytes: 65536,
      receivedBytes: 0, expiresAt: Date.now() + 1000, state: 'uploading',
    }
    const complete = { ...session, receivedBytes: 1, state: 'complete', ref }
    const urls: URL[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : 'url' in input ? input.url : input.href, 'http://fixture')
      urls.push(url)
      return { ok: true, status: 200, text: async () => JSON.stringify(url.pathname.endsWith('/complete') ? complete : session) }
    }))
    installXhr((xhr) => {
      xhr.open = vi.fn((_method: string, url: string) => { urls.push(new URL(url, 'http://fixture')) })
      xhr.send = vi.fn(function send(this: MockXhr) { this.status = 200; this.responseText = '{}'; this.onload?.() })
    })
    const client = createUserDocClient((path) => {
      const url = new URL(path, 'http://fixture')
      url.searchParams.set('dshTarget', 'personal')
      url.searchParams.set('dshPrincipal', '7')
      return `${url.pathname}${url.search}`
    })
    const file = new File(['x'], 'a.txt')
    if (scoped) await client.uploadToScope({ kind: 'project', projectId: 41 }, file, rootDirectoryId)
    else await client.upload(file, rootDirectoryId)
    expect(urls).toHaveLength(3)
    for (const url of urls) {
      expect(url.searchParams.get('dshPrincipal')).toBe('7')
      expect(url.searchParams.get('dshTarget')).toBe('personal')
      expect(url.searchParams.get('scope')).toBe(scoped ? 'project:41' : null)
    }
    expect(urls[1]!.pathname).toContain('/chunks/')
  })

  it.each(['personal', 'project'] as const)('keeps a %s upload at its captured computer through every transport', async (kind) => {
    const session = {
      uploadId: '00000000-0000-4000-8000-000000000012',
      name: 'a.txt', directoryId: '', bytes: 1, fingerprint: 'fingerprint', chunkBytes: 65536,
      receivedBytes: 0, expiresAt: Date.now() + 1000, state: 'uploading',
    }
    const complete = { ...session, receivedBytes: 1, state: 'complete', ref }
    const nodeA = 'computer-a' as NonNullable<UserDocScope['nodeId']>
    const nodeB = 'computer-b' as NonNullable<UserDocScope['nodeId']>
    let location: UserDocScope = kind === 'personal'
      ? { kind, nodeId: nodeA } : { kind, projectId: 41, nodeId: nodeA }
    const urls: URL[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : 'url' in input ? input.url : input.href, 'http://fixture')
      urls.push(url)
      location = { kind: 'personal', nodeId: nodeB }
      return { ok: true, status: 200, text: async () => JSON.stringify(url.pathname.endsWith('/complete') ? complete : session) }
    }))
    installXhr((xhr) => {
      xhr.open = vi.fn((_method: string, url: string) => { urls.push(new URL(url, 'http://fixture')) })
      xhr.send = vi.fn(function send(this: MockXhr) { this.status = 200; this.responseText = '{}'; this.onload?.() })
    })
    const client = createUserDocClient((path) => {
      const url = new URL(path, 'http://fixture')
      url.searchParams.set('dshPrincipal', '7')
      return `${url.pathname}${url.search}`
    }, () => location)
    await client.upload(new File(['x'], 'a.txt'), rootDirectoryId)
    expect(urls).toHaveLength(3)
    for (const url of urls) {
      expect(url.pathname).toMatch(/^\/api\/documents\/transfer\/uploads(?:\/|$)/u)
      expect(url.searchParams.get('scope')).toBe(kind === 'personal' ? 'personal' : 'project:41')
      expect(url.searchParams.get('dshNode')).toBe('computer-a')
      expect(url.searchParams.get('dshPrincipal')).toBe('7')
    }
    expect(urls[1]!.pathname).toContain('/chunks/')
  })

  it.each([undefined, 2, 0])('retains the alternate-scope total %s independently of a next cursor', async (totalDocuments) => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      if (url.startsWith('/api/documents/scope?')) return { ok: false, status: 404, text: async () => '{}' }
      return {
        ok: true,
        text: async () => JSON.stringify({
          version: 1,
          scope: { kind: 'project', label: 'Compiler' },
          totalDocuments,
          totalDirectories: 4,
          directories: [{ directoryId: 'docs', name: 'docs' }],
          documents: totalDocuments === 0 ? [] : [ref, { ...ref, docId: '2026-08-17/b.txt', name: 'b.txt' }],
        }),
      }
    }))
    const result = await createUserDocClient().browseScope({ kind: 'project', projectId: 41 }, rootDirectoryId)
    expect(result.totalDirectories).toBe(4)
    expect(result.totalDocuments).toBe(totalDocuments)
    expect(Object.hasOwn(result, 'totalDocuments')).toBe(totalDocuments !== undefined)
    expect(result.nextCursor).toBeUndefined()
    expect(calls[1]).toContain('/api/documents/transfer/list')
  })

  it('preserves upload network, abort, and protocol errors', async () => {
    const client = createUserDocClient()
    const file = new File(['x'], 'a.txt')

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({
      uploadId: '00000000-0000-4000-8000-000000000000', name: 'a.txt', directoryId: '', bytes: 1,
      fingerprint: 'x', chunkBytes: 65536, receivedBytes: 0, expiresAt: Date.now() + 1000, state: 'uploading',
    }) })))
    installXhr((xhr) => {
      xhr.status = 0
      xhr.send = vi.fn(function send(this: MockXhr) { this.onerror?.() })
    })
    await expect(client.upload(file, rootDirectoryId)).rejects.toThrow('connection was interrupted')

    const reason = new Error('user-abort')
    const controller = new AbortController()
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({
      uploadId: '00000000-0000-4000-8000-000000000000', name: 'a.txt', directoryId: '', bytes: 1,
      fingerprint: 'x', chunkBytes: 65536, receivedBytes: 0, expiresAt: Date.now() + 1000, state: 'uploading',
    }) })))
    const sent = Promise.withResolvers<MockXhr>()
    installXhr((xhr) => {
      xhr.send = vi.fn(() => { sent.resolve(xhr) })
      xhr.abort = vi.fn(function abort(this: MockXhr) { this.onabort?.() })
    })
    const pending = client.upload(file, rootDirectoryId, controller.signal)
    const active = await sent.promise
    expect(active.send).toHaveBeenCalledOnce()
    controller.abort(reason)
    expect(active.abort).toHaveBeenCalledOnce()
    await expect(pending).rejects.toBe(reason)

    installXhr((xhr) => {
      xhr.send = vi.fn(() => { xhr.onabort?.() })
    })
    await expect(client.upload(file, rootDirectoryId)).rejects.toMatchObject({ name: 'AbortError' })

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false, status: 426,
      text: async () => JSON.stringify({ error: { code: 'DOCUMENT_UPLOAD_PROTOCOL', message: 'refresh' } }),
    })))
    await expect(client.upload(file, rootDirectoryId)).rejects.toMatchObject({ status: 426, code: 'DOCUMENT_UPLOAD_PROTOCOL' })
  })
})
