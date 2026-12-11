/** Real kernel leases fence local-runtime allocation across Gateway process lifetimes. */
import { mkdtemp, chmod, mkdir, readFile, readdir, rm, rename, symlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it as kernelTest, vi } from 'vitest'
import {
  LocalRuntimeOwnerStore, localRuntimeOwnerStores, pruneSupersededPreviousBootRecords,
  type LocalRuntimeOwnerLease, type LocalRuntimeOwnerRecord,
} from '../src/local-runtime-owner.ts'
import { LocalRuntimeControl } from '../src/local-runtime-control.ts'
import { localKernelBootId } from '../src/local-runtime-protocol.ts'
import * as ownerAcl from '../src/local-runtime-owner-win32-acl.ts'
import { tightenPrivateFileAcl } from '../src/node-private-file.ts'
import { runGatewayChildCommand, runWindowsShellProbe } from '../src/child-command.ts'

const roots: string[] = [], leases: LocalRuntimeOwnerLease[] = []
const it = kernelTest.skipIf(!['darwin', 'linux'].includes(process.platform))
const bootId = 'b5fbc474-5e65-4c06-8c46-8683ac34fce0'
const identity = { node: 'owned-node', kind: 'project' as const, ownerId: 7, runtimeKey: 'project-7',
  generation: 2, credentialHash: 'a'.repeat(64) }
afterEach(async () => {
  try { for (const lease of leases.splice(0)) await lease.close() }
  finally { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) }
})
async function store() {
  const root = await mkdtemp(join(tmpdir(), 'hgw-local-owner-')); roots.push(root)
  return new LocalRuntimeOwnerStore(join(root, 'owners'), identity)
}
async function acquire(owner: LocalRuntimeOwnerStore) {
  const lease = await owner.acquire(); leases.push(lease); return lease
}

kernelTest.runIf(process.platform === 'win32')('publishes private owner records and checkpoints with the protected Windows file DACL', async () => {
  const owner = await store()
  await mkdir(owner.directory)
  await tightenPrivateFileAcl(owner.directory)
  const reference = join(owner.directory, 'reference')
  await writeFile(reference, '', { flag: 'wx' })
  await tightenPrivateFileAcl(reference)
  const lease = await acquire(owner)
  const reserved = await lease.create(bootId)
  const starting = await lease.publish({ ...reserved, phase: 'starting', url: 'http://127.0.0.1:1/', groupPid: process.pid })
  await lease.publish({ ...starting, phase: 'stopping' })
  await lease.recordShutdownOutcome('confirmed')
  const check = '& { $ErrorActionPreference="Stop"; $ref=[IO.File]::GetAccessControl($args[0]); '
    + 'foreach($file in $args[1..2]){$acl=[IO.File]::GetAccessControl($file); '
    + 'if(!$acl.AreAccessRulesProtected -or $acl.Sddl -ne $ref.Sddl){throw "Unexpected owner file ACL"}} }'
  await runWindowsShellProbe(['-NoProfile', '-NonInteractive', '-Command', check, reference, owner.recordPath, owner.shutdownReceiptPath], 30_000)

  await runGatewayChildCommand('icacls.exe', [reference, '/grant', '*S-1-1-0:(R)'], 10_000)
  expect(await ownerAcl.probeNativeWindowsOwnerAcl(reference)).toBe('not-private')
  await ownerAcl.protectRuntimeOwnerFile(reference)
  expect(await ownerAcl.probeNativeWindowsOwnerAcl(reference)).toBe('private')
  await expect(ownerAcl.protectRuntimeOwnerFile(join(owner.directory, 'absent'))).rejects.toThrow()
}, 30_000)

it('keeps the prior owner record when the empty replacement cannot be protected', async () => {
  const owner = await store(), lease = await acquire(owner)
  const reserved = await lease.create(bootId)
  const protection = vi.spyOn(ownerAcl, 'protectRuntimeOwnerFile').mockImplementationOnce(async file => {
    expect(await readFile(file)).toHaveLength(0)
    throw new Error('cannot protect owner replacement')
  })
  try {
    await expect(lease.publish({ ...reserved, phase: 'starting', url: 'http://127.0.0.1:1/', groupPid: process.pid }))
      .rejects.toThrow('cannot protect owner replacement')
    expect(await owner.read()).toEqual(reserved)
    expect((await readdir(owner.directory)).filter(file => file.endsWith('.tmp'))).toEqual([])
  } finally { protection.mockRestore() }
})

