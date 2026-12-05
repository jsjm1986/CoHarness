import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { withFileLock, writeFileAtomic } from '../src/index.ts'

const state = vi.hoisted(() => ({
  afterClaim: undefined as ((claim: string) => Promise<void>) | undefined,
  afterTempWrite: undefined as (() => void) | undefined,
  claimFailure: undefined as string | undefined,
  claimRemovalFails: false,
  lockRemovalFails: false,
  lockPermissionFailures: 0,
  releaseLockBeforeProbe: false,
  renameAttempts: 0,
  renameFailures: [] as string[],
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: (async (...args: Parameters<typeof actual.rename>) => {
      state.renameAttempts += 1
      const code = state.renameFailures.shift()
      if (code !== undefined) {
        if (code === 'NO_CODE') throw new Error('injected rename failure without a code')
        throw Object.assign(new Error(`${code}: injected rename failure`), { code })
      }
      return actual.rename(...args)
    }),
    rm: (async (...args: Parameters<typeof actual.rm>) => {
      if (state.claimRemovalFails && String(args[0]).includes('.lock.takeover-')) {
        throw Object.assign(new Error('EBUSY: injected claim removal failure'), { code: 'EBUSY' })
      }
      if (state.lockRemovalFails && String(args[0]).endsWith('.lock')) {
        throw Object.assign(new Error('EBUSY: injected lock removal failure'), { code: 'EBUSY' })
      }
      return actual.rm(...args)
    }),
    open: async (...args: Parameters<typeof actual.open>) => {
      const path = String(args[0])
      if (path.includes('.lock.takeover-') && state.claimFailure !== undefined) {
        throw Object.assign(new Error(`${state.claimFailure}: injected claim failure`), { code: state.claimFailure })
      }
      if (state.lockPermissionFailures > 0 && path.endsWith('.lock')) {
        state.lockPermissionFailures -= 1
        if (state.releaseLockBeforeProbe) await actual.rm(path)
        throw Object.assign(new Error('EPERM: injected exclusive-create failure'), { code: 'EPERM' })
      }
      const handle = await actual.open(...args)
      if (path.endsWith('.tmp')) {
        const write = handle.writeFile.bind(handle)
        vi.spyOn(handle, 'writeFile').mockImplementation(async (...input) => {
          await write(...input)
          state.afterTempWrite?.()
        })
      }
      if (path.includes('.lock.takeover-')) {
        const write = handle.writeFile.bind(handle)
        vi.spyOn(handle, 'writeFile').mockImplementation(async (...input) => {
          await write(...input)
          await state.afterClaim?.(path)
        })
      }
      return handle
    },
  }
})

const scratchDirs: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  state.afterClaim = undefined
  state.afterTempWrite = undefined
  state.claimFailure = undefined
  state.claimRemovalFails = false
  state.lockRemovalFails = false
  state.lockPermissionFailures = 0
  state.releaseLockBeforeProbe = false
  state.renameAttempts = 0
  state.renameFailures.length = 0
  await Promise.all(scratchDirs.splice(0).map(dir => rm(dir, {
    force: true,
    maxRetries: 10,
    recursive: true,
    retryDelay: 20,
  })))
})

async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-atomic-write-'))
  scratchDirs.push(dir)
  return dir
}

it('replaces files in an existing parent without recreating a missing parent when creation is disabled',async()=>{
  const root=await scratch(),parent=join(root,'retained'),file=join(parent,'policy.json')
  await mkdir(parent)
  await writeFileAtomic(file,'before',{ mode:0o600,createParent:false })
  await writeFileAtomic(file,'after',{ mode:0o600,createParent:false })
  expect(await readFile(file,'utf8')).toBe('after')
  await rm(parent,{ recursive:true })
  await expect(writeFileAtomic(file,'must not create',{ mode:0o600,createParent:false })).rejects.toMatchObject({ code:'ENOENT' })
  await expect(lstat(parent)).rejects.toMatchObject({ code:'ENOENT' })
})

/**
 * A PID the probe reports as absent. A real exited PID can be reissued while
 * the test runs, which Windows does almost at once.
 */
const EXITED_PID = 2_000_000_000

