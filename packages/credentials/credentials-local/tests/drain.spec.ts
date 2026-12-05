import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { credentialKey, credentialRef } from '@deepseek-ai/dsh-credentials'
import { LocalCredentialProvider } from '../src/index.ts'

// The atomic write is the gated asynchronous hold point inside a queued
// write; gating it makes the dispose-versus-queued-write race fully
// deterministic. The lock helper passes through so the gated operation still
// runs inside its real acquire/release cycle.
vi.mock('@deepseek-ai/dsh-atomic-write', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-atomic-write')>()
  let gate: Promise<void> = Promise.resolve()
  let entered: (() => void) | undefined
  return {
    ...actual,
    writeFileAtomic: vi.fn(async (...args: Parameters<typeof actual.writeFileAtomic>) => {
      entered?.()
      await gate
      await actual.writeFileAtomic(...args)
    }),
    __setGate: (next: Promise<void>, onEnter?: () => void) => {
      gate = next
      entered = onEnter
    },
  }
})

async function setGate(next: Promise<void>, onEnter?: () => void): Promise<void> {
  const mocked = await import('@deepseek-ai/dsh-atomic-write') as unknown as {
    __setGate: (next: Promise<void>, onEnter?: () => void) => void
  }
  mocked.__setGate(next, onEnter)
}

async function holdWrite() {
  const entered = Promise.withResolvers<undefined>()
  const gate = Promise.withResolvers<undefined>()
  await setGate(gate.promise, () => { entered.resolve(undefined) })
  return { entered: entered.promise, release: () => { gate.resolve(undefined) } }
}

const KEY = credentialRef('DSH_CRED_DRAIN_A')
const OTHER = credentialRef('DSH_CRED_DRAIN_B')
const RECORD = credentialKey('llm-drain', 'alpha')
const OTHER_RECORD = credentialKey('llm-drain', 'beta')

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await setGate(Promise.resolve())
  while (cleanups.length > 0) await cleanups.pop()!()
})

describe('write-drain teardown', () => {
  it('persists both accepted reference writes before completing disposal', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-credentials-drain-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const ctx = new Context()
    const path = join(dir, '.credentials.yaml')
    const fiber = ctx.plugin(LocalCredentialProvider, { path, watch: false })
    await fiber
    const service = ctx.credentials

    const { entered, release } = await holdWrite()
    const first = service.set(KEY, 'one')
    await entered
    const second = service.set(OTHER, 'two')
    const disposal = fiber.dispose()
    try {
      await vi.waitFor(() => { expect(service).toHaveProperty('closed', true) })
      await expect(service.set(OTHER, 'late')).rejects.toThrow('is disposed')
    } finally {
      release()
      await Promise.all([first, second, disposal])
    }
    expect(await service.resolve(KEY)).toEqual({ value: 'one', source: 'file' })
    expect(await service.resolve(OTHER)).toEqual({ value: 'two', source: 'file' })
    expect(await readFile(path, 'utf8')).toContain('DSH_CRED_DRAIN_B: two')
  })

  it('drains accepted record edits in queue order', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-credentials-drain-record-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const ctx = new Context()
    const fiber = ctx.plugin(LocalCredentialProvider, { path: join(dir, '.credentials.yaml'), watch: false })
    await fiber
    const service = ctx.credentials

    const { entered, release } = await holdWrite()
    const first = service.modifyRecord(RECORD, () => Promise.resolve({ kind: 'grant', payload: { v: 1 } }))
    await entered
    const modified = service.modifyRecord(OTHER_RECORD, () => Promise.resolve({ kind: 'api-key' }))
    const deleted = service.deleteRecord(RECORD)
    const disposal = fiber.dispose()
    try {
      await vi.waitFor(() => { expect(service).toHaveProperty('closed', true) })
    } finally {
      release()
      await Promise.all([first, modified, deleted, disposal])
    }
    expect(await service.readRecord(OTHER_RECORD)).toEqual({ kind: 'api-key' })
    expect(await service.readRecord(RECORD)).toBeUndefined()
  })
})
