// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.doUnmock('../src/app.ts')
  vi.doUnmock('../src/native-push.ts')
  vi.doUnmock('@deepseek-ai/dsh-client-web/boot')
  vi.resetModules()
  document.body.replaceChildren()
})

it.each(['chunk', 'shell'] as const)('aborts the early bootstrap and offers reload on %s failure', async (failure) => {
  document.body.innerHTML = '<div id="root"></div><script id="dsh-runtime-bootstrap" type="application/json"></script>'
  document.getElementById('dsh-runtime-bootstrap')!.textContent = JSON.stringify({ version: 1, principalId: 3, scope: 'personal',
    runtimeId: '10000000-0000-4000-8000-000000000001', nodeId: '20000000-0000-4000-8000-000000000001', nodeName: 'node', language: 'en' })
  let signal: AbortSignal | null | undefined
  vi.stubGlobal('fetch', vi.fn((_url: URL, init: RequestInit) => {
    signal = init.signal
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener('abort', () => { reject(new Error('cancelled')) }, { once: true })
    })
  }))
  vi.spyOn(console, 'error').mockImplementation(() => {})
  if (failure === 'chunk') vi.doMock('../src/app.ts', () => { throw new Error('application chunk unavailable') })
  else vi.doMock('@deepseek-ai/dsh-client-web/boot', () => ({
    AppWebEntry: class { async run() { throw new Error('shell did not start') } },
  }))
  await import('../src/main.ts')
  await vi.waitFor(() => {
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Reload this page')
    expect(signal?.aborted).toBe(true)
  })
})

it('preserves the mounted application when native push registration fails', async () => {
  document.body.innerHTML = '<div id="root"></div>'
  const failure = new Error('push unavailable')
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.doMock('@deepseek-ai/dsh-client-web/boot', () => ({
    AppWebEntry: class {
      constructor(private readonly root: HTMLElement) {}
      async run() { this.root.textContent = 'Ready' }
    },
  }))
  vi.doMock('../src/native-push.ts', () => ({ setupNativePush: async () => { throw failure } }))
  await import('../src/main.ts')
  await vi.waitFor(() => { expect(report).toHaveBeenCalledWith(failure) })
  expect(document.getElementById('root')?.textContent).toBe('Ready')
  expect(document.querySelector('[role="alert"]')).toBeNull()
})
