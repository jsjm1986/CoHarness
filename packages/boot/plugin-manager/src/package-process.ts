/** Managed package processes share the Runtime's local process admission and range ownership. */
import type { SubprocessHandle, SubprocessOutcome, SubprocessRuntime, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'

/** One local allocation, resolved on the manager's owning Runtime. */
export type PackageProcessSpawn = SubprocessRuntime['spawn']

const TERMINATION_GRACE_MS = 2_000
const CONFIRMATION_MS = 10_000
const LOOKUP_OUTPUT_BYTES = 100 << 20
const WINDOWS_COMMAND_RUNNER = `
const [moduleUrl, command, ...args] = process.argv.slice(1)
const { execa } = await import(moduleUrl)
const result = await execa(command, args, { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit', reject: false })
if (result.exitCode === undefined && result.shortMessage !== undefined) console.error(result.shortMessage)
process.exitCode = result.exitCode ?? (result.code === 'ENOENT' ? 127 : 1)
`

/** A profile writer whose managed process range has no confirmed exit. */
export class PackageProcessCleanupError extends Error {}

/**
 * Terminate any remaining members and independently observe the managed range.
 * @param child - the original process handle.
 * @returns after the provider confirms exit and acknowledges the process permit.
 */
export async function confirmPackageProcessExit(child: SubprocessHandle): Promise<void> {
  try {
    child.terminate()
    if (await child.waitForExit(AbortSignal.timeout(CONFIRMATION_MS))) return
  } catch (cause) {
    throw new PackageProcessCleanupError('Package process cleanup is incomplete', { cause })
  }
  throw new PackageProcessCleanupError('Package process exit could not be confirmed')
}

/**
 * Preserve Windows package-manager shims inside the provider's native process range.
 * @param argv - executable and arguments.
 * @param host - actual platform and whether the executable carries its own package manager.
 * @returns direct argv or a fixed Node runner invoking the original command through Execa.
 */
export function packageProcessArgv(
  argv: readonly string[], host = { platform: process.platform, packaged: 'pkg' in process },
): readonly string[] {
  if (host.platform !== 'win32' || host.packaged) return argv
  return [process.execPath, '--input-type=module', '--eval', WINDOWS_COMMAND_RUNNER, '--', import.meta.resolve('execa'), ...argv]
}

/**
 * Start a package operation inside a local managed range.
 * @param spawn - local subprocess allocation.
 * @param argv - executable and arguments.
 * @param options - directory, explicit environment, cancellation and stream dispositions.
 * @returns the provider-owned, admitted process.
 */
export function spawnPackageProcess(
  spawn: PackageProcessSpawn, argv: readonly string[], options: Pick<SubprocessSpawnSpec, 'cwd' | 'env' | 'signal' | 'stdio'>,
): Promise<SubprocessHandle> {
  return spawn({ ...options, argv, resourceOrigin: 'infrastructure', graceMs: TERMINATION_GRACE_MS })
}

/** Captured result for registry and compatibility lookups. */
export interface PackageProcessOutput extends SubprocessOutcome {
  stdout: string
  stderr: string
  timedOut: boolean
}

/**
 * Read a managed package command's bounded response, including descendants' cleanup.
 * @param spawn - local subprocess allocation.
 * @param argv - executable and arguments.
 * @param options - invocation inputs and lookup deadline.
 * @returns exit facts and captured output.
 */
export async function capturePackageProcess(
  spawn: PackageProcessSpawn, argv: readonly string[],
  options: Pick<SubprocessSpawnSpec, 'cwd' | 'env' | 'signal'> & { timeoutMs?: number },
): Promise<PackageProcessOutput> {
  const deadline = options.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs)
  const signal = deadline === undefined ? options.signal
    : options.signal === undefined ? deadline : AbortSignal.any([options.signal, deadline])
  const collect = { maxBytes: LOOKUP_OUTPUT_BYTES }
  const child = await spawnPackageProcess(spawn, argv, {
    cwd: options.cwd, env: options.env, signal, stdio: { stdin: 'ignore', stdout: collect, stderr: collect },
  })
  let result: SubprocessOutcome
  let timedOut: boolean
  try {
    result = await child.done
    timedOut = deadline?.aborted === true
  } finally { await confirmPackageProcessExit(child) }
  options.signal?.throwIfAborted()
  const stdout = child.collected.stdout?.readFrom(0)
  const stderr = child.collected.stderr?.readFrom(0)
  if (stdout?.lossy === true || stderr?.lossy === true) throw new Error('Package process output exceeded its collection limit')
  return { ...result, stdout: stdout?.text ?? '', stderr: stderr?.text ?? '', timedOut }
}
