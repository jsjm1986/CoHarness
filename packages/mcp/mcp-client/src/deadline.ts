/** Shared settlement deadline for the startup and probe budgets. */

import { McpLocalError } from './diagnostic.ts'

/**
 * Settle with `promise`, or reject with `timeoutMessage` once `remainingMs`
 * elapses first. The timer never holds the process open, and a non-Error
 * rejection is wrapped so callers always observe an Error.
 * @param promise - operation the deadline bounds.
 * @param remainingMs - remaining budget in milliseconds (clamped to at least 1).
 * @param timeoutMessage - diagnostic carried by the deadline rejection.
 * @returns the operation's value; rejects with the deadline or the operation's failure.
 */
export function withDeadline<T>(promise: Promise<T>, remainingMs: number, timeoutMessage: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new McpLocalError(timeoutMessage))
    }, Math.max(1, remainingMs))
    timer.unref()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

/**
 * Wait for one operation within its caller's remaining lifetime and time budget.
 * @param task - work observed through settlement even after the caller leaves.
 * @param signal - caller cancellation, when supplied.
 * @param timeoutMs - remaining budget in milliseconds.
 * @returns the result or the caller's cancellation or deadline error.
 */
export async function waitForOperation<T>(task: Promise<T>, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
  const result = Promise.withResolvers<T>()
  const abort = (): void => { result.reject(signal?.reason) }
  task.then(result.resolve, result.reject)
  signal?.addEventListener('abort', abort, { once: true })
  if (signal?.aborted) abort()
  try {
    return await (timeoutMs === undefined ? result.promise : withDeadline(result.promise, timeoutMs, 'MCP operation timed out'))
  } finally {
    signal?.removeEventListener('abort', abort)
  }
}
