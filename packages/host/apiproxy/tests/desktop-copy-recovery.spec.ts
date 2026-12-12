/** Recovery uses a private temporary directory per test and never opens a desktop application. */
import { execFileSync } from 'node:child_process'
import { access, chmod, link, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { desktopCopyRoot, privateDesktopDirectory, recordDesktopCopy } from '../src/desktop-copy-recovery.ts'
import { DesktopDocumentCopies } from '../src/desktop-document-copies.ts'

let root: string, original: string
const signal = new AbortController().signal
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'desktop-restart-')))
  for (const key of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(key, root)
  vi.stubEnv('DSH_HOME', join(root, 'profile'))
  original = join(root, 'original.txt')
  await writeFile(original, 'document')
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })
})

function abandoned(mode: 'expired' | 'edited' | 'recent'): string {
  return JSON.parse(execFileSync(process.execPath, ['--import', 'tsx/esm', join(import.meta.dirname, 'fixtures/desktop-copy-owner.ts'), original, mode],
    { encoding: 'utf8' })) as string
}

async function handoff(): Promise<string> {
  const owner = new DesktopDocumentCopies(128, 1, 1)
  onTestFinished(() => owner.dispose())
  let path = ''
  await owner.open(original, await stat(original, { bigint: true }), signal, async () => {}, async (copy) => { path = copy })
  return path
}

it('reclaims an expired handoff from an exited Host without touching live or legacy files', async () => {
  const live = await handoff()
  const legacy = join(root, 'coharness-document-legacy')
  await mkdir(legacy)
  await writeFile(join(legacy, 'original.txt'), 'legacy')
  const copy = abandoned('expired')
  await pause(10)
  await handoff()
  await expect(access(copy)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(live, 'utf8')).toBe('document')
  expect(await readFile(original, 'utf8')).toBe('document')
  expect(await readFile(join(legacy, 'original.txt'), 'utf8')).toBe('legacy')
})

it.each(['recent', 'edited'] as const)('counts and preserves a %s handoff from an exited Host', async (mode) => {
  const copy = abandoned(mode)
  await pause(10)
  await expect(handoff()).rejects.toThrow('busy')
  expect(await readFile(copy, 'utf8')).toBe(mode === 'edited' ? 'user edit' : 'document')
})

it('requires a real directory on both platforms and a matching owner with private permissions on POSIX', () => {
  const entry = { isDirectory: () => true, uid: 501n, mode: 0o40700n }
  const posix = { platform: 'linux', getuid: () => 501 } as const
  expect(privateDesktopDirectory(entry, posix)).toBe(true)
  expect(privateDesktopDirectory(entry, { platform: 'linux' })).toBe(false)
  expect(privateDesktopDirectory({ ...entry, uid: 502n }, posix)).toBe(false)
  expect(privateDesktopDirectory({ ...entry, mode: 0o40750n }, posix)).toBe(false)
  expect(privateDesktopDirectory({ ...entry, mode: 0o40701n }, posix)).toBe(false)
  expect(privateDesktopDirectory({ ...entry, mode: 0o40777n }, { platform: 'win32' })).toBe(true)
  for (const platform of ['linux', 'win32'] as const) {
    expect(privateDesktopDirectory({ ...entry, isDirectory: () => false }, { ...posix, platform })).toBe(false)
  }
})

it('rejects a linked handoff root before writing into its target', async () => {
  const directory = await desktopCopyRoot()
  const target = join(root, 'other-directory')
  await rename(directory, target)
  await symlink(target, directory, process.platform === 'win32' ? 'junction' : 'dir')
  await expect(handoff()).rejects.toThrow('not private')
  expect(await readdir(target)).toEqual([])
})

it.skipIf(process.platform === 'win32')('rejects a profile directory open to other users', async () => {
  const directory = await desktopCopyRoot()
  await chmod(directory, 0o755)
  await expect(handoff()).rejects.toThrow('not private')
})

it('preserves an oversized receipt and reports invalid receipt contents', async () => {
  const marker = join(await desktopCopyRoot(), 'coharness-document-aBC045.json')
  await writeFile(marker, Buffer.alloc(4097))
  await handoff()
  expect((await stat(marker)).size).toBe(4097)
  await writeFile(marker, 'incomplete')
  await expect(handoff()).rejects.toThrow(SyntaxError)
  expect(await readFile(marker, 'utf8')).toBe('incomplete')
})

it('leaves a replaced directory and a missing owner untouched', async () => {
  const directory = dirname(abandoned('expired'))
  await rename(directory, join(root, 'moved'))
  await handoff()
  await mkdir(directory, { mode: 0o700 })
  await handoff()
  await access(directory)
  await access(directory + '.json')
})

it('retires an empty directory after its owner exits', async () => {
  const copy = abandoned('expired')
  await rm(copy)
  await handoff()
  await expect(access(dirname(copy) + '.json')).rejects.toMatchObject({ code: 'ENOENT' })
})

it('retains a handoff linked to another file even when its recorded metadata matches', async () => {
  const copy = abandoned('expired')
  const marker = dirname(copy) + '.json'
  const { pid, digest } = JSON.parse(await readFile(marker, 'utf8')) as { pid: number; digest: string }
  await link(copy, join(root, 'second'))
  await recordDesktopCopy(dirname(copy), await stat(copy, { bigint: true }), digest, 1)
  const current = JSON.parse(await readFile(marker, 'utf8')) as Record<string, unknown>
  await writeFile(marker, JSON.stringify({ ...current, pid, protectedUntil: 0 }))
  await expect(handoff()).rejects.toThrow('busy')
  expect(await readFile(copy, 'utf8')).toBe('document')
})

it('preserves unexpected neighbors and isolates a separate Host home', async () => {
  const copy = abandoned('expired')
  const neighbor = join(dirname(copy), 'user-file')
  await writeFile(neighbor, 'private')
  vi.stubEnv('DSH_HOME', join(root, 'other'))
  await handoff()
  expect(await readFile(copy, 'utf8')).toBe('document')
  vi.stubEnv('DSH_HOME', join(root, 'profile'))
  await expect(handoff()).rejects.toThrow('busy')
  expect(await readFile(neighbor, 'utf8')).toBe('private')
})
