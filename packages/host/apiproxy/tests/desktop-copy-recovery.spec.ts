/** Recovery uses a private temporary directory per test and never opens a desktop application. */
import { execFileSync } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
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