/** Make the signal probe report `pids` as absent, `responses` times each when given. */
function probeExited(pids: readonly number[] = [EXITED_PID], responses = Infinity): void {
  const kill = process.kill.bind(process)
  let remaining = responses
  vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if (!pids.includes(target)) return kill(target, signal)
    if (remaining <= 0) return true
    remaining -= 1
    throw Object.assign(new Error('ESRCH: injected'), { code: 'ESRCH' })
  })
}

/** The lock record a holder writes. */
function record(pid: number): string {
  return `${String(pid)}\n`
}

/** Resolve once the lockfile exists, so contention is measured against a held lock. */
async function waitForLock(lockPath: string): Promise<void> {
  for (;;) {
    try {
      await stat(lockPath)
      return
    } catch {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  }
}

describe('writeFileAtomic', () => {
  it('preserves the committed target when its publication signal is already aborted', async () => {
    const dir = await scratch(), target = join(dir, 'doc.yaml'), lifetime = new AbortController()
    await writeFile(target, 'committed')
    const reason = new Error('retained authority ended')
    lifetime.abort(reason)
    await expect(writeFileAtomic(target, 'unavailable authority', { mode: 0o600, signal: lifetime.signal })).rejects.toBe(reason)
    expect(await readFile(target, 'utf8')).toBe('committed')
    expect(await readdir(dir)).toEqual(['doc.yaml'])
  })

  it('removes the acquired temp without publishing when authority ends after its bytes are written', async () => {
    const dir = await scratch(), target = join(dir, 'doc.yaml'), lifetime = new AbortController()
    await writeFile(target, 'committed')
    const reason = new Error('retained authority ended')
    state.afterTempWrite = () => { lifetime.abort(reason) }
    try {
      await expect(writeFileAtomic(target, 'unavailable authority', { mode: 0o600, signal: lifetime.signal })).rejects.toBe(reason)
    } finally { state.afterTempWrite = undefined }
    expect(await readFile(target, 'utf8')).toBe('committed')
    expect(await readdir(dir)).toEqual(['doc.yaml'])
  })

  it('creates the file and its parents with exactly the stated mode', async () => {
    const dir = await scratch()
    const target = join(dir, 'nested', 'deep', 'doc.yaml')
    await writeFileAtomic(target, 'a: 1\n', { dirMode: 0o700, mode: 0o600 })
    expect(await readFile(target, 'utf8')).toBe('a: 1\n')
    if (process.platform !== 'win32') {
      expect((await stat(dirname(target))).mode & 0o777).toBe(0o700)
      expect((await stat(target)).mode & 0o777).toBe(0o600)
    }
  })

  it('replaces existing content and narrows a wider-permission file to the stated mode', async () => {
    const dir = await scratch()
    const target = join(dir, 'doc.yaml')
    await writeFile(target, 'old', { mode: 0o644 })
    await writeFileAtomic(target, 'new', { mode: 0o600 })
    expect(await readFile(target, 'utf8')).toBe('new')
    if (process.platform !== 'win32') expect((await stat(target)).mode & 0o777).toBe(0o600)
  })

  it('replaces a symlinked target itself without writing through to the referent', async () => {
    const dir = await scratch()
    const victim = join(dir, 'victim')
    await writeFile(victim, 'victim-content')
    const target = join(dir, 'doc.yaml')
    await symlink(victim, target)
    await writeFileAtomic(target, 'replaced', { mode: 0o600 })
    expect((await lstat(target)).isSymbolicLink()).toBe(false)
    expect(await readFile(target, 'utf8')).toBe('replaced')
    expect(await readFile(victim, 'utf8')).toBe('victim-content')
  })

  it('retries transient Windows rename interference and commits the replacement', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    vi.useFakeTimers()
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(target, 'old')
    state.renameFailures.push('EACCES', 'EBUSY', 'EPERM')

    const replacement = writeFileAtomic(target, 'new', { mode: 0o600 })
    await vi.waitFor(() => { expect(state.renameAttempts).toBeGreaterThan(0) })
    await vi.runAllTimersAsync()
    await replacement

    expect(state.renameAttempts).toBe(4)
    expect(await readFile(target, 'utf8')).toBe('new')
    expect((await readdir(dir)).filter(entry => entry.includes('.tmp'))).toEqual([])
  })

  it('leaves no temp sibling after bounded Windows rename retries expire', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    vi.useFakeTimers()
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(target, 'old')
    state.renameFailures.push(...Array.from({ length: 9 }, () => 'EPERM'))

    const replacement = writeFileAtomic(target, 'new', { mode: 0o600 })
    await vi.waitFor(() => { expect(state.renameAttempts).toBeGreaterThan(0) })
    await vi.runAllTimersAsync()
    await expect(replacement).rejects.toMatchObject({ code: 'EPERM' })

    expect(state.renameAttempts).toBe(9)
    expect(await readFile(target, 'utf8')).toBe('old')
    expect((await readdir(dir)).filter(entry => entry.includes('.tmp'))).toEqual([])
  })

  it('cancels Windows rename backoff without another attempt', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(target, 'old')
    const controller = new AbortController()
    const cancelled = new Error('cancelled by owner')
    const waiting = Promise.withResolvers<undefined>()
    const addListener = controller.signal.addEventListener.bind(controller.signal)
    vi.spyOn(controller.signal, 'addEventListener').mockImplementation((...args) => {
      addListener(...args)
      if (args[0] === 'abort') waiting.resolve(undefined)
    })
    state.renameFailures.push('EBUSY')

    const replacement = writeFileAtomic(target, 'new', { mode: 0o600, signal: controller.signal })
    const outcome = replacement.catch((error: unknown) => error)
    await waiting.promise
    controller.abort(cancelled)
    expect(await outcome).toBe(cancelled)
    expect(state.renameAttempts).toBe(1)
    expect(await readFile(target, 'utf8')).toBe('old')
    expect(await readdir(dir)).toEqual(['document'])
  })

  it('does not retry a Windows rename failure without a transient code', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const dir = await scratch()
    const target = join(dir, 'document')
    state.renameFailures.push('NO_CODE')

    await expect(writeFileAtomic(target, 'new', { mode: 0o600 })).rejects.toThrow(/without a code/)
    expect(state.renameAttempts).toBe(1)
    expect((await readdir(dir)).filter(entry => entry.includes('.tmp'))).toEqual([])
  })

  it('does not retry rename permission failures outside Windows', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    const dir = await scratch()
    const target = join(dir, 'document')
    state.renameFailures.push('EPERM')

    await expect(writeFileAtomic(target, 'new', { mode: 0o600 })).rejects.toMatchObject({ code: 'EPERM' })
    expect(state.renameAttempts).toBe(1)
  })

  it('leaves no temp sibling and rethrows when the rename fails', async () => {
    const dir = await scratch()
    const target = join(dir, 'occupied')
    await mkdir(target)
    await expect(writeFileAtomic(target, 'content', { mode: 0o600 })).rejects.toThrow()
    expect((await readdir(dir)).filter(entry => entry.includes('.tmp'))).toEqual([])
  })
})

