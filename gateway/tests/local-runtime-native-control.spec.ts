/** Complete native-range evidence remains required after the original lease becomes free. */
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { LocalRuntimeControl } from '../src/local-runtime-control.ts'
import { LocalDarwinObservationIncompleteError } from '../src/local-runtime-darwin.ts'
import { LocalRuntimeOwnerStore, type LocalRuntimeOwnerRecord } from '../src/local-runtime-owner.ts'
import { localKernelBootId } from '../src/local-runtime-protocol.ts'
import { tightenPrivateFileAcl } from '../src/node-private-file.ts'

const native = vi.hoisted(() => ({ localLinuxRuntimeEmpty: vi.fn(), stopLocalLinuxRuntime: vi.fn() }))
const darwin = vi.hoisted(() => ({
  localDarwinRuntimeEmpty: vi.fn(),
  observeLocalDarwinRuntime: vi.fn(),
  stopLocalDarwinRuntime: vi.fn(),
}))
vi.mock('../src/local-runtime-linux.ts', () => native)
vi.mock('../src/local-runtime-darwin.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/local-runtime-darwin.ts')>(), ...darwin,
}))
const directories: string[] = []
const servers: ReturnType<typeof createServer>[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve, reject) => {
    server.close(error => error !== undefined ? reject(error) : resolve())
  })
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
  native.localLinuxRuntimeEmpty.mockReset(); native.stopLocalLinuxRuntime.mockReset()
  darwin.localDarwinRuntimeEmpty.mockReset()
  darwin.observeLocalDarwinRuntime.mockReset()
  darwin.stopLocalDarwinRuntime.mockReset()
})
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'hgw-native-control-')); directories.push(root)
  const store = new LocalRuntimeOwnerStore(join(root, 'owners'), { node: 'fixture', kind: 'user', ownerId: 1,
    runtimeKey: 'user-1', generation: 2, credentialHash: 'a'.repeat(64) })
  const lease = await store.acquire()
  try { await lease.create(await localKernelBootId(), 'linux-slice') } finally { await lease.close() }
  return { store, control: new LocalRuntimeControl(store, 10_000) }
}

it.skipIf(process.platform === 'win32')('retains capacity while native descendants survive a free parent lease, then recovers the same generation', async () => {
  const { store, control } = await fixture()
  const cleanupFailure = new Error('native descendant cleanup unconfirmed')
  native.localLinuxRuntimeEmpty.mockResolvedValue(false); native.stopLocalLinuxRuntime.mockRejectedValue(cleanupFailure)
  await expect(control.isAlive()).rejects.toThrow('has not published')
  expect(control.hasExited()).toBe(false)
  await expect(control.terminate(0)).rejects.toBe(cleanupFailure)
  expect((await store.read())?.phase).toBe('reserved')
  expect(control.hasExited()).toBe(false)
  expect(native.stopLocalLinuxRuntime).toHaveBeenCalledWith(expect.objectContaining({ nativeRange: 'linux-slice' }), expect.any(Number))
  for (const [, timeout] of native.stopLocalLinuxRuntime.mock.calls) expect(Number.isInteger(timeout)).toBe(true)
  native.localLinuxRuntimeEmpty.mockResolvedValue(true)
  native.stopLocalLinuxRuntime.mockResolvedValue(undefined)
  await control.terminate(0)
  expect(control.hasExited()).toBe(true)
  expect((await store.read())?.phase).toBe('stopped')
})

it.skipIf(process.platform === 'win32')('refuses to publish stop after a native observation failure', async () => {
  const { store, control } = await fixture(), failure = new Error('user manager observation unavailable')
  native.localLinuxRuntimeEmpty.mockRejectedValue(failure)
  await expect(control.terminate(0)).rejects.toBe(failure)
  expect(control.hasExited()).toBe(false)
  expect((await store.read())?.phase).toBe('reserved')
})

it.skipIf(process.platform === 'win32')('reports retained capacity after deadline-killed native commands', async () => {
  const { store } = await fixture(), control = new LocalRuntimeControl(store, 60)
  const killed = Object.assign(new Error('native command exceeded its deadline'), { killed: true })
  native.localLinuxRuntimeEmpty.mockRejectedValue(killed); native.stopLocalLinuxRuntime.mockRejectedValue(killed)
  await expect(control.terminate(0)).rejects.toThrow('capacity remains occupied')
  expect(control.hasExited()).toBe(false)
  expect((await store.read())?.phase).toBe('reserved')
})

