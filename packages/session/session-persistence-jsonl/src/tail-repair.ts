/** Private recovery record for an interrupted in-place rewrite of one uncommitted Zstandard tail. */
import { createHash } from 'node:crypto'
import { readStableJsonlFile, type StablePhysicalFile } from './generation.ts'
import { assertJsonlReadSize } from './limits.ts'

// v1 stores the physical cut, the old suffix's digest, the binding digest and one complete frame.
const OFFSET_BYTES = 8
const DIGEST_BYTES = 32
const BINDING = OFFSET_BYTES + DIGEST_BYTES
const FRAME = BINDING + DIGEST_BYTES

/** A recovery frame bound to the physical prefix of its current generation. */
export interface TailRepair {
  readonly offset: number
  readonly frame: Buffer
  readonly complete: boolean
}

function binding(source: StablePhysicalFile, offset: number, record: Buffer): Buffer {
  const { dev, ino } = source.identity
  return createHash('sha256').update(`${dev}:${ino}:`)
    .update(record.subarray(0, BINDING)).update(source.bytes.subarray(0, offset)).update(record.subarray(FRAME)).digest()
}

/**
 * Encode a durable replacement for the complete events of a torn frame.
 * @param source - validated current generation under its writer lease
 * @param offset - first uncommitted byte
 * @param frame - complete checksummed frame
 * @returns bytes for exclusive publication before any torn bytes are discarded
 */
export function encodeTailRepair(source: StablePhysicalFile, offset: number, frame: Buffer): Buffer {
  const record = Buffer.alloc(FRAME + frame.length)
  record.writeBigUInt64BE(BigInt(offset))
  createHash('sha256').update(source.bytes.subarray(offset)).digest().copy(record, OFFSET_BYTES)
  frame.copy(record, FRAME)
  binding(source, offset, record).copy(record, BINDING)
  return record
}

/**
 * Accept only the original torn suffix or a prefix of the prepared replacement on the same inode.
 * @param path - private repair record beside the generation
 * @param source - current physical snapshot
 * @param maxBytes - physical size limit for the repaired generation
 * @param signal - optional read cancellation
 * @returns the matching frame, or undefined if no repair is in progress
 */
export async function readTailRepair(
  path: string, source: StablePhysicalFile, maxBytes: number, signal?: AbortSignal,
): Promise<TailRepair | undefined> {
  let record: Buffer
  try {
    record = (await readStableJsonlFile(path, signal, maxBytes + FRAME)).bytes
  } catch (error) {
    signal?.throwIfAborted()
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const mismatch = new Error(`JSONL tail repair does not match the current generation: "${path}"`)
  if (record.length <= FRAME) throw mismatch
  const offset = Number(record.readBigUInt64BE())
  const frame = record.subarray(FRAME)
  assertJsonlReadSize(offset + frame.length, maxBytes, 'JSONL repaired artifact')
  if (offset > source.bytes.length || !binding(source, offset, record).equals(record.subarray(BINDING, FRAME))) throw mismatch
  const suffix = source.bytes.subarray(offset)
  if (!frame.subarray(0, suffix.length).equals(suffix)
    && !createHash('sha256').update(suffix).digest().equals(record.subarray(OFFSET_BYTES, BINDING))) throw mismatch
  return { offset, frame, complete: frame.equals(suffix) }
}
