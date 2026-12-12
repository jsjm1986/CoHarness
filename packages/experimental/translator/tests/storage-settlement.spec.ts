/** Accepted writes retain translation admission after a consumer's cancellation race settles. */
import type { Context } from '@deepseek-ai/cordis'
import { pluginRecordOf } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TranslationError } from '../src/error.ts'
import { TranslationStorage } from '../src/storage.ts'
import type { TranslationIdentity } from '../src/types.ts'
import { releaseStorageFixtures, storageFixture } from './storage-fixture.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  await releaseStorageFixtures(cleanups)
})
const identity: TranslationIdentity = { provider: 'bing', text: 'source', sourceLanguage: 'auto', targetLanguage: 'zh', recipe: 'fixture' }

it('releases remaining resources in reverse order when a disposer fails', async () => {
  const order: string[] = []
  const error = new Error('service teardown failed')
  cleanups.push(async () => { order.push('directory') }, async () => { order.push('listener') },
    async () => { order.push('service'); throw error })
  await expect(releaseStorageFixtures(cleanups)).rejects.toMatchObject({ errors: [error] })
  expect(order).toEqual(['service', 'listener', 'directory'])
  expect(cleanups).toHaveLength(0)
})

describe('accepted translation write settlement', () => {
  it.each([1, 2])('requires a participating durability listener for write %i before publishing success', async (missing) => {
    const b = await storageFixture(cleanups), original = await b.createSession(), storage = new TranslationStorage(b.ctx)
    const flush = b.ctx.sessions.flush.bind(b.ctx.sessions)
    let checkpoint = 0
    vi.spyOn(b.ctx.sessions, 'flush').mockImplementation(async (session) => {
      await flush(session)
      return ++checkpoint < missing
    })
    const dispatch = vi.fn(() => 'translated')
    const translate = () => storage.run(original.id, identity, new AbortController().signal, async (log) => {
      const seq = await log.request(identity)
      const text = dispatch()
      await log.result(seq, text)
      return text
    })
    await expect(translate()).rejects.toMatchObject({ code: 'TRANSLATION_STORAGE_ERROR' })
    await expect(translate()).rejects.toMatchObject({ code: 'TRANSLATION_STORAGE_ERROR' })
    expect(dispatch).toHaveBeenCalledTimes(missing - 1)
  })

  it.each([false, true])('holds identical admission until the accepted result write settles (reject=%s)', async (rejectWrite) => {
    const b = await storageFixture(cleanups), original = await b.createSession(), storage = new TranslationStorage(b.ctx)
    const entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
    const deadline = Promise.withResolvers<never>()
    const stopped = new TranslationError('TRANSLATION_TIMEOUT', 'consumer deadline'), writeFailure = new Error('verification unavailable')
    const flush = b.ctx.sessions.flush.bind(b.ctx.sessions)
    let flushes = 0
    vi.spyOn(b.ctx.sessions, 'flush').mockImplementation(async (session) => {
      const flushed = await flush(session)
      if (++flushes === 2) {
        entered.resolve(undefined); await release.promise
        if (rejectWrite) throw writeFailure
      }
      return flushed
    })
    const opened = vi.spyOn(b.ctx.sessionPersistence, 'open')
    const writes: { settled?: Promise<unknown> } = {}
    const first = storage.run(original.id, identity, new AbortController().signal, async (log) => {
      const seq = await log.request(identity), writing = log.result(seq, 'Saved translation')
      writes.settled = writing.catch((error: unknown) => error)
      return await Promise.race([writing.then(() => 'Saved translation'), deadline.promise])
    })
    const rejected = expect(first).rejects.toMatchObject({ code: 'TRANSLATION_TIMEOUT' })
    const pending: Promise<unknown>[] = [first]
    try {
      await entered.promise
      deadline.reject(stopped)
      await rejected
      let retrySettled = false
      const dispatch = vi.fn(async () => 'Unexpected second provider call')
      const retrySignal = new AbortController().signal
      const retry = storage.run(original.id, identity, retrySignal, dispatch)
      pending.push(retry)
      void retry.then(() => { retrySettled = true }, () => { retrySettled = true })
      const otherIdentity = { ...identity, text: 'other source' }
      expect(await storage.run(original.id, otherIdentity, new AbortController().signal, async (log) => {
        const seq = await log.request(otherIdentity)
        await log.result(seq, 'Other translation')
        return 'Other translation'
      })).toBe('Other translation')
      expect(opened.mock.calls.some(([, , options]) => options?.signal === retrySignal)).toBe(false)
      expect(retrySettled).toBe(false)
      release.resolve(undefined)
      expect(await retry).toBe('Saved translation')
      expect(dispatch).not.toHaveBeenCalled()
      expect(await writes.settled).toEqual(rejectWrite ? expect.objectContaining({ code: 'TRANSLATION_STORAGE_ERROR' }) : undefined)
      expect((await b.readEvents(original.id)).filter(event => pluginRecordOf(event)?.type === 'plugin:translator/result')).toHaveLength(2)
    } finally {
      release.resolve(undefined)
      await Promise.allSettled(pending)
      await writes.settled
    }
  })

  it('keeps storage disposal pending until a write outliving its consumer settles', async () => {
    const b = await storageFixture(cleanups), original = await b.createSession()
    let storage: TranslationStorage | undefined
    const owner = b.ctx.plugin({ apply(ctx: Context) { storage = new TranslationStorage(ctx) } })
    await owner.await()
    if (storage === undefined) throw new Error('Storage owner did not activate')
    const entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
    const deadline = Promise.withResolvers<never>()
    const flush = b.ctx.sessions.flush.bind(b.ctx.sessions)
    let flushes = 0
    vi.spyOn(b.ctx.sessions, 'flush').mockImplementation(async (session) => {
      const flushed = await flush(session)
      if (++flushes === 2) { entered.resolve(undefined); await release.promise }
      return flushed
    })
    const first = storage.run(original.id, identity, new AbortController().signal, async (log) => {
      const seq = await log.request(identity)
      return await Promise.race([log.result(seq, 'Saved translation').then(() => 'Saved translation'), deadline.promise])
    })
    const rejected = expect(first).rejects.toMatchObject({ code: 'TRANSLATION_TIMEOUT' })
    let disposing: Promise<void> | undefined
    try {
      await entered.promise
      deadline.reject(new TranslationError('TRANSLATION_TIMEOUT', 'consumer deadline'))
      await rejected
      let disposed = false
      disposing = owner.dispose().then(() => { disposed = true })
      await b.readEvents(original.id)
      expect(disposed).toBe(false)
      release.resolve(undefined)
      await disposing
      expect(disposed).toBe(true)
    } finally {
      release.resolve(undefined)
      await Promise.allSettled([first, disposing])
    }
  })
})
