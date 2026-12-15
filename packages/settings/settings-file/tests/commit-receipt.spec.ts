/** In-memory receipts for independent settings writes and writer cleanup. */
import { Context } from '@deepseek-ai/cordis'
import { settingsNamespace } from '@deepseek-ai/dsh-settings'
import z from '@deepseek-ai/schemastery'
import { expect, it, onTestFinished, vi } from 'vitest'
import { FileSettingsProvider } from '../src/index.ts'

const store = vi.hoisted(() => ({
  read: vi.fn(async () => '{}'),
  write: vi.fn(async (_path: string, _text: string) => {}),
  release: vi.fn(async () => {}),
}))
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  readFile: store.read,
  mkdir: vi.fn(),
}))
vi.mock('@deepseek-ai/dsh-managed-data', () => ({ registerManagedDataPath: vi.fn() }))
vi.mock('@deepseek-ai/dsh-atomic-write', () => ({
  writeFileAtomic: store.write,
  async withFileLock<T>(_path: string, operation: () => Promise<T>): Promise<T> {
    const result = await operation()
    await store.release()
    return result
  },
}))

async function fixture(authorizeWrite?: () => Promise<void>) {
  vi.clearAllMocks()
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(FileSettingsProvider, { path: '/synthetic/settings.json', watch: false }).await()
  const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
  onTestFinished(() => { warn.mockRestore() })
  const scope = ctx.settings.register(settingsNamespace('display'), z.object({ width: z.number().default(50) }),
    authorizeWrite ? { authorizeWrite } : {})
  return { scope, warn }
}

it('acknowledges a committed setting and reports a later cleanup failure separately', async () => {
  const { scope, warn } = await fixture()
  const error = new Error('cleanup unavailable')
  store.release.mockRejectedValueOnce(error)
  await expect(scope.update({ width: 80 })).resolves.toBeUndefined()
  expect(scope.get()).toEqual({ width: 80 })
  expect(store.write).toHaveBeenCalledTimes(1)
  expect(JSON.parse(store.write.mock.calls[0]![1])).toEqual({ display: { width: 80 } })
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('saved'), error)
})

it('propagates a write rejection without claiming a committed setting', async () => {
  const { scope, warn } = await fixture()
  const error = new Error('save rejected')
  store.write.mockRejectedValueOnce(error)
  await expect(scope.update({ width: 80 })).rejects.toBe(error)
  expect(scope.get()).toEqual({ width: 50 })
  expect(warn).not.toHaveBeenCalled()
})

it('stops before authorization when the preparation phase cannot release its lock', async () => {
  const authorize = vi.fn(async () => {})
  const { scope, warn } = await fixture(authorize)
  const error = new Error('preparation cleanup unavailable')
  store.release.mockRejectedValueOnce(error)
  await expect(scope.update({ width: 80 })).rejects.toBe(error)
  expect(authorize).not.toHaveBeenCalled()
  expect(store.write).not.toHaveBeenCalled()
  expect(warn).not.toHaveBeenCalled()
})
