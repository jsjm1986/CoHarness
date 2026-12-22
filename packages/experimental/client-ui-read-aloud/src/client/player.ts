/** Web Audio playback of streamed PCM: each chunk starts exactly where the one before it ends. */
import type { PcmPlayer } from './reader.ts'

/** Seconds between queuing a chunk and its earliest start, so the first samples are not cut. */
const LEAD_SECONDS = 0.03
/** Divisor that maps a signed 16-bit sample to the -1..1 range of Web Audio. */
const INT16_RANGE = 32_768

/**
 * Encode concatenated 16-bit little-endian mono PCM chunks as a standalone WAV file.
 * @param chunks - raw PCM16 chunks in playback order.
 * @param sampleRate - sample rate in Hz.
 * @returns complete RIFF/WAVE bytes.
 */
export function encodePcm16Wave(chunks: readonly Uint8Array[], sampleRate: number): Uint8Array<ArrayBuffer> {
  let dataBytes = 0
  for (const chunk of chunks) dataBytes += chunk.byteLength
  const bytes = new Uint8Array(44 + dataBytes)
  const view = new DataView(bytes.buffer)
  const writeAscii = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index++) bytes[offset + index] = text.charCodeAt(index)
  }
  writeAscii(0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeAscii(36, 'data')
  view.setUint32(40, dataBytes, true)
  let offset = 44
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

function resumeIfSuspended(context: AudioContext): void {
  if (context.state === 'suspended' && typeof context.resume === 'function') {
    void context.resume().catch(() => {
      // Browser autoplay rejection leaves playback silent until the next user gesture.
    })
  }
}

/**
 * Open one audio output. Chunks play back to back; after a gap in arrival the next chunk starts at once.
 * @param context - audio output; the default opens the device's default output.
 * @returns the player, which closes the context when closed.
 */
export function createPcmPlayer(context: AudioContext = new AudioContext()): PcmPlayer {
  const playing = new Set<AudioBufferSourceNode>()
  let end = 0
  resumeIfSuspended(context)
  return {
    enqueue(pcm, sampleRate) {
      resumeIfSuspended(context)
      const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
      const buffer = context.createBuffer(1, pcm.byteLength >> 1, sampleRate)
      const channel = buffer.getChannelData(0)
      for (let index = 0; index < channel.length; index++) channel[index] = view.getInt16(index * 2, true) / INT16_RANGE
      const source = context.createBufferSource()
      source.buffer = buffer
      source.connect(context.destination)
      const start = Math.max(end, context.currentTime + LEAD_SECONDS)
      source.start(start)
      end = start + buffer.duration
      playing.add(source)
      source.addEventListener('ended', () => { playing.delete(source) }, { once: true })
    },
    bufferedSeconds: () => Math.max(0, end - context.currentTime),
    close() {
      for (const source of playing) source.stop()
      playing.clear()
      void context.close()
    },
  }
}
