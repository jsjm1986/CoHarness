/** Bounded UTF-8 diagnostics from repository tool subprocesses. */

interface Chunk {
  stream: 'stdout' | 'stderr'
  bytes: Buffer
}

const limit = 64 * 1024

/** Retains interleaved stream ownership and the number of omitted UTF-8 bytes. */
export class CommandDiagnostics {
  private chunks: (Chunk | undefined)[] = []
  private first = 0
  private size = 0
  private omitted = 0

  /**
   * Append text decoded by the child stream's UTF-8 decoder.
   * @param stream - Standard stream that produced the text.
   * @param text - Complete decoded characters.
   */
  append(stream: Chunk['stream'], text: string): void {
    if (text.length === 0) return
    const bytes = Buffer.from(text)
    this.chunks.push({ stream, bytes })
    this.size += bytes.length
    while (this.size > limit) {
      const chunk = this.chunks[this.first]
      if (chunk === undefined) throw new Error('command diagnostics lost the oldest chunk')
      let drop = Math.min(this.size - limit, chunk.bytes.length)
      // Begin the retained tail on a complete UTF-8 character.
      while (drop < chunk.bytes.length && ((chunk.bytes[drop] ?? 0) & 0xc0) === 0x80) drop++
      this.omitted += drop
      this.size -= drop
      if (drop === chunk.bytes.length) {
        this.chunks[this.first++] = undefined
      } else {
        const rest = chunk.bytes.subarray(drop)
        chunk.bytes = chunk.bytes.length > limit ? Buffer.from(rest) : rest
      }
    }
    if (this.first > 0 && this.first * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.first)
      this.first = 0
    }
  }

  /**
   * Return buffered diagnostics in arrival order, beginning with a count when text was dropped.
   * @returns Decoded chunks for their original streams and an optional omission notice on stderr.
   */
  output(): { stream: Chunk['stream']; text: string }[] {
    const result: { stream: Chunk['stream']; text: string }[] = []
    if (this.omitted > 0) result.push({ stream: 'stderr', text: `[earlier output: ${this.omitted} bytes omitted]\n` })
    for (const chunk of this.chunks) {
      if (chunk !== undefined) result.push({ stream: chunk.stream, text: chunk.bytes.toString('utf8') })
    }
    return result
  }
}
