/** Availability, voices, planning, segment synthesis, and the audition through the read-aloud Remote methods. */
import { Context } from '@deepseek-ai/cordis'
import type { MessageId } from '@deepseek-ai/dsh-llm/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import TextToSpeech, { SpeechSynthesisError } from '@deepseek-ai/dsh-experimental-text-to-speech'
import type { SynthesisAvailability, SynthesisProvider, SynthesisProviderId } from '@deepseek-ai/dsh-experimental-text-to-speech/types'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, expect, it, vi } from 'vitest'
import ReadAloudController from '../src/index.ts'
import type { ReadAloudStatus } from '../src/types.ts'
import { logHandle, prompt, reply } from './log-double.ts'

const roots: Context[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => root.fiber.dispose())) })

const providerId = 'tone' as SynthesisProviderId
const never = new AbortController().signal
const stored = 'stored' as SessionId, live = 'live' as SessionId
const first = 'm-first' as MessageId
/** Two sentences of 3.5 s each: with a 3 s target they are two segments, and the line break between them is in neither. */
const MARKDOWN = '**第一句**话在这里说完整了十五个字。\n\n```sh\nskip me\n```\n\n第二句话也在这里说完整了十五个字。'
const SEGMENTS = [{ start: 0, end: 16 }, { start: 17, end: 34 }]

interface Options {
  readonly provider?: Partial<SynthesisProvider>
  readonly registered?: boolean
  /** Saved voice preference. */
  readonly voice?: string
}

function fixture(options: Options = {}) {
  const ctx = new Context(); roots.push(ctx)
  const tts = new TextToSpeech(ctx, TextToSpeech.Config({
    defaultProvider: providerId, ...options.voice === undefined ? {} : { voice: options.voice },
  }))
  const spoken: string[] = []
  const voices: string[] = []
  const provider: SynthesisProvider = {
    info: {
      id: providerId, name: 'Tone', location: 'host-local', audio: { encoding: 'pcm-s16le', sampleRate: 1000 }, maxCharacters: 1000,
      voices: ['low', 'high'],
    },
    async* synthesize(input) {
      spoken.push(input.text)
      voices.push(input.voice)
      // 1000 bytes in uneven chunks: at 1000 samples per second a frame is 400 bytes.
      const audio = Uint8Array.from({ length: 1000 }, (_unused, index) => index % 251)
      yield audio.subarray(0, 333)
      yield audio.subarray(333)
    },
    ...options.provider,
  }
  if (options.registered !== false) tts.register(provider)
  const events = [prompt(0), reply(1, first, MARKDOWN), prompt(2), reply(3, 'm-code', '```ts\nconst a = 1\n```')]
  const opened: ReturnType<typeof logHandle>[] = []
  const flushed: string[] = []
  ctx.provide('sessions', {
    get: (id: SessionId) => id === live ? { id, seq: events.length } : undefined,
    flush: async (session: { id: string }) => { flushed.push(session.id); return true },
  } as never)
  ctx.provide('sessionPersistence', {
    stat: async (id: SessionId) => id === stored ? { eventCount: events.length } : undefined,
    open: async () => { const log = logHandle(events); opened.push(log); return log.handle },
  } as never)
  const api = new ReadAloudController(ctx, { segmentSeconds: 3, dispatchBelowSeconds: 2 })
  return { api, tts, spoken, voices, opened, flushed }
}

async function frames(audio: AsyncIterable<{ pcm: string }>): Promise<Uint8Array[]> {
  const out: Uint8Array[] = []
  for await (const frame of audio) out.push(new Uint8Array(Buffer.from(frame.pcm, 'base64')))
  return out
}

it('follows availability as one state with the provider\'s voices and reports each change once', async () => {
  let availability: SynthesisAvailability = { phase: 'unavailable', reason: 'sign-in-required' }
  const listeners = new Set<() => void>()
  const change = (next: SynthesisAvailability): void => { availability = next; for (const listener of listeners) listener() }
  const { api, tts } = fixture({ registered: false })
  const stop = new AbortController()
  const statuses: ReadAloudStatus[] = []
  const seen: ReadAloudStatus['state'][] = []
  const following = (async () => {
    for await (const status of api.follow(stop.signal)) { statuses.push(status); seen.push(status.state) }
  })()
  await expect.poll(() => seen).toEqual(['unavailable'])
  expect(statuses[0]).toEqual({ state: 'unavailable' })
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  tts.register({
    info: {
      id: providerId, name: 'Tone', location: 'cloud', audio: { encoding: 'pcm-s16le', sampleRate: 1000 }, maxCharacters: 10,
      voices: ['solo'],
    },
    availability: { snapshot: () => availability, subscribe },
    async* synthesize() { /* Availability only. */ },
  })
  await expect.poll(() => seen).toEqual(['unavailable', 'sign-in-required'])
  expect(statuses[1]).toEqual({ state: 'sign-in-required', synthesis: {
    voices: ['solo'], voice: 'solo', sampleRate: 1000, cloud: { providerId, destination: 'Tone' },
  } })
  change({ phase: 'unavailable', reason: 'sign-in-required' })
  change({ phase: 'ready' })
  await expect.poll(() => seen).toEqual(['unavailable', 'sign-in-required', 'ready'])
  change({ phase: 'failed', message: 'settings' })
  await expect.poll(() => seen).toEqual(['unavailable', 'sign-in-required', 'ready', 'unavailable'])
  // A second failure is a new snapshot with the same state, which is not reported again.
  change({ phase: 'failed', message: 'still failing' })
  await new Promise<void>((resolve) => { setImmediate(resolve) })
  change({ phase: 'ready' })
  await expect.poll(() => seen).toEqual(['unavailable', 'sign-in-required', 'ready', 'unavailable', 'ready'])
  stop.abort()
  await following
})