async function windowsFixture(nativeRange: LocalRuntimeOwnerRecord['nativeRange'], previousBoot = false) {
  const root = await mkdtemp(join(tmpdir(), 'hgw-windows-job-control-'))
  directories.push(root)
  let requests = 0
  const server = createServer((_request, response) => {
    requests++
    response.writeHead(403).end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Missing supervisor fixture endpoint')
  const store = new LocalRuntimeOwnerStore(join(root, 'owners'), {
    node: 'fixture', kind: 'user', ownerId: 1, runtimeKey: 'user-1', generation: 2, credentialHash: 'a'.repeat(64),
  })
  await mkdir(store.directory, { recursive: true, mode: 0o700 })
  await tightenPrivateFileAcl(store.directory)
  const lease = await store.acquire()
  try {
    const reserved = await lease.create(previousBoot ? randomUUID() : await localKernelBootId(), nativeRange)
    const starting = await lease.publish({
      ...reserved, phase: 'starting', groupPid: 1234, url: `http://127.0.0.1:${address.port}/`,
    })
    const record = await lease.publish({ ...starting, phase: 'running' })
    return { store, record, requests: () => requests }
  } finally { await lease.close() }
}

it('keeps the Windows generation occupied until Job recovery confirms the range exited', async () => {
  const { store, record } = await windowsFixture('windows-job')
  const removalFailure = new Error('Windows Job termination refused')
  const job = vi.fn((_nonce: string, mode: 'observe' | 'terminate') => {
    if (mode === 'terminate') throw removalFailure
    return false
  })
  const control = new LocalRuntimeControl(store, 10_000, job)
  await expect(control.terminate(0)).rejects.toBe(removalFailure)
  expect(job.mock.calls).toEqual([[record.nonce, 'observe'], [record.nonce, 'terminate']])
  expect(control.hasExited()).toBe(false)
  expect((await store.read())?.phase).toBe('running')

  job.mockReturnValue(true)
  await control.terminate(0)
  expect(job).toHaveBeenLastCalledWith(record.nonce, 'observe')
  expect(control.hasExited()).toBe(true)
  expect((await store.read())?.phase).toBe('stopped')
})

it('requires a distinct boot to retire a legacy Windows range without durable Job evidence', async () => {
  const same = await windowsFixture(undefined)
  const previous = await windowsFixture(undefined, true)
  const job = vi.fn(() => true)
  const control = new LocalRuntimeControl(same.store, 10_000, job)
  const restored = new LocalRuntimeControl(previous.store, 10_000, job)

  await expect(control.isAlive()).rejects.toThrow('no verifiable Job Object')
  await expect(control.terminate(0)).rejects.toThrow('no verifiable Job Object')
  expect(control.hasExited()).toBe(false)
  expect((await same.store.read())?.phase).toBe('running')
  await restored.terminate(0)
  expect(restored.hasExited()).toBe(true)
  expect((await previous.store.read())?.phase).toBe('stopped')
  expect(job).not.toHaveBeenCalled()
  expect(same.requests()).toBe(0)
  expect(previous.requests()).toBe(0)
})

async function liveLinuxSupervisorFixture(onStop: (graceMs: number, lease: Awaited<ReturnType<LocalRuntimeOwnerStore['acquire']>>, record: LocalRuntimeOwnerRecord) => void) {
  const root = await mkdtemp(join(tmpdir(), 'hgw-live-linux-control-')); directories.push(root)
  const store = new LocalRuntimeOwnerStore(join(root, 'owners'), { node: 'fixture', kind: 'user', ownerId: 1,
    runtimeKey: 'user-1', generation: 2, credentialHash: 'a'.repeat(64) })
  const lease = await store.acquire()
  const bootId = await localKernelBootId()
  const reserved = await lease.create(bootId, 'linux-slice')
  let currentRecord: LocalRuntimeOwnerRecord = reserved
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    request.once('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { operation?: string; graceMs?: number }
      response.writeHead(200, { 'content-type': 'application/json', connection: 'close' }).end(JSON.stringify({
        nonce: currentRecord.nonce, phase: currentRecord.phase, runtimeAlive: true,
      }))
      if (payload.operation === 'stop') onStop(Number(payload.graceMs ?? 0), lease, currentRecord)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Missing live supervisor fixture endpoint')
  const starting = await lease.publish({ ...reserved, phase: 'starting', groupPid: 1234, url: `http://127.0.0.1:${address.port}/` })
  currentRecord = await lease.publish({ ...starting, phase: 'running' })
  return { store, lease, record: currentRecord }
}

it.skipIf(process.platform === 'win32')('defers out-of-band Linux slice kills while an acknowledging supervisor persists its timeout receipt', async () => {
  let leaseReleased = false
  let forcedBeforeRelease = false
  native.localLinuxRuntimeEmpty.mockResolvedValue(true)
  native.stopLocalLinuxRuntime.mockImplementation(async () => {
    if (!leaseReleased) forcedBeforeRelease = true
  })
  const { store, lease } = await liveLinuxSupervisorFixture((graceMs, activeLease, activeRecord) => {
    setTimeout(() => {
      void (async () => {
        await activeLease.publish({ ...activeRecord, phase: 'stopping' })
        await activeLease.recordShutdownOutcome('timeout')
        leaseReleased = true
        await activeLease.close()
      })()
    }, graceMs + 150)
  })
  try {
    const control = new LocalRuntimeControl(store, 10_000)
    await expect(control.terminate(50)).resolves.toBe('timeout')
    expect(forcedBeforeRelease).toBe(false)
    expect(control.hasExited()).toBe(true)
    expect((await store.read())?.phase).toBe('stopped')
  } finally {
    if (!leaseReleased) await lease.close()
  }
})

it.skipIf(process.platform === 'win32')('still forces a Linux slice stop when an acknowledging supervisor stalls past its teardown margin', async () => {
  const stalledStopFailure = new Error('fallback native slice stop reached')
  let stopCalledAt: number | undefined
  native.localLinuxRuntimeEmpty.mockResolvedValue(false)
  native.stopLocalLinuxRuntime.mockImplementation(async () => {
    stopCalledAt = performance.now()
    throw stalledStopFailure
  })
  const { store, lease } = await liveLinuxSupervisorFixture(() => {
    // Intentionally stall after acknowledging stop(graceMs) without releasing the lease.
  })
  try {
    const startedAt = performance.now()
    const control = new LocalRuntimeControl(store, 300)
    await expect(control.terminate(20)).rejects.toBe(stalledStopFailure)
    expect(stopCalledAt).toBeDefined()
    // Must wait past graceMs (20) + supervisor teardown margin (min(2000, 300/2) = 150).
    expect(stopCalledAt! - startedAt).toBeGreaterThanOrEqual(150)
    expect(control.hasExited()).toBe(false)
  } finally {
    await lease.close()
  }
})

async function darwinFixture() {
  const root = await mkdtemp(join(tmpdir(), 'hgw-darwin-control-')); directories.push(root)
  const store = new LocalRuntimeOwnerStore(join(root, 'owners'), {
    node: 'fixture', kind: 'user', ownerId: 1, runtimeKey: 'user-1', generation: 2, credentialHash: 'a'.repeat(64),
  })
  const lease = await store.acquire()
  try {
    const reserved = await lease.create(await localKernelBootId(), 'darwin-coalition')
    const starting = await lease.publish({
      ...reserved, phase: 'starting', groupPid: 1234, url: 'http://127.0.0.1:0/', darwinCoalitionId: '31519',
    })
    await lease.publish({ ...starting, phase: 'running' })
  } finally { await lease.close() }
  return { store, control: new LocalRuntimeControl(store, 10_000) }
}

it.skipIf(process.platform === 'win32')('retains capacity while darwin-coalition descendants survive a free lease, then recovers', async () => {
  const { store, control } = await darwinFixture()
  const cleanupFailure = new Error('darwin coalition cleanup unconfirmed')
  darwin.observeLocalDarwinRuntime.mockResolvedValue({
    serviceLoaded: true, serviceRunning: false, processesEmpty: false, coalitionId: '31519',
  })
  darwin.stopLocalDarwinRuntime.mockRejectedValue(cleanupFailure)
  await expect(control.terminate(0)).rejects.toBe(cleanupFailure)
  expect((await store.read())?.phase).toBe('running')
  expect(control.hasExited()).toBe(false)
  expect(darwin.stopLocalDarwinRuntime).toHaveBeenCalledWith(expect.objectContaining({
    nativeRange: 'darwin-coalition', darwinCoalitionId: '31519',
  }), expect.any(Number))

  darwin.observeLocalDarwinRuntime.mockResolvedValue({
    serviceLoaded: true, serviceRunning: false, processesEmpty: true, coalitionId: '31519',
  })
  darwin.stopLocalDarwinRuntime.mockResolvedValue(undefined)
  await control.terminate(0)
  expect(control.hasExited()).toBe(true)
  expect((await store.read())?.phase).toBe('stopped')

  darwin.localDarwinRuntimeEmpty.mockResolvedValue(false)
  await expect(control.assertQuiescent()).rejects.toThrow('native scope is still occupied')
  darwin.localDarwinRuntimeEmpty.mockResolvedValue(true)
  await expect(control.assertQuiescent()).resolves.toBeUndefined()
})

it.skipIf(process.platform === 'win32')('retries interrupted macOS process scans within the stop deadline', async () => {
  const { store, control } = await darwinFixture()
  darwin.observeLocalDarwinRuntime.mockRejectedValueOnce(new LocalDarwinObservationIncompleteError())
    .mockResolvedValue({ serviceLoaded: true, serviceRunning: false, processesEmpty: true, coalitionId: '31519' })
  darwin.stopLocalDarwinRuntime.mockRejectedValueOnce(new LocalDarwinObservationIncompleteError()).mockResolvedValue(undefined)
  await control.terminate(0)
  expect((await store.read())?.phase).toBe('stopped')
  expect(darwin.observeLocalDarwinRuntime).toHaveBeenCalledTimes(2)
  expect(darwin.stopLocalDarwinRuntime).toHaveBeenCalledTimes(2)
})
