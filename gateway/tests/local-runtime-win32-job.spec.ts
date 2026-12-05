/** Windows Job ownership, named recovery, and legacy journal compatibility. */
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { afterEach, expect, it as test } from 'vitest'
import { LocalRuntimeOwnerStore, type LocalRuntimeOwnerLease } from '../src/local-runtime-owner.ts'
import { assignRuntimeKillJob, win32RuntimeJobEmpty, type Win32RuntimeJob } from '../src/local-runtime-win32-job.ts'

const it = test.skipIf(process.platform !== 'win32')
const elsewhere = test.skipIf(process.platform === 'win32')
const directories: string[] = [], leases: LocalRuntimeOwnerLease[] = []
const identity = { node: 'job-node', kind: 'user' as const, ownerId: 3, runtimeKey: 'user-3',
  generation: 1, credentialHash: 'b'.repeat(64) }
afterEach(async () => {
  try { for (const lease of leases.splice(0)) await lease.close() }
  finally { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }) }
})
async function store() {
  const root = await mkdtemp(join(tmpdir(), 'hgw-win32-job-')); directories.push(root)
  const owner = new LocalRuntimeOwnerStore(join(root, 'owners'), identity)
  const lease = await owner.acquire(); leases.push(lease)
  return { owner, lease }
}

elsewhere('refuses native ownership calls off Windows without throwing a platform-specific error', () => {
  for (const call of [
    () => assignRuntimeKillJob(1, randomUUID()),
    () => win32RuntimeJobEmpty(randomUUID(), 'observe'),
  ]) expect(call).toThrow('unavailable')
})

elsewhere('persists the creation witness beside groupPid and keeps both immutable', async () => {
  const { owner, lease } = await store()
  const reserved = await lease.create('b5fbc474-5e65-4c06-8c46-8683ac34fce0')
  const started = await lease.publish({ ...reserved, phase: 'starting', groupPid: 1234, groupStartedAt: 1_700_000_000_000,
    url: 'http://127.0.0.1:43210/' })
  expect((await owner.read())?.groupStartedAt).toBe(1_700_000_000_000)
  await expect(lease.publish({ ...started, phase: 'running', groupStartedAt: 1_700_000_000_001 }))
    .rejects.toThrow('capability changed')
})

elsewhere('rejects a creation witness with no owning process id', async () => {
  const { lease } = await store()
  const reserved = await lease.create('b5fbc474-5e65-4c06-8c46-8683ac34fce0')
  await expect(lease.publish({ ...reserved, phase: 'starting', groupStartedAt: 1_700_000_000_000,
    url: 'http://127.0.0.1:43210/' })).rejects.toThrow()
})

it('reopens and retires the named Job with its inherited descendant', async () => {
  const nonce = randomUUID()
  const program = `
const { spawn } = require('node:child_process')
process.once('message', () => {
  const descendant = spawn(process.execPath, ['--eval', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'ignore'] })
  descendant.once('spawn', () => process.send('ready'))
})
`
  const child = spawn(process.execPath, ['--eval', program], { stdio: ['ignore', 'pipe', 'ignore', 'ipc'] })
  const closed = once(child, 'close', { signal: AbortSignal.timeout(10_000) })
  let job: Win32RuntimeJob | undefined
  try {
    await once(child, 'spawn')
    if (child.pid === undefined) throw new Error('The Job fixture spawned without a process id')
    job = assignRuntimeKillJob(child.pid, nonce)
    const ready = once(child, 'message', { signal: AbortSignal.timeout(10_000) })
    child.send('spawn')
    expect((await ready)[0]).toBe('ready')
    expect(win32RuntimeJobEmpty(nonce, 'observe')).toBe(false)
    expect(() => assignRuntimeKillJob(child.pid!, nonce)).toThrow('already exists')
    expect(win32RuntimeJobEmpty(nonce, 'terminate')).toBe(false)
    await closed
  } finally {
    try { job?.close() }
    finally {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await closed
    }
  }
  expect(child.exitCode).not.toBeNull()
  expect(win32RuntimeJobEmpty(nonce, 'observe')).toBe(true)
})
