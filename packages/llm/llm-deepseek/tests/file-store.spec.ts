import { mkdirSync, renameSync, unlinkSync } from 'node:fs'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { getEventListeners } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AttachmentId, ImageVariantId } from '@deepseek-ai/dsh-attachment'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
import { TimeoutReason } from '@deepseek-ai/dsh-timeout'
import { DeepSeekFileStore, FILES_API_TIMEOUT, MAX_IMAGE_BYTES } from '../src/file-store.ts'
import { DeepSeekFileId } from '../src/file-id.ts'
import { DispatchRefusal, guardDispatch } from '../src/dispatch.ts'
import { deepSeekFileScope, DeepSeekUploadIndex } from '../src/upload-index.ts'
import { FileResolutionFailure, RequestFiles } from '../src/request-files.ts'
import { prepareFileIds } from '../src/images.ts'
import { adapter, chunks, options, requestImageStore, server, user } from './helpers.ts'

vi.mock('node:timers/promises', { spy: true })

const REF: ImageAttachmentRef = {
  attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`),
  mediaType: 'image/png',
  bytes: 3,
  width: 1,
  height: 1,
}
const VERSION: RequestImageAttachment = {
  variantId: ImageVariantId(`sha256:${'b'.repeat(64)}`),
  attachment: REF,
  data: Uint8Array.of(1, 2, 3),
  mediaType: 'image/png',
  bytes: 3,
  width: 1,
  height: 1,
  depth: 'uchar',
  space: 'srgb',
  hasAlpha: true,
}
const CONNECTION = { baseURL: 'https://api.deepseek.com', headers: { 'x-api-key': 'key' } }
const POLICY = {
  expiresAfterSeconds: 604_800, refreshMarginSeconds: 3_600, quotaCleanupBatch: 100,
  uploadMaxRetries: 2, uploadRetryDelayMs: 500, uploadConcurrency: 3, uploadTimeoutMs: 60_000,
}
const NOW = 1_700_000_000_000

/** Every temp store root created by this file, removed after each test. */
const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

function requestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input
  return input instanceof URL ? input.href : input.url
}

function uploadFetch(now: () => number = () => NOW) {
  let uploads = 0
  const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'POST') {
      uploads += 1
      const createdAt = now() / 1_000
      return new Response(JSON.stringify({
        id: `file-api-${uploads}`,
        type: 'file',
        size_bytes: 3,
        created_at: new Date(createdAt * 1_000).toISOString(),
        filename: `dsh-${'a'.repeat(16)}-${'b'.repeat(8)}.png`,
        mime_type: 'image/png',
      }), { status: 200 })
    }
    if (init?.method === 'DELETE') {
      const id = requestUrl(_url).split('/').at(-1)
      return new Response(JSON.stringify({ id, type: 'file_deleted' }), { status: 200 })
    }
    throw new Error('unexpected Files API request')
  }) as typeof fetch
  return { fetchImpl, uploads: () => uploads }
}

describe('request image index lookups', () => {
  const scope = deepSeekFileScope(`${CONNECTION.baseURL}/v1`, JSON.stringify(Object.entries(CONNECTION.headers)))
  const other = deepSeekFileScope(`${CONNECTION.baseURL}/v1`, 'other')
  const images = ['c', 'd', 'e', 'f'].map(digit => ({
    ...VERSION,
    attachment: { ...REF, attachmentId: AttachmentId(`sha256:${digit.repeat(64)}`) },
    variantId: ImageVariantId(`sha256:${digit.repeat(64)}`),
  }))
  const versions = new Map(images.map(image => [image.attachment.attachmentId, image]))
  const records = images.map(({ attachment, variantId }, i) => ({
    scope, attachmentId: attachment.attachmentId, variantId, fileId: DeepSeekFileId(`file-old-${i}`),
    bytes: 3, createdAt: NOW, expiresAt: NOW + POLICY.expiresAfterSeconds * 1_000,
  }))
  const encode = (rows = records) => JSON.stringify({ formatVersion: 3, records: rows })
  const ioFailure = { code: expect.stringMatching(/^E(?:EXIST|NOTDIR|PERM|ACCES)$/u) as string }
  const listing = (...ids: string[]) => Response.json({
    data: ids.map(id => ({
      id, type: 'file', size_bytes: 3, created_at: new Date(NOW).toISOString(), filename: 'dsh-old.png', mime_type: 'image/png',
    })),
    has_more: false,
  })

  async function fixture(text = encode(), clock = () => NOW) {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-request-index-'))
    roots.push(dir)
    const index = new DeepSeekUploadIndex(join(dir, 'index.json'))
    await writeFile(index.path, text)
    const remote = uploadFetch(clock)
    const store = new DeepSeekFileStore({ index, fetch: remote.fetchImpl, now: clock })
    const controller = new AbortController()
    const request = (activity = () => {}, uploadConcurrency = 1) => new RequestFiles(
      store, CONNECTION, { ...POLICY, uploadConcurrency }, controller.signal, activity,
    )
    return { index, remote, request, controller }
  }

  it('reclaims only confirmed ids in the selected namespace and keeps a concurrent replacement', async () => {
    const first = records[0]!
    const second = records[1]!
    const third = records[2]!
    const replacement = { ...first, fileId: DeepSeekFileId('file-replacement') }
    const alias = { ...third, fileId: second.fileId }
    const foreign = [other, deepSeekFileScope('https://other.example/v1', JSON.stringify(Object.entries(CONNECTION.headers)))]
      .map(namespace => ({ ...second, scope: namespace }))
    const { index, remote } = await fixture(encode([first, second, alias, records[3]!, ...foreign]))
    const writer = new DeepSeekUploadIndex(index.path)
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(listing(second.fileId, first.fileId))
      .mockImplementationOnce(remote.fetchImpl)
      .mockImplementationOnce(async (input, init) => {
        await expect(writer.get(scope, second.variantId, NOW, 0)).resolves.toEqual(second)
        await writer.remove(scope, [first])
        await writer.commit(replacement, NOW, 0)
        return remote.fetchImpl(input, init)
      })
    const store = new DeepSeekFileStore({ index, fetch })
    const connection = { ...CONNECTION, headers: { ...CONNECTION.headers, 'x-client': 'test' }, credentialHeaders: CONNECTION.headers }
    await expect(store.reclaimOldestOwned(connection, 2)).resolves.toBe(2)
    expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'DELETE', 'DELETE'])
    const reopened = new DeepSeekUploadIndex(index.path)
    for (const row of [replacement, records[3]!, ...foreign]) {
      await expect(reopened.get(row.scope, row.variantId, NOW, 0)).resolves.toEqual(row)
    }
    for (const row of [second, alias]) await expect(reopened.get(scope, row.variantId, NOW, 0)).resolves.toBeUndefined()
    const resumed = new DeepSeekFileStore({ index: reopened, now: () => NOW, fetch: remote.fetchImpl })
    await expect(resumed.ensureUploaded(images[1]!, CONNECTION, POLICY)).resolves.toMatchObject({ uploaded: true })
    expect(remote.uploads()).toBe(1)
  })

  it.each(['server', 'unconfirmed', 'cancel'])('reconciles earlier deletions when cleanup stops (%s)', async (failure) => {
    const { index, controller, remote } = await fixture()
    const cancelled = new Error('stop cleanup')
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(listing(...records.map(row => row.fileId)))
      .mockImplementationOnce(remote.fetchImpl)
      .mockImplementationOnce(async () => {
        if (failure === 'server') return new Response(null, { status: 503 })
        if (failure === 'unconfirmed') return Response.json({ id: records[2]!.fileId, type: 'file_deleted' })
        controller.abort(cancelled)
        throw cancelled
      })
    const store = new DeepSeekFileStore({ index, fetch })
    const result = store.reclaimOldestOwned(CONNECTION, records.length, controller.signal)
    if (failure === 'cancel') await expect(result).rejects.toBe(cancelled)
    else await expect(result).rejects.toMatchObject({ code: failure === 'server' ? 'SERVER' : 'INVALID_RESPONSE' })
    expect(fetch).toHaveBeenCalledTimes(3)
    const reopened = new DeepSeekUploadIndex(index.path)
    for (const row of records.slice(1)) await expect(reopened.get(scope, row.variantId, NOW, 0)).resolves.toEqual(row)
    await expect(reopened.get(scope, records[0]!.variantId, NOW, 0)).resolves.toBeUndefined()
  })

  it('skips the index until a deletion succeeds and reports an unavailable index afterwards', async () => {
    const { index, remote } = await fixture()
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementation(remote.fetchImpl)
      .mockResolvedValueOnce(listing())
      .mockResolvedValueOnce(listing('failed'))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(listing('deleted'))
    const store = new DeepSeekFileStore({ index: new DeepSeekUploadIndex(join(index.path, 'index.json')), fetch })
    await expect(store.reclaimOldestOwned(CONNECTION, 1)).resolves.toBe(0)
    await expect(store.reclaimOldestOwned(CONNECTION, 1)).rejects.toMatchObject({ code: 'SERVER' })
    await expect(store.reclaimOldestOwned(CONNECTION, 1)).rejects.toMatchObject(ioFailure)
    expect(fetch).toHaveBeenCalledTimes(5)
  })

  it.each(['server', 'cancel', 'refusal'])('retains a %s failure alongside an index failure', async (failure) => {
    const { index, controller, remote } = await fixture()
    const refused = new LlmError('Model authorization changed.', 'MODEL_FORBIDDEN')
    const cancelled = new Error('stop cleanup')
    let dispatched = 0
    const dispatchRequest = guardDispatch(async (send) => {
      if (++dispatched === 3 && failure === 'refusal') throw refused
      return send()
    })
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(listing('deleted', 'failed'))
      .mockImplementationOnce(remote.fetchImpl)
      .mockImplementationOnce(async () => {
        if (failure === 'server') return new Response(null, { status: 503 })
        controller.abort(cancelled)
        throw cancelled
      })
    const store = new DeepSeekFileStore({ index: new DeepSeekUploadIndex(join(index.path, 'index.json')), fetch })
    const result = store.reclaimOldestOwned({ ...CONNECTION, dispatchRequest }, 2, controller.signal)
    if (failure === 'refusal') {
      await expect(result).rejects.toBeInstanceOf(DispatchRefusal)
      await expect(result).rejects.toMatchObject({ cause: { code: 'MODEL_FORBIDDEN', cause: { errors: [refused, ioFailure] } } })
    } else if (failure === 'server') {
      await expect(result).rejects.toMatchObject({ code: 'SERVER', cause: { errors: [{ failure: { status: 503 } }, ioFailure] } })
    } else {
      await expect(result).rejects.toMatchObject({ errors: [cancelled, ioFailure] })
    }
    expect(dispatched).toBe(3)
  })

  it('keeps a dispatch refusal ahead of a waiter deadline while the writer lock is held', async () => {
    const { index, controller, remote } = await fixture()
    const denied = new LlmError('Model authorization changed.', 'MODEL_FORBIDDEN')
    let dispatched = 0
    const dispatchRequest = guardDispatch(async (send) => {
      if (++dispatched === 4) throw denied
      return send()
    })
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ error: { message: 'stored files quota' } }, { status: 429 }))
      .mockResolvedValueOnce(listing('file-old-0', 'file-old-1'))
      .mockImplementationOnce(remote.fetchImpl)
    const store = new DeepSeekFileStore({ index, fetch, now: () => NOW })
    const connection = { ...CONNECTION, dispatchRequest }
    const contention = vi.mocked(wait).mock.calls.length
    const result = await withFileLock(index.path, async () => {
      const pending = store.ensureUploaded(VERSION, connection, POLICY, controller.signal).catch((error: unknown) => error)
      try {
        await vi.waitFor(() => { expect(vi.mocked(wait).mock.calls.length).toBeGreaterThan(contention) })
      } finally {
        controller.abort(new TimeoutReason(FILES_API_TIMEOUT, POLICY.uploadTimeoutMs))
      }
      return { pending }
    })
    await vi.waitFor(async () => { expect(await index.get(scope, records[0]!.variantId, NOW, 0)).toBeUndefined() })
    await withFileLock(index.path, async () => {
      await expect(index.get(scope, records[1]!.variantId, NOW, 0)).resolves.toEqual(records[1])
    })
    expect(await result.pending).toBeInstanceOf(DispatchRefusal)
    expect(await result.pending).toMatchObject({ cause: denied })
    expect(dispatched).toBe(4)
  })

  it('passes a freed slot to the next upload when its owner cancels during index publication', async () => {
    const { index, controller, remote } = await fixture(encode([records[0]!]))
    let attempts = 0
    let lists = 0
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      if (init?.method === 'POST' && ++attempts <= 2) {
        return Response.json({ error: { message: 'stored files quota' } }, { status: 429 })
      }
      if (init?.method === 'GET') return listing(++lists === 1 ? 'file-old-0' : 'extra')
      return remote.fetchImpl(input, init)
    })
    const store = new DeepSeekFileStore({ index, fetch, now: () => NOW })
    const contention = vi.mocked(wait).mock.calls.length
    const reason = new Error('cancel during reconciliation')
    const { next } = await withFileLock(index.path, async () => {
      const owner = store.ensureUploaded(VERSION, CONNECTION, POLICY, controller.signal)
      const cancelled = expect(owner).rejects.toBe(reason)
      try {
        await vi.waitFor(() => { expect(vi.mocked(wait).mock.calls.length).toBeGreaterThan(contention) })
        const next = store.ensureUploaded(images[1]!, CONNECTION, POLICY)
        await vi.waitFor(() => { expect(attempts).toBe(2) })
        return { next }
      } finally {
        controller.abort(reason)
        await cancelled
      }
    })
    await expect(next).resolves.toMatchObject({ uploaded: true })
    expect(lists).toBe(1)
    expect(attempts).toBe(3)
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1)
    await expect(index.get(scope, records[0]!.variantId, NOW, 0)).resolves.toBeUndefined()
  })

  it.each([1, 2])('keeps all freed slots for queued uploads after an index failure with batch size %i', async (count) => {
    const { index, remote } = await fixture(encode([]))
    const started = Promise.withResolvers<undefined>()
    let attempts = 0
    let lists = 0
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      if (init?.method === 'POST') {
        if (++attempts > count + 1) return new Response(null, { status: 503 })
        if (attempts === count + 1) started.resolve(undefined)
        await started.promise
        return Response.json({ error: { message: 'stored files quota' } }, { status: 429 })
      }
      if (init?.method === 'DELETE') return remote.fetchImpl(input, init)
      if (++lists > 1) return listing('extra')
      unlinkSync(index.path)
      mkdirSync(index.path)
      return listing(...['old-1', 'old-2'].slice(0, count))
    })
    const store = new DeepSeekFileStore({ index, fetch, now: () => NOW })
    const policy = { ...POLICY, quotaCleanupBatch: count }
    const outcomes = await Promise.allSettled(images.slice(0, count + 1).map(image => store.ensureUploaded(image, CONNECTION, policy)))
    expect(lists).toBe(1)
    expect(remote.fetchImpl).toHaveBeenCalledTimes(count)
    expect(attempts).toBe(count * 2 + 1)
    const codes = outcomes.map(outcome => outcome.status === 'rejected' ? (outcome.reason as NodeJS.ErrnoException).code : 'success')
    expect(codes.toSorted()).toEqual(['EISDIR', ...Array<string>(count).fill('SERVER')])
  })

  it('refreshes queued lookups after quota cleanup and retries an already selected id only once', async () => {
    const { index, remote, controller } = await fixture(encode([records[0]!, records[2]!, records[3]!]))
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementation(remote.fetchImpl)
      .mockResolvedValueOnce(Response.json({ error: { message: 'stored files quota' } }, { status: 429 }))
      .mockResolvedValueOnce(listing('file-old-0', 'file-old-2'))
    const store = new DeepSeekFileStore({ index, fetch, now: () => NOW })
    const files = new RequestFiles(store, CONNECTION, { ...POLICY, uploadConcurrency: 1 }, controller.signal, () => {})
    const messages = [{ ...user(), content: images.map(({ attachment }) => ({ type: 'image' as const, attachment })) }]
    const resolve = async () => {
      files.beginAttempt()
      return [...(await prepareFileIds(messages, versions, files)).values()]
    }

    expect(await resolve()).toEqual(['file-old-0', 'file-api-1', 'file-api-2', 'file-old-3'])
    expect(await files.retry('file-old-0 not found')).toBe(true)
    expect(await resolve()).toEqual(['file-api-3', 'file-api-1', 'file-api-2', 'file-old-3'])
    expect(await files.retry('file-api-3 expired')).toBe(false)
    expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET', 'DELETE', 'DELETE', 'POST', 'POST', 'POST'])
  })

  it('resolves only the selected credential and refreshes the named generation on retry', async () => {
    const foreign = records.map(record => ({ ...record, scope: other, fileId: DeepSeekFileId('file-foreign') }))
    const { index, request, remote } = await fixture(encode([...foreign, ...records]))
    const files = request(() => {}, 3)
    const messages = [{ ...user(), content: [...images, images[1]!].map(({ attachment }) => ({ type: 'image' as const, attachment })) }]
    const resolve = async () => {
      files.beginAttempt()
      const ids = await prepareFileIds(messages, versions, files)
      return messages[0]!.content.map(item => ids.get(item.attachment.attachmentId))
    }
    expect(await resolve()).toEqual(['file-old-0', 'file-old-1', 'file-old-2', 'file-old-3', 'file-old-1'])
    expect(remote.uploads()).toBe(0)
    expect(await files.retry('file-old-1 expired')).toBe(true)
    expect(await resolve()).toEqual(['file-old-0', 'file-api-1', 'file-old-2', 'file-old-3', 'file-api-1'])
    expect(await files.retry('file-api-1 not found')).toBe(false)
    const reopened = new DeepSeekUploadIndex(index.path)
    await expect(reopened.get(scope, images[1]!.variantId, NOW, 0)).resolves.toBeUndefined()
    await expect(reopened.get(other, images[1]!.variantId, NOW, 0)).resolves.toEqual(foreign[1])
    expect(remote.uploads()).toBe(1)
  })

  it('observes an equal-length atomic replacement between two queued hits', async () => {
    const { index, remote, request } = await fixture()
    await writeFile(`${index.path}.next`, encode().replace('file-old-1', 'file-new-1'))
    let completed = 0
    const files = request(() => {
      if (++completed === 1) renameSync(`${index.path}.next`, index.path)
    })
    const ids = await files.resolveAll(versions)
    expect([...ids.values()]).toEqual(['file-old-0', 'file-new-1', 'file-old-2', 'file-old-3'])
    expect(remote.uploads()).toBe(0)
  })

  it('applies the refresh margin at the start of each queued lookup', async () => {
    let now = records[0]!.expiresAt - POLICY.refreshMarginSeconds * 1_000 - 1
    const { remote, request } = await fixture(encode(), () => now)
    const ids = await request(() => { now += 1 }).resolveAll(versions)
    expect([...ids.values()]).toEqual(['file-old-0', 'file-api-1', 'file-api-2', 'file-api-3'])
    expect(remote.uploads()).toBe(3)
  })

  it('repopulates a corrupt batch index without trusting a matching row beside a duplicate', async () => {
    const { remote, request } = await fixture(encode([...records, records[3]!]))
    const ids = await request().resolveAll(versions)
    expect([...ids.values()]).toEqual(['file-api-1', 'file-api-2', 'file-api-3', 'file-api-4'])
    await expect(request().resolveAll(versions)).resolves.toEqual(ids)
    expect(remote.uploads()).toBe(4)
  })

  it('reports an unreadable index after an earlier hit without uploading', async () => {
    const { index, remote, request } = await fixture()
    const files = request(() => {
      unlinkSync(index.path)
      mkdirSync(index.path)
    })
    await expect(files.resolveAll(versions)).rejects.toBeInstanceOf(FileResolutionFailure)
    expect(remote.uploads()).toBe(0)
  })

  it('stops queued lookups on caller cancellation', async () => {
    const { controller, remote, request } = await fixture()
    const reason = new Error('stop resolving images')
    const activity = vi.fn(() => { controller.abort(reason) })
    await expect(request(activity).resolveAll(versions)).rejects.toBe(reason)
    expect(activity).toHaveBeenCalledOnce()
    expect(remote.uploads()).toBe(0)
  })

  it.each([1, 3])('parses a stable index once per resolution with %i workers', async (workers) => {
    const text = encode()
    const { remote, request } = await fixture(text)
    const files = request(() => {}, workers)
    using parse = vi.spyOn(JSON, 'parse')
    const parses = () => parse.mock.calls.filter(([input]) => input === text).length
    await expect(files.resolveAll(new Map())).resolves.toEqual(new Map())
    expect(parses()).toBe(0)
    for (const attempt of [1, 2]) {
      const ids = await files.resolveAll(versions)
      expect(ids).toEqual(new Map(records.map(row => [row.attachmentId, row.fileId])))
      expect(remote.uploads()).toBe(0)
      expect(parses()).toBe(attempt)
    }
  })
})

describe('DeepSeekFileStore', () => {
  it('lets a waiting caller perform its own admission after an earlier caller was refused', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-independent-admission-'))
    roots.push(dir)
    const remote = uploadFetch()
    const store = new DeepSeekFileStore({ index: new DeepSeekUploadIndex(join(dir, 'index.json')), fetch: remote.fetchImpl, now: () => NOW })
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const refusing = { ...CONNECTION, dispatchRequest: guardDispatch(async () => {
      entered.resolve(undefined)
      await release.promise
      throw new LlmError('The caller is no longer admitted.', 'MODEL_POLICY_UNAVAILABLE')
    }) }
    const first = store.ensureUploaded(VERSION, refusing, POLICY)
    const firstFailure = expect(first).rejects.toBeInstanceOf(DispatchRefusal)
    await entered.promise
    let admissions = 0
    const authorize = <T>(request: () => Promise<T>): Promise<T> => {
      admissions += 1
      return request()
    }
    const sameSignal = new AbortController().signal
    const nextSignal = new AbortController().signal
    const sameCaller = expect(store.ensureUploaded(VERSION, refusing, POLICY, sameSignal)).rejects.toBeInstanceOf(DispatchRefusal)
    const second = store.ensureUploaded(VERSION, { ...CONNECTION, dispatchRequest: authorize }, POLICY, nextSignal)
    try {
      // Both callers must be subscribed to the same in-flight upload before the owner refuses it.
      await vi.waitFor(() => {
        expect(getEventListeners(sameSignal, 'abort')).toHaveLength(1)
        expect(getEventListeners(nextSignal, 'abort')).toHaveLength(1)
      })
    } finally { release.resolve(undefined) }
    await firstFailure
    await sameCaller
    await expect(second).resolves.toMatchObject({ uploaded: true })
    expect(admissions).toBe(1)
    expect(remote.uploads()).toBe(1)
  })
  it('retains the request authorization callback through file upload lookup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-authorization-'))
    roots.push(dir)
    const remote = uploadFetch(() => NOW)
    const store = new DeepSeekFileStore({ index: new DeepSeekUploadIndex(join(dir, 'index.json')), fetch: remote.fetchImpl, now: () => NOW })
    const refusal = new LlmError('Model access was revoked.', 'MODEL_POLICY_UNAVAILABLE')
    const connection = { ...CONNECTION, dispatchRequest: () => Promise.reject(refusal) }
    await expect(store.ensureUploaded(VERSION, connection, POLICY)).rejects.toBe(refusal)
    expect(remote.uploads()).toBe(0)
  })

  it('skips 1, 2, 4 and 8 upload-bearing requests between timeouts, and resets after an upload', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-files-backoff-'))
    roots.push(dir)
    const fetch = vi.fn(uploadFetch().fetchImpl)
    const store = new DeepSeekFileStore({ fetch, now: () => NOW, index: new DeepSeekUploadIndex(join(dir, 'index.json')) })
    const cached = { ...VERSION, variantId: ImageVariantId(`sha256:${'c'.repeat(64)}`) }
    await store.ensureUploaded(cached, CONNECTION, POLICY)
    async function expire(image: RequestImageAttachment) {
      const started = Promise.withResolvers<undefined>()
      fetch.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
        started.resolve(undefined)
        init!.signal!.addEventListener('abort', () => { reject(new Error('upload aborted')) }, { once: true })
      }))
      const controller = new AbortController()
      const pending = store.ensureUploaded(image, CONNECTION, POLICY, controller.signal)
      await started.promise
      const reason = new TimeoutReason(FILES_API_TIMEOUT, 20_000)
      controller.abort(reason)
      await expect(pending).rejects.toBe(reason)
    }

    for (const count of [1, 2, 4, 8]) {
      await expire(VERSION)
      const calls = fetch.mock.calls.length
      for (let i = 0; i < count; i++) {
        await expect(store.ensureUploaded(cached, CONNECTION, POLICY)).resolves.toMatchObject({ uploaded: false })
        await expect(store.ensureUploaded(VERSION, CONNECTION, POLICY))
          .rejects.toMatchObject({ code: 'FILES_API_SKIPPED', cause: { code: FILES_API_TIMEOUT } })
      }
      expect(fetch).toHaveBeenCalledTimes(calls)
      await expect(store.ensureUploaded(VERSION, { ...CONNECTION, headers: { 'x-api-key': 'other' } }, POLICY)).resolves.toBeDefined()
      await expect(store.ensureUploaded(VERSION, { ...CONNECTION, baseURL: 'https://other.example' }, POLICY)).resolves.toBeDefined()
    }
    await expect(store.ensureUploaded(VERSION, CONNECTION, POLICY)).resolves.toMatchObject({ uploaded: true })
    const fresh = { ...VERSION, variantId: ImageVariantId(`sha256:${'d'.repeat(64)}`) }
    await expire(fresh)
    await expect(store.ensureUploaded(fresh, CONNECTION, POLICY)).rejects.toMatchObject({ code: 'FILES_API_SKIPPED' })
    // The failed probe starts while the old interval still exists; another image succeeds before it times out.
    const started = Promise.withResolvers<undefined>()
    fetch.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      started.resolve(undefined)
      init!.signal!.addEventListener('abort', () => { reject(new Error('upload aborted')) }, { once: true })
    }))
    const controller = new AbortController()
    const probe = store.ensureUploaded(fresh, CONNECTION, POLICY, controller.signal)
    await started.promise
    const other = { ...VERSION, variantId: ImageVariantId(`sha256:${'f'.repeat(64)}`) }
    await expect(store.ensureUploaded(other, CONNECTION, POLICY)).resolves.toMatchObject({ uploaded: true })
    const reason = new TimeoutReason(FILES_API_TIMEOUT, 20_000)
    controller.abort(reason)
    await expect(probe).rejects.toBe(reason)
    // Two independent requests race for the last skip. The other must upload.
    const competing = await Promise.allSettled([
      store.ensureUploaded(fresh, CONNECTION, POLICY), store.ensureUploaded(fresh, CONNECTION, POLICY),
    ])
    expect(competing.find(result => result.status === 'rejected')).toMatchObject({ reason: { code: 'FILES_API_SKIPPED' } })
    expect(competing.find(result => result.status === 'fulfilled')).toMatchObject({ value: { uploaded: true } })
  })

  it.each([
    [503, '{}', 'SERVER'], [200, '{}', 'INVALID_RESPONSE'],
  ] as const)('retries the next upload after HTTP %i fails with %s', async (status, body, code) => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-files-http-failure-'))
    roots.push(dir)
    const fetch = vi.fn(uploadFetch().fetchImpl).mockResolvedValueOnce(new Response(body, { status }))
    const store = new DeepSeekFileStore({ fetch, now: () => NOW, index: new DeepSeekUploadIndex(join(dir, 'index.json')) })
    await expect(store.ensureUploaded(VERSION, CONNECTION, POLICY)).rejects.toMatchObject({ code })
    await expect(store.ensureUploaded(VERSION, CONNECTION, POLICY)).resolves.toMatchObject({ uploaded: true })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('does not count a Files deadline reached before the upload starts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-files-index-timeout-'))
    roots.push(dir)
    const index = new DeepSeekUploadIndex(join(dir, 'index.json'))
    const lookup = Promise.withResolvers<undefined>()
    vi.spyOn(index, 'get').mockReturnValueOnce(lookup.promise)
    const remote = uploadFetch()
    const store = new DeepSeekFileStore({ index, fetch: remote.fetchImpl, now: () => NOW })
    const controller = new AbortController()
    const pending = store.ensureUploaded(VERSION, CONNECTION, POLICY, controller.signal)
    const reason = new TimeoutReason(FILES_API_TIMEOUT, 20_000)
    controller.abort(reason)
    lookup.resolve(undefined)
    await expect(pending).rejects.toBe(reason)
    await expect(store.ensureUploaded(VERSION, CONNECTION, POLICY)).resolves.toMatchObject({ uploaded: true })
    expect(remote.uploads()).toBe(1)
  })

  it('counts overlapping timeouts once and keeps an abandoned response from clearing backoff', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-files-overlap-'))
    roots.push(dir)
    const remote = uploadFetch()
    const fetch = vi.fn(remote.fetchImpl)
    const index = new DeepSeekUploadIndex(join(dir, 'index.json'))
    const writes = Promise.withResolvers<undefined>()
    let written = 0
    const commit = index.commit.bind(index)
    vi.spyOn(index, 'commit').mockImplementation(async (...args) => {
      const result = await commit(...args)
      if (++written === 2) writes.resolve(undefined)
      return result
    })
    const store = new DeepSeekFileStore({ fetch, now: () => NOW, index })
    const stalled = async (variantId: string) => {
      const started = Promise.withResolvers<undefined>()
      const response = Promise.withResolvers<Response>()
      fetch.mockImplementationOnce(() => { started.resolve(undefined); return response.promise })
      const image = { ...VERSION, variantId: ImageVariantId(variantId) }
      const controller = new AbortController()
      const pending = store.ensureUploaded(image, CONNECTION, POLICY, controller.signal)
      await started.promise
      return { response, pending, controller }
    }
    const first = await stalled(`sha256:${'c'.repeat(64)}`)
    const second = await stalled(`sha256:${'d'.repeat(64)}`)
    for (const upload of [first, second]) {
      const reason = new TimeoutReason(FILES_API_TIMEOUT, 20_000)
      upload.controller.abort(reason)
      await expect(upload.pending).rejects.toBe(reason)
      upload.response.resolve(await remote.fetchImpl(CONNECTION.baseURL, { method: 'POST' }))
    }
    await writes.promise
    await expect(store.ensureUploaded(VERSION, CONNECTION, POLICY)).rejects.toMatchObject({ code: 'FILES_API_SKIPPED' })
    await expect(store.ensureUploaded(VERSION, CONNECTION, POLICY)).resolves.toMatchObject({ uploaded: true })
  })

  it('isolates credential values and header kinds while reusing reordered headers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-credentials-'))
    roots.push(dir)
    const remote = uploadFetch(() => NOW)
    const index = new DeepSeekUploadIndex(join(dir, 'index.json'))
    const store = new DeepSeekFileStore({ index, fetch: remote.fetchImpl, now: () => NOW })
    const first = await store.ensureUploaded(VERSION, CONNECTION, POLICY)
    const accountConnection = { ...CONNECTION, headers: { 'x-dsh-auth-token': 'key' } }
    const clientHeaders = { 'x-client-platform': 'desktop-win', 'x-client-version': '1.2.3' }
    const account = await store.ensureUploaded(VERSION, accountConnection, POLICY)
    const withIdentity = await store.ensureUploaded(VERSION, {
      ...accountConnection, headers: { ...accountConnection.headers, ...clientHeaders }, credentialHeaders: accountConnection.headers,
    }, POLICY)
    expect(withIdentity).toEqual({ uploaded: false, record: account.record })
    const replacement = await store.ensureUploaded(VERSION, { ...CONNECTION, headers: { 'x-api-key': 'new-key' } }, POLICY)
    expect(new Set([first.record.scope, account.record.scope, replacement.record.scope]).size).toBe(3)
    const combined = await store.ensureUploaded(VERSION, { ...CONNECTION, headers: { a: 'one', b: 'two' } }, POLICY)
    const reordered = await store.ensureUploaded(VERSION, { ...CONNECTION, headers: { b: 'two', a: 'one' } }, POLICY)
    expect(reordered.record).toEqual(combined.record)
    expect(remote.uploads()).toBe(4)
  })

  it('reuses equivalent API roots and isolates other endpoints across invalidation and expiry', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-scope-'))
    roots.push(dir)
    let now = NOW
    const remote = uploadFetch(() => now)
    const index = new DeepSeekUploadIndex(join(dir, 'index.json'))
    const store = new DeepSeekFileStore({ index, fetch: remote.fetchImpl, now: () => now })
    const alternate = { ...CONNECTION, baseURL: 'https://other.example' }
    const other = await store.ensureUploaded(VERSION, alternate, POLICY)
    const first = await store.ensureUploaded(VERSION, CONNECTION, POLICY)
    expect(first.record.scope).toBe(deepSeekFileScope(`${CONNECTION.baseURL}/v1`, JSON.stringify(Object.entries(CONNECTION.headers))))
    expect(first.record.scope).not.toBe(other.record.scope)
    expect((await store.ensureUploaded(VERSION, { ...CONNECTION, baseURL: `${CONNECTION.baseURL}/v1/` }, POLICY)).record).toEqual(first.record)
    const reopened = new DeepSeekFileStore({ index, fetch: remote.fetchImpl, now: () => now })
    expect((await reopened.ensureUploaded(VERSION, CONNECTION, POLICY)).record).toEqual(first.record)
    await reopened.invalidate([{ variantId: VERSION.variantId, fileId: other.record.fileId }], CONNECTION)
    expect((await reopened.ensureUploaded(VERSION, CONNECTION, POLICY)).record).toEqual(first.record)
    expect(remote.uploads()).toBe(2)
    await reopened.invalidate([{ variantId: VERSION.variantId, fileId: first.record.fileId }], CONNECTION)
    const replacement = await reopened.ensureUploaded(VERSION, CONNECTION, POLICY)
    expect(replacement.record.fileId).not.toBe(first.record.fileId)
    expect((await reopened.ensureUploaded(VERSION, alternate, POLICY)).record).toEqual(other.record)
    expect(remote.uploads()).toBe(3)
    now = replacement.record.expiresAt - POLICY.refreshMarginSeconds * 1_000
    const refreshed = await reopened.ensureUploaded(VERSION, CONNECTION, POLICY)
    expect(refreshed.record.fileId).not.toBe(replacement.record.fileId)
    expect(refreshed.record.expiresAt).toBe(now + POLICY.expiresAfterSeconds * 1_000)
    expect(remote.uploads()).toBe(4)
  })

  it.each([
    { failures: [429, 429], retries: 2, uploads: 3, succeeds: true },
    { failures: [429, 429, 429], retries: 2, uploads: 3, succeeds: false },
    { failures: [429], retries: 0, uploads: 1, succeeds: false },
    { failures: [503], retries: 2, uploads: 1, succeeds: false },
  ])('bounds upload attempts for $failures with $retries retries', async ({ failures, retries, uploads, succeeds }) => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-retries-'))
    roots.push(dir)
    const remote = uploadFetch()
    const fetchImpl = vi.fn<typeof fetch>(remote.fetchImpl)
    for (const status of failures) fetchImpl.mockResolvedValueOnce(new Response('busy', { status }))
    const store = new DeepSeekFileStore({ index: new DeepSeekUploadIndex(join(dir, 'index.json')), fetch: fetchImpl, now: () => NOW })
    const result = store.ensureUploaded(VERSION, CONNECTION, { ...POLICY, uploadMaxRetries: retries, uploadRetryDelayMs: 1 })
    if (succeeds) await expect(result).resolves.toMatchObject({ uploaded: true })
    else await expect(result).rejects.toMatchObject({ failure: { status: failures.at(-1) } })
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(Array<string>(uploads).fill('POST'))
  })

  it.each([
    { errors: ['quota'], retries: 0, attempts: 1, cleanups: 0 },
    { errors: ['quota', 'quota'], retries: 2, attempts: 2, cleanups: 1 },
    { errors: ['limit', 'quota', 'limit'], retries: 2, attempts: 3, cleanups: 1 },
  ])('shares the retry budget across $errors with $retries retries', async ({ errors, retries, attempts, cleanups }) => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-quota-retries-'))
    roots.push(dir)
    const responses = [...errors]
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      if (init?.method === 'GET') return Response.json({
        data: [{ id: 'old', type: 'file', size_bytes: 3, created_at: new Date(NOW).toISOString(), filename: 'dsh-old.png', mime_type: 'image/png' }],
        has_more: false,
      })
      if (init?.method === 'DELETE') return Response.json({ id: 'old', type: 'file_deleted' })
      return Response.json({ error: { message: responses.shift() } }, { status: 429 })
    })
    const store = new DeepSeekFileStore({ index: new DeepSeekUploadIndex(join(dir, 'index.json')), fetch: fetchImpl })
    const policy = { ...POLICY, uploadMaxRetries: retries, uploadRetryDelayMs: 1 }
    await expect(store.ensureUploaded(VERSION, CONNECTION, policy)).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    const methods = fetchImpl.mock.calls.map(([, init]) => init?.method)
    expect(methods.filter(method => method === 'POST')).toHaveLength(attempts)
    expect(methods.filter(method => method === 'GET')).toHaveLength(cleanups)
    expect(methods.filter(method => method === 'DELETE')).toHaveLength(cleanups)
    expect(methods).toHaveLength(attempts + 2 * cleanups)
  })

  it('cancels a server-requested retry delay without sending the upload again', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-retry-after-abort-'))
    roots.push(dir)
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('busy', { status: 429, headers: { 'retry-after': '30' } }))
    const store = new DeepSeekFileStore({ index: new DeepSeekUploadIndex(join(dir, 'index.json')), fetch: fetchImpl })
    const scheduled = Promise.withResolvers<number | undefined>()
    const timers = await vi.importActual<typeof import('node:timers/promises')>('node:timers/promises')
    vi.mocked(wait).mockImplementationOnce((ms, value, options) => {
      scheduled.resolve(ms)
      return timers.setTimeout(ms, value, options)
    })
    const controller = new AbortController()
    const pending = store.ensureUploaded(VERSION, CONNECTION, POLICY, controller.signal)
    const result = expect(pending).rejects.toThrow('caller cancelled')
    try {
      expect(await scheduled.promise).toBe(30_000)
    } finally {
      controller.abort(new Error('caller cancelled'))
      await result
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('falls back immediately when Retry-After exceeds the remaining image deadline', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-retry-after-'))
    roots.push(dir)
    let now = NOW
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      now += 45_000
      return new Response('busy', { status: 429, headers: { 'retry-after': '20' } })
    })
    const store = new DeepSeekFileStore({ index: new DeepSeekUploadIndex(join(dir, 'index.json')), fetch: fetchImpl, now: () => now })
    await expect(store.ensureUploaded(VERSION, CONNECTION, POLICY))
      .rejects.toMatchObject({ failure: { providerRetryAfterMs: 20_000 } })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it.each([1, 3])('reserves distinct file slots across concurrent quota failures with cleanup batch %i', async (batch) => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-quota-slots-'))
    roots.push(dir)
    const index = new DeepSeekUploadIndex(join(dir, 'index.json'))
    vi.spyOn(index, 'get').mockResolvedValue(undefined)
    const file = (id: string, created: number) => ({
      id, type: 'file', size_bytes: 3, created_at: new Date(created).toISOString(), filename: 'dsh-owned.png', mime_type: 'image/png',
    })
    const stored = new Map(['old-1', 'old-2', 'old-3'].map(id => [id, file(id, NOW - 1000)]))
    const deleted: string[] = []
    let lists = 0
    let attempts = 0
    const full = Promise.withResolvers<undefined>()
    const credentialHeaders = { 'x-dsh-auth-token': 'fixture-token' }
    const accountAuth = { headers: { ...credentialHeaders, 'x-client-platform': 'web' }, credentialHeaders }
    const sentHeaders: Headers[] = []
    const fetchImpl: typeof fetch = async (url, init) => {
      sentHeaders.push(new Headers(init?.headers))
      if (init?.method === 'POST') {
        const ordinal = ++attempts
        if (stored.size === 3) {
          if (ordinal === 3) full.resolve(undefined)
          await full.promise
          return Response.json({ error: { message: 'stored files quota' } }, { status: 429 })
        }
        const fresh = file(`new-${ordinal}`, NOW)
        stored.set(fresh.id, fresh)
        return Response.json(fresh)
      }
      if (init?.method === 'DELETE') {
        const id = requestUrl(url).split('/').at(-1)!
        if (!stored.delete(id)) return new Response(null, { status: 404 })
        deleted.push(id)
        return Response.json({ id, type: 'file_deleted' })
      }
      lists++
      return Response.json({ data: [...stored.values()], has_more: false })
    }
    const store = new DeepSeekFileStore({ index, fetch: fetchImpl, now: () => NOW })
    const refs = ['c', 'd', 'e'].map(digit => ({ ...REF, attachmentId: AttachmentId(`sha256:${digit.repeat(64)}`) }))
    const attachments = requestImageStore(async ref => ({
      ...VERSION, attachment: ref, variantId: ImageVariantId(ref.attachmentId),
    }))
    const messages = await server()
    try {
      const route = adapter({ baseURL: messages.url, fileQuotaCleanupBatch: batch }, {
        resolveAttachments: () => attachments, resolveFiles: () => store,
        resolveAuth: async () => accountAuth,
      })
      await chunks(route.stream(options({
        model: 'deepseek-flash',
        messages: [{ ...user(), content: refs.map(attachment => ({ type: 'image', attachment })) }],
      })))
      expect(deleted.toSorted()).toEqual(['old-1', 'old-2', 'old-3'])
      expect(lists).toBe(3 / batch)
      expect(attempts).toBe(6)
      for (const headers of sentHeaders) {
        expect(Object.fromEntries(headers)).toMatchObject(accountAuth.headers)
      }
      expect(messages.requests).toHaveLength(1)
      const body = JSON.stringify(messages.requests[0]!.body)
      const wireIds = [...body.matchAll(/"file_id":"([^"]+)"/gu)].map(match => match[1])
      expect(wireIds.toSorted()).toEqual([...stored.keys()].toSorted())
      expect(body).not.toContain('"base64"')
    } finally {
      await messages.close()
    }
  })

  it('reclaims the oldest owned native file across descending pages before retrying an upload', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-native-file-quota-'))
    roots.push(dir)
    const deleted: string[] = []
    const cursors: (string | null)[] = []
    let uploads = 0
    const file = (id: string, age: number, filename = 'dsh-owned.png') => ({
      id, type: 'file', size_bytes: 3, created_at: new Date(NOW - age).toISOString(), filename, mime_type: 'image/png',
    })
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(requestUrl(input))
      if (init?.method === 'POST') {
        if (++uploads === 1) return new Response(JSON.stringify({ error: { type: 'quota', message: 'storage quota' } }), { status: 429 })
        return new Response(JSON.stringify(file('file-uploaded', 0)))
      }
      if (init?.method === 'DELETE') {
        const id = url.pathname.split('/').at(-1) as string
        deleted.push(id)
        return new Response(JSON.stringify({ id, type: 'file_deleted' }))
      }
      expect(url.searchParams.has('order')).toBe(false)
      expect(url.searchParams.has('purpose')).toBe(false)
      const cursor = url.searchParams.get('after_id')
      cursors.push(cursor)
      return new Response(JSON.stringify(cursor === null
        ? { data: [file('newest', 1_000), file('middle', 2_000)], last_id: 'middle', has_more: true }
        : { data: [file('oldest-owned', 3_000), file('foreign', 4_000, 'user-file.png')], has_more: false }))
    }
    const store = new DeepSeekFileStore({ index: new DeepSeekUploadIndex(join(dir, 'index.json')), fetch: fetchImpl, now: () => NOW })
    await expect(store.ensureUploaded(VERSION, CONNECTION, { ...POLICY, quotaCleanupBatch: 1 })).resolves.toMatchObject({ record: { fileId: 'file-uploaded' } })
    expect(cursors).toEqual([null, 'middle'])
    expect(deleted).toEqual(['oldest-owned'])
    expect(uploads).toBe(2)
  })

  it('singleflights the first upload and reuses the durable mapping across store instances', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-store-'))
    roots.push(dir)
    const index = new DeepSeekUploadIndex(join(dir, 'index.json'))
    const remote = uploadFetch()
    const first = new DeepSeekFileStore({ index, now: () => NOW, fetch: remote.fetchImpl })

    const [a, b] = await Promise.all([
      first.ensureUploaded(VERSION, CONNECTION, POLICY),
      first.ensureUploaded(VERSION, CONNECTION, POLICY),
    ])
    expect(a.record.fileId).toBe('file-api-1')
    expect(b.record.fileId).toBe('file-api-1')
    expect(remote.uploads()).toBe(1)

    const resumed = new DeepSeekFileStore({ index, now: () => NOW, fetch: remote.fetchImpl })
    await expect(resumed.ensureUploaded(VERSION, CONNECTION, POLICY))
      .resolves.toMatchObject({ record: { fileId: 'file-api-1' }, uploaded: false })
    expect(remote.uploads()).toBe(1)
  })

  it.each([new Error('cancel one upload waiter'), new TimeoutReason(FILES_API_TIMEOUT, 20_000)])('keeps a shared upload alive after one waiter exits with %s', async (reason) => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-store-'))
    roots.push(dir)
    const index = new DeepSeekUploadIndex(join(dir, 'index.json'))
    let complete: ((response: Response) => void) | undefined
    let uploadSignal: AbortSignal | undefined
    const fetchImpl = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      uploadSignal = init?.signal ?? undefined
      return new Promise<Response>((resolve, reject) => {
        complete = resolve
        uploadSignal?.addEventListener('abort', () => {
          reject(new Error('upload aborted', { cause: uploadSignal?.reason }))
        }, { once: true })
      })
    }) as typeof fetch
    vi.spyOn(index, 'get').mockResolvedValue(undefined)
    const store = new DeepSeekFileStore({ index, now: () => NOW, fetch: fetchImpl })
    const controller = new AbortController()

    const cancelled = store.ensureUploaded(VERSION, CONNECTION, POLICY, controller.signal)
    const completed = store.ensureUploaded(VERSION, CONNECTION, POLICY)
    await vi.waitFor(() => {
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    })
    controller.abort(reason)

    await expect(cancelled).rejects.toBe(reason)
    expect(uploadSignal?.aborted).toBe(false)
    if (reason instanceof TimeoutReason) {
      await expect(store.ensureUploaded(VERSION, CONNECTION, POLICY)).rejects.toMatchObject({ code: 'FILES_API_SKIPPED' })
    }
    complete?.(new Response(JSON.stringify({
      id: 'file-api-shared',
      type: 'file',
      size_bytes: 3,
      created_at: new Date(NOW).toISOString(),
      filename: `dsh-${'a'.repeat(16)}-${'b'.repeat(8)}.png`,
      mime_type: 'image/png',
    }), { status: 200 }))
    await expect(completed).resolves.toMatchObject({ record: { fileId: 'file-api-shared' } })
  })

  it('aborts the shared upload after its only waiter cancels', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-store-'))
    roots.push(dir)
    const index = new DeepSeekUploadIndex(join(dir, 'index.json'))
    let uploadSignal: AbortSignal | undefined
    const fetchImpl = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      uploadSignal = init?.signal ?? undefined
      return new Promise<Response>((_resolve, reject) => {
        uploadSignal?.addEventListener('abort', () => {
          reject(new Error('upload aborted', { cause: uploadSignal?.reason }))
        }, { once: true })
      })
    }) as typeof fetch
    const store = new DeepSeekFileStore({ index, now: () => NOW, fetch: fetchImpl })
    const controller = new AbortController()
    const upload = store.ensureUploaded(VERSION, CONNECTION, POLICY, controller.signal)
    await vi.waitFor(() => {
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    })

    const reason = new Error('cancel only upload waiter')
    controller.abort(reason)

    await expect(upload).rejects.toBe(reason)
    expect(uploadSignal?.reason).toBe(reason)
  })

  it('normalizes a non-Error cancellation reason', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-store-'))
    roots.push(dir)
    const fetchImpl = vi.fn((_url: string | URL | Request, init?: RequestInit) => (
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new Error('upload aborted', { cause: init.signal?.reason }))
        }, { once: true })
      })
    )) as typeof fetch
    const store = new DeepSeekFileStore({
      index: new DeepSeekUploadIndex(join(dir, 'index.json')),
      now: () => NOW,
      fetch: fetchImpl,
    })
    const controller = new AbortController()
    const upload = store.ensureUploaded(VERSION, CONNECTION, POLICY, controller.signal)
    await vi.waitFor(() => {
      expect(fetchImpl).toHaveBeenCalledOnce()
    })
    controller.abort('cancelled')

    await expect(upload).rejects.toMatchObject({
      message: 'DeepSeek file upload cancelled with a non-Error reason.',
      cause: 'cancelled',
    })
  })

  it('starts a fresh upload while the cancelled transport is settling', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-store-'))
    roots.push(dir)
    const firstResponse = Promise.withResolvers<Response>()
    let requests = 0
    const fetchImpl = vi.fn(() => {
      requests += 1
      if (requests === 1) return firstResponse.promise
      return Promise.resolve(new Response(JSON.stringify({
        id: 'file-api-retry', type: 'file', size_bytes: 3, created_at: new Date(NOW).toISOString(),
        filename: 'dsh-retry.png', mime_type: 'image/png',
      }), { status: 200 }))
    }) as typeof fetch
    const store = new DeepSeekFileStore({
      index: new DeepSeekUploadIndex(join(dir, 'index.json')),
      now: () => NOW,
      fetch: fetchImpl,
    })
    const controller = new AbortController()
    const cancelled = store.ensureUploaded(VERSION, CONNECTION, POLICY, controller.signal)
    await vi.waitFor(() => {
      expect(fetchImpl).toHaveBeenCalledOnce()
    })
    controller.abort(new Error('cancel first'))
    const retried = store.ensureUploaded(VERSION, CONNECTION, POLICY)

    await expect(cancelled).rejects.toThrow('cancel first')
    try {
      await expect(retried).resolves.toMatchObject({ record: { fileId: 'file-api-retry' } })
      expect(requests).toBe(2)
    } finally {
      firstResponse.reject(new Error('cancelled transport closed'))
    }
  })

  it('rejects a request version above the per-image limit before transport', async () => {
    const fetchImpl = vi.fn() as typeof fetch
    const store = new DeepSeekFileStore({ now: () => NOW, fetch: fetchImpl })
    const oversized = { ...VERSION, bytes: MAX_IMAGE_BYTES + 1 }
    await expect(store.ensureUploaded(oversized, CONNECTION, POLICY))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'DeepSeek image exceeds the 32 MiB per-image limit.' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it.each(['throw', 'rejection'])('recovers after a transport %s before receiving a response', async (failure) => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-store-'))
    roots.push(dir)
    const index = new DeepSeekUploadIndex(join(dir, 'index.json'))
    const cause = new TypeError('connection reset')
    const fetchImpl = vi.fn<typeof fetch>(uploadFetch().fetchImpl)
    if (failure === 'throw') fetchImpl.mockImplementationOnce(() => { throw cause })
    else fetchImpl.mockRejectedValueOnce(cause)
    const store = new DeepSeekFileStore({ index, now: () => NOW, fetch: fetchImpl })
    await expect(store.ensureUploaded(VERSION, CONNECTION, POLICY)).rejects.toMatchObject({ code: 'TRANSPORT', cause })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    await expect(stat(index.path)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(store.ensureUploaded(VERSION, CONNECTION, POLICY))
      .resolves.toMatchObject({ record: { fileId: 'file-api-1' }, uploaded: true })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('leaves the index empty after HTTP 204 and reuses the next successful upload', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-store-'))
    roots.push(dir)
    const index = new DeepSeekUploadIndex(join(dir, 'index.json'))
    const fetchImpl = vi.fn<typeof fetch>(uploadFetch().fetchImpl).mockResolvedValueOnce(new Response(null, { status: 204 }))
    const store = new DeepSeekFileStore({ index, now: () => NOW, fetch: fetchImpl })

    const failure = store.ensureUploaded(VERSION, CONNECTION, POLICY)
    await expect(failure).rejects.toBeInstanceOf(LlmError)
    await expect(failure).rejects.toMatchObject({ code: 'INVALID_RESPONSE', failure: { status: 204 } })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const scope = deepSeekFileScope(`${CONNECTION.baseURL}/v1`, JSON.stringify(Object.entries(CONNECTION.headers)))
    const lookup = () => new DeepSeekUploadIndex(index.path).get(scope, VERSION.variantId, NOW, POLICY.refreshMarginSeconds * 1_000)
    await expect(stat(index.path)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(lookup()).resolves.toBeUndefined()
    const recovered = await store.ensureUploaded(VERSION, CONNECTION, POLICY)
    expect(recovered).toMatchObject({ record: { fileId: 'file-api-1', scope }, uploaded: true })
    await expect(lookup()).resolves.toEqual(recovered.record)
    await expect(store.ensureUploaded(VERSION, CONNECTION, POLICY)).resolves.toEqual({ record: recovered.record, uploaded: false })
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'POST'])
  })

  it('rejects an upload response whose byte count differs from the request version', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-store-'))
    roots.push(dir)
    const fetchImpl = vi.fn(() => Promise.resolve(new Response(JSON.stringify({
      id: 'file-api-wrong-size', type: 'file', size_bytes: 2, created_at: new Date(NOW).toISOString(),
      filename: 'dsh-wrong.png', mime_type: 'image/png',
    }), { status: 200 }))) as typeof fetch
    const store = new DeepSeekFileStore({
      index: new DeepSeekUploadIndex(join(dir, 'index.json')),
      now: () => NOW,
      fetch: fetchImpl,
    })
    await expect(store.ensureUploaded(VERSION, CONNECTION, POLICY))
      .rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  })

  it.each([
    ['image/jpeg', 'jpeg'],
    ['image/webp', 'webp'],
    ['image/gif', 'gif'],
  ] as const)('uses the %s filename extension for uploads', async (mediaType, extension) => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-store-'))
    roots.push(dir)
    const remote = uploadFetch()
    const store = new DeepSeekFileStore({
      index: new DeepSeekUploadIndex(join(dir, `${extension}.json`)),
      now: () => NOW,
      fetch: remote.fetchImpl,
    })
    await store.ensureUploaded({ ...VERSION, mediaType }, CONNECTION, POLICY)
    const [url, init] = vi.mocked(remote.fetchImpl).mock.calls[0]!
    const form = await new Request(url, init).formData()
    const file = form.get('file')
    expect(file).toBeInstanceOf(File)
    if (!(file instanceof File)) throw new Error('expected multipart file')
    expect(file.name).toMatch(new RegExp(`\\.${extension}$`, 'u'))
  })

  it('normalizes a non-Error failure from the durable upload index', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-store-'))
    roots.push(dir)
    const index = new DeepSeekUploadIndex(join(dir, 'index.json'))
    vi.spyOn(index, 'get').mockRejectedValue('index unavailable')
    const store = new DeepSeekFileStore({ index, now: () => NOW, fetch: vi.fn() as typeof fetch })

    await expect(store.ensureUploaded(VERSION, CONNECTION, POLICY)).rejects.toMatchObject({
      message: 'DeepSeek file upload failed with a non-Error reason.',
      cause: 'index unavailable',
    })
  })

  it('reuses the local expiry above the refresh margin and uploads again at the margin', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-store-'))
    roots.push(dir)
    const index = new DeepSeekUploadIndex(join(dir, 'index.json'))
    let now = NOW
    const remote = uploadFetch(() => now)
    const store = new DeepSeekFileStore({ index, now: () => now, fetch: remote.fetchImpl })

    await expect(store.ensureUploaded(VERSION, CONNECTION, POLICY))
      .resolves.toMatchObject({ record: { fileId: 'file-api-1' }, uploaded: true })
    now = NOW + (POLICY.expiresAfterSeconds - POLICY.refreshMarginSeconds) * 1_000 - 1
    await expect(store.ensureUploaded(VERSION, CONNECTION, POLICY))
      .resolves.toMatchObject({ record: { fileId: 'file-api-1' }, uploaded: false })
    now += 1
    await expect(store.ensureUploaded(VERSION, CONNECTION, POLICY))
      .resolves.toMatchObject({ record: { fileId: 'file-api-2' }, uploaded: true })

    expect(remote.uploads()).toBe(2)
    expect(vi.mocked(remote.fetchImpl).mock.calls.every(([, init]) => init?.method === 'POST')).toBe(true)
  })

  it('releases an indexed file through DELETE and removes only that mapping', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-store-'))
    roots.push(dir)
    const index = new DeepSeekUploadIndex(join(dir, 'index.json'))
    const remote = uploadFetch()
    const store = new DeepSeekFileStore({ index, now: () => NOW, fetch: remote.fetchImpl })
    await store.ensureUploaded(VERSION, CONNECTION, POLICY)

    await expect(store.release(VERSION, CONNECTION, POLICY)).resolves.toBe(true)
    await expect(store.release(VERSION, CONNECTION, POLICY)).resolves.toBe(false)
    expect(remote.fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('removes a losing upload and keeps the winning durable mapping when duplicate cleanup fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-store-'))
    roots.push(dir)
    const index = new DeepSeekUploadIndex(join(dir, 'index.json'))
    vi.spyOn(index, 'commit').mockResolvedValue({
      accepted: false,
      record: {
        scope: deepSeekFileScope(`${CONNECTION.baseURL}/v1`, JSON.stringify(Object.entries(CONNECTION.headers))),
        attachmentId: VERSION.attachment.attachmentId,
        variantId: VERSION.variantId,
        fileId: DeepSeekFileId('file-api-winner'),
        bytes: 3,
        createdAt: NOW,
        expiresAt: NOW + POLICY.expiresAfterSeconds * 1_000,
      },
    })
    const remote = uploadFetch()
    const fetchImpl = vi.fn((url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'DELETE') return Promise.resolve(new Response('failed', { status: 500 }))
      return remote.fetchImpl(url, init)
    }) as typeof fetch
    const store = new DeepSeekFileStore({ index, now: () => NOW, fetch: fetchImpl })

    await expect(store.ensureUploaded(VERSION, CONNECTION, POLICY)).resolves.toMatchObject({
      record: { fileId: 'file-api-winner' },
      uploaded: false,
    })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('reclaims one owned file after quota rejection and retries the upload once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-store-'))
    roots.push(dir)
    let uploads = 0
    const fetchImpl = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'POST') {
        uploads += 1
        if (uploads === 1) return Promise.resolve(new Response(JSON.stringify({
          error: { message: 'stored file quota exceeded', code: 'file_quota' },
        }), { status: 400 }))
        return Promise.resolve(new Response(JSON.stringify({
          id: 'file-api-recovered', type: 'file', size_bytes: 3, created_at: new Date(NOW).toISOString(),
          filename: 'dsh-recovered.png', mime_type: 'image/png',
        }), { status: 200 }))
      }
      if (init?.method === 'DELETE') {
        return Promise.resolve(new Response(JSON.stringify({
          id: 'file-api-old', type: 'file_deleted',
        }), { status: 200 }))
      }
      expect(new URL(requestUrl(input)).pathname).toBe('/v1/files')
      return Promise.resolve(new Response(JSON.stringify({
        data: [{
          id: 'file-api-old', type: 'file', size_bytes: 3, created_at: new Date(NOW).toISOString(),
          filename: 'dsh-old.png', mime_type: 'image/png',
        }],
        first_id: 'file-api-old', last_id: 'file-api-old', has_more: false,
      }), { status: 200 }))
    }) as typeof fetch
    const store = new DeepSeekFileStore({
      index: new DeepSeekUploadIndex(join(dir, 'index.json')),
      now: () => NOW,
      fetch: fetchImpl,
    })

    await expect(store.ensureUploaded(VERSION, CONNECTION, POLICY)).resolves.toMatchObject({
      record: { fileId: 'file-api-recovered' }, uploaded: true,
    })
    expect(uploads).toBe(2)
  })

  it('preserves a quota error when no harness-owned file can be reclaimed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-store-'))
    roots.push(dir)
    const fetchImpl = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'POST') return Promise.resolve(new Response(JSON.stringify({
        error: { message: 'file count quota exceeded', code: 'file_quota' },
      }), { status: 400 }))
      return Promise.resolve(new Response(JSON.stringify({
        data: [{
          id: 'file-api-foreign', type: 'file', size_bytes: 3, created_at: new Date(NOW).toISOString(),
          filename: 'foreign.png', mime_type: 'image/png',
        }],
        has_more: false,
      }), { status: 200 }))
    }) as typeof fetch
    const store = new DeepSeekFileStore({
      index: new DeepSeekUploadIndex(join(dir, 'index.json')),
      now: () => NOW,
      fetch: fetchImpl,
    })

    await expect(store.ensureUploaded(VERSION, CONNECTION, POLICY)).rejects.toMatchObject({ code: 'FILES_API' })
  })

  it('finishes pagination before deleting cursor files during quota recovery', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-store-'))
    roots.push(dir)
    const deleted = new Set<string>()
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const target = new URL(requestUrl(input))
      if (init?.method === 'DELETE') {
        const id = target.pathname.split('/').at(-1) ?? ''
        deleted.add(id)
        return new Response(JSON.stringify({ id, type: 'file_deleted' }), { status: 200 })
      }
      const after = target.searchParams.get('after_id')
      if (after !== null && deleted.has(after)) throw new Error('deleted cursor cannot be reused')
      const id = after === null ? 'file-api-oldest' : 'file-api-next'
      return new Response(JSON.stringify({
        data: [{
          id,
          type: 'file',
          size_bytes: 3,
          created_at: new Date(NOW).toISOString(),
          filename: `dsh-${id}.png`,
          mime_type: 'image/png',
        }],
        first_id: id,
        last_id: id,
        has_more: after === null,
      }), { status: 200 })
    }) as typeof fetch
    const store = new DeepSeekFileStore({
      index: new DeepSeekUploadIndex(join(dir, 'index.json')),
      now: () => NOW,
      fetch: fetchImpl,
    })

    await expect(store.reclaimOldestOwned(CONNECTION, 2)).resolves.toBe(2)
    expect([...deleted]).toEqual(['file-api-oldest', 'file-api-next'])
  })

  it('stops pagination when a page omits or repeats its cursor', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-store-'))
    roots.push(dir)
    for (const mode of ['missing', 'repeated'] as const) {
      let page = 0
      const fetchImpl = vi.fn((input: string | URL | Request, init?: RequestInit) => {
        if (init?.method === 'DELETE') {
          const id = requestUrl(input).split('/').at(-1)
          return Promise.resolve(new Response(JSON.stringify({ id, type: 'file_deleted' }), { status: 200 }))
        }
        page += 1
        const lastId = mode === 'missing' ? undefined : 'file-api-same'
        return Promise.resolve(new Response(JSON.stringify({
          data: [], has_more: true,
          ...lastId === undefined ? {} : { last_id: lastId },
        }), { status: 200 }))
      }) as typeof fetch
      const store = new DeepSeekFileStore({
        index: new DeepSeekUploadIndex(join(dir, `${mode}.json`)),
        now: () => NOW,
        fetch: fetchImpl,
      })
      await expect(store.reclaimOldestOwned(CONNECTION, 1)).resolves.toBe(0)
      expect(page).toBe(mode === 'missing' ? 1 : 2)
    }
  })

  it('releases every batch and clears the scoped upload index', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-file-store-'))
    roots.push(dir)
    const index = new DeepSeekUploadIndex(join(dir, 'index.json'))
    const store = new DeepSeekFileStore({ index, now: () => NOW, fetch: vi.fn() as typeof fetch })
    const reclaim = vi.spyOn(store, 'reclaimOldestOwned')
      .mockResolvedValueOnce(1_000)
      .mockResolvedValueOnce(2)
    const clear = vi.spyOn(index, 'clear')

    await expect(store.releaseAll(CONNECTION)).resolves.toBe(1_002)
    expect(reclaim).toHaveBeenCalledTimes(2)
    expect(clear).toHaveBeenCalledOnce()
  })
})
