/**
 * Process streams the runner reads and writes, kept out of the package entry so
 * substituting them in tests adds no public package API. The shape matches the
 * runner's own IO carrier structurally.
 * @module @deepseek-ai/dsh-headless/runner-internals
 */

import { on } from 'node:events'

/** The process streams the runner reads and writes; tests substitute captures. */
export const internals: {
  stdout: { write(chunk: string): unknown }
  stderr: { write(chunk: string): unknown }
  readStdin: (signal: AbortSignal) => Promise<string>
} = {
  stdout: process.stdout,
  stderr: process.stderr,
  readStdin: async (signal) => {
    signal.throwIfAborted()
    const input = process.stdin
    if (input.errored !== null) throw input.errored
    if (input.readableEnded || input.destroyed) return ''
    const chunks: Buffer[] = []
    for await (const _ of on(input, 'readable', { signal, close: ['end', 'close'] })) {
      let chunk: Buffer | string | null
      while ((chunk = input.read() as Buffer | string | null) !== null) chunks.push(Buffer.from(chunk))
    }
    return Buffer.concat(chunks).toString('utf8')
  },
}
