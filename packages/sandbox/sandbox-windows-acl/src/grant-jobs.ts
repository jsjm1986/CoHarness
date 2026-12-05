/** Retire a session's temporary write grant after its admitted Windows Jobs drain. */
import { randomUUID } from 'node:crypto'
import { lstat, readdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { closeHandleChecked, drainJob, isNullPtr, throwWin32 } from '@deepseek-ai/dsh-win32-process'
import { win32 } from './ffi.ts'

const nameFormat = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.job$/u
const JOB_QUERY_AND_TERMINATE = 0x000c

function name(record: string): string { return `Local\\dsh-acl-${record.slice(0, -4)}` }

async function remove(path: string): Promise<void> {
  try { await unlink(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/** Register the actual Job before resuming a confined process.
 * @param directory - provider-owned control directory outside the workspace and writable temp directory.
 * @param spawn - synchronous native creation, assignment and resume, retaining the named Job.
 * @returns the running child and its acknowledgement callback, callable only after Job quiescence.
 */
export async function admitAclJob<T>(
  directory: string, spawn: (jobName: string) => T,
): Promise<{ child: T; acknowledge(): Promise<void> }> {
  return withFileLock(join(directory, 'admission'), async () => {
    try {
      await lstat(join(directory, 'retired'))
      throw new Error('The Windows ACL grant is retiring.')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const record = `${randomUUID()}.job`, path = join(directory, record)
    await writeFile(path, '', { flag: 'wx', mode: 0o600 })
    let child: T
    try {
      child = spawn(name(record))
    } catch (error) {
      try { await remove(path) } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Windows ACL Job startup and record cleanup failed')
      }
      throw error
    }
    return { child, acknowledge: () => remove(path) }
  })
}

/** Refuse new work and drain the exact native Jobs attributed to one private temp grant.
 * @param directory - provider-owned admission and Job records.
 * @returns when every admitted Job has stopped using the grant.
 */
export async function retireAclJobs(directory: string): Promise<void> {
  // Publish the refusal even if an existing admission makes the lock unavailable.
  try { await writeFile(join(directory, 'retired'), '', { flag: 'wx', mode: 0o600 }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const records = await withFileLock(join(directory, 'admission'), async () => {
    return (await readdir(directory)).filter(record => nameFormat.test(record))
  })
  if (records.length === 0) return
  const api = await win32()
  const results = await Promise.allSettled(records.map(async (record) => {
    const job = api.openJobObjectW(JOB_QUERY_AND_TERMINATE, 0, name(record))
    if (isNullPtr(job)) {
      const code = api.getLastError()
      // A kill-on-close Job ceases to exist after its final handle and all its members are gone.
      if (code === 2) return
      throwWin32(api, 'OpenJobObjectW', code, 'managed Windows ACL Job')
    }
    try { await drainJob(api, job) } finally { closeHandleChecked(api, job, 'managed Windows ACL Job') }
  }))
  const failures = results.flatMap((result): unknown[] => result.status === 'rejected' ? [result.reason] : [])
  if (failures.length > 0) throw new AggregateError(failures, 'Windows ACL Job retirement failed')
}