describe('withFileLock', () => {
  it('releases the held lock through its exit listener', async () => {
    // Capture the exit listener instead of emitting `exit` on the live
    // process — a real emit would also run the coverage and runner hooks.
    const exitListeners: Array<() => void> = []
    vi.spyOn(process, 'once').mockImplementation(((event: string, listener: () => void) => {
      if (event === 'exit') exitListeners.push(listener)
      return process
    }) as typeof process.once)

    const dir = await scratch()
    const target = join(dir, 'document')
    const lockPath = `${target}.lock`
    await withFileLock(target, async () => {
      expect(exitListeners).toHaveLength(1)
      exitListeners[0]!()
      await expect(stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' })
    })

    // The exit release also tolerates the lock already being gone.
    await withFileLock(target, async () => {
      await rm(lockPath, { force: true })
      exitListeners[1]!()
    })
    expect(await readdir(dir)).toEqual([])
  })

  it('retries EPERM only when the lock path currently exists', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const lockPath = `${target}.lock`
    await writeFile(lockPath, 'holder\n')
    const release = setTimeout(() => { void rm(lockPath, { force: true }) }, 50)
    state.lockPermissionFailures = 1
    let called = false

    try {
      await withFileLock(target, async () => { called = true })
    } finally {
      clearTimeout(release)
    }
    expect(called).toBe(true)
  })

  it.each(['win32', 'linux'] as const)('preserves persistent EPERM on %s when no lock path exists', async (platform) => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
    const dir = await scratch()
    const operation = vi.fn(async () => {})
    state.lockPermissionFailures = 2

    await expect(withFileLock(join(dir, 'document'), operation)).rejects.toMatchObject({ code: 'EPERM' })
    expect(operation).not.toHaveBeenCalled()
  })

  it('acquires the Windows lock when its holder releases before the contention probe', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, 'holder\n')
    state.lockPermissionFailures = 1
    state.releaseLockBeforeProbe = true
    const operation = vi.fn(async () => 'acquired')

    await expect(withFileLock(target, operation)).resolves.toBe('acquired')
    expect(operation).toHaveBeenCalledOnce()
    expect(await readdir(dir)).toEqual([])
  })

  it('rejects an invalid parent hierarchy before running the operation', async () => {
    const dir = await scratch()
    const parent = join(dir, 'not-a-directory')
    await writeFile(parent, 'occupied')
    let called = false

    await expect(withFileLock(join(parent, 'document'), async () => {
      called = true
    })).rejects.toThrow(/ENOENT|ENOTDIR|not a directory/i)
    expect(called).toBe(false)
  })

  it('takes over a lock whose holder exited', async () => {
    probeExited()
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, record(EXITED_PID))

    await expect(withFileLock(target, async () => await readFile(`${target}.lock`, 'utf8'), { waitMs: 0 }))
      .resolves.toBe(record(process.pid))
    expect(await readdir(dir)).toEqual([])
  })

  it('does not start an operation when lock recovery uses up its acquisition deadline', async () => {
    probeExited()
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, record(EXITED_PID))
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    state.afterClaim = () => {
      clock.mockReturnValue(1_100)
      return Promise.resolve()
    }
    const operation = vi.fn(async () => 'acquired')
    await expect(withFileLock(target, operation, { waitMs: 100 })).rejects.toThrow(/timed out/)
    expect(operation).not.toHaveBeenCalled()
    expect(await readdir(dir)).toEqual([])
  })

  it('preserves the operation error when releasing the writer lock also fails', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const original = new Error('disk write failed')
    state.lockRemovalFails = true
    await expect(withFileLock(target, () => Promise.reject(original))).rejects.toMatchObject({
      name: 'AggregateError',
      errors: [original, expect.objectContaining({ code: 'EBUSY' })],
    })
  })

  it('reports an unreleased writer lock after the operation succeeds', async () => {
    const target = join(await scratch(), 'document')
    state.lockRemovalFails = true
    await expect(withFileLock(target, async () => {
      await writeFile(target, 'committed')
    })).rejects.toMatchObject({ code: 'EBUSY', message: 'EBUSY: injected lock removal failure' })
    expect(await readFile(target, 'utf8')).toBe('committed')
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(`${process.pid}\n`)
  })

  it('cancels a contender after confirming the writer lock is still held', async ({ onTestFinished }) => {
    const target = join(await scratch(), 'document')
    const lock = `${target}.lock`
    const holderPid = EXITED_PID - 1
    const holder = record(holderPid)
    await writeFile(lock, holder)
    const observedHolder = Promise.withResolvers<undefined>()
    const kill = process.kill.bind(process)
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid !== holderPid || signal !== 0) return kill(pid, signal)
      observedHolder.resolve(undefined)
      return true
    })
    const controller = new AbortController()
    onTestFinished(() => { controller.abort() })
    const operation = vi.fn(async () => 'called')
    const contender = withFileLock(target, operation, { waitMs: 10_000, signal: controller.signal })
    await Promise.race([observedHolder.promise, contender])
    controller.abort()
    await expect(contender).rejects.toMatchObject({ name: 'AbortError' })
    expect(operation).not.toHaveBeenCalled()
    expect(await readFile(lock, 'utf8')).toBe(holder)
  })

  it('recovers an exited claimant before taking over the original lock', async () => {
    const claimant = EXITED_PID - 1
    probeExited([EXITED_PID, claimant])
    const dir = await scratch()
    const target = join(dir, 'document')
    const held = record(EXITED_PID)
    const claim = `${target}.lock.takeover-${createHash('sha256').update(held).digest('hex').slice(0, 16)}`
    await writeFile(`${target}.lock`, held)
    await writeFile(claim, record(claimant))

    await expect(withFileLock(target, async () => 'acquired', { waitMs: 0 })).resolves.toBe('acquired')
    expect(await readdir(dir)).toEqual([])
  })

  it('recovers a chain of exited claimants', async () => {
    const claimants = [EXITED_PID, EXITED_PID - 1, EXITED_PID - 2]
    probeExited(claimants)
    const dir = await scratch()
    const target = join(dir, 'document')
    let lock = `${target}.lock`
    for (const pid of claimants) {
      const held = record(pid)
      await writeFile(lock, held)
      lock = `${lock}.takeover-${createHash('sha256').update(held).digest('hex').slice(0, 16)}`
    }

    await expect(withFileLock(target, async () => 'acquired', { waitMs: 0 })).resolves.toBe('acquired')
    expect(await readdir(dir)).toEqual([])
  })

  // Windows reissues an exited PID almost at once, so the real probe runs on POSIX only.
  it.skipIf(process.platform === 'win32')('takes over the lock of a process that really exited', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
    await once(child, 'exit')
    await writeFile(`${target}.lock`, record(child.pid as number))

    await expect(withFileLock(target, async () => 'acquired', { waitMs: 0 })).resolves.toBe('acquired')
  })

  it.each([false, true])('admits one contender at a time with an exited claim: %s', async (exitedClaim) => {
    const claimant = EXITED_PID - 1
    probeExited([EXITED_PID, claimant])
    const dir = await scratch()
    const target = join(dir, 'document')
    const held = record(EXITED_PID)
    await writeFile(`${target}.lock`, held)
    if (exitedClaim) {
      const claim = `${target}.lock.takeover-${createHash('sha256').update(held).digest('hex').slice(0, 16)}`
      await writeFile(claim, record(claimant))
    }
    let active = 0
    let overlapped = false

    await Promise.all(Array.from({ length: 8 }, () => withFileLock(target, async () => {
      active += 1
      overlapped ||= active > 1
      await new Promise(resolve => setTimeout(resolve, 5))
      active -= 1
    }, { waitMs: 10_000 })))
    expect(overlapped).toBe(false)
    expect(await readdir(dir)).toEqual([])
  })

  it.each([
    ['a live holder', () => record(process.ppid)],
    ['this process', () => record(process.pid)],
    ['an empty record', () => ''],
    ['an incomplete record', () => '12'],
    ['a record that is not a PID', () => 'holder\n'],
    ['a record naming a process group', () => record(0)],
    ['a record beyond the int32 range', () => '2147483648\n'],
    ['a record beyond the safe integer range', () => '99999999999999999999\n'],
  ])('waits for the lock of %s', async (_label, render) => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const held = render()
    await writeFile(`${target}.lock`, held)
    const operation = vi.fn(async () => {})

    await expect(withFileLock(target, operation, { waitMs: 50 })).rejects.toThrow(/timed out waiting for the writer lock/)
    expect(operation).not.toHaveBeenCalled()
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(held)
  })

  it('waits for a holder whose process exists under another user', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, record(EXITED_PID))
    const kill = process.kill.bind(process)
    vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
      if (target === EXITED_PID) throw Object.assign(new Error('EPERM: injected'), { code: 'EPERM' })
      return kill(target, signal)
    })

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out waiting for the writer lock/)
  })

  it('keeps its own lock when the runtime cannot probe itself', async () => {
    // The browser Worker's process shim reports its own PID as absent.
    probeExited([process.pid])
    const dir = await scratch()
    const target = join(dir, 'document')
    let release = (): void => {}
    const holder = withFileLock(target, () => new Promise<void>((resolve) => { release = resolve }))
    await waitForLock(`${target}.lock`)

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out waiting for the writer lock/)
    release()
    await holder
  })

  it('keeps a lock whose holder reused the exited PID while this contender claimed it', async () => {
    probeExited([EXITED_PID], 1)
    const dir = await scratch()
    const target = join(dir, 'document')
    const held = record(EXITED_PID)
    await writeFile(`${target}.lock`, held)
    state.afterClaim = async () => {
      state.afterClaim = undefined
      await rm(`${target}.lock`)
      await writeFile(`${target}.lock`, held)
    }

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out waiting for the writer lock/)
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(held)
  })

  it('waits when the exited holder\'s lock cannot be removed', async () => {
    probeExited()
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, record(EXITED_PID))
    state.lockRemovalFails = true
    const operation = vi.fn(async () => {})

    await expect(withFileLock(target, operation, { waitMs: 50 })).rejects.toThrow(/timed out waiting for the writer lock/)
    expect(operation).not.toHaveBeenCalled()
  })

  it('waits for a lock it cannot read', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    await mkdir(`${target}.lock`)

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out waiting for the writer lock/)
  })

  it('leaves an exited holder\'s lock to the contender that claimed its record', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    probeExited()
    const held = record(EXITED_PID)
    await writeFile(`${target}.lock`, held)
    const claim = `${target}.lock.takeover-${createHash('sha256').update(held).digest('hex').slice(0, 16)}`
    await writeFile(claim, record(process.pid))

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out waiting for the writer lock/)
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(held)
  })

  it('keeps a claim replaced by a live owner during claimant recovery', async () => {
    const claimant = EXITED_PID - 1
    probeExited([EXITED_PID, claimant])
    const dir = await scratch()
    const target = join(dir, 'document')
    const held = record(EXITED_PID)
    const claim = `${target}.lock.takeover-${createHash('sha256').update(held).digest('hex').slice(0, 16)}`
    await writeFile(`${target}.lock`, held)
    await writeFile(claim, record(claimant))
    state.afterClaim = async (acquired) => {
      if (acquired === claim) return
      state.afterClaim = undefined
      await writeFile(claim, record(process.pid))
    }

    await expect(withFileLock(target, async () => {}, { waitMs: 0 })).rejects.toThrow(/timed out/)
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(held)
    expect(await readFile(claim, 'utf8')).toBe(record(process.pid))
  })

  it('keeps a lock that another contender acquired while this one claimed the exited record', async () => {
    probeExited()
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, record(EXITED_PID))
    const successor = record(process.pid)
    state.afterClaim = async () => {
      state.afterClaim = undefined
      await writeFile(`${target}.lock`, successor)
    }

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out waiting for the writer lock/)
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(successor)
    expect(await readdir(dir)).toEqual(['document.lock'])
  })

  it('retries after a claim is refused with EPERM', async () => {
    probeExited()
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, record(EXITED_PID))
    state.claimFailure = 'EPERM'
    setTimeout(() => { state.claimFailure = undefined }, 30)

    await expect(withFileLock(target, async () => 'acquired', { waitMs: 10_000 })).resolves.toBe('acquired')
  })

  it('surfaces a claim failure that is not contention', async () => {
    probeExited()
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, record(EXITED_PID))
    state.claimFailure = 'EIO'
    const operation = vi.fn(async () => {})

    await expect(withFileLock(target, operation)).rejects.toMatchObject({ code: 'EIO' })
    expect(operation).not.toHaveBeenCalled()
  })

  it('runs the operation when its claim cannot be removed afterwards', async () => {
    probeExited()
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, record(EXITED_PID))
    state.claimRemovalFails = true

    await expect(withFileLock(target, async () => 'acquired', { waitMs: 0 })).resolves.toBe('acquired')
  })

  it('waits for the caller-stated limit rather than the protocol default', async () => {
    // An operation whose work includes a network round trip legitimately holds
    // the lock far longer than the render-and-rename the default was sized
    // for. The limit is per call so one such operation cannot fail every other
    // writer of the same file, and a caller that states a short one still
    // fails fast.
    const dir = await scratch()
    const target = join(dir, 'document')
    let release = (): void => {}
    const held = new Promise<void>((resolve) => { release = resolve })
    const holder = withFileLock(target, () => held)
    // The holder owns the lock once its lockfile exists; contending before
    // that would measure nothing.
    await waitForLock(`${target}.lock`)

    // Elapsed time is the assertion that distinguishes a honoured limit from
    // the ignored argument: without it the contender simply waits out the
    // protocol default and fails with the same message.
    const startedAt = Date.now()
    await expect(withFileLock(target, async () => 'impatient', { waitMs: 50 }))
      .rejects.toThrow(/timed out waiting for the writer lock/)
    expect(Date.now() - startedAt).toBeLessThan(1_000)

    const patient = withFileLock(target, async () => 'patient', { waitMs: 10_000 })
    release()
    await holder
    expect(await patient).toBe('patient')
  })
})
