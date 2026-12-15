/** Bundle publication retries with in-memory artifact metadata and a manual poll clock. */
import { Context } from '@deepseek-ai/cordis'
import type { ClientModuleRegistry } from '@deepseek-ai/dsh-client-modules'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { expect, it, vi } from 'vitest'
import { apply, Config, inject } from '../src/index.ts'

const stat = vi.hoisted(() => vi.fn())
vi.mock('node:fs', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs')>(),
  statSync: stat,
}))

it.each(['EIO', 'ENOENT'])('retries a failed bundle read (%s) on the poll clock until published', async (code) => {
  const baseline = { path: 'client.js', mtimeMs: 1, ctimeMs: 1, size: 10 }
  stat.mockReturnValue(baseline)
  const fail = () => { throw Object.assign(new Error('temporary read error'), { code }) }
  const rebuilt = vi.fn<ClientModuleRegistry['rebuilt']>()
    .mockImplementationOnce(fail)
    .mockImplementationOnce(fail)
    .mockReturnValue('r2')
  const modules: Pick<ClientModuleRegistry, 'graph' | 'artifactBaseline' | 'rebuilt' | 'onGraphChanged' | 'onRebuilt'> = {
    graph: () => ({ rev: 'r1', entries: [{ id: 'demo', rev: 'r1', url: 'client.js' }], batches: [] }),
    artifactBaseline: () => baseline,
    rebuilt,
    onGraphChanged: () => () => {},
    onRebuilt: () => () => {},
  }
  const routes: Pick<WebServer, 'register'> = { register: () => () => {} }
  const ctx = new Context()
  ctx.provide('clientModules', modules as ClientModuleRegistry)
  ctx.provide('webServer', routes as WebServer)
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const pollIntervalMs = 20
  const fiber = ctx.plugin({ apply, Config, inject }, { pollIntervalMs })
  try {
    await fiber.await()
    const warn = vi.spyOn(fiber.ctx.logger, 'warn').mockImplementation(() => {})
    expect(rebuilt).not.toHaveBeenCalled()
    stat.mockReturnValue({ ...baseline, mtimeMs: 2 })
    for (const attempts of [1, 2, 3]) {
      vi.advanceTimersByTime(pollIntervalMs)
      expect(rebuilt).toHaveBeenCalledTimes(attempts)
    }
    vi.advanceTimersByTime(3 * pollIntervalMs)
    expect(rebuilt).toHaveBeenCalledTimes(3)
    expect(warn).toHaveBeenCalledTimes(code === 'ENOENT' ? 0 : 1)
    // A missing registry entry cannot acknowledge the candidate generation.
    rebuilt.mockReturnValueOnce(undefined)
    stat.mockReturnValue({ ...baseline, mtimeMs: 3 })
    vi.advanceTimersByTime(pollIntervalMs)
    expect(rebuilt).toHaveBeenCalledTimes(4)
    vi.advanceTimersByTime(2 * pollIntervalMs)
    expect(rebuilt).toHaveBeenCalledTimes(5)
  } finally {
    await fiber.dispose()
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
})
