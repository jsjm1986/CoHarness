import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import WebSocket, { type RawData } from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import { isPlainObject } from '../src/shared/json.ts'

interface CdpMessage {
  readonly id?: number
  readonly method?: string
  readonly params?: Record<string, unknown>
  readonly result?: Record<string, unknown>
  readonly error?: { message: string }
}

class CdpClient {
  private nextId = 0
  private readonly pending = new Map<number, (message: CdpMessage) => void>()
  private readonly events: CdpMessage[] = []
  private readonly eventWaiters = new Set<() => void>()

  private constructor(private readonly socket: WebSocket) {
    socket.on('message', (data) => {
      const message = JSON.parse(rawText(data)) as CdpMessage
      if (message.id !== undefined) this.pending.get(message.id)?.(message)
      else {
        this.events.push(message)
        for (const wake of [...this.eventWaiters]) wake()
      }
    })
  }

  static async connect(url: string): Promise<CdpClient> {
    const socket = new WebSocket(url)
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => { resolve() })
      socket.once('error', reject)
    })
    return new CdpClient(socket)
  }

  call(method: string, params: Record<string, unknown> = {}): Promise<CdpMessage> {
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error(`CDP call timed out: ${method}`)) }, 5_000)
      this.pending.set(id, (message) => {
        clearTimeout(timer)
        this.pending.delete(id)
        resolve(message)
      })
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }

  waitForEvent(method: string, predicate: (event: CdpMessage) => boolean = () => true): Promise<CdpMessage> {
    const found = this.events.find(event => event.method === method && predicate(event))
    if (found !== undefined) return Promise.resolve(found)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.eventWaiters.delete(check)
        reject(new Error(`CDP event timed out: ${method}`))
      }, 5_000)
      const check = (): void => {
        const event = this.events.find(candidate => candidate.method === method && predicate(candidate))
        if (event === undefined) return
        clearTimeout(timer)
        this.eventWaiters.delete(check)
        resolve(event)
      }
      this.eventWaiters.add(check)
    })
  }

  async close(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) return
    const closed = new Promise<void>((resolve) => { this.socket.once('close', () => { resolve() }) })
    this.socket.close()
    await closed
  }
}

function rawText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  return Buffer.from(data).toString('utf8')
}

