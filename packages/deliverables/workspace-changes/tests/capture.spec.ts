/** Whole-file captures and the mutation paths that trigger them. */
import { appendFile, lstat, mkdir, open, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { captureFile, mutationPath, sameCapture } from '../src/capture.ts'
import { scratchDir } from './support.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, lstat: vi.fn(actual.lstat), open: vi.fn(actual.open) }
})

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.mocked(lstat).mockReset()
  vi.mocked(open).mockReset()
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
})

describe('captureFile', () => {
  it('reports a filesystem inspection failure without storing a copy', async () => {
    const root = await scratchDir('dsh-capture-', cleanups)
    const path = join(root, 'notes.txt'), store = join(root, 'captures')
    await writeFile(path, 'notes')
    const failure = Object.assign(new Error('filesystem inspection failed'), { code: 'EIO' })
    vi.mocked(lstat).mockRejectedValueOnce(failure)
    await expect(captureFile(path, store, 16)).rejects.toBe(failure)
    await expect(lstat(store)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('refuses a symbolic link reported by the leaf open', async () => {
    const root = await scratchDir('dsh-capture-', cleanups)
    const path = join(root, 'notes.txt'), store = join(root, 'captures')
    await writeFile(path, 'notes')
    vi.mocked(open).mockRejectedValueOnce(Object.assign(new Error('leaf is a symbolic link'), { code: 'ELOOP' }))
    await expect(captureFile(path, store, 16)).resolves.toBeUndefined()
    await expect(lstat(store)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each(['removed', 'replaced'] as const)('classifies a leaf %s between inspection and open', async (change) => {
    const root = await scratchDir('dsh-capture-', cleanups)
    const path = join(root, 'notes.txt'), store = join(root, 'captures')
    await writeFile(path, 'notes')
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      if (change === 'removed') {
        await unlink(path)
      } else {
        const replacement = join(root, 'replacement.txt')
        await writeFile(replacement, 'new notes')
        await rename(replacement, path)
      }
      return actual.open(...args)
    })
    await expect(captureFile(path, store, 16)).resolves.toEqual(change === 'removed' ? { kind: 'absent' } : undefined)
    await expect(lstat(store)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('classifies a file that grows after the handle size check', async () => {
    const root = await scratchDir('dsh-capture-', cleanups)
    const path = join(root, 'notes.txt'), store = join(root, 'captures')
    await writeFile(path, 'small')
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const handle = await actual.open(...args)
      const stat = handle.stat.bind(handle)
      vi.spyOn(handle, 'stat').mockImplementationOnce(async () => {
        const entry = await stat({ bigint: true })
        await appendFile(path, 'x'.repeat(20))
        return entry
      })
      return handle
    })
    await expect(captureFile(path, store, 16)).resolves.toEqual({ kind: 'oversized' })
    await expect(lstat(store)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not create a retained copy for a cancelled capture', async () => {
    const root = await scratchDir('dsh-capture-', cleanups)
    const path = join(root, 'notes.txt')
    await writeFile(path, 'notes')
    const reason = new Error('turn stopped')
    await expect(captureFile(path, join(root, 'captures'), 32, AbortSignal.abort(reason))).rejects.toBe(reason)
    expect(await readdir(root)).toEqual(['notes.txt'])
  })

  it('stores text once by content, reads no more than the cap, and classifies absent, oversized, binary, and non-regular paths', async () => {
    const root = await scratchDir('dsh-capture-', cleanups)
    const store = join(root, 'captures')
    await writeFile(join(root, 'a.txt'), 'one\ntwo\n')
    await writeFile(join(root, 'same.txt'), 'one\ntwo\n')
    await writeFile(join(root, 'big.txt'), 'x'.repeat(17))
    await writeFile(join(root, 'bin.dat'), Uint8Array.of(65, 0, 66))
    await mkdir(join(root, 'dir'))
    const a = await captureFile(join(root, 'a.txt'), store, 16)
    const same = await captureFile(join(root, 'same.txt'), store, 16)
    expect(a).toMatchObject({ kind: 'file', binary: false })
    expect(same).toEqual(a)
    if (a?.kind !== 'file' || same === undefined) throw new Error('expected a stored copy')
    expect(await readFile(a.file, 'utf8')).toBe('one\ntwo\n')
    expect(await readdir(store)).toHaveLength(1)
    expect(await captureFile(join(root, 'big.txt'), store, 16)).toEqual({ kind: 'oversized' })
    expect(await captureFile(join(root, 'missing.txt'), store, 16)).toEqual({ kind: 'absent' })
    expect(await captureFile(join(root, 'bin.dat'), store, 16)).toMatchObject({ kind: 'file', binary: true })
    expect(await captureFile(join(root, 'dir'), store, 16)).toBeUndefined()
    // The cap is inclusive: exactly `maxBytes` is stored, one byte more is not.
    await writeFile(join(root, 'edge.txt'), 'y'.repeat(16))
    expect(await captureFile(join(root, 'edge.txt'), store, 16)).toMatchObject({ kind: 'file' })
    expect(sameCapture({ kind: 'absent' }, { kind: 'absent' })).toBe(true)
    expect(sameCapture({ kind: 'absent' }, { kind: 'oversized' })).toBe(false)
    expect(sameCapture(a, same)).toBe(true)
    expect(sameCapture(a, { kind: 'file', file: 'elsewhere', binary: false })).toBe(false)
    // Unread content is never known to match: two oversized sides may differ.
    expect(sameCapture({ kind: 'oversized' }, { kind: 'oversized' })).toBe(false)
    expect(sameCapture({ kind: 'oversized' }, a)).toBe(false)
  })
})

describe('mutationPath', () => {
  it('names the path of write, edit, and mutating editor calls', () => {
    expect(mutationPath('write', { file_path: 'a.txt', content: 'x' })).toBe('a.txt')
    expect(mutationPath('edit', { file_path: 'a.txt', old_string: 'x', new_string: 'y' })).toBe('a.txt')
    expect(mutationPath('str_replace_editor', { command: 'create', path: 'b.txt', file_text: 'b' })).toBe('b.txt')
    expect(mutationPath('str_replace_editor', { command: 'str_replace', path: 'b.txt', old_str: 'b' })).toBe('b.txt')
    expect(mutationPath('str_replace_editor', { command: 'insert', path: 'b.txt', insert_line: 1, new_str: 'i' })).toBe('b.txt')
  })

  it('yields nothing for reads, unknown tools, and incomplete arguments', () => {
    expect(mutationPath('write', undefined)).toBeUndefined()
    expect(mutationPath('write', null)).toBeUndefined()
    expect(mutationPath('write', [])).toBeUndefined()
    expect(mutationPath('read', { file_path: 'a.txt' })).toBeUndefined()
    expect(mutationPath('write', { file_path: ' ', content: 'x' })).toBeUndefined()
    expect(mutationPath('write', { file_path: 'a.txt' })).toBeUndefined()
    expect(mutationPath('edit', { file_path: 'a.txt', old_string: 'x' })).toBeUndefined()
    expect(mutationPath('edit', { file_path: 'a.txt', old_string: 1, new_string: 'y' })).toBeUndefined()
    expect(mutationPath('str_replace_editor', { command: 'view', path: 'b.txt' })).toBeUndefined()
    expect(mutationPath('str_replace_editor', { command: 'create', path: '' })).toBeUndefined()
  })
})
