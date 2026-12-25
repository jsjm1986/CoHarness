import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, parse } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ReviewStore, type ReviewProbeTiming, type StoredReview } from '../src/review-store.ts'

interface ProbeTrace {
  synced: string[]
  open: number
  peak: number
  failSync?: string
}

const faults = vi.hoisted(() => ({
  link: false, removeExisting: false, unlink: '' as '' | 'pending' | 'probe', noSpace: false,
  probe: undefined as ProbeTrace | undefined,
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    async link(...args: Parameters<typeof actual.link>) {
      if (faults.link) throw Object.assign(new Error('fixture link I/O failure'), { code: 'EIO' })
      try { await actual.link(...args) } catch (error) {
        if (faults.removeExisting && (error as NodeJS.ErrnoException).code === 'EEXIST') await actual.unlink(args[1])
        throw error
      }
    },
    async unlink(...args: Parameters<typeof actual.unlink>) {
      if (faults.unlink !== '' && String(args[0]).endsWith(`.${faults.unlink}`)) {
        throw Object.assign(new Error('fixture cleanup permission failure'), { code: 'EACCES' })
      }
      await actual.unlink(...args)
    },
    async statfs(...args: Parameters<typeof actual.statfs>) {
      const result = await actual.statfs(...args)
      if (faults.noSpace) result.bavail = typeof result.bavail === 'bigint' ? 0n : 0
      return result
    },
    async open(...args: Parameters<typeof actual.open>) {
      const handle = await actual.open(...args)
      const trace = faults.probe
      if (trace === undefined) return handle
      const path = String(args[0])
      trace.peak = Math.max(trace.peak, ++trace.open)
      const sync = handle.sync.bind(handle), close = handle.close.bind(handle)
      handle.sync = async () => {
        trace.synced.push(path)
        if (trace.failSync === path) throw Object.assign(new Error('fixture sync failure'), { code: 'EIO' })
        await sync()
      }
      handle.close = async () => {
        try { await close() } finally { trace.open-- }
      }
      return handle
    },
  }
})

const roots: string[] = []
afterEach(async () => {
  faults.link = false; faults.removeExisting = false; faults.unlink = ''; faults.noSpace = false
  faults.probe = undefined
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})
const sessionId = SessionId('review-session')
const sha = (value: string) => createHash('sha256').update(value).digest('hex')
const review: StoredReview = {
  version: 1, sessionId,
  summary: { turn: 1, cwd: '/workspace', total: 1, added: 1, deleted: 1,
    files: [{ path: 'file.txt', display: 'file.txt', added: 1, deleted: 1 }] },
  diffs: [{ kind: 'text', path: 'file.txt', display: 'file.txt', before: true, after: true, coarse: false,
    hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-old', '+new'] }] }],
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'historical-review-'))
  roots.push(root)
  const store = new ReviewStore(root, 1024 * 1024)
  return { root, store, directory: join(root, sha(sessionId)) }
}

it('rejects an invalid turn before publishing the first review', async () => {
  const { root, store } = await fixture()
  await expect(store.save({ ...review, summary: { ...review.summary, turn: 0 } })).rejects.toMatchObject({
    issues: [{ path: ['summary', 'turn'] }],
  })
  expect(await readdir(root)).toEqual([])
})

it('reopens exact historical comparisons from disk after the recorder is gone', async () => {
  const { root, store, directory } = await fixture()
  const id = await store.save(review)
  const before = await readFile(join(directory, `${id}.json`))
  await expect(store.save({ ...review, diffs: [] })).rejects.toThrow('file indices')
  expect(await new ReviewStore(root, 1024 * 1024).read(sessionId, id)).toEqual(review)
  expect(await store.save(review)).toBe(id)
  expect(await readFile(join(directory, `${id}.json`))).toEqual(before)
  await store.probe(sessionId)
  expect(await readdir(directory)).toEqual([`${id}.json`])
  expect(await store.read(SessionId('another-session'), id)).toBeUndefined()
  expect(await new ReviewStore(join(root, 'absent'), 1024).read(sessionId, id)).toBeUndefined()
})

