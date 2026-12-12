/** Bounded native Gateway control commands with scrubbed inheritance and joined closure. */
import { execFile } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { promisify } from 'node:util'
import { scrubbedGatewayChildEnv } from './child-environment.ts'
import { windowsSystemExecutable } from './windows-system-executable.ts'

const execute = promisify(execFile)

/**
 * Own the CLI child through native closure, including timeout and cancellation failures.
 * @param command - selected executable.
 * @param args - literal arguments, without a shell.
 * @param timeoutMs - validated command deadline.
 * @param signal - caller cancellation.
 * @param maxBuffer - retained byte limit per output stream; defaults to one MiB.
 * @returns bounded stdout and stderr from a successful command.
 */
export async function runGatewayChildCommand(command: string, args: string[], timeoutMs: number, signal?: AbortSignal, maxBuffer = 1024 * 1024): Promise<{ stdout: string; stderr: string }> {
  signal?.throwIfAborted()
  const request = execute(command, args, { timeout: timeoutMs, maxBuffer, env: { ...scrubbedGatewayChildEnv(), LC_ALL: 'C' }, encoding: 'utf8', killSignal: 'SIGKILL' })
  const cancellation = signal === undefined ? undefined : addAbortListener(signal, () => {
    if (request.child.pid !== undefined) request.child.kill('SIGKILL')
  })
  const closed = new Promise<void>(resolve => request.child.once('close', resolve))
  try {
    const output = await request
    signal?.throwIfAborted()
    return output
  } catch (error) {
    signal?.throwIfAborted()
    throw error
  } finally {
    await closed
    cancellation?.[Symbol.dispose]()
  }
}

// Windows PowerShell 5.1 resolves cmdlets through a per-user module-analysis
// cache; cold-starting several powershell.exe children concurrently lets one
// sibling's cache build fail another with CouldNotAutoloadMatchingModule.
let powershellQueue: Promise<void> = Promise.resolve()

/**
 * Run a bounded Windows PowerShell child serially and retry the documented
 * cold-start race once inside the same queue slot. Queued cancellations
 * reject immediately. An active probe joins its child before settling.
 * @param args - literal powershell.exe arguments.
 * @param timeoutMs - validated command deadline per attempt.
 * @param signal - caller cancellation.
 * @param maxBuffer - retained byte limit per output stream; defaults to one MiB.
 * @returns bounded stdout and stderr from a successful command.
 */
export async function runWindowsShellProbe(args: string[], timeoutMs: number, signal?: AbortSignal, maxBuffer = 1024 * 1024): Promise<{ stdout: string; stderr: string }> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const queued = signal === undefined ? undefined : addAbortListener(signal, () => { reject(signal.reason) })
    const run = powershellQueue.then(async () => {
      queued?.[Symbol.dispose]()
      signal?.throwIfAborted()
      const executable = windowsSystemExecutable('powershell.exe')
      try {
        return await runGatewayChildCommand(executable, args, timeoutMs, signal, maxBuffer)
      } catch (error) {
        if (!(error instanceof Error && error.message.includes('CouldNotAutoloadMatchingModule'))) throw error
        return runGatewayChildCommand(executable, args, timeoutMs, signal, maxBuffer)
      }
    })
    powershellQueue = run.then(resolve, reject)
  })
}

/**
 * Distinguish a command killed by its own deadline or cancellation from an autonomous exit.
 * @param error - rejection from runGatewayChildCommand.
 * @returns whether a deadline or cancellation killed the child. Output overflow is a separate failure.
 */
export function isDeadlineKilledCommand(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'killed' in error && error.killed === true
    && !('code' in error && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
}
