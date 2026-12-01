/** Startup sweep admission based on a process owner and reverified directory metadata. */

import { lstat, mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { discoverDefaultRoots, sweepSpillRoots } from '../src/cleanup.ts'
import { DEFAULT_ROOT_PREFIX } from '../src/store.ts'

vi.mock('node:fs/promises', { spy: true })

async function fixture(): Promise<string> {
  const base = await mkdtemp(join(tmpdir(), 'dsh-spill-guard-'))
  onTestFinished(async () => {
    vi.resetAllMocks()
    await rm(base, { recursive: true, force: true })
  })
  return realpath(base)
}

it('keeps roots with an owner PID outside the process probe range', async () => {
  const base = await fixture()
  const oversizedPid = 2_147_483_648
  const unsupported = join(base, `${DEFAULT_ROOT_PREFIX}${String(oversizedPid)}-abcdef`)
  const oldRoot = join(base, `${DEFAULT_ROOT_PREFIX}legacy`)
  await mkdir(unsupported)
  await mkdir(oldRoot)
  const probe = vi.spyOn(process, 'kill')
  try {
    expect(await discoverDefaultRoots(vi.fn(), base)).toEqual([oldRoot])
    expect(probe).not.toHaveBeenCalledWith(oversizedPid, 0)
  } finally { probe.mockRestore() }
})

it('discovers a PID-tagged root when the process probe reports that its owner exited', async () => {
  const base = await fixture()
  const pid = 2_123_456_789
  const prior = join(base, `${DEFAULT_ROOT_PREFIX}${String(pid)}-abcdef`)
  await mkdir(prior)
  const kill = process.kill.bind(process)
  const probe = vi.spyOn(process, 'kill').mockImplementation((targetPid, signal) => {
    if (targetPid === pid && signal === 0) {
      throw Object.assign(new Error('Owner has exited'), { code: 'ESRCH' })
    }
    return kill(targetPid, signal)
  })
  try {
    expect(await discoverDefaultRoots(vi.fn(), base)).toEqual([prior])
    expect(probe).toHaveBeenCalledWith(pid, 0)
  } finally { probe.mockRestore() }
})

it('preserves an empty discovered root when its directory metadata cannot be reverified', async () => {
  const base = await fixture()
  const root = join(base, 'owned-root')
  const other = join(base, 'ordinary-file')
  await mkdir(root, { mode: 0o700 })
  await writeFile(other, '')
  const ordinaryFile = await stat(other)
  vi.mocked(readdir).mockImplementationOnce(async () => {
    vi.mocked(lstat).mockResolvedValueOnce(ordinaryFile)
    return []
  })

  await sweepSpillRoots({
    roots: [{ path: root, pruneWhenEmpty: true }],
    cutoffMs: Date.now(),
    warn: vi.fn(),
  })

  expect(vi.mocked(readdir)).toHaveBeenCalledWith(root)
  expect(vi.mocked(lstat)).toHaveBeenLastCalledWith(root)
  expect((await stat(root)).isDirectory()).toBe(true)
})
