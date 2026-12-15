import { setImmediate } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { UserDocDirectoryId } from '@deepseek-ai/dsh-userdoc'
import { afterEach, expect, it, vi } from 'vitest'
import LocalUserDocStore from '../src/index.ts'
import { LocalUserDocFs } from '../src/local-fs.ts'
import * as documents from '../src/store.ts'
import * as trash from '../src/trash.ts'

vi.mock('@deepseek-ai/dsh-managed-data', () => ({ registerManagedDataPath: vi.fn() }))

afterEach(() => { vi.restoreAllMocks() })

const root = UserDocDirectoryId('')
const listing = { directoryId: root, directories: [], documents: [] }

it.each(['all', 'directory', 'trash', 'directory page', 'trash page'] as const)(
  'starts a fresh %s scan after the final waiter leaves, even while the old scan unwinds',
  async (kind) => {
    const ctx = new Context()
    // Keep filesystem preparation and background maintenance outside the in-memory scans.
    vi.spyOn(LocalUserDocFs.prototype, 'attach').mockImplementation(() => {})
    const engine: object = LocalUserDocFs.prototype
    if (!('ensureReady' in engine) || typeof engine.ensureReady !== 'function') throw new Error('Missing readiness hook')
    vi.spyOn(engine as { ensureReady(): Promise<void> }, 'ensureReady').mockResolvedValue(undefined)
    const store = new LocalUserDocStore(ctx, { uploadRoot: '/synthetic/documents' })
    const old = Promise.withResolvers<undefined>()
    const fresh = Promise.withResolvers<undefined>()
    const signals: (AbortSignal | undefined)[] = []
    async function scan(signal?: AbortSignal): Promise<void> {
      signals.push(signal)
      await (signals.length === 1 ? old : fresh).promise
      signal?.throwIfAborted()
    }
    vi.spyOn(documents, 'listDocFiles').mockImplementation(async (_, signal) => { await scan(signal); return [] })
    vi.spyOn(documents, 'listDocDirectory').mockImplementation(async (_, _id, signal) => { await scan(signal); return listing })
    vi.spyOn(trash, 'listTrash').mockImplementation(async (_, signal) => { await scan(signal); return [] })
    if (kind === 'directory page') {
      vi.spyOn(store, 'listDirectory').mockImplementation(async (_, signal) => { await scan(signal); return listing })
    }
    if (kind === 'trash page') {
      vi.spyOn(store, 'listTrash').mockImplementation(async (signal) => { await scan(signal); return [] })
    }
    const read = {
      all: (signal?: AbortSignal) => store.list(signal),
      directory: (signal?: AbortSignal) => store.listDirectory(root, signal),
      trash: (signal?: AbortSignal) => store.listTrash(signal),
      'directory page': (signal?: AbortSignal) => store.listDirectoryPage(root, {}, signal),
      'trash page': (signal?: AbortSignal) => store.listTrashPage({}, signal),
    }[kind]
    try {
      const first = new AbortController()
      const last = new AbortController()
      const one = read(first.signal)
      const two = read(last.signal)
      await setImmediate()
      expect(signals).toHaveLength(1)
      first.abort()
      await expect(one).rejects.toMatchObject({ name: 'AbortError' })
      expect(signals[0]?.aborted).toBe(false)
      last.abort()
      await expect(two).rejects.toMatchObject({ name: 'AbortError' })
      expect(signals[0]?.aborted).toBe(true)

      const replacement = Promise.allSettled([read()])
      await setImmediate()
      const scansBeforeCleanup = signals.length
      old.resolve(undefined)
      await setImmediate()
      const follower = read()
      await setImmediate()
      fresh.resolve(undefined)
      await follower
      expect(scansBeforeCleanup).toBe(2)
      expect(await replacement).toMatchObject([{ status: 'fulfilled' }])
      expect(signals).toHaveLength(2)
    } finally {
      old.resolve(undefined)
      fresh.resolve(undefined)
      await ctx.fiber.dispose()
    }
  },
)