describe('Host debugger through the Inspector Worker', () => {
  let child: ChildProcessWithoutNullStreams | undefined
  let cdp: CdpClient | undefined

  afterEach(async () => {
    await cdp?.close()
    cdp = undefined
    if (child !== undefined && child.exitCode === null) child.kill('SIGKILL')
    child = undefined
  })

  it('evaluates a paused Host frame and resumes while the main thread is stopped', async () => {
    const fixture = fileURLToPath(new URL('./fixtures/debug-host.ts', import.meta.url))
    const tsx = import.meta.resolve('tsx/esm')
    child = spawn(process.execPath, ['--import', tsx, fixture], {
      env: { ...process.env, TSX_TSCONFIG_PATH: fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url)) },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const lines = createLineReader(child)
    const firstLine = await lines.nextLine()
    const endpoint = JSON.parse(firstLine) as { webSocketDebuggerUrl: string }
    cdp = await CdpClient.connect(endpoint.webSocketDebuggerUrl)
    expect((await cdp.call('Runtime.enable')).error).toBeUndefined()
    expect((await cdp.call('Debugger.enable')).error).toBeUndefined()
    const parsed = await cdp.waitForEvent('Debugger.scriptParsed', event =>
      String(event.params?.url).endsWith('/debug-host.ts'))
    const scriptId = parsed.params?.scriptId
    expect(typeof scriptId).toBe('string')
    const source = await cdp.call('Debugger.getScriptSource', { scriptId })
    expect(source.result?.scriptSource).toContain('breakpointProbe')
    await cdp.call('Runtime.evaluate', { expression: 'console.log("host-console-probe")' })
    const consoleEvent = await cdp.waitForEvent('Runtime.consoleAPICalled', (event) => {
      const args = event.params?.args
      return Array.isArray(args) && args.some(arg => isPlainObject(arg) && arg.value === 'host-console-probe')
    })
    expect(consoleEvent.params?.type).toBe('log')
    const evaluated = await cdp.call('Runtime.evaluate', {
      expression: 'globalThis.__inspectorBreakpointProbe',
    })
    const objectId = (evaluated.result?.result as Record<string, unknown> | undefined)?.objectId
    expect(typeof objectId).toBe('string')
    expect((await cdp.call('Debugger.setBreakpointOnFunctionCall', { objectId })).error).toBeUndefined()

    child.stdin.write('run\n')
    const paused = await cdp.waitForEvent('Debugger.paused')
    const callFrames = paused.params?.callFrames as Array<Record<string, unknown>>
    const callFrameId = callFrames[0]?.callFrameId
    expect(typeof callFrameId).toBe('string')
    const scopeChain = callFrames[0]?.scopeChain as Array<Record<string, unknown>>
    const scopeObjectId = (scopeChain[0]?.object as Record<string, unknown> | undefined)?.objectId
    expect(String(scopeObjectId)).toMatch(/^runtime:/u)
    expect((await cdp.call('Runtime.getProperties', { objectId: scopeObjectId })).error).toBeUndefined()

    // This Worker-local request must complete while the Host main thread is paused.
    expect((await cdp.call('DSHInspector.getSources')).result?.sources).toBeDefined()
    const local = await cdp.call('Debugger.evaluateOnCallFrame', {
      callFrameId,
      expression: 'value',
      returnByValue: true,
    })
    expect(local.result?.result).toMatchObject({ type: 'number', value: 41 })
    const object = await cdp.call('Debugger.evaluateOnCallFrame', {
      callFrameId,
      expression: '({ pausedValue: value })',
      objectGroup: 'backtrace',
    })
    const pausedObjectId = (object.result?.result as Record<string, unknown> | undefined)?.objectId
    expect(String(pausedObjectId)).toMatch(/^runtime:/u)
    expect((await cdp.call('Runtime.getProperties', { objectId: pausedObjectId })).error).toBeUndefined()
    const resumed = cdp.waitForEvent('Debugger.resumed')
    const resumedComplete = lines.waitForLine('resumed-complete')
    expect((await cdp.call('Debugger.resume')).error).toBeUndefined()
    await resumed
    await resumedComplete
    const completed = await cdp.call('Runtime.evaluate', {
      expression: 'globalThis.__inspectorBreakpointResult',
      returnByValue: true,
    })
    expect(completed.result?.result).toMatchObject({ type: 'number', value: 42 })

    const exited = new Promise<number | null>((resolve) => { child!.once('exit', resolve) })
    child.stdin.write('stop\n')
    expect(await exited).toBe(0)
    child = undefined
    cdp = undefined
  }, 20_000)
})

function createLineReader(child: ChildProcessWithoutNullStreams): {
  nextLine: () => Promise<string>
  waitForLine: (expected: string) => Promise<void>
} {
  let stdout = ''
  let stderr = ''
  const queued: string[] = []
  const waiters: Array<{
    match: (line: string) => boolean
    resolve: (line: string) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }> = []
  let closed = false

  const flush = (): void => {
    while (queued.length > 0 && waiters.length > 0) {
      const line = queued.shift()
      if (line === undefined) break
      const waiterIndex = waiters.findIndex(entry => entry.match(line))
      if (waiterIndex === -1) continue
      const [waiter] = waiters.splice(waiterIndex, 1)
      if (waiter !== undefined) {
        clearTimeout(waiter.timer)
        waiter.resolve(line)
      }
    }
  }
  const failAll = (error: Error): void => {
    closed = true
    while (waiters.length > 0) {
      const waiter = waiters.shift()
      if (waiter === undefined) break
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
  }
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8')
    for (;;) {
      const newline = stdout.indexOf('\n')
      if (newline === -1) break
      queued.push(stdout.slice(0, newline).trim())
      stdout = stdout.slice(newline + 1)
    }
    flush()
  })
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
  child.once('error', failAll)
  child.once('exit', () => {
    failAll(new Error(`debug Host exited before output; stderr:\n${stderr}`))
  })

  const awaitMatch = (match: (line: string) => boolean): Promise<string> => {
    const queuedIndex = queued.findIndex(match)
    if (queuedIndex >= 0) {
      const [line] = queued.splice(queuedIndex, 1)
      return Promise.resolve(line ?? '')
    }
    if (closed) return Promise.reject(new Error(`debug Host exited before output; stderr:\n${stderr}`))
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = waiters.findIndex(entry => entry.resolve === resolve)
        if (index >= 0) waiters.splice(index, 1)
        reject(new Error(`Timed out waiting for debug Host output; stderr:\n${stderr}`))
      }, 10_000)
      waiters.push({ match, resolve, reject, timer })
    })
  }

  return {
    nextLine: () => awaitMatch(() => true),
    waitForLine: async (expected: string) => { await awaitMatch(line => line === expected) },
  }
}
