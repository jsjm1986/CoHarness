/** The attachment entry validates its messages and leaves external Chromium open. */

import type { MessagePort } from 'node:worker_threads'
import { afterEach, expect, it, vi } from 'vitest'
import type { NativeBrowserConfig } from '../src/native.ts'
import { answer, request } from '../src/worker-rpc.ts'

const transport = vi.hoisted(() => ({ port: null as MessagePort | null, data: {} as unknown }))
vi.mock('node:worker_threads', async importActual => ({
  ...await importActual<typeof import('node:worker_threads')>(),
  get parentPort() { return transport.port },
  get workerData() { return transport.data },
}))
vi.mock('playwright-core', async () => import('./fixtures/cdp.ts'))
vi.mock('@browserbasehq/stagehand', async importActual => ({
  ...await import('./fixtures/stagehand.ts'),
  ClientLLMSchema: (await importActual<typeof import('@browserbasehq/stagehand')>()).ClientLLMSchema,
}))

let peer: MessagePort | undefined
afterEach(() => { transport.port?.close(); peer?.close(); transport.port = null; peer = undefined })

async function prepare(connection: Pick<NativeBrowserConfig, 'mode' | 'cdpEndpoint' | 'extensionId' | 'executablePath'> = { mode: 'attach', cdpEndpoint: 'http://fixture' }) {
  vi.resetModules()
  const { MessageChannel } = await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads')
  const channel = new MessageChannel()
  transport.port = channel.port1
  peer = channel.port2
  transport.data = { model: { provider: 'browser-fixture', model: 'browser-model' }, ...connection, headless: true, operationTimeoutMs: 30000, shutdownGraceMs: 5000 }
  const { fixture, resetFixture } = await import('@browserbasehq/stagehand') as unknown as typeof import('./fixtures/stagehand.ts')
  resetFixture()
  return { fixture, peer }
}

it('dispatches browser arguments using the independently configured native model', async () => {
  const { fixture, peer } = await prepare()
  peer.on('message', (raw: unknown) => { void answer(raw, async () => ({ role: 'assistant', outputFormat: 'text', content: { type: 'text', text: '{"extraction":"Fixture heading"}' } })) })
  await import('../src/worker.ts')
  await request(peer, 'ready')
  expect(await request(peer, 'navigate', { url: 'https://fixture.example' })).toMatchObject({ content: [{ type: 'text' }] })
  expect(await request(peer, 'extract', { instruction: 'Read the heading' })).toMatchObject({ content: [{ type: 'text' }] })
  await expect(request(peer, 'navigate', { url: 'invalid' })).rejects.toThrow()
  await expect(request(peer, 'unavailable')).rejects.toThrow()
  await request(peer, 'close')
  expect(fixture.models).toHaveLength(1)
  expect(typeof fixture.models[0]?.generate).toBe('function')
  expect(fixture.browsers[0]?.stagehandClosed).toBe(true)
  expect(fixture.browsers[0]?.closed).toBe(false)
})

it('reports initialization failure without closing an external browser', async () => {
  const { fixture, peer } = await prepare()
  fixture.createError = new Error('Fixture extension unavailable')
  await import('../src/worker.ts')
  await expect(request(peer, 'ready')).rejects.toThrow('Fixture extension unavailable')
  expect(fixture.browsers[0]?.closed).toBe(false)
})

it('checks the configured extension ID before the SDK discovers the runtime', async () => {
  const { fixture, peer } = await prepare({ mode: 'attach', cdpEndpoint: 'http://fixture', extensionId: 'fixture-extension' })
  await import('../src/worker.ts')
  await request(peer, 'ready')
  expect(fixture.browsers[0]?.options).toEqual({ cdpUrl: 'http://fixture' })
  await request(peer, 'close')
})

it('rejects a mismatched extension ID before connecting Stagehand', async () => {
  const { fixture, peer } = await prepare({ mode: 'attach', cdpEndpoint: 'http://fixture', extensionId: 'different-extension' })
  await import('../src/worker.ts')
  await expect(request(peer, 'ready')).rejects.toThrow('extensionId')
  expect(fixture.browsers).toHaveLength(0)
})

it('requires the host to supply the endpoint of a launched browser', async () => {
  const { fixture, peer } = await prepare({ mode: 'launch', executablePath: '/fixture/chromium' })
  await import('../src/worker.ts')
  await expect(request(peer, 'ready')).rejects.toThrow(/expected string/i)
  expect(fixture.browsers).toHaveLength(0)
})

it('reports a missing reply port and stops the worker', async () => {
  const { peer } = await prepare()
  await import('../src/worker.ts')
  await request(peer, 'ready')
  const stopped = Promise.withResolvers<number>()
  const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.stubGlobal('process', { ...process, exit: stopped.resolve })
  try {
    peer.postMessage({ method: 'close', args: undefined })
    expect(await stopped.promise).toBe(1)
    expect(diagnostic).toHaveBeenCalledWith('Stagehand Worker protocol failed:', expect.objectContaining({ name: 'ZodError' }))
  } finally {
    vi.unstubAllGlobals()
    diagnostic.mockRestore()
  }
})

it('rejects startup outside a Worker', async () => {
  vi.resetModules()
  await expect(import('../src/worker.ts')).rejects.toThrow('requires a Worker parent')
})
