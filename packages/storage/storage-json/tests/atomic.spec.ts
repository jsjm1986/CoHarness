import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renameOverTarget, writeAtomic } from '../src/atomic.ts'

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true })
  }
})

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`simulated ${code}`), { code })
}

describe('atomic JSON replacement', () => {
  it('retries transient Windows sharing violations before committing', async () => {
    const errors = [errno('EPERM'), errno('EBUSY'), errno('EACCES')]
    let attempts = 0
    const renameFile = vi.fn(async () => {
      const next = errors[attempts++]
      if (next !== undefined) throw next
    })

    await renameOverTarget('/tmp/a.tmp', '/tmp/a.json', {
      renameFile,
      platform: 'win32',
      retryDelaysMs: [1, 1, 1, 1],
    })
    expect(renameFile).toHaveBeenCalledTimes(4)
  })

  it('rethrows transient Windows errors once the retry schedule is exhausted', async () => {
    const renameFile = vi.fn(async () => { throw errno('EPERM') })
    await expect(renameOverTarget('/tmp/a.tmp', '/tmp/a.json', {
      renameFile,
      platform: 'win32',
      retryDelaysMs: [1, 1],
    })).rejects.toThrow('simulated EPERM')
    expect(renameFile).toHaveBeenCalledTimes(3)
  })

  it('does not retry non-Windows platforms or non-transient errors', async () => {
    const posixRename = vi.fn(async () => { throw errno('EPERM') })
    await expect(renameOverTarget('/tmp/a.tmp', '/tmp/a.json', {
      renameFile: posixRename,
      platform: 'linux',
      retryDelaysMs: [1, 1],
    })).rejects.toThrow('simulated EPERM')
    expect(posixRename).toHaveBeenCalledTimes(1)

    for (const err of [errno('ENOENT'), new Error('plain error'), Object.assign(new Error('num'), { code: 42 }), 'raw-throw']) {
      const renameFile = vi.fn(async () => { throw err })
      await expect(renameOverTarget('/tmp/a.tmp', '/tmp/a.json', {
        renameFile,
        platform: 'win32',
        retryDelaysMs: [1, 1],
      })).rejects.toBe(err)
      expect(renameFile).toHaveBeenCalledTimes(1)
    }
  })

  it('atomically writes and replaces target files cleanly', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-storage-atomic-'))
    roots.push(root)
    const target = join(root, 'record.json')
    await writeFile(target, '{"version":5}', 'utf8')
    await writeAtomic(target, '{"version":7}')
    expect(await readFile(target, 'utf8')).toBe('{"version":7}')
    expect(await readdir(root)).toEqual(['record.json'])
  })
})
