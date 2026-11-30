// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.doUnmock('../src/app.ts')
  vi.resetModules()
  document.body.replaceChildren()
})

it('aborts the early bootstrap request and shows a reload message when the application chunk fails', async () => {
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
  vi.doMock('../src/app.ts', () => { throw new Error('application chunk unavailable') })
  await import('../src/main.ts')
  await vi.waitFor(() => {
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Reload this page')
    expect(signal?.aborted).toBe(true)
  })
})