it('retains one exclusive inode and immutable generation identity until its descriptor closes', async () => {
  const owner = await store(), lease = await acquire(owner)
  const record = await lease.create(bootId)
  expect((await owner.read())?.phase).toBe('reserved')
  expect(record.lock).toEqual(lease.witness)
  await expect(owner.acquire()).rejects.toMatchObject({ code: expect.stringMatching(/^E(?:AGAIN|WOULDBLOCK)$/u) })
  await lease.close()
  const recovered = await acquire(owner)
  expect((await owner.read())?.nonce).toBe(record.nonce)
  await expect(recovered.create(bootId)).rejects.toThrow('already fenced')
})

it('proves only stopped generations without cancelling or reaping a busy or unknown writer',async()=>{
  const owner=await store(),lease=await acquire(owner),record=await lease.create(await localKernelBootId())
  const control=new LocalRuntimeControl(owner,5000),before=await readFile(owner.recordPath,'utf8')
  await expect(control.assertQuiescent()).rejects.toMatchObject({code:expect.stringMatching(/^E(?:AGAIN|WOULDBLOCK)$/u)})
  await lease.close()
  await expect(control.assertQuiescent()).rejects.toThrow('confirmed stopped receipt')
  expect(await readFile(owner.recordPath,'utf8')).toBe(before)
  await expect(readFile(owner.cancellationPath)).rejects.toMatchObject({code:'ENOENT'})
  const stopped=await acquire(owner);await stopped.publish({...record,phase:'stopped'});await stopped.close()
  const final=await readFile(owner.recordPath,'utf8')
  await control.assertQuiescent()
  expect(await readFile(owner.recordPath,'utf8')).toBe(final)
  await expect(readFile(owner.cancellationPath)).rejects.toMatchObject({code:'ENOENT'})
  const newer=new LocalRuntimeOwnerStore(owner.directory,{...identity,generation:9,credentialHash:'b'.repeat(64)})
  const allocation=await acquire(newer);await allocation.create(record.bootId);await allocation.close()
  const stores=await localRuntimeOwnerStores(owner.directory,identity)
  expect(stores.map(store=>store.identity.generation).sort((a,b)=>a-b)).toEqual([2,9])
  await expect(new LocalRuntimeControl(stores.find(store=>store.identity.generation===9)!,5000).assertQuiescent()).rejects.toThrow('confirmed stopped receipt')
})

it('keeps an inherited kernel lease after its Gateway descriptor closes', async () => {
  const owner = await store(), lease = await acquire(owner)
  const record = await lease.create(bootId)
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx/esm'),
    fileURLToPath(new URL('./fixtures/local-runtime-owner-child.ts', import.meta.url))], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc', lease.fd],
    env: { TSX_TSCONFIG_PATH: fileURLToPath(new URL('../tsconfig.run.json', import.meta.url)) },
  })
  const closed = once(child, 'close')
  try {
    if (child.stdout === null) throw new Error('The owned lock fixture has no readiness pipe')
    child.send({ directory: owner.directory, record })
    await Promise.race([once(child.stdout, 'data'), closed.then(() => { throw new Error('The owned lock fixture exited before readiness') })])
    await lease.close()
    await expect(owner.acquire()).rejects.toMatchObject({ code: expect.stringMatching(/^E(?:AGAIN|WOULDBLOCK)$/u) })
    child.kill('SIGTERM')
    await closed
    expect((await acquire(owner)).witness).toEqual(lease.witness)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  }
})

it('closes allocation permanently after a committed stop and cannot mutate its capability', async () => {
  const owner = await store(), lease = await acquire(owner)
  const reserved = await lease.create(bootId)
  for (const mutation of [
    { token: 'x'.repeat(43) }, { bootId: '6b240d18-3ae8-431b-97aa-cc7a672c764d' },
    { identity: { ...identity, generation: 3 } }, { lock: { device: '0', inode: '0' } }, { nativeRange: 'linux-slice' as const },
  ]) await expect(lease.publish({ ...reserved, ...mutation, phase: 'starting', groupPid: 1234, url: 'http://127.0.0.1:43210/' })).rejects.toThrow('capability changed')
  const starting = await lease.publish({ ...reserved, phase: 'starting', groupPid: 1234, url: 'http://127.0.0.1:43210/' })
  await expect(lease.publish({ ...starting, phase: 'running', groupPid: 1235 })).rejects.toThrow('capability changed')
  await expect(lease.publish({ ...starting, phase: 'running', url: 'http://127.0.0.1:43211/' })).rejects.toThrow('capability changed')
  const running = await lease.publish({ ...starting, phase: 'running' })
  await expect(lease.publish({ ...running, phase: 'reserved' })).rejects.toThrow('transition is fenced')
  const stopping = await lease.publish({ ...running, phase: 'stopping' })
  await expect(lease.publish({ ...stopping, posixGroupStop: true })).rejects.toThrow('capability changed')
  await expect(lease.recordPosixGroupStop()).rejects.toThrow('original supervising process')
  const stopped = await lease.publish({ ...stopping, phase: 'stopped' })
  await expect(lease.publish({ ...stopped, phase: 'starting' })).rejects.toThrow('transition is fenced')
  await expect(lease.create(bootId)).rejects.toThrow('already fenced')
})

