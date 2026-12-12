import { execFileSync } from 'node:child_process'
import { access, appendFile, mkdtemp, readFile, realpath, rename, rm, stat, truncate, writeFile, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DesktopDocumentCopies, sameDesktopDocument } from '../src/desktop-document-copies.ts'

const removing = vi.hoisted(() => vi.fn<(path: string) => void>())
const outputOpened = vi.hoisted(() => vi.fn<(handle: FileHandle, path: string) => void>())
vi.mock('node:fs/promises', async (load) => {
  const fs = await load<typeof import('node:fs/promises')>()
  return { ...fs, rm: async (...args: Parameters<typeof fs.rm>) => {
    removing(String(args[0]))
    return fs.rm(...args)
  }, open: async (...args: Parameters<typeof fs.open>) => {
    const handle = await fs.open(...args)
    if (args[1] === 'wx') outputOpened(handle, String(args[0]))
    return handle
  } }
})

let root: string
let file: string
let copies: DesktopDocumentCopies
const signal = new AbortController().signal

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'desktop-copy-spec-')))
  file = join(root, 'notes.txt')
  await writeFile(file, 'source')
  copies = new DesktopDocumentCopies(12, 2)
})
afterEach(async () => {
  outputOpened.mockReset()
  removing.mockReset()
  vi.restoreAllMocks()
  await copies.dispose()
  await rm(root, { recursive: true, force: true })
})

const accept = async (): Promise<void> => {}
async function openFile(launch: (copy: string) => Promise<void>, verify = accept): Promise<void> {
  return copies.open(file, await stat(file, { bigint: true }), signal, verify, launch)
}

describe('desktop document snapshots', () => {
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
      if (paths[0] === join(directory, 'notes.txt')) throw Object.assign(new Error('occupied'), { code: 'EBUSY' })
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
    for (const [bytes, files] of [[0, 1], [1, 0], [0.5, 1], [1, Infinity]] as const) {
      expect(() => new DesktopDocumentCopies(bytes, files)).toThrow('positive safe integers')
    }
  })
})
