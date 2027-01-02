import { afterEach, expect, it, vi } from 'vitest'
import { createBrowserIdentityFence } from '../src/client/identity-fence.ts'
import { WebApiClient } from '../src/client/web-api-client.ts'

const scope = 'a'.repeat(64)
const origin = 'https://rescue.example.test'
const path = '/api/session.prompt?interactions=answer'
const attemptHeader = 'x-dsh-rescue-attempt'
const rejectionHeader = 'x-dsh-rescue-not-dispatched'

class Browser extends WebApiClient {
  send(url: string) {
    return this.doFetch(new URL(url, origin), { method: 'POST', headers: { 'content-type': 'application/json' } })
  }
}

afterEach(() => { vi.unstubAllGlobals() })

function setup() {
  vi.stubGlobal('location', new URL(origin))
  vi.stubGlobal('__DSH_RESCUE_RECEIPTS__', scope)
  const requests: Headers[] = []
  const reply = { echo: true, attempt: '', status: 403, redirected: false, otherUrl: false }
  vi.stubGlobal('fetch', (url: URL, init: RequestInit) => {
    const headers = new Headers(init.headers)
    requests.push(headers)
    const value = reply.echo ? headers.get(attemptHeader) : reply.attempt
    const response = new Response(null, { status: reply.status, headers: value ? { [rejectionHeader]: value } : {} })
    Object.defineProperties(response, {
      url: { value: reply.otherUrl ? origin + '/other' : url.href },
      redirected: { value: reply.redirected },
    })
    return Promise.resolve(response)
  })
  return { client: new Browser(), requests, reply }
}

it('recognizes only the same unredirected prompt attempt refused by the rescue Host', async () => {
  const { client, requests, reply } = setup()
  await expect(client.send(path)).rejects.toMatchObject({
    name: 'ApiTransportError', status: 403, code: 'access-revoked', rescuePromptNotDispatched: true,
  })
  const attempt = requests[0]!.get(attemptHeader)
  expect(attempt).toMatch(/^[a-f0-9-]{36}$/u)
  expect(requests[0]!.get('content-type')).toBe('application/json')
  expect(requests[0]!.get('x-dsh-rescue-receipts')).toBe(scope)
  reply.echo = false
  reply.attempt = attempt!
  expect((await client.send(path)).status).toBe(403)
  expect(requests[1]!.get(attemptHeader)).not.toBe(attempt)
  reply.attempt = ''
  expect((await client.send(path)).status).toBe(403)
  reply.echo = true
  reply.redirected = true
  expect((await client.send(path)).status).toBe(403)
  reply.redirected = false
  reply.otherUrl = true
  expect((await client.send(path)).status).toBe(403)
  reply.otherUrl = false
  reply.status = 401
  expect((await client.send(path)).status).toBe(401)
})

it('keeps status probes, other origins and ordinary Web requests outside the refusal protocol', async () => {
  const { client, requests } = setup()
  await client.send('/api/session.promptStatus')
  await client.send('https://other.example.test' + path)
  await client.send('/api/session.prompt.extra')
  vi.stubGlobal('__DSH_RESCUE_RECEIPTS__', undefined)
  await client.send(path)
  expect(requests.map(h => h.get(attemptHeader))).toEqual([null, null, null, null])
  expect(requests.map(h => h.get('x-dsh-rescue-receipts'))).toEqual([scope, null, null, null])
})

it('accepts the default personal URL pinned by the identity fence and rejects scoped responses', async () => {
  const { client } = setup()
  const reload = vi.fn()
  const fence = createBrowserIdentityFence(globalThis.fetch, origin, reload)
  vi.stubGlobal('fetch', fence.fetch)
  try {
    fence.setRuntimeTarget({ kind: 'personal' })
    await expect(client.send(path)).rejects.toMatchObject({ status: 403, rescuePromptNotDispatched: true })
    for (const selector of ['dshTarget=project:1', 'dshRuntime=remote', 'dshNode=other', 'dshShare=shared']) {
      expect((await client.send(path + '&' + selector)).status).toBe(403)
    }
    expect(reload).not.toHaveBeenCalled()
  } finally { fence.dispose() }
})

it('refuses to infer non-dispatch for a different target selected by the document', async () => {
  const { client } = setup()
  const fence = createBrowserIdentityFence(globalThis.fetch, origin, vi.fn())
  vi.stubGlobal('fetch', fence.fetch)
  try {
    fence.setRuntimeTarget({ kind: 'project', projectId: 7 })
    expect((await client.send(path)).status).toBe(403)
  } finally { fence.dispose() }
})