it('plans a stored reply from its readable text and closes the log it read', async () => {
  const { api, opened, flushed } = fixture()
  expect(await api.plan({ sessionId: stored, messageId: first }, never))
    .toEqual({ seq: 1, segments: SEGMENTS, dispatchBelowMs: 2000, sampleRate: 1000, voice: 'low' })
  expect(flushed).toEqual([])
  expect(opened.map(log => log.state.closed)).toEqual([true])
  expect(await api.plan({ sessionId: stored, messageId: 'm-code' as MessageId }, never)).toMatchObject({ seq: 3, segments: [] })
  // The plan fixes the voice that is saved when it is made.
  expect(await fixture({ voice: 'high' }).api.plan({ sessionId: stored, messageId: first }, never)).toMatchObject({ voice: 'high' })
})

it('flushes a live Session before reading and uses its log length', async () => {
  const { api, opened, flushed } = fixture()
  expect(await api.plan({ sessionId: live, messageId: first }, never)).toMatchObject({ seq: 1, segments: SEGMENTS })
  expect(flushed).toEqual([live])
  expect(opened[0]!.reads).toEqual([{ offset: 0, length: 4 }])
})

it('refuses a plan for an unknown Session or message, without a provider, and after cancellation', async () => {
  const { api, opened } = fixture()
  const missing = { code: 'readAloud/message-not-found', details: { reason: 'message-not-found' } }
  await expect(api.plan({ sessionId: 'gone' as SessionId, messageId: first }, never)).rejects.toMatchObject(missing)
  expect(opened).toEqual([])
  await expect(api.plan({ sessionId: stored, messageId: 'gone' as MessageId }, never)).rejects.toMatchObject(missing)
  const cancelled = new AbortController()
  cancelled.abort(new Error('listener left'))
  await expect(api.plan({ sessionId: stored, messageId: first }, cancelled.signal)).rejects.toThrow('listener left')
  await expect(fixture({ registered: false }).api.plan({ sessionId: stored, messageId: first }, never)).rejects.toMatchObject({
    code: 'readAloud/synthesis-failed', details: { code: 'service-unavailable', reason: 'Speech synthesis provider is unavailable: tone' },
  })
})

it('speaks exactly the planned segment in the plan\'s voice and frames the audio in whole samples', async () => {
  const { api, spoken, voices } = fixture()
  const request = { sessionId: stored, messageId: first, seq: 1, voice: 'high' }
  const audio = await frames(api.synthesize({ ...request, ...SEGMENTS[1]! }, never))
  expect(spoken).toEqual(['第二句话也在这里说完整了十五个字。'])
  expect(audio.map(frame => frame.byteLength)).toEqual([400, 400, 200])
  expect(new Uint8Array(Buffer.concat(audio))).toEqual(Uint8Array.from({ length: 1000 }, (_unused, index) => index % 251))
  await frames(api.synthesize({ ...request, ...SEGMENTS[0]! }, never))
  expect(spoken[1]).toBe('第一句话在这里说完整了十五个字。')
  expect(voices).toEqual(['high', 'high'])
})

