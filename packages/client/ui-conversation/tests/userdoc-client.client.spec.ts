// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { UserDocServiceUnavailableError, UserDocHttpError, createUserDocClient } from '../src/client/userdoc-client.ts'

describe('conversation user-document client errors', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('addresses each list, removal, transfer and content request once', async () => {
    const fetch = vi.fn(async () => new Response('{}'))
    vi.stubGlobal('fetch', fetch)
    const address = vi.fn((url: string) => new URL(url, 'https://reader.example').href)
    const client = createUserDocClient(address)
    await client.list()
    await client.remove('doc' as never)
    await client.transfer({ version: 1, source: { kind: 'personal' }, target: { kind: 'personal' }, documents: [] })
    expect(client.contentUrl('doc' as never)).toBe('https://reader.example/api/documents/content?id=doc')
    expect(address.mock.calls.map(([url]) => url)).toEqual([
      '/api/documents', '/api/documents?id=doc', '/api/documents/transfer', '/api/documents/content?id=doc',
    ])
  })

  it('binds resumable HTTP and chunk URLs to the same captured upload root', async () => {
    const helper = await import('@deepseek-ai/dsh-client-userdoc-upload')
    const upload = vi.spyOn(helper, 'resumableUpload').mockRejectedValue(new Error('fixture complete'))
    try {
      const address = vi.fn((path: string) => `https://gateway.example/proxy${path}?owner=reader`)
      const client = createUserDocClient(address)
      await expect(client.upload(new File(['report'], 'report.txt'))).rejects.toThrow('fixture complete')
      const options = upload.mock.calls[0]?.[4]
      expect(address).toHaveBeenCalledWith('/api/documents/uploads')
      expect(options).toMatchObject({ root: 'https://gateway.example/proxy/api/documents', query: '?owner=reader' })
      expect(address).toHaveBeenCalledTimes(1)
    } finally { upload.mockRestore() }
  })

  it('routes scoped Gateway composer uploads through the transfer upload endpoint', async () => {
    const helper = await import('@deepseek-ai/dsh-client-userdoc-upload')
    const upload = vi.spyOn(helper, 'resumableUpload').mockRejectedValue(new Error('fixture complete'))
    try {
      const address = vi.fn((path: string) => (
        path.startsWith('/api/documents/uploads')
          ? '/api/documents/transfer/uploads?scope=project%3A35'
          : '/api/documents/scope?scope=project%3A35'
      ))
      const client = createUserDocClient(address)
      await expect(client.upload(new File(['report'], 'report.txt'))).rejects.toThrow('fixture complete')
      expect(address).toHaveBeenCalledWith('/api/documents/uploads')
      expect(upload.mock.calls[0]?.[4]).toMatchObject({
        root: '/api/documents/transfer',
        query: '?scope=project%3A35',
        resumeNamespace: '/api/documents/transfer?scope=project%3A35',
      })
    } finally { upload.mockRestore() }
  })

  it('preserves structured runtime status codes instead of falling back to a generic error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 503,
      text: async () => JSON.stringify({ error: 'instance-starting' }),
    })))
    await expect(createUserDocClient().list()).rejects.toMatchObject({
      name: 'UserDocHttpError',
      code: 'INSTANCE_STARTING',
      message: 'The document runtime is starting. Retry shortly.',
    })
  })

  it('keeps an unstructured response bounded and readable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 500,
      text: async () => 'x'.repeat(1000),
    })))
    let error: unknown
    try {
      await createUserDocClient().list()
    } catch (cause: unknown) {
      error = cause
    }
    expect(error).toBeInstanceOf(UserDocHttpError)
    if (!(error instanceof UserDocHttpError)) throw new Error('expected a bounded document error')
    expect(error.message).toHaveLength(240)
  })

  it('keeps a missing document route as an unavailable service', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, text: async () => '{}' })))
    await expect(createUserDocClient().list()).rejects.toBeInstanceOf(UserDocServiceUnavailableError)
  })
})
