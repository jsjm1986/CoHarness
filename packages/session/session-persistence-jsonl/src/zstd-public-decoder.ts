/**
 * Public-API synchronous Zstandard frame decoder fallback.
 * @module dsh-session-persistence-jsonl/zstd-public-decoder
 */

import { zstdDecompressSync } from 'node:zlib'
import type { ZstdFrameRange } from './zstd.ts'
import { ZstdFrameDecoderBase } from './zstd-decoder-base.ts'
import { ZstdOutputLimitError } from './zstd-errors.ts'

/** Multi-frame adapter built exclusively from Node's supported one-shot API. */
export class PublicZstdFrameDecoder extends ZstdFrameDecoderBase {
  /** @inheritdoc */
  public *decode(
    source: Buffer,
    frames: readonly ZstdFrameRange[],
    maxOutputBytes?: number,
    maxFirstFrameBytes?: number,
  ): Generator<Buffer, void, void> {
    this.assertStartable()
    try {
      let totalOutputBytes = 0
      let first = true
      for (const { start, end } of frames) {
        let decoded: Buffer
        const limit = first && maxFirstFrameBytes !== undefined
          ? Math.min(maxFirstFrameBytes, maxOutputBytes ?? Infinity) : maxOutputBytes
        first = false
        try {
          const remaining = limit === undefined ? undefined : limit - totalOutputBytes
          if (remaining !== undefined && remaining < 1) throw new ZstdOutputLimitError(limit ?? 0)
          decoded = zstdDecompressSync(
            source.subarray(start, end),
            remaining === undefined ? undefined : { maxOutputLength: remaining },
          )
        } catch (error) {
          if (error instanceof ZstdOutputLimitError) throw error
          if (limit !== undefined
            && error instanceof Error
            && 'code' in error
            && (error as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE') {
            throw new ZstdOutputLimitError(limit)
          }
          throw new Error(`corrupt Zstandard session log: frame at byte ${start} failed validation`, {
            cause: error,
          })
        }
        totalOutputBytes += decoded.length
        yield decoded
      }
    } finally {
      this.close()
    }
  }
}
