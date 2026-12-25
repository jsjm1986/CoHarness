// @vitest-environment jsdom
/** Synthesized read-aloud audio caching, WAV download, and Save to My Documents. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Context, Service } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import {
  createSnapshotStore, SlotRegistry, type SaveToDocumentsSource,
} from '@deepseek-ai/dsh-client-runtime/client'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { MessageId } from '@deepseek-ai/dsh-llm/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ReadAloudStatus } from '@deepseek-ai/dsh-experimental-read-aloud/types'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import * as plugin from '../src/client/index.ts'
import { ReadAloudAction, type ReadAloudActionInjected, type ReadAloudActionProps } from '../src/client/ReadAloudAction.tsx'
import { en } from '../src/client/locales.ts'
import { Reader, type ReaderState } from '../src/client/reader.ts'

vi.mock('@deepseek-ai/dsh-experimental-read-aloud/remote', () => ({
  default: { package: '@deepseek-ai/dsh-experimental-read-aloud', descriptors: [] },
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const S1 = 'session-audio-1' as SessionId
const S2 = 'session-audio-2' as SessionId

describe('read-aloud remote WAV export', () => {
  it('captures message PCM chunks, evicts oldest past cap, handles sampleRate reset, and clears on leave/dispose', async () => {
    let rate = 16_000
    const reader = new Reader({
      plan: async () => ({
        seq: 1,
        segments: [{ start: 0, end: 4 }],
        voice: 'stella',
        dispatchBelowMs: 50,
        sampleRate: rate,
      }),
      synthesize: async function* () {
        yield { pcm: Buffer.from(new Uint8Array([1, 2, 3, 4])).toString('base64') }
      },
      sample: async function* () {},
      createPlayer: () => ({ enqueue: vi.fn(), bufferedSeconds: () => 0, close: vi.fn() }),
    })

    // Fill past MAX_RECORDED_MESSAGES (8) to exercise eviction
    for (let i = 1; i <= 9; i++) {
      const mid = `m-${String(i)}` as MessageId
      reader.toggle({ sessionId: S1, messageId: mid })
      await vi.waitFor(() => { expect(reader.audioOf({ sessionId: S1, messageId: mid })).toBeDefined() })
    }
    expect(reader.audioOf({ sessionId: S1, messageId: 'm-1' as MessageId })).toBeUndefined()
    expect(reader.audioOf({ sessionId: S1, messageId: 'm-9' as MessageId })?.sampleRate).toBe(16_000)

    // Replaying an already-cached message with a new sample rate resets chunks cleanly
    rate = 24_000
    reader.toggle({ sessionId: S1, messageId: 'm-9' as MessageId })
    await vi.waitFor(() => {
      expect(reader.audioOf({ sessionId: S1, messageId: 'm-9' as MessageId })?.sampleRate).toBe(24_000)
    })

    // Add a message on S2, leave S1, confirm S2 survives until dispose
    reader.toggle({ sessionId: S2, messageId: 'm-s2' as MessageId })
    await vi.waitFor(() => { expect(reader.audioOf({ sessionId: S2, messageId: 'm-s2' as MessageId })).toBeDefined() })
    reader.leave(S1)
    expect(reader.audioOf({ sessionId: S1, messageId: 'm-9' as MessageId })).toBeUndefined()
    expect(reader.audioOf({ sessionId: S2, messageId: 'm-s2' as MessageId })).toBeDefined()
    reader.dispose()
    expect(reader.audioOf({ sessionId: S2, messageId: 'm-s2' as MessageId })).toBeUndefined()
    expect(reader.audioReady.getSnapshot()).toEqual({})
  })

  it('renders Download WAV and Save to My Documents controls when audio is ready', () => {
    const mid = 'm-ready' as MessageId
    const key = `${String(S1)}\u0000${String(mid)}`
    const reader = createSnapshotStore<ReaderState>({ reading: null, notice: null, sample: null, sampleNotice: null }, { flush: 'sync' })
    const status = createSnapshotStore<ReadAloudStatus>({ state: 'unavailable' }, { flush: 'sync' })
    const audioReady = createSnapshotStore<Readonly<Record<string, true>>>({ [key]: true }, { flush: 'sync' })
    const canSave = createSnapshotStore(true, { flush: 'sync' })
    const downloadAudio = vi.fn()
    const saveAudioToDocuments = vi.fn()

    const props = {
      sessionId: S1,
      messageId: mid,
      toggle: vi.fn(),
      downloadAudio,
      saveAudioToDocuments,
      useReader: bindSnapshotSelector(reader),
      useReadAloudStatus: bindSnapshotSelector(status),
      useAudioReady: bindSnapshotSelector(audioReady),
      useCanSaveToDocuments: bindSnapshotSelector(canSave),
      t: makeTranslate(en),
    } as Partial<ReadAloudActionProps> as ReadAloudActionProps

    render(<ReadAloudAction {...props} />)
    fireEvent.click(screen.getByRole('button', { name: en.downloadAudio }))
    expect(downloadAudio).toHaveBeenCalledWith(mid)
    fireEvent.click(screen.getByRole('button', { name: en.saveAudioToDocuments }))
    expect(saveAudioToDocuments).toHaveBeenCalledWith(mid)
  })

  it('wires downloadAudio and saveAudioToDocuments through plugin mount and userDocSave', async () => {
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    class Remote extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount() { return async () => {} }
      $stream() { return { async* [Symbol.asyncIterator]() { yield* [] }, dispose: async () => {} } }
    }
    new Remote()
    const saved: SaveToDocumentsSource[] = []
    ctx.provide('userDocSave', { open: (source: SaveToDocumentsSource) => { saved.push(source) } } as never)
    ctx.provide('remote.readAloud', {
      authorize: async function* () { yield 'grant' },
      authorizeSample: async function* () { yield 'grant' },
      plan: async () => ({
        ok: true,
        value: { seq: 1, segments: [{ start: 0, end: 2 }], voice: 'stella', dispatchBelowMs: 50, sampleRate: 16_000 },
      }),
      synthesize: async function* () { yield { pcm: Buffer.from(new Uint8Array([1, 2, 3, 4])).toString('base64') } },
      sample: async function* () {},
      configure: async () => ({ ok: true }),
    })
    ctx.provide('locale', new LocaleRuntime(ctx))
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.chat.assistant-actions': { kind: 'list', scope: 'session' },
        'conversation.input.overlay': { kind: 'list', scope: 'session' },
        'plugins.item': { kind: 'list', scope: 'root' },
      },
    } as never, () => null)

    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:wav-test')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    vi.stubGlobal('AudioContext', function AudioContext() {
      return {
        currentTime: 0,
        destination: {},
        createBuffer: () => ({ duration: 0.01, getChannelData: () => new Float32Array(2) }),
        createBufferSource: () => ({
          buffer: null,
          connect: () => {},
          start: () => {},
          stop: () => {},
          addEventListener: () => {},
        }),
        close: async () => {},
      }
    })

    const active = ctx.plugin(plugin)
    await active
    const injected: ReadAloudActionInjected = ctx.slots.entries('conversation.chat.assistant-actions')[0]?.inject?.(S1 as never) as never
    const mid = 'm-mount' as MessageId
    // Before synthesis, download/save are safe no-ops
    injected.downloadAudio?.(mid)
    injected.saveAudioToDocuments?.(mid)
    expect(click).not.toHaveBeenCalled()
    expect(saved).toHaveLength(0)

    injected.toggle(mid)
    await vi.waitFor(() => {
      expect(injected.hooks.audioReady?.getSnapshot()[`${String(S1)}\u0000${String(mid)}`]).toBe(true)
    })

    injected.downloadAudio?.(mid)
    expect(createObjectURL).toHaveBeenCalledOnce()
    expect(click).toHaveBeenCalledOnce()

    injected.saveAudioToDocuments?.(mid)
    expect(saved).toHaveLength(1)
    expect(saved[0]?.kind).toBe('blob')
    if (saved[0]?.kind === 'blob') {
      const bytes = await saved[0].loadBytes(new AbortController().signal)
      expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe('RIFF')
    }
    vi.unstubAllGlobals()
  })
})
