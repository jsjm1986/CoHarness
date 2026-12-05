/** Linux cgroup ownership for one recoverable local Runtime generation. */
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runGatewayChildCommand } from './child-command.ts'
import type { LocalRuntimeOwnerRecord } from './local-runtime-owner.ts'

/** Literal scope argv support established by an actual user-manager launch. */
export type LocalLinuxScopeMode = 'literal-option' | 'literal-default'

/**
 * Probe the user manager before reserving native descendant containment.
 * @param timeoutMs - control-command deadline.
 * @param signal - caller cancellation retained through the native probe.
 * @returns the supported literal argv mode, or absence on hosts without a user manager.
 */
export async function probeLocalLinuxScope(timeoutMs: number, signal?: AbortSignal): Promise<LocalLinuxScopeMode | undefined> {
  signal?.throwIfAborted()
  if (process.platform !== 'linux') return undefined
  const base = ['--user', '--scope', '--quiet', '--collect', `--unit=dsh-runtime-probe-${randomUUID()}`]
  try {
    await runGatewayChildCommand('systemd-run', [...base, '--expand-environment=no', '--', '/bin/true'], timeoutMs, signal)
    return 'literal-option'
  } catch (error) {
    signal?.throwIfAborted()
    const stderr = (error as { stderr?: unknown }).stderr
    if (typeof stderr !== 'string' || !/unrecognized option\b.*expand-environment/u.test(stderr)) return undefined
  }
  try {
    await runGatewayChildCommand('systemd-run', [...base, '--', '/bin/true'], timeoutMs, signal)
    return 'literal-default'
  } catch {
    signal?.throwIfAborted()
    // A failed real scope probe leaves the existing POSIX process-group mode selected.
    return undefined
  }
}

/**
 * Derive the native slice from the private, immutable allocation nonce.
 * @param record - exact generation's owner record.
 * @returns its non-reusable unit name, independent of operating-system PIDs.
 */
export function localRuntimeSlice(record: LocalRuntimeOwnerRecord): string {
  return `dshruntime${record.nonce.replaceAll('-', '')}.slice`
}

/**
 * Wrap a Runtime in a scope whose slice also owns independently grouped descendants.
 * @param record - exact native allocation.
 * @param mode - successful literal-argv probe result.
 * @param command - resolved Runtime executable and arguments.
 * @returns the systemd-run executable and literal arguments.
 */
export function localLinuxRuntimeCommand(record: LocalRuntimeOwnerRecord, mode: LocalLinuxScopeMode, command: string[]): string[] {
  const slice = localRuntimeSlice(record)
  return ['systemd-run', '--user', '--scope', '--quiet', '--collect', `--slice=${slice}`,
    `--unit=${slice.replace(/\.slice$/u, '.scope')}`,
    ...mode === 'literal-option' ? ['--expand-environment=no'] : [], '--', ...command]
}

/**
 * Observe the complete slice, including child scopes, before releasing admission.
 * @param record - exact native allocation.
 * @param timeoutMs - control-command deadline.
 * @returns whether the manager confirms no remaining processes; query failures propagate.
 */
export async function localLinuxRuntimeEmpty(record: LocalRuntimeOwnerRecord, timeoutMs: number): Promise<boolean> {
  return (await observeSlice(localRuntimeSlice(record), timeoutMs)).empty
}

async function observeSlice(slice: string, timeoutMs: number): Promise<{ empty: boolean; controlGroup: string }> {
  const { stdout } = await runGatewayChildCommand('systemctl', ['--user', 'show', slice,
    '--property=LoadState', '--property=ActiveState', '--property=TasksCurrent', '--property=ControlGroup'], timeoutMs)
  const fields = new Map<string, string>()
  for (const line of stdout.trim().split(/\r?\n/u)) {
    const split = line.indexOf('=')
    if (split < 1 || fields.has(line.slice(0, split))) throw new Error('Invalid local Runtime slice observation')
    fields.set(line.slice(0, split), line.slice(split + 1))
  }
  const load = fields.get('LoadState'), active = fields.get('ActiveState'), tasks = fields.get('TasksCurrent')
  const controlGroup = fields.get('ControlGroup')
  if (fields.size !== 4 || controlGroup === undefined || !['loaded', 'not-found'].includes(load ?? '')
    || !['active', 'activating', 'deactivating', 'inactive', 'failed'].includes(active ?? '')
    || tasks !== '[not set]' && !/^\d+$/u.test(tasks ?? '')) throw new Error('Invalid local Runtime slice observation')
  return { empty: tasks === '0' || ['inactive', 'failed'].includes(active!) && tasks === '[not set]', controlGroup }
}

/**
 * Force all members of the generation's slice to exit and retire its unit.
 * @param record - exact native allocation, recovered without using a saved numeric PID.
 * @param timeoutMs - control-command deadline.
 */
export async function stopLocalLinuxRuntime(record: LocalRuntimeOwnerRecord, timeoutMs: number): Promise<void> {
  const slice = localRuntimeSlice(record)
  const { empty, controlGroup } = await observeSlice(slice, timeoutMs)
  if (!empty && controlGroup !== '') {
    const components = controlGroup.slice(1).split('/')
    if (!controlGroup.startsWith('/') || components.at(-1) !== slice
      || components.some(component => component === '' || component === '.' || component === '..' || component.includes('\0'))) {
      throw new Error('Invalid local Runtime slice cgroup')
    }
    try {
      await writeFile(join('/sys/fs/cgroup', ...components, 'cgroup.kill'), '1\n', {
        flag: constants.O_WRONLY | constants.O_NOFOLLOW,
      })
    } catch (error) {
      // An inaccessible cgroup kill file leaves subtree termination to the slice's systemd stop job.
      if (!['ENOENT', 'EACCES', 'EPERM', 'EROFS'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    }
  }
  await runGatewayChildCommand('systemctl', ['--user', 'stop', slice], timeoutMs)
  if (!(await observeSlice(slice, timeoutMs)).empty) throw new Error('Local Runtime descendant slice remains occupied')
}