it('refuses a range that is no segment of the message, a voice the provider does not offer, and a position that holds another event', async () => {
  const { api, spoken } = fixture()
  await expect(frames(api.synthesize({ sessionId: stored, messageId: first, seq: 1, voice: 'low', start: 0, end: 5 }, never)))
    .rejects.toMatchObject({ code: 'readAloud/stale-plan', details: { reason: 'range-mismatch' } })
  await expect(frames(api.synthesize({ sessionId: stored, messageId: first, seq: 1, voice: 'nasal', ...SEGMENTS[0]! }, never)))
    .rejects.toMatchObject({ code: 'readAloud/stale-plan', details: { reason: 'voice-not-offered' } })
  await expect(frames(api.synthesize({ sessionId: stored, messageId: first, seq: 2, voice: 'low', ...SEGMENTS[0]! }, never)))
    .rejects.toMatchObject({ code: 'readAloud/message-not-found' })
  const cancelled = new AbortController()
  cancelled.abort(new Error('listener left'))
  await expect(frames(api.synthesize({ sessionId: stored, messageId: first, seq: 1, voice: 'low', ...SEGMENTS[0]! }, cancelled.signal)))
    .rejects.toThrow('listener left')
  expect(spoken).toEqual([])
})

it('reports a classified provider failure with its code and any other failure with its reason', async () => {
  const request = { sessionId: stored, messageId: first, seq: 1, voice: 'low', ...SEGMENTS[0]! }
  const failing = (error: unknown) => {
    const synthesize = () => ({ [Symbol.asyncIterator]: () => ({ next: async () => { throw error } }) })
    return fixture({ provider: { synthesize } }).api
  }
  await expect(frames(failing(new SpeechSynthesisError('rate-limited', 'HTTP 429: busy')).synthesize(request, never)))
    .rejects.toMatchObject({ code: 'readAloud/synthesis-failed', details: { code: 'rate-limited', reason: 'HTTP 429: busy' } })
  const plain = await frames(failing(new Error('socket closed')).synthesize(request, never)).catch((error: unknown) => error)
  expect(plain).toMatchObject({ code: 'readAloud/synthesis-failed', details: { reason: 'socket closed' } })
  expect(plain).not.toHaveProperty('details.code')
  await expect(frames(failing('boom').synthesize(request, never))).rejects.toMatchObject({ details: { reason: 'boom' } })
})

it('propagates the caller cancellation instead of a synthesis failure', async () => {
  const caller = new AbortController()
  const { api } = fixture({
    provider: {
      async* synthesize(_input, signal) {
        yield new Uint8Array(400)
        await new Promise<void>((resolve) => { signal.addEventListener('abort', () => { resolve() }) })
        signal.throwIfAborted()
      },
    },
  })
  const stream = api.synthesize({ sessionId: stored, messageId: first, seq: 1, voice: 'low', ...SEGMENTS[0]! }, caller.signal)[Symbol.asyncIterator]()
  expect((await stream.next()).done).toBe(false)
  const pending = stream.next()
  caller.abort(new Error('listener left'))
  await expect(pending).rejects.toThrow('listener left')
})

it('names the Session each reading method touches, so access is decided per Session', () => {
  const { api } = fixture()
  const readers = new Map(remoteMethods(api).map(marker => [marker.method, marker.resources]))
  expect(readers.get('follow')).toBeUndefined()
  expect(readers.get('authorize')?.['session']?.({ sessionId: stored, messageId: first })).toBe(stored)
  expect(readers.get('authorizeSample')).toBeUndefined()
  expect(readers.get('plan')?.['session']?.({ sessionId: stored, messageId: first })).toBe(stored)
  expect(readers.get('synthesize')?.['session']?.({ sessionId: live, messageId: first, seq: 1, voice: 'low', start: 0, end: 16 })).toBe(live)
  // Saving the preference and the audition touch no Session.
  expect(readers.has('configure')).toBe(true)
  expect(readers.get('configure')).toBeUndefined()
  expect(readers.has('sample')).toBe(true)
  expect(readers.get('sample')).toBeUndefined()
})

it('keeps the local voice selection free of cloud authorization details', async () => {
  const { api } = fixture()
  const stop = new AbortController()
  const stream = api.follow(stop.signal)[Symbol.asyncIterator]()
  try {
    const first = await stream.next()
    if (first.done) throw new Error('Missing local synthesis status')
    expect(first.value.synthesis?.voice).toBe('low')
    expect(first.value.synthesis).not.toHaveProperty('cloud')
  } finally { stop.abort(); await stream.return?.() }
})

it('saves the voice through the synthesis registry', async () => {
  const { api, tts } = fixture()
  const configure = vi.spyOn(tts, 'configure').mockResolvedValue()
  await api.configure({ voice: 'high' })
  expect(configure).toHaveBeenCalledExactlyOnceWith({ voice: 'high' })
})