it('retains native descendant containment across recovery and rejects its removal', async () => {
  const owner = await store(), lease = await acquire(owner)
  const record = await lease.create(bootId, 'linux-slice')
  expect((await owner.read())?.nativeRange).toBe('linux-slice')
  const { nativeRange: _nativeRange, ...downgraded } = record
  await expect(lease.publish({ ...downgraded, phase: 'stopped' })).rejects.toThrow('capability changed')
  await lease.close()
  const recovered = await acquire(owner)
  expect((await owner.read())?.nativeRange).toBe('linux-slice')
  await recovered.publish({ ...record, phase: 'stopped' })
})

it('joins already admitted mutations before close and refuses later mutations', async () => {
  const owner = await store(), lease = await acquire(owner)
  const created = lease.create(bootId), closed = lease.close()
  await expect(created).resolves.toMatchObject({ phase: 'reserved' })
  await closed
  await expect(lease.create(bootId)).rejects.toThrow('lease is closed')
  expect((await owner.read())?.phase).toBe('reserved')
})

it('records cancellation before reservation without allowing the generation to start', async () => {
  const owner = await store(), lease = await acquire(owner)
  expect(await owner.cancelled()).toBe(false)
  await owner.cancel()
  expect(await owner.cancelled()).toBe(true)
  await expect(lease.create(bootId)).rejects.toThrow('already fenced')
})

it('refuses replaced lock inodes instead of treating the replacement as idle', async () => {
  const owner = await store(), lease = await acquire(owner)
  const record = await lease.create(bootId)
  await rename(owner.lockPath, `${owner.lockPath}.original`)
  await writeFile(owner.lockPath, '', { mode: 0o600 })
  await expect(owner.read()).rejects.toThrow('lock was replaced')
  await expect(lease.publish({ ...record, phase: 'stopped' })).rejects.toThrow('lock was replaced')
})

it('refuses symbolic links and malformed, oversized or public recovery records', async () => {
  const owner = await store(), lease = await acquire(owner)
  const original = await lease.create(bootId)
  await chmod(owner.recordPath, 0o644)
  await expect(owner.read()).rejects.toThrow('bounded private file')
  await chmod(owner.recordPath, 0o600)
  await writeFile(owner.recordPath, ' '.repeat(65_537))
  await expect(owner.read()).rejects.toThrow('bounded private file')
  for (const change of [
    { identity: { ...identity, ownerId: 8 } }, { phase: 'missing' },
    { url: 'https://127.0.0.1:43210/' }, { url: 'http://example.test/' }, { url: 'http://127.0.0.1:43210/?token=hidden' },
  ]) {
    await writeFile(owner.recordPath, JSON.stringify({ ...original, ...change }))
    await expect(owner.read()).rejects.toBeInstanceOf(Error)
  }
  await rm(owner.recordPath)
  await writeFile(`${owner.recordPath}.other`, JSON.stringify(original), { mode: 0o600 })
  await symlink(`${owner.recordPath}.other`, owner.recordPath)
  await expect(owner.read()).rejects.toMatchObject({ code: 'ELOOP' })
})

it('keeps each credential fingerprint and generation in a separate recovery namespace', async () => {
  const owner = await store(), lease = await acquire(owner)
  await lease.create(bootId)
  for (const changed of [{ ...identity, generation: 3 }, { ...identity, credentialHash: 'b'.repeat(64) }]) {
    const other = new LocalRuntimeOwnerStore(owner.directory, changed)
    expect(other.recordPath).not.toBe(owner.recordPath)
    expect(await other.read()).toBeUndefined()
    await (await acquire(other)).create(bootId)
  }
})