it('rejects corrupted bytes, oversized records and non-regular artifacts', async () => {
  const { root, store, directory } = await fixture()
  const id = await store.save(review), file = join(directory, `${id}.json`)
  await expect(new ReviewStore(root, 2).read(sessionId, id)).rejects.toThrow('storage limit')
  await expect(new ReviewStore(root, 2).save(review)).rejects.toThrow('storage limit')
  await expect(store.read(sessionId, '../outside')).rejects.toThrow('identity')
  const aborted = AbortSignal.abort(new Error('cancelled read'))
  await expect(store.read(sessionId, id, aborted)).rejects.toThrow('cancelled read')
  await writeFile(file, '{}')
  await expect(store.read(sessionId, id)).rejects.toThrow('digest mismatch')
  await expect(store.save(review)).rejects.toThrow('digest mismatch')
  await rm(file)
  await mkdir(file)
  await expect(store.read(sessionId, id)).rejects.toThrow('regular file')
  expect(await readdir(directory)).toEqual([`${id}.json`])
})

it.each([
  { ...review, sessionId: 'other' },
  { ...review, diffs: [] },
  { ...review, diffs: [{ kind: 'binary', path: 'other', display: 'file.txt' }] },
  { ...review, version: 2 },
])('rejects structurally invalid records even when the content hash matches', async (record) => {
  const { store, directory } = await fixture()
  await mkdir(directory)
  const text = JSON.stringify(record), id = sha(text)
  await writeFile(join(directory, `${id}.json`), text)
  await expect(store.read(sessionId, id)).rejects.toThrow()
})

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('refuses writes to unavailable storage without replacing old reviews', async () => {
  const { store, directory } = await fixture()
  const id = await store.save(review)
  await chmod(directory, 0o500)
  try {
    await expect(store.probe(sessionId)).rejects.toThrow()
    await expect(store.save({ ...review, summary: { ...review.summary, turn: 2 } })).rejects.toThrow()
    expect(await store.read(sessionId, id)).toEqual(review)
  } finally { await chmod(directory, 0o700) }
  await store.probe(sessionId)
})

it.skipIf(process.platform === 'win32')('does not follow a Session storage directory replaced by a symlink', async () => {
  const { root, store, directory } = await fixture()
  const outside = join(root, 'outside')
  await mkdir(outside)
  await symlink(outside, directory)
  await expect(store.probe(sessionId)).rejects.toThrow('symbolic-link')
  await expect(store.save(review)).rejects.toThrow('symbolic-link')
  expect(await readdir(outside)).toEqual([])
})

it.skipIf(process.platform === 'win32')('syncs the probe file and every directory with a bounded number of handles', async () => {
  const { store, directory } = await fixture()
  const trace: ProbeTrace = { synced: [], open: 0, peak: 0 }
  faults.probe = trace
  const timing: ReviewProbeTiming = {}
  await store.probe(sessionId, 0, timing)
  const owned = await realpath(directory)
  const ancestors = [owned]
  for (let current = owned; current !== parse(current).root; current = dirname(current)) ancestors.push(dirname(current))
  expect(trace.synced.filter(path => !path.endsWith('.probe')).sort()).toEqual(ancestors.sort())
  expect(trace.synced.at(-2)).toMatch(/\.probe$/u)
  expect(trace.synced.at(-1)).toBe(owned)
  expect(trace.open).toBe(0)
  expect(trace.peak).toBeLessThanOrEqual(4)
  expect(Object.values(timing)).toHaveLength(8)
  expect(Object.values(timing).every(value => value >= 0)).toBe(true)
})

it.skipIf(process.platform === 'win32')('closes the directory batch before reporting a sync failure', async () => {
  const { root, store, directory } = await fixture()
  const trace: ProbeTrace = { synced: [], open: 0, peak: 0, failSync: await realpath(root) }
  faults.probe = trace
  await expect(store.probe(sessionId)).rejects.toThrow('fixture sync failure')
  expect(trace.open).toBe(0)
  expect(trace.synced.filter(path => path.endsWith('.probe'))).toEqual([])
  expect(await readdir(directory)).toEqual([])
})