it('speaks the Host\'s sample sentence in the requested voice and language', async () => {
  const { api, spoken, voices } = fixture()
  const audio = await frames(api.sample({ voice: 'high', language: 'zh' }, never))
  expect(audio.map(frame => frame.byteLength)).toEqual([400, 400, 200])
  await frames(api.sample({ voice: 'low', language: 'ja' }, never))
  // A language without a sentence of its own, and a name inherited from Object, hear the English sentence.
  await frames(api.sample({ voice: 'low', language: 'de' }, never))
  await frames(api.sample({ voice: 'low', language: 'constructor' }, never))
  expect(spoken).toEqual([
    '你好，这是语音朗读的试听。', 'こんにちは、読み上げの試聴です。', 'Hello, this is how read aloud sounds.', 'Hello, this is how read aloud sounds.',
  ])
  expect(voices).toEqual(['high', 'low', 'low', 'low'])
})

it('reports a refused voice and a missing provider as audition failures and propagates cancellation', async () => {
  const { api, spoken } = fixture()
  const refused = await frames(api.sample({ voice: 'nasal', language: 'en' }, never)).catch((error: unknown) => error)
  expect(refused).toMatchObject({ code: 'readAloud/synthesis-failed', details: { reason: 'Speech synthesis provider tone offers no voice nasal' } })
  expect(refused).not.toHaveProperty('details.code')
  await expect(frames(fixture({ registered: false }).api.sample({ voice: 'low', language: 'en' }, never))).rejects.toMatchObject({
    code: 'readAloud/synthesis-failed', details: { code: 'service-unavailable' },
  })
  const cancelled = new AbortController()
  cancelled.abort(new Error('listener left'))
  await expect(frames(api.sample({ voice: 'low', language: 'en' }, cancelled.signal))).rejects.toThrow('listener left')
  expect(spoken).toEqual([])
})

it.each(['https://fixture.invalid', undefined])('separates audition and reply grants and rejects replay (destination %s)', async (endpoint) => {
  const destination = endpoint ?? 'Cloud'
  const { api, spoken } = fixture({ provider: { info: {
    id: providerId, name: 'Cloud', location: 'cloud', ...endpoint ? { destination: endpoint } : {},
    audio: { encoding: 'pcm-s16le', sampleRate: 1000 },
    voices: ['low', 'high'], maxCharacters: 1000,
  } } })
  const target = { messageId: first, sessionId: stored }
  const request = { ...target, seq: 1, voice: 'low', ...SEGMENTS[0]! }
  await expect(frames(api.synthesize(request, never))).rejects.toThrow('approval required')
  const sample = { voice: 'low', language: 'zh' }
  await expect(frames(api.sample(sample, never))).rejects.toThrow('approval required')
  const approval = { ...target, purpose: 'read-reply' as const, providerId, destination }
  await expect(api.authorize({ ...approval, destination: 'other' }, never)[Symbol.asyncIterator]().next()).rejects.toThrow('unavailable')
  const client = new AbortController()
  const stream = api.authorize(approval, client.signal)[Symbol.asyncIterator]()
  const result = await stream.next()
  if (result.done) throw new Error('No approval')
  const approved = { ...request, grant: result.value }
  await expect(frames(api.synthesize({ ...approved, sessionId: live }, never))).rejects.toThrow('approval required')
  await expect(frames(api.synthesize({ ...approved, messageId: 'other' as MessageId }, never))).rejects.toThrow('approval required')
  expect(spoken).toEqual([])
  await frames(api.synthesize(approved, never))
  await expect(frames(api.synthesize(approved, never))).rejects.toThrow('already used')
  await expect(frames(api.sample({ ...sample, grant: result.value }, never))).rejects.toThrow('approval required')
  client.abort()
  expect((await stream.next()).done).toBe(true)
  await expect(frames(api.synthesize({ ...approved, ...SEGMENTS[1]! }, never))).rejects.toThrow('approval required')
  const listener = new AbortController()
  const confirmation = { ...sample, purpose: 'play-sample' as const, destination, providerId }
  const rejected = api.authorizeSample({ ...confirmation, voice: 'unknown' }, listener.signal)[Symbol.asyncIterator]()
  await expect(rejected.next()).rejects.toThrow('unavailable')
  const sampleStream = api.authorizeSample(confirmation, listener.signal)[Symbol.asyncIterator]()
  const preview = await sampleStream.next()
  if (preview.done) throw new Error('No sample approval')
  const audition = { ...sample, grant: preview.value }
  await expect(frames(api.synthesize({ ...request, grant: preview.value }, never))).rejects.toThrow('approval required')
  await expect(frames(api.sample({ ...audition, language: 'en' }, never))).rejects.toThrow('approval required')
  await expect(frames(api.sample({ ...audition, voice: 'high' }, never))).rejects.toThrow('approval required')
  await frames(api.sample(audition, never))
  await expect(frames(api.sample(audition, never))).rejects.toThrow('already used')
  listener.abort()
  expect((await sampleStream.next()).done).toBe(true)
  expect(spoken).toEqual(['第一句话在这里说完整了十五个字。', '你好，这是语音朗读的试听。'])
})