it('rejects public control directories and oversized emitted records before committing a reservation', async () => {
  const owner = await store()
  await owner.cancel()
  await chmod(owner.directory, 0o777)
  await expect(owner.read()).rejects.toThrow('private directory')
  await expect(owner.acquire()).rejects.toThrow('private directory')
  await expect(owner.cancel()).rejects.toThrow('private directory')
  await chmod(owner.directory, 0o700)
  const large = new LocalRuntimeOwnerStore(owner.directory, { ...identity, runtimeKey: '项'.repeat(24_000) })
  await expect((await acquire(large)).create(bootId)).rejects.toThrow('byte limit')
  expect(await large.read()).toBeUndefined()
})

it('validates external generation metadata before deriving any recovery path', async () => {
  const owner = await store()
  expect(() => new LocalRuntimeOwnerStore('relative', identity)).toThrow('absolute private directory')
  for (const invalid of [null, { ...identity, kind: 'other' }, { ...identity, generation: -1 }, { ...identity, credentialHash: '../secret' }]) {
    expect(() => new LocalRuntimeOwnerStore(owner.directory, invalid)).toThrow()
  }
})

it('persists uncertain cleanup without reopening a running or stopped generation', async () => {
  const owner = await store(), lease = await acquire(owner)
  const reserved = await lease.create(bootId)
  await expect(lease.publish({ ...reserved, phase: 'starting' })).rejects.toThrow('endpoint and process group')
  const starting = await lease.publish({ ...reserved, phase: 'starting', groupPid: 1234, url: 'http://127.0.0.1:43210/' })
  const uncertain = await lease.publish({ ...starting, phase: 'uncertain' })
  expect((await owner.read())?.phase).toBe('uncertain')
  const stopping = await lease.publish({ ...uncertain, phase: 'stopping' })
  await lease.publish({ ...stopping, phase: 'stopped' })
  const bytes = await readFile(owner.recordPath, 'utf8')
  expect((JSON.parse(bytes) as LocalRuntimeOwnerRecord).phase).toBe('stopped')
})

it('requires an immutable kernel coalition ID on allocated darwin-coalition generations', async () => {
  const owner = await store(), lease = await acquire(owner)
  const reserved = await lease.create(bootId, 'darwin-coalition')
  expect(reserved.nativeRange).toBe('darwin-coalition')
  expect(reserved.darwinCoalitionId).toBeUndefined()
  await expect(lease.publish({
    ...reserved, phase: 'starting', groupPid: 1234, url: 'http://127.0.0.1:43210/',
  })).rejects.toThrow('darwin-coalition allocation requires its kernel coalition ID')
  const starting = await lease.publish({
    ...reserved, phase: 'starting', groupPid: 1234, url: 'http://127.0.0.1:43210/', darwinCoalitionId: '31519',
  })
  await expect(lease.publish({ ...starting, phase: 'running', darwinCoalitionId: '31520' })).rejects.toThrow('capability changed')
  const { darwinCoalitionId: _stripped, ...withoutCoalition } = starting
  await expect(lease.publish({ ...withoutCoalition, phase: 'running' })).rejects.toThrow('darwin-coalition allocation requires its kernel coalition ID')
  const running = await lease.publish({ ...starting, phase: 'running' })
  expect(running.darwinCoalitionId).toBe('31519')
})

