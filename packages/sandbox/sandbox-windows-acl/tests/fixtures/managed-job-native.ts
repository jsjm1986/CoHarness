/** Exercise the CLI runner and live Windows Job with a real temporary write grant. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { AclWriteGrant, retireAclJobs, workspaceWriteSid, tempWriteSid } from '../../src/index.ts'

async function verify(): Promise<void> {
  assert.equal(process.platform, 'win32')
  const root = mkdtempSync(join(tmpdir(), 'dsh-native-grant-'))
  const workspace = join(root, 'work'), temp = join(root, 'temp'), jobs = `${temp}.jobs`
  for (const directory of [workspace, temp, jobs]) mkdirSync(directory)
  const sid = tempWriteSid(temp), grant = AclWriteGrant.create(sid)
  grant.add(temp)
  const ready = join(temp, 'ready'), late = join(temp, 'late'), registry = join(jobs, 'restricted-write-proof')
  const flags = ['--workspace', workspace, '--temp', temp, '--mode', 'workspace-write', '--write-sid', workspaceWriteSid(workspace),
    '--temp-write-sid', sid, '--job-control', jobs]
  const script = fileURLToPath(import.meta.url)
  const runner = spawn(process.execPath, [script, '--runner', ...flags, '--', process.execPath, '-e',
    `const fs=require('node:fs'); try { fs.writeFileSync(process.argv[1],'unexpected'); process.exit(23) } catch (error) { if (error.code !== 'EACCES' && error.code !== 'EPERM') throw error }
     fs.writeFileSync(process.argv[2],'ready'); setTimeout(()=>fs.writeFileSync(process.argv[3],'late'),20000)`, registry, ready, late], { stdio: 'inherit' })
  const closed = once(runner, 'close')
  try {
    const deadline = AbortSignal.timeout(12_000)
    while (!existsSync(ready) && runner.exitCode === null) await pause(20, undefined, { signal: deadline })
    assert(existsSync(ready), `runner stopped with ${String(runner.exitCode)}`)
    assert((await readdir(jobs)).some(name => name.endsWith('.job')))
    await retireAclJobs(jobs)
    assert.equal((await closed)[0], 1)
    assert.equal(existsSync(late), false)
    const rejected = spawn(process.execPath, [script, '--runner', ...flags, '--', process.execPath, '-e', 'process.exit(99)'], { stdio: 'inherit' })
    assert.equal((await once(rejected, 'close'))[0], 127)
    console.log('Windows named Job drained before temp grant withdrawal. Later admission and restricted registry writes were refused.')
  } finally {
    runner.kill()
    await closed
    grant.dispose()
    rmSync(root, { recursive: true, force: true })
  }
}

if (process.argv[2] === '--runner') {
  process.argv.splice(2, 1)
  await import('../../src/runner.ts')
} else await verify()
