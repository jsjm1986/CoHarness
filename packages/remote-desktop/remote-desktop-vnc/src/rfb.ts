/** RFB client-to-server frame filter for view-only attachments after ServerInit. */

import { RemoteDesktopError } from '@deepseek-ai/dsh-remote-desktop'

const FRAME_FIXED: Readonly<Partial<Record<number, number>>> = {
  0: 20, // SetPixelFormat
  3: 10, // FramebufferUpdateRequest
  4: 8, // KeyEvent
  5: 6, // PointerEvent
}

const VIEW_ALLOWED: ReadonlySet<number> = new Set([0, 2, 3])
const MAX_CLIPBOARD_BYTES = 1024 * 1024
const VIEW_UNSUPPORTED_ENCODINGS: ReadonlySet<number> = new Set([
  -312, // Fence
  -313, // ContinuousUpdates
  0xc0a1e5ce | 0, // ExtendedClipboard
])

function viewEncodings(frame: Buffer): Buffer {
  let end = 4
  for (let offset = 4; offset < frame.byteLength; offset += 4) {
    if (VIEW_UNSUPPORTED_ENCODINGS.has(frame.readInt32BE(offset))) continue
    if (end !== offset) frame.copy(frame, end, offset, offset + 4)
    end += 4
  }
  frame.writeUInt16BE((end - 4) / 4, 2)
  return frame.subarray(0, end)
}

function frameHeaderLength(type: number): number {
  if (FRAME_FIXED[type] !== undefined) return 1
  if (type === 2) return 4
  if (type === 6) return 8
  throw new RemoteDesktopError(`unsupported RFB client message type ${type}`, 'REMOTE_DESKTOP_TRANSPORT')
}

function frameLength(type: number, header: Buffer): number {
  if (type === 2) return 4 + 4 * header.readUInt16BE(2)
  if (type === 6) {
    const length = header.readUInt32BE(4)
    if (length > MAX_CLIPBOARD_BYTES) {
      throw new RemoteDesktopError('RFB clipboard message exceeds its byte limit', 'REMOTE_DESKTOP_TRANSPORT')
    }
    return 8 + length
  }
  // Only a type already accepted by frameHeaderLength reaches this branch.
  return FRAME_FIXED[type] as number
}

/** Forward complete display requests and count discarded input messages without retaining their payloads. */
export class RfbClientFilter {
  /** Complete client messages consumed by the view-only policy. */
  dropped = 0
  private readonly header = Buffer.alloc(8)
  private headerBytes = 0
  private remaining = 0
  private output: Buffer | undefined

  /**
   * Classify one chunk of a negotiated RFB client stream. Only complete display messages are returned.
   * @param chunk - the bytes received from the client after ClientInit.
   * @returns complete messages admitted for the upstream server.
   */
  push(chunk: Buffer): Buffer {
    const frames: Buffer[] = []
    let offset = 0
    while (offset < chunk.length) {
      if (this.remaining === 0) {
        const type = this.headerBytes === 0 ? chunk.readUInt8(offset) : this.header.readUInt8(0)
        const headerLength = frameHeaderLength(type)
        const bytes = Math.min(headerLength - this.headerBytes, chunk.length - offset)
        chunk.copy(this.header, this.headerBytes, offset, offset + bytes)
        this.headerBytes += bytes
        offset += bytes
        if (this.headerBytes < headerLength) break

        const length = frameLength(type, this.header)
        this.remaining = length - headerLength
        this.headerBytes = 0
        if (VIEW_ALLOWED.has(type)) {
          this.output = Buffer.allocUnsafe(length)
          this.header.copy(this.output, 0, 0, headerLength)
        }
      }

      const bytes = Math.min(this.remaining, chunk.length - offset)
      if (this.output !== undefined) chunk.copy(this.output, this.output.length - this.remaining, offset, offset + bytes)
      offset += bytes
      this.remaining -= bytes
      if (this.remaining === 0) {
        if (this.output === undefined) this.dropped += 1
        else frames.push(this.output[0] === 2 ? viewEncodings(this.output) : this.output)
        this.output = undefined
      }
    }
    return Buffer.concat(frames)
  }
}