it('refuses publication failures and a concurrently removed matching artifact', async () => {
  const { store, directory } = await fixture()
  faults.link = true
  await expect(store.save(review)).rejects.toThrow('I/O failure')
  expect(await readdir(directory)).toEqual([])
  faults.link = false
  const id = await store.save(review)
  faults.removeExisting = true
  await expect(store.save(review)).rejects.toThrow('disappeared')
  expect(await store.read(sessionId, id)).toBeUndefined()
  expect(await readdir(directory)).toEqual([])
})

it('does not declare storage repaired with insufficient capacity, space or incomplete cleanup', async () => {
  const { root, store } = await fixture()
  const id = await store.save(review)
  await expect(new ReviewStore(root, 2).probe(sessionId, 100)).rejects.toThrow('storage limit')
  faults.noSpace = true
  await expect(store.probe(sessionId)).rejects.toThrow('insufficient free space')
  expect(await store.read(sessionId, id)).toEqual(review)
  faults.noSpace = false
  faults.unlink = 'probe'
  await expect(store.probe(sessionId)).rejects.toThrow('cleanup permission failure')
  faults.unlink = 'pending'
  await expect(store.save(review)).rejects.toThrow('cleanup permission failure')
  expect(await store.read(sessionId, id)).toEqual(review)
})

it('purges one released Session without deleting another owner or accepting a non-directory', async () => {
  const { store, directory } = await fixture()
  const first = review, second = { ...first, sessionId: SessionId('other-review-owner') }
  const saved = await store.save(first), other = await store.save(second)
  await expect(store.remove(sessionId, AbortSignal.abort())).rejects.toThrow()
  expect(await store.read(sessionId, saved)).toBeDefined()
  await store.remove(sessionId)
  await store.remove(sessionId)
  expect(await store.read(sessionId, saved)).toBeUndefined()
  expect(await store.read(second.sessionId, other)).toBeDefined()
  await writeFile(directory, 'not a review directory')
  await expect(store.remove(sessionId)).rejects.toThrow('not an owned directory')
  expect(await store.read(second.sessionId, other)).toBeDefined()
})

it('binds optional fingerprints to the exact Session generation and event, retaining original review bytes', async () => {
  const { directory, store } = await fixture()
  const id = await store.save(review)
  expect(id).toBe(sha(JSON.stringify(review)))
  const position = { createdAt: 1, seq: 2, time: 3 }
  const signal = new AbortController().signal
  const files = [{ sha256: sha('new') }]
  expect(await store.verification(review, id, position, signal)).toBeUndefined()
  await store.saveVerification(sessionId, id, position, files)
  await store.saveVerification(sessionId, id, position, files)
  expect(await store.verification(review, id, position, signal)).toEqual(files)
  for (const patch of [{ createdAt: 5 }, { seq: 3 }, { time: 4 }]) {
    expect(await store.verification(review, id, { ...position, ...patch }, signal)).toBeUndefined()
  }
  expect(await store.save(review)).toBe(id)
  expect(await store.read(sessionId, id)).toEqual(review)
  await expect(store.saveVerification(sessionId, id, position, [{}])).rejects.toThrow('Conflicting')
  const file = (await readdir(directory)).find(name => name.endsWith('.verification'))!
  const original = await readFile(join(directory, file), 'utf8')
  await writeFile(join(directory, file), original.replace(sha('new'), sha('old')))
  await expect(store.verification(review, id, position, signal)).rejects.toThrow('digest')
  expect(await store.read(sessionId, id)).toEqual(review)
  await store.remove(sessionId)
  await expect(readdir(directory)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('rejects optional evidence with a missing index or a false deletion', async () => {
  const { store } = await fixture()
  const id = await store.save(review)
  const signal = new AbortController().signal
  for (const [seq, files] of [[], [{ sha256: null }]].entries()) {
    const position = { createdAt: 1, seq, time: 3 }
    await store.saveVerification(sessionId, id, position, files)
    await expect(store.verification(review, id, position, signal)).rejects.toThrow('does not match')
  }
})
