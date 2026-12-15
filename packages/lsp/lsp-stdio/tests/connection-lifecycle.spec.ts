import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { encodeMessage, LspConnection, LspInstance } from '@deepseek-ai/dsh-lsp-stdio'
import { allocateForQuery } from '@deepseek-ai/dsh-lsp-stdio/src/abort.ts'

it('detaches the original query after allocation and retains provider cancellation', async () => {
  const caller = new AbortController()
  const provider = new AbortController()
  const owned = await allocateForQuery(caller.signal, provider.signal, async signal => signal)
  caller.abort()
  expect(owned.aborted).toBe(false)
  const reason = new Error('provider disposed')
  provider.abort(reason)
  expect(owned.reason).toBe(reason)
})

it('cancels pending allocation with the query and skips pre-cancelled allocation', async () => {
  const caller = new AbortController()
  const provider = new AbortController()
  const failure = new Error('cancelled query')
  const allocate = vi.fn(async (signal: AbortSignal) => {
    caller.abort(failure)
    signal.throwIfAborted()
  })
  await expect(allocateForQuery(caller.signal, provider.signal, allocate)).rejects.toBe(failure)
  await expect(allocateForQuery(caller.signal, provider.signal, allocate)).rejects.toBe(failure)
  expect(allocate).toHaveBeenCalledTimes(1)
  expect(provider.signal.aborted).toBe(false)
})

const spec = {
  command: 'fixture', args: [], cwd: '/fixture', env: {}, maxMessageBytes: 4096,
  maxStderrBytes: 512, killGraceMs: 100, configuration: {}, initializationOptions: {},
  workspaceUri: 'file:///fixture', shutdownTimeoutMs: 50,
}

function transport() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const done = Promise.withResolvers<never>()
  const terminate = vi.fn(() => { done.reject(new Error('fixture stopped')) })
  const spawn = () => ({
    pid: undefined, stdin, stdout, stderr: undefined, control: undefined, collected: {},
    done: done.promise, terminate, waitForExit: async () => true,
  })
  return { stdin, stdout, spawn, terminate }
}

it('only matches a failure recorded by this connection', async () => {
  const { stdin, stdout, spawn, terminate } = transport()
  const conn = await LspConnection.create(spec, spawn, async () => null)
  try {
    expect(conn.failed).toBe(false)
    expect(conn.failedWith(undefined)).toBe(false)
    const failure = new Error('fixture write failed')
    stdin.emit('error', failure)
    const retained: unknown = await conn.request('initialize', {}).catch((error: unknown) => error)
    expect(conn.failedWith(retained)).toBe(true)
    expect(conn.failedWith(new Error(failure.message))).toBe(false)
  } finally {
    terminate()
    await conn.closed
    stdin.destroy()
    stdout.destroy()
  }
})

it.each(['exit', 'textDocument/didClose'])('bounds a stalled %s write before releasing the instance', async (method) => {
  const { stdin, stdout, spawn, terminate } = transport()
  const stalled = Promise.withResolvers<() => void>()
  vi.useFakeTimers()
  try {
    const instance = await LspInstance.create(spec, spawn, (_stream, message, done) => {
      const rpc = message as { method: string; id?: number }
      if (rpc.method === method) {
        stalled.resolve(done)
        return
      }
      done()
      if (rpc.id !== undefined) {
        const result = rpc.method === 'initialize' ? { capabilities: { definitionProvider: true, textDocumentSync: 1 } } : null
        stdout.write(encodeMessage({ jsonrpc: '2.0', id: rpc.id, result }))
      } else if (rpc.method === 'exit') {
        terminate()
      }
    })
    const query = instance.query({
      operation: 'goToDefinition', filePath: 'a.ts', workspaceRoot: spec.cwd,
      languageId: 'typescript', position: { line: 0, character: 0 },
    }, { fileUrl: 'file:///fixture/a.ts', text: '' })
    const result = expect(query).resolves.toMatchObject({ kind: 'locations', locations: [] })
    const work = method === 'exit' ? result.then(() => instance.dispose()) : result
    const resume = await stalled.promise
    try {
      await vi.advanceTimersByTimeAsync(spec.shutdownTimeoutMs - 1)
      expect(terminate).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(terminate).toHaveBeenCalled()
      expect(instance.dead).toBe(true)
    } finally {
      resume()
      terminate()
      await work
      await instance.dispose()
    }
  } finally {
    vi.useRealTimers()
    stdin.destroy()
    stdout.destroy()
  }
})
