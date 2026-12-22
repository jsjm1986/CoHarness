/** Gapless scheduling of PCM chunks on a Web Audio clock. */
import { afterEach, expect, it, vi } from 'vitest'
import { createPcmPlayer, encodePcm16Wave } from '../src/client/player.ts'

afterEach(() => { vi.unstubAllGlobals() })

/** The slice of Web Audio the player uses, with a clock the test moves. */
function fakeContext() {
  const sources: { start: number; samples: number[]; stopped: boolean; ended: () => void }[] = []
  const context = {
    currentTime: 0,
    destination: {},
    closed: false,
    createBuffer: (_channels: number, length: number, sampleRate: number) => {
      const data = new Float32Array(length)
      return { duration: length / sampleRate, getChannelData: () => data }
    },
    createBufferSource: () => {
      const source = { buffer: undefined as { getChannelData: () => Float32Array } | undefined, connected: undefined as object | undefined,
        entry: { start: 0, samples: [] as number[], stopped: false, ended: () => {} } }
      return {
        set buffer(value: { getChannelData: () => Float32Array }) { source.buffer = value },
        connect: (destination: object) => { source.connected = destination },
        start: (at: number) => {
          source.entry.start = at
          source.entry.samples = [...source.buffer!.getChannelData()]
          expect(source.connected).toBe(context.destination)
          sources.push(source.entry)
        },
        stop: () => { source.entry.stopped = true },
        addEventListener: (_type: string, listener: () => void) => { source.entry.ended = listener },
      }
    },
    close: async () => { context.closed = true },
  }
  return { context, sources }
}

const pcm = (...samples: number[]): Uint8Array => {
  const bytes = new Uint8Array(samples.length * 2)
  const view = new DataView(bytes.buffer)
  samples.forEach((sample, index) => { view.setInt16(index * 2, sample, true) })
  return bytes
}

it('plays chunks back to back and starts the next one at once after a gap', () => {
  const { context, sources } = fakeContext()
  const player = createPcmPlayer(context as never)
  expect(player.bufferedSeconds()).toBe(0)
  player.enqueue(pcm(0, 16_384, -32_768, 32_767), 4)
  player.enqueue(pcm(1, 2), 4)
  expect(sources.map(source => source.start)).toEqual([0.03, 1.03])
  expect(sources[0]!.samples).toEqual([0, 0.5, -1, 32_767 / 32_768])
  expect(player.bufferedSeconds()).toBeCloseTo(1.53)
  context.currentTime = 1
  expect(player.bufferedSeconds()).toBeCloseTo(0.53)
  context.currentTime = 5
  expect(player.bufferedSeconds()).toBe(0)
  player.enqueue(pcm(1, 2, 3, 4), 4)
  expect(sources[2]!.start).toBe(5.03)
})

it('reads samples from a view that starts inside a larger buffer', () => {
  const { context, sources } = fakeContext()
  const padded = new Uint8Array([9, ...pcm(256, -256)])
  createPcmPlayer(context as never).enqueue(padded.subarray(1), 2)
  expect(sources[0]!.samples).toEqual([256 / 32_768, -256 / 32_768])
})

it('stops what is still playing and releases the output when closed', () => {
  const { context, sources } = fakeContext()
  const player = createPcmPlayer(context as never)
  player.enqueue(pcm(1, 2), 2)
  player.enqueue(pcm(3, 4), 2)
  sources[0]!.ended()
  player.close()
  expect(sources.map(source => source.stopped)).toEqual([false, true])
  expect(context.closed).toBe(true)
})

it('opens the default output when none is given', () => {
  const { context } = fakeContext()
  vi.stubGlobal('AudioContext', function AudioContext() { return context })
  createPcmPlayer().close()
  expect(context.closed).toBe(true)
})

it('resumes a suspended AudioContext on creation and enqueue, swallowing autoplay rejection', async () => {
  const { context } = fakeContext()
  const resume = vi.fn().mockRejectedValueOnce(new Error('autoplay blocked')).mockResolvedValue(undefined)
  const suspended = Object.assign(context, { state: 'suspended', resume })
  const player = createPcmPlayer(suspended as never)
  player.enqueue(pcm(1, 2), 16_000)
  await Promise.resolve()
  expect(resume).toHaveBeenCalledTimes(2)
})

it('encodes PCM16 mono chunks into a standard RIFF/WAVE header and payload', () => {
  const first = pcm(0, 16_384)
  const second = pcm(-32_768, 32_767)
  const wav = encodePcm16Wave([first, second], 24_000)
  const view = new DataView(wav.buffer)
  expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe('RIFF')
  expect(view.getUint32(4, true)).toBe(36 + 8)
  expect(new TextDecoder().decode(wav.subarray(8, 12))).toBe('WAVE')
  expect(view.getUint32(24, true)).toBe(24_000)
  expect(view.getUint32(40, true)).toBe(8)
  expect([0, 1, 2, 3].map(i => view.getInt16(44 + i * 2, true))).toEqual([0, 16_384, -32_768, 32_767])
})
