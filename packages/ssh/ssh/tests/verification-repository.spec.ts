/** The repository reader treats Git's stdout as a bounded protocol, even on a private verification machine. */
import { randomUUID } from 'node:crypto'
import { mkdtemp, open, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { afterEach, expect, it, vi } from 'vitest'
import { readVerificationIdentity } from '../src/verification-identity.ts'
import { VerificationRepository } from '../src/verification-repository.ts'

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, open: vi.fn(fs.open) }
})

const signal = new AbortController().signal
const commit = 'a'.repeat(40)
const blob = 'b'.repeat(40)
const row = '100644 blob ' + blob + '       1\tfile\0'
const header = blob + ' blob 1\n'
const pending: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.mocked(open).mockReset()
  for (const dispose of pending.splice(0).reverse()) await dispose()
})

async function fixture(...outputs: { text?: string; exitCode?: number; failure?: Error }[]) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-test-tree-'))
  pending.push(() => rm(directory, { force: true, recursive: true }))
  const ctx = new Context()
  pending.push(async () => { await ctx.fiber.dispose() })
  const terminate = vi.fn()
  const waitForExit = vi.fn(async () => true)
  const spawn = vi.fn(async (_spec: SubprocessSpawnSpec): Promise<SubprocessHandle> => {
    const next = outputs.shift()
    if (!next) throw new Error('Unexpected Git command')
    const { text, exitCode = 0, failure } = next
    return {
      pid: undefined, stdin: undefined, stderr: undefined, control: undefined, collected: {},
      stdout: text === undefined ? undefined : Readable.from([Buffer.from(text)]),
      done: failure ? Promise.reject(failure) : Promise.resolve({ exitCode, signal: null }),
      terminate, waitForExit,
    }
  })
  const runtime: Pick<Context['subprocess'], 'spawn' | 'resolveExecutable'> = { spawn, resolveExecutable: async () => '/git' }
  ctx.provide('subprocess', runtime as Context['subprocess'])
  const repo = new VerificationRepository(ctx, directory)
  const materialize = () => repo.materialize(directory, commit, new Map(), signal)
  return { directory, materialize, repo, terminate, waitForExit, spawn }
}

it.skipIf(process.platform === 'win32')('rejects a marker replaced between the metadata check and opening its descriptor', async () => {
  const { directory } = await fixture()
  const marker = join(directory, 'verification-id')
  const replacement = join(directory, 'replacement')
  await writeFile(marker, randomUUID(), { mode: 0o600 })
  await writeFile(replacement, randomUUID(), { mode: 0o600 })
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    await rename(replacement, marker)
    return await fs.open(...args)
  })
  await expect(readVerificationIdentity(directory, process.getuid!())).rejects.toThrow('marker changed')
})

it.each([
  { output: {}, reason: 'Git output unavailable' },
  { output: { text: 'a'.repeat(66) }, reason: 'exceeds its limit' },
  { output: { text: commit, exitCode: 1 }, reason: 'Cannot read' },
  { output: { text: '', failure: new Error('Git startup failed') }, reason: 'Git startup failed' },
  { output: { text: 'truncated' }, reason: 'Invalid verification HEAD' },
])('terminates and joins Git on $reason', async ({ output, reason }) => {
  const { repo, terminate, waitForExit } = await fixture(output)
  await expect(repo.head(signal)).rejects.toThrow(reason)
  expect(terminate).toHaveBeenCalledOnce()
  expect(waitForExit).toHaveBeenCalledOnce()
})

it.each([
  row.slice(0, -1), row.replace('\t', ' '), row.replace('\t', '\tbad\t'), row.replace('file', '../file'),
  row.replace('100644', '160000'), row.replace(blob, 'bad-id'), row.replace('blob', 'tree'),
  ...['1 extra', '-1', '1e0', '33554433'].map(size => row.replace('1\t', size + '\t')),
])('rejects invalid tree metadata before reading blobs (#%#)', async (text) => {
  const { materialize, spawn } = await fixture({ text })
  await expect(materialize()).rejects.toThrow('Unsupported verification tree')
  expect(spawn).toHaveBeenCalledOnce()
})

it('accepts a commit with no tracked files and does not request an empty batch', async () => {
  const { materialize, directory, spawn } = await fixture({ text: '' })
  await materialize()
  expect(await readdir(directory)).toEqual([])
  expect(spawn).toHaveBeenCalledOnce()
})

it.each([
  [header.replace(blob, commit) + 'x\n', 'Unexpected Git object'],
  [header + 'x', 'Incomplete Git object'],
  [header + 'x\nextra', 'Unexpected Git object data'],
] as const)('rejects a mismatched batch reply (#%#)', async (text, message) => {
  const { materialize } = await fixture({ text: row }, { text })
  await expect(materialize()).rejects.toThrow(message)
})

it('limits the number of requested blobs and stops before the next batch if the first fails', async () => {
  const tree = Array.from({ length: 1025 }, (_, i) => row.replace('file', 'file-' + String(i))).join('')
  const { materialize, spawn } = await fixture({ text: tree }, { text: '', exitCode: 1 })
  await expect(materialize()).rejects.toThrow('Cannot read')
  expect(spawn).toHaveBeenCalledTimes(2)
  expect(spawn.mock.calls[1]![0].stdio?.stdin).toEqual({ data: (blob + '\n').repeat(1024) })
})

it('withholds the caller\'s Git variables, so they cannot redirect the prepared repository', async () => {
  vi.stubEnv('GIT_OBJECT_DIRECTORY', '/elsewhere')
  try {
    const { repo, spawn } = await fixture({ text: commit })
    await expect(repo.head(signal)).resolves.toBe(commit)
    const { env } = spawn.mock.calls[0]![0]
    expect(env).toHaveProperty('GIT_OBJECT_DIRECTORY', undefined)
    expect(env).toMatchObject({ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' })
  } finally { vi.unstubAllEnvs() }
})
