/** Dispatcher initialization must succeed before process proxy state changes. */
import { expect, it, vi } from 'vitest'
import { installProxyFromEnvironment, proxyEnvironmentForChild } from '../src/index.ts'

vi.mock('undici', async importOriginal => ({
  ...await importOriginal<typeof import('undici')>(),
  Agent: vi.fn(function () { throw new Error('dispatcher unavailable') }),
}))

it('preserves the process environment when the dispatcher cannot be created', async () => {
  const initial = process.env.HTTP_PROXY
  const lookup = { get: (name: string) => name === 'HTTP_PROXY' ? { value: 'http://localhost:18080' } : undefined }
  await expect(installProxyFromEnvironment(lookup, () => {})).rejects.toThrow('dispatcher unavailable')
  expect(process.env.HTTP_PROXY).toBe(initial)
  expect(proxyEnvironmentForChild()).toEqual({})
})
