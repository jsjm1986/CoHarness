import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { access, appendFile, mkdtemp, readFile, realpath, rename, rm, stat, truncate, writeFile, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as recovery from '../src/desktop-copy-recovery.ts'
import { DesktopDocumentCopies, DesktopCopyRefreshError, sameDesktopDocument } from '../src/desktop-document-copies.ts'

const listing = vi.hoisted(() => vi.fn<(directory: string) => void>())
const removing = vi.hoisted(() => vi.fn<(path: string) => void>())
const outputOpened = vi.hoisted(() => vi.fn<(handle: FileHandle, path: string) => void>())
vi.mock('node:fs/promises', async (load) => {
  const fs = await load<typeof import('node:fs/promises')>()
  return { ...fs, readdir: async (...args: Parameters<typeof fs.readdir>) => {
    listing(String(args[0]))
    return fs.readdir(...args)
  }, rm: async (...args: Parameters<typeof fs.rm>) => {
    removing(String(args[0]))
    return fs.rm(...args)
  }, open: async (...args: Parameters<typeof fs.open>) => {
    const handle = await fs.open(...args)
    if (args[1] === 'wx' && basename(String(args[0])) === 'notes.txt') outputOpened(handle, String(args[0]))
    return handle
  } }
})

let root: string
let file: string
let copies: DesktopDocumentCopies
const signal = new AbortController().signal

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'desktop-copy-spec-')))
  for (const key of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(key, root)
  vi.stubEnv('DSH_HOME', join(root, 'profile'))
  file = join(root, 'notes.txt')
  await writeFile(file, 'source')
  copies = new DesktopDocumentCopies(12, 2)
})
afterEach(async () => {
  outputOpened.mockReset()
  listing.mockReset()
  removing.mockReset()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await copies.dispose()
  await rm(root, { recursive: true, force: true })
})

const accept = async (): Promise<void> => {}
async function openFile(launch: (copy: string) => Promise<void>, verify = accept): Promise<void> {
  return copies.open(file, await stat(file, { bigint: true }), signal, verify, launch)
}