it('prunes only superseded stopped previous-boot records while retaining unretired, current-boot, highest-generation, and newest evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hgw-owner-gc-'))
  roots.push(root)
  const dir = join(root, 'owners')
  const olderBoot = '5a130c07-29d7-420a-8699-bb69561b553c'
  const previousBoot = '6b240d18-3ae8-431b-97aa-cc7a672c764d'
  const currentBoot = bootId

  const writeGen = async (
    runtimeKey: string,
    generation: number,
    recordBootId: string,
    options: { holdLock?: boolean; phase?: 'reserved' | 'running' | 'stopped'; mtimeSeconds?: number; withArtifacts?: boolean } = {},
  ) => {
    const s = new LocalRuntimeOwnerStore(dir, {
      ...identity, runtimeKey, generation, credentialHash: String(generation).padStart(64, 'a'),
    })
    const l = await acquire(s)
    const r = await l.create(recordBootId)
    const phase = options.phase ?? 'stopped'
    if (phase === 'running' || phase === 'stopped') {
      const st = await l.publish({ ...r, phase: 'starting', groupPid: 100 + generation, url: `http://127.0.0.1:${String(40000 + generation)}/` })
      if (phase === 'running') {
        await l.publish({ ...st, phase: 'running' })
      } else {
        const stopping = await l.publish({ ...st, phase: 'stopping' })
        if (options.withArtifacts) {
          await s.cancel()
          await l.recordShutdownOutcome('confirmed')
        }
        await l.publish({ ...stopping, phase: 'stopped' })
      }
    }
    if (!options.holdLock) await l.close()
    if (options.mtimeSeconds !== undefined) {
      await utimes(s.recordPath, options.mtimeSeconds, options.mtimeSeconds)
    }
    return s
  }

  // Runtime A: stopped previous-boot gens 1..3 + current-boot gen 4 -> prune gens 1..3, retain gen 4.
  const a1 = await writeGen('rt-a', 1, previousBoot, { mtimeSeconds: 1_700_000_001, withArtifacts: true })
  const a2 = await writeGen('rt-a', 2, previousBoot, { mtimeSeconds: 1_700_000_002 })
  const a3 = await writeGen('rt-a', 3, previousBoot, { mtimeSeconds: 1_700_000_003 })
  const a4 = await writeGen('rt-a', 4, currentBoot, { phase: 'running', mtimeSeconds: 1_700_000_004 })
  // Runtime B: stopped previous-boot gens 1..2 -> prune gen 1, retain highest/newest gen 2.
  const b1 = await writeGen('rt-b', 1, previousBoot, { mtimeSeconds: 1_700_000_001 })
  const b2 = await writeGen('rt-b', 2, previousBoot, { mtimeSeconds: 1_700_000_002 })
  // Runtime C: only current-boot gens 1..2 -> prune nothing.
  const c1 = await writeGen('rt-c', 1, currentBoot, { mtimeSeconds: 1_700_000_001 })
  const c2 = await writeGen('rt-c', 2, currentBoot, { phase: 'running', mtimeSeconds: 1_700_000_002 })
  // Runtime D: stopped previous-boot gen 5 held locked + gen 6 -> skip locked gen 5, retain gen 6.
  const d5 = await writeGen('rt-d', 5, previousBoot, { holdLock: true, mtimeSeconds: 1_700_000_001 })
  const d6 = await writeGen('rt-d', 6, previousBoot, { mtimeSeconds: 1_700_000_002 })
  // Runtime E (DB restore regression): older boot left higher gen 14323, while rolled-back DB ran lower gen 12701
  // in the previous boot. Neither the unretired running record nor a newer-mtime stopped record may be pruned.
  const eOldHigher = await writeGen('rt-e', 14323, olderBoot, { phase: 'running', mtimeSeconds: 1_700_000_001 })
  const eActiveLower = await writeGen('rt-e', 12701, previousBoot, { phase: 'running', mtimeSeconds: 1_700_000_100 })
  // Runtime F (DB restore + cleanly stopped): older stopped gen 200 vs newer-mtime stopped gen 100 -> retain both.
  const fOldHigher = await writeGen('rt-f', 200, olderBoot, { phase: 'stopped', mtimeSeconds: 1_700_000_001 })
  const fNewLower = await writeGen('rt-f', 100, previousBoot, { phase: 'stopped', mtimeSeconds: 1_700_000_100 })

  expect(await pruneSupersededPreviousBootRecords(dir, currentBoot)).toBe(4)

  for (const removed of [a1, a2, a3, b1]) {
    expect(await removed.read(currentBoot)).toBeUndefined()
    await expect(readFile(removed.lockPath)).rejects.toMatchObject({ code: 'ENOENT' })
  }
  await expect(readFile(a1.cancellationPath)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(readFile(a1.shutdownReceiptPath)).rejects.toMatchObject({ code: 'ENOENT' })

  for (const kept of [a4, b2, c1, c2, d5, d6, eOldHigher, eActiveLower, fOldHigher, fNewLower]) {
    expect(await kept.read(currentBoot)).toBeDefined()
  }
  expect((await localRuntimeOwnerStores(dir, { ...identity, runtimeKey: 'rt-b' })).map(s => s.identity.generation)).toEqual([2])
  expect((await localRuntimeOwnerStores(dir, { ...identity, runtimeKey: 'rt-a' })).map(s => s.identity.generation)).toEqual([4])
  expect((await localRuntimeOwnerStores(dir, { ...identity, runtimeKey: 'rt-e' })).map(s => s.identity.generation).sort((x, y) => x - y))
    .toEqual([12701, 14323])
  expect((await localRuntimeOwnerStores(dir, { ...identity, runtimeKey: 'rt-f' })).map(s => s.identity.generation).sort((x, y) => x - y))
    .toEqual([100, 200])
})
