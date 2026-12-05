/** Filesystem admission and retirement ordering in the Windows ACL runner. */

import { existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { access, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { drainJob, type NativePtr, Win32Error } from '@deepseek-ai/dsh-win32-process'
import { expect, it, onTestFinished, vi } from 'vitest'
import { win32, type Win32Bindings } from '../src/ffi.ts'
import { admitAclJob, retireAclJobs } from '../src/grant-jobs.ts'

vi.mock('@deepseek-ai/dsh-win32-process', async importOriginal => ({
  ...await importOriginal<typeof import('@deepseek-ai/dsh-win32-process')>(),
  drainJob: vi.fn<typeof drainJob>(),
}))

vi.mock('../src/ffi.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/ffi.ts')>(),
  win32: vi.fn<typeof win32>(),
}))

async function root(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-acl-job-fixture-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  return directory
}

function recordPath(directory: string, jobName: string): string {
  return join(directory, jobName.slice('Local\\dsh-acl-'.length) + '.job')
}

it('keeps admission closed after retirement times out and a subsequent drain succeeds', async () => {
  const directory = await root()
  const acquired = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const earlierAdmission = withFileLock(join(directory, 'admission'), async () => {
    acquired.resolve(undefined)
    await release.promise
  })
  await acquired.promise
  const retiring = retireAclJobs(directory)
  const timedOut = expect(retiring).rejects.toThrow('timed out waiting for the writer lock')
  try {
    await vi.waitFor(() => access(join(directory, 'retired')))
    await timedOut
    const start = vi.fn()
    const rejected = expect(admitAclJob(directory, start)).rejects.toThrow('grant is retiring')
    release.resolve(undefined)
    await Promise.all([earlierAdmission, rejected])
    await retireAclJobs(directory)
    expect(start).not.toHaveBeenCalled()
  } finally {
    release.resolve(undefined)
    await Promise.allSettled([earlierAdmission, retiring])
  }
}, 10_000)

it('removes the record after a failed native launch and preserves the startup error', async () => {
  const directory = await root()
  const failure = new Error('native launch refused before creating a child')
  await expect(admitAclJob(directory, () => { throw failure })).rejects.toBe(failure)
  expect(await readdir(directory)).toEqual([])
})

it('records a Job before launch and allows repeated acknowledgement', async () => {
  const directory = await root()
  const admitted = await admitAclJob(directory, (jobName) => {
    expect(existsSync(recordPath(directory, jobName))).toBe(true)
    return jobName
  })
  await admitted.acknowledge()
  await admitted.acknowledge()
  expect(await readdir(directory)).toEqual([])
})

it('reports launch and record cleanup failures together', async () => {
  const directory = await root()
  const launchFailure = new Error('fixture launch failure')
  await expect(admitAclJob(directory, (jobName) => {
    const path = recordPath(directory, jobName)
    unlinkSync(path)
    mkdirSync(path)
    throw launchFailure
  })).rejects.toMatchObject({
    message: 'Windows ACL Job startup and record cleanup failed',
    errors: [launchFailure, expect.any(Error) as Error],
  })
})

it('reports failure to publish retirement when the registry disappeared', async () => {
  const directory = await root()
  await expect(retireAclJobs(join(directory, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('waits for every open Job to stop and reports an unavailable Job separately', async () => {
  const directory = await root()
  const closed = await admitAclJob(directory, jobName => jobName)
  const denied = await admitAclJob(directory, jobName => jobName)
  const running = await admitAclJob(directory, jobName => jobName)
  const unconfirmed = await admitAclJob(directory, jobName => jobName)
  const ongoing = 19n as NativePtr
  const unknown = 23n as NativePtr
  const drainFailure = new Error('fixture drain could not confirm exit')
  const started = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const finished = vi.fn()
  let lastError = 0
  let denyOpen = true
  const openJobObjectW = vi.fn<Win32Bindings['openJobObjectW']>((_access, _inherit, jobName) => {
    if (jobName === running.child) return ongoing
    if (jobName === unconfirmed.child) return unknown
    lastError = jobName === denied.child && denyOpen ? 5 : 2
    return 0n as NativePtr
  })
  const closeHandle = vi.fn<Win32Bindings['closeHandle']>(() => 1)
  const api: Partial<Win32Bindings> = { openJobObjectW, closeHandle, getLastError: () => lastError }
  vi.mocked(win32).mockResolvedValueOnce(api as Win32Bindings)
  vi.mocked(drainJob).mockImplementation(async (_bindings, job) => {
    if (job === unknown) throw drainFailure
    started.resolve(undefined)
    await release.promise
  })
  const retiring = retireAclJobs(directory).finally(finished)
  const result = expect(retiring).rejects.toMatchObject({
    message: 'Windows ACL Job retirement failed',
    errors: expect.arrayContaining([new Win32Error('OpenJobObjectW', 5, 'managed Windows ACL Job'), drainFailure]) as Error[],
  })
  try {
    await Promise.race([started.promise, result.then(() => { throw new Error('retirement settled before the live Job drained') })])
    expect(finished).not.toHaveBeenCalled()
    expect(closeHandle).not.toHaveBeenCalledWith(ongoing)
  } finally {
    release.resolve(undefined)
    await result
  }
  expect(openJobObjectW).toHaveBeenCalledWith(0x000c, 0, denied.child)
  expect(openJobObjectW).toHaveBeenCalledWith(0x000c, 0, closed.child)
  expect(drainJob).toHaveBeenCalledWith(api, ongoing)
  expect(closeHandle).toHaveBeenCalledTimes(2)
  expect(closeHandle).toHaveBeenCalledWith(ongoing)
  expect(closeHandle).toHaveBeenCalledWith(unknown)

  denyOpen = false
  vi.mocked(win32).mockResolvedValueOnce(api as Win32Bindings)
  vi.mocked(drainJob).mockResolvedValue(undefined)
  await expect(retireAclJobs(directory)).resolves.toBeUndefined()
})