describe('desktop document snapshots', () => {
  it('distinguishes a retention refresh failure after the desktop accepted the copy', async () => {
    const failure = new Error('refresh unavailable')
    const launch = vi.fn(async () => {
      vi.spyOn(recovery, 'recordDesktopCopy').mockRejectedValueOnce(failure)
    })
    const opening = openFile(launch)
    await expect(opening).rejects.toBeInstanceOf(DesktopCopyRefreshError)
    await expect(opening).rejects.toMatchObject({ cause: failure })
    expect(launch).toHaveBeenCalledOnce()
  })

  it.each(['shortens', 'grows'] as const)('releases the private copy when the source %s after the first chunk', async (change) => {
    await writeFile(file, Buffer.alloc(65_537, 97))
    copies = new DesktopDocumentCopies(200_000, 1)
    let staged = ''
    outputOpened.mockImplementationOnce((output, path) => {
      staged = path
      const write = output.writeFile.bind(output)
      vi.spyOn(output, 'writeFile').mockImplementationOnce(async (...args) => {
        await write(...args)
        if (change === 'shortens') await truncate(file, 0)
        else await appendFile(file, 'more')
      })
    })
    const confirm = vi.fn(accept)
    const launch = vi.fn(accept)
    await expect(openFile(launch, confirm)).rejects.toThrow('changed')
    expect(confirm).not.toHaveBeenCalled()
    expect(launch).not.toHaveBeenCalled()
    expect(staged).not.toBe('')
    await expect(access(staged)).rejects.toMatchObject({ code: 'ENOENT' })
    await openFile(launch)
    expect(launch).toHaveBeenCalledOnce()
  })

  it('refuses a replacement before reading and a withdrawn workspace before launch', async () => {
    const expected = await stat(file, { bigint: true })
    await rename(file, join(root, 'previous'))
    await writeFile(file, 'source')
    const launch = vi.fn(accept)
    expect(sameDesktopDocument(expected, await stat(file, { bigint: true }))).toBe(false)
    await expect(copies.open(file, expected, signal, accept, launch)).rejects.toThrow('changed')
    await expect(openFile(launch, async () => { throw new Error('workspace removed') })).rejects.toThrow('workspace removed')
    expect(launch).not.toHaveBeenCalled()
    await openFile(launch)
    expect(launch).toHaveBeenCalledOnce()
  })

  it('keeps edits and neighboring documents when draining a completed handoff', async () => {
    let edited = '', second = ''
    await openFile(async (path) => { edited = path })
    await openFile(async (path) => { second = path })
    const neighbor = join(dirname(second), 'related.txt')
    await writeFile(edited, 'unsaved elsewhere')
    await writeFile(neighbor, 'keep with its document')
    await copies.dispose()
    expect(await readFile(edited, 'utf8')).toBe('unsaved elsewhere')
    expect(await readFile(neighbor, 'utf8')).toBe('keep with its document')
    expect(await readFile(second, 'utf8')).toBe('source')
  })

  it('retains neighbors after a desktop editor renames the private copy', async () => {
    let original = ''
    await openFile(async (path) => { original = path })
    const edited = join(dirname(original), 'renamed.txt')
    await rename(original, edited)
    await openFile(accept)
    expect(await readFile(edited, 'utf8')).toBe('source')
  })

  it.each(['deleted', 'empty'] as const)('releases quota for a %s handoff directory', async (state) => {
    copies = new DesktopDocumentCopies(6, 1)
    let copy = ''
    await openFile(async (path) => { copy = path })
    if (state === 'deleted') await rm(dirname(copy), { recursive: true })
    else await rm(copy)
    await openFile(accept)
    await expect(access(dirname(copy) + '.json')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each(['emptied', 'expired'] as const)('rechecks an %s handoff before retirement', async (state) => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    copies = new DesktopDocumentCopies(6, 1)
    let copy = '', reads = 0
    await openFile(async (path) => { copy = path })
    if (state === 'emptied') await rm(copy)
    clock.mockReturnValue(120_000)
    listing.mockImplementation((directory) => {
      if (directory === dirname(copy) && ++reads === 2) writeFileSync(copy, 'changed')
    })
    await expect(openFile(accept)).rejects.toThrow('changed')
    expect(await readFile(copy, 'utf8')).toBe('changed')
  })

  it('keeps an expired handoff without quota pressure and propagates directory errors', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    let first = ''
    await openFile(async (path) => { first = path })
    clock.mockReturnValue(120_000)
    await openFile(accept)
    expect(await readFile(first, 'utf8')).toBe('source')
    listing.mockImplementation((directory) => {
      if (directory === dirname(first)) throw Object.assign(new Error('read failed'), { code: 'EIO' })
    })
    await expect(openFile(accept)).rejects.toThrow('read failed')
  })

  it.each(['EBUSY', 'EIO'] as const)('stops admission if the only expired copy cannot be removed (%s)', async (code) => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    copies = new DesktopDocumentCopies(6, 2)
    let copy = ''
    await openFile(async (path) => { copy = path })
    clock.mockReturnValue(120_000)
    removing.mockImplementation((path) => {
      if (path === copy) throw Object.assign(new Error('remove failed'), { code })
    })
    await expect(openFile(accept)).rejects.toThrow(code === 'EBUSY' ? 'busy' : 'remove failed')
    expect(await readFile(copy, 'utf8')).toBe('source')
  })

  it('does not recursively remove a new neighbor during retirement', async () => {
    let copy = ''
    await openFile(async (path) => { copy = path })
    const neighbor = join(dirname(copy), 'in-progress')
    removing.mockImplementation((path) => {
      if (path === copy) writeFileSync(neighbor, 'keep')
    })
    await expect(copies.dispose()).rejects.toThrow('Could not remove')
    expect(await readFile(neighbor, 'utf8')).toBe('keep')
  })

  it('protects a recent handoff until the application can read it and counts later edits', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    copies = new DesktopDocumentCopies(11, 2)
    let path = ''
    await writeFile(file, 'first')
    await openFile(async (copy) => { path = copy })
    await writeFile(file, 'second')
    await writeFile(path, 'edited content that exceeds the copy allowance')
    clock.mockReturnValue(120_000)
    await expect(openFile(accept)).rejects.toThrow('busy')
    expect(await readFile(path, 'utf8')).toContain('edited content')
  })

  it('skips busy copies under pressure and drains other copies during shutdown', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const paths: string[] = []
    const collect = async (path: string) => { paths.push(path) }
    await openFile(collect)
    await openFile(collect)
    clock.mockReturnValue(120_000)
    removing.mockImplementation((directory) => {
      if (paths[0] === directory) throw Object.assign(new Error('occupied'), { code: 'EBUSY' })
    })
    await openFile(collect)
    expect(await readFile(paths[0]!, 'utf8')).toBe('source')
    await expect(access(paths[1]!)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(copies.dispose()).rejects.toThrow()
    await expect(access(paths[2]!)).rejects.toMatchObject({ code: 'ENOENT' })
    removing.mockReset()
    await copies.dispose()
    await expect(access(paths[0]!)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('protects active and recent handoffs before retiring an unchanged completed copy', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const entered = Promise.withResolvers<string>()
    const release = Promise.withResolvers<undefined>()
    const slow = openFile(async (path) => { entered.resolve(path); await release.promise })
    const active = await entered.promise
    let settled = ''
    try {
      await openFile(async (path) => { settled = path })
      await expect(openFile(accept)).rejects.toThrow('busy')
      expect(await readFile(settled, 'utf8')).toBe('source')
      clock.mockReturnValue(120_000)
      let newest = ''
      await openFile(async (path) => { newest = path })
      await expect(access(settled)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(active, 'utf8')).toBe('source')
      expect(await readFile(newest, 'utf8')).toBe('source')
      await writeFile(file, 'a third file')
      await expect(openFile(accept)).rejects.toThrow('busy')
      await writeFile(file, 'larger than total capacity')
      await expect(openFile(accept)).rejects.toThrow('limit')
    } finally { release.resolve(undefined); await slow }
  })

  it('cleans up an aborted or failed handoff and admits empty and multi-chunk documents', async () => {
    copies = new DesktopDocumentCopies(200_000, 2)
    const expected = await stat(file, { bigint: true })
    const cancelled = new AbortController()
    const launch = vi.fn(accept)
    await expect(copies.open(file, expected, cancelled.signal, async () => { cancelled.abort(new Error('cancelled')) }, launch))
      .rejects.toThrow('cancelled')
    expect(launch).not.toHaveBeenCalled()
    let failed = ''
    await expect(openFile(async (path) => { failed = path; throw new Error('application closed') })).rejects.toThrow('application closed')
    await expect(access(failed)).rejects.toMatchObject({ code: 'ENOENT' })
    for (const content of ['', 'ü'.repeat(65_537)]) {
      await writeFile(file, content)
      await openFile(async (path) => { expect(await readFile(path, 'utf8')).toBe(content) })
    }
  })

  it.runIf(process.platform === 'darwin')('carries the macOS quarantine attribute to the separate document', async () => {
    const marker = '0081;12345678;CoHarness;'
    execFileSync('/usr/bin/xattr', ['-w', 'com.apple.quarantine', marker, file])
    await openFile(async (copy) => {
      expect(execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', copy], { encoding: 'utf8' }).trim()).toBe(marker)
    })
  })

  it.runIf(process.platform === 'win32')('carries the Windows Internet zone to the separate document', async () => {
    const marker = '[ZoneTransfer]\r\nZoneId=3\r\n'
    await writeFile(`${file}:Zone.Identifier`, marker)
    await openFile(async (copy) => { expect(await readFile(`${copy}:Zone.Identifier`, 'utf8')).toBe(marker) })
  })

  it('rejects invalid deployed limits before a desktop handoff', () => {
    expect(() => new DesktopDocumentCopies(12, 2, 0)).toThrow('retention time')
    for (const [bytes, files] of [[0, 1], [1, 0], [0.5, 1], [1, Infinity]] as const) {
      expect(() => new DesktopDocumentCopies(bytes, files)).toThrow('positive safe integers')
    }
  })
})
