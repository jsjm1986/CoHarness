import { mkdtemp, lstat, readFile, readdir, rename, rm, stat, symlink, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
/* oxlint-disable typescript/no-unsafe-assignment -- Vitest asymmetric matchers are typed as any. */

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import * as rootedFs from '../src/rooted-fs.ts'
import {
  DOCUMENT_DIRECTORY_CONFLICT_CODE,
  DOCUMENT_DIRECTORY_NOT_EMPTY_CODE,
  DOCUMENT_NOT_FOUND_CODE,
  DOCUMENT_TARGET_CONFLICT_CODE,
  DOCUMENT_TOO_LARGE_CODE,
  INVALID_DOCUMENT_REF_CODE,
  UserDocDirectoryId,
  UserDocId,
  UserDocError,
} from '@deepseek-ai/dsh-userdoc'
import type { UserDocLimits } from '@deepseek-ai/dsh-userdoc'
import {
  createDocDirectory,
  dayDirectory,
  listDocDirectories,
  listDocDirectory,
  listDocFiles,
  moveDocFile,
  openDocFile,
  publishDocPartial,
  readDocFile,
  removeDocFile,
  removeDocDirectory,
  renameDocDirectory,
  resolveDocTarget,
  saveDocFile,
  statDocFile,
} from '../src/store.ts'

const LIMITS: UserDocLimits = {
  maxFileBytes: 64,
  maxFilesPerMessage: 3,
  maxMessageBytes: 128,
  maxInlineTextBytes: 32,
  upload: { protocol: 'resumable-v1', chunkBytes: 65536, sessionTtlMs: 86400000, resumable: true },
}

const UNLIMITED_LIMITS: UserDocLimits = {
  ...LIMITS,
  maxFileBytes: null,
}

const temporaries: string[] = []

async function root(): Promise<string> {
  const base = await mkdtemp(join(tmpdir(), 'dsh-userdoc-'))
  temporaries.push(base)
  return join(base, 'uploads')
}

it('returns the published document when removing the private upload partial fails', async () => {
  const base = await root()
  await mkdir(base, { recursive: true })
  const partial = join(base, 'pending.part')
  const target = { path: join(base, 'saved.txt'), name: 'saved.txt', docId: UserDocId('saved.txt') }
  await writeFile(partial, 'contents')
  const cleanup = vi.fn(async () => { throw new Error('Deferred upload cleanup') })
  const original = rootedFs.withRootedDocumentPaths
  const spy = vi.spyOn(rootedFs, 'withRootedDocumentPaths').mockImplementation((dir, paths, action) =>
    original(dir, paths, pinned => action(paths[0] === partial ? { ...pinned, unlink: cleanup } : pinned)))
  try {
    await expect(publishDocPartial(base, target, partial, 8)).resolves.toMatchObject({ docId: target.docId, bytes: 8 })
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(await readFile(target.path, 'utf8')).toBe('contents')
  } finally {
    spy.mockRestore()
  }
})

/** One-chunk body; the common case for a small upload. */
function body(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
  })
}

/** Multi-chunk body, so the streaming limit check is exercised mid-stream. */
function chunked(chunks: readonly string[]): ReadableStream<Uint8Array> {
  let index = 0
  return new ReadableStream({
    pull(controller) {
      const chunk = chunks[index]
      if (chunk === undefined) {
        controller.close()
        return
      }
      controller.enqueue(new TextEncoder().encode(chunk))
      index += 1
    },
  })
}

async function save(uploadRoot: string, name: string, text: string): Promise<Awaited<ReturnType<typeof saveDocFile>>> {
  const target = await resolveDocTarget(uploadRoot, name, new Date())
  return saveDocFile(uploadRoot, target, body(text), LIMITS)
}

afterEach(async () => {
  await Promise.all(temporaries.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('dayDirectory', () => {
  it('formats the upload day zero-padded in UTC', () => {
    expect(dayDirectory(new Date('2026-08-14T22:00:00Z'))).toBe('2026-08-14')
    expect(dayDirectory(new Date('2026-01-05T00:00:00Z'))).toBe('2026-01-05')
  })
})

describe('saveDocFile', () => {
  it('stores the document under its day directory and reports its real path', async () => {
    const uploadRoot = await root()
    const ref = await save(uploadRoot, '年报.pdf', 'hello')

    expect(ref.path).toBe(join(uploadRoot, dayDirectory(new Date()), '年报.pdf'))
    expect(ref.name).toBe('年报.pdf')
    expect(ref.bytes).toBe(5)
    expect(ref.mediaType).toBe('application/pdf')
    expect(await readFile(ref.path, 'utf8')).toBe('hello')
  })

  it('leaves no partial file behind once the write completes', async () => {
    const uploadRoot = await root()
    const ref = await save(uploadRoot, 'notes.txt', 'hello')

    const entries = await readdir(join(uploadRoot, dayDirectory(new Date())))
    expect(entries).toEqual(['notes.txt'])
    expect(ref.bytes).toBe(5)
  })

  // Windows has no POSIX permission bits; stat reports 0o666 regardless of the
  // requested mode, so the owner-only contract is a POSIX assertion.
  it.skipIf(process.platform === 'win32')('writes the file owner-only', async () => {
    const uploadRoot = await root()
    const ref = await save(uploadRoot, 'secret.txt', 'hello')

    const info = await stat(ref.path)
    expect(info.mode & 0o777).toBe(0o600)
  })

  it('suffixes a colliding name instead of overwriting the stored file', async () => {
    const uploadRoot = await root()
    const first = await save(uploadRoot, 'report.pdf', 'first')
    const second = await save(uploadRoot, 'report.pdf', 'second')

    expect(second.name).toBe('report (2).pdf')
    expect(await readFile(first.path, 'utf8')).toBe('first')
    expect(await readFile(second.path, 'utf8')).toBe('second')
  })

  it('cuts off a stream that exceeds the byte limit and removes the partial file', async () => {
    const uploadRoot = await root()
    const target = await resolveDocTarget(uploadRoot, 'big.bin', new Date())
    // Three 32-byte chunks against a 64-byte limit: the limit is crossed
    // mid-stream, which is the case a declared content-length cannot catch.
    const oversized = chunked(['x'.repeat(32), 'x'.repeat(32), 'x'.repeat(32)])

    await expect(saveDocFile(uploadRoot, target, oversized, LIMITS)).rejects.toThrow(
      expect.objectContaining({ code: DOCUMENT_TOO_LARGE_CODE }) as Error,
    )
    expect(await readdir(join(uploadRoot, dayDirectory(new Date())))).toEqual([])
  })

  it('accepts a stream of any size when the per-document limit is unset', async () => {
    const uploadRoot = await root()
    const target = await resolveDocTarget(uploadRoot, 'large.bin', new Date())
    const accepted = await saveDocFile(uploadRoot, target, chunked(['x'.repeat(32), 'x'.repeat(32), 'x'.repeat(32)]), UNLIMITED_LIMITS)

    expect(accepted.bytes).toBe(96)
    expect(await readFile(accepted.path, 'utf8')).toBe('x'.repeat(96))
  })

  it('refuses a target outside the upload root', async () => {
    const uploadRoot = await root()
    const target = await resolveDocTarget(uploadRoot, 'ok.txt', new Date())

    await expect(saveDocFile(uploadRoot, { ...target, path: join(uploadRoot, '..', 'escaped.txt') }, body('x'), LIMITS))
      .rejects.toThrow(expect.objectContaining({ code: INVALID_DOCUMENT_REF_CODE }) as Error)
  })

  it('refuses target metadata that does not describe one document', async () => {
    const uploadRoot = await root()
    const target = await resolveDocTarget(uploadRoot, 'ok.txt', new Date())

    await expect(saveDocFile(uploadRoot, {
      ...target,
      path: join(dirname(target.path), 'other.txt'),
      name: 'other.txt',
    }, body('x'), LIMITS)).rejects.toMatchObject({ code: INVALID_DOCUMENT_REF_CODE })
    await expect(saveDocFile(uploadRoot, { ...target, name: 'other.txt' }, body('x'), LIMITS))
      .rejects.toMatchObject({ code: INVALID_DOCUMENT_REF_CODE })
  })

  it('publishes the same resolved target at most once under concurrent saves', async () => {
    const uploadRoot = await root()
    const target = await resolveDocTarget(uploadRoot, 'race.txt', new Date())
    const settled = await Promise.allSettled([
      saveDocFile(uploadRoot, target, body('first'), LIMITS),
      saveDocFile(uploadRoot, target, body('second'), LIMITS),
    ])

    expect(settled.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(settled.filter(result => result.status === 'rejected')).toEqual([
      expect.objectContaining({ reason: expect.objectContaining({ code: DOCUMENT_TARGET_CONFLICT_CODE }) }),
    ])
    expect(['first', 'second']).toContain(await readFile(target.path, 'utf8'))
    expect((await readdir(join(uploadRoot, dayDirectory(new Date())))).filter(name => name.endsWith('.part'))).toEqual([])
  })

  it('refuses a date directory replaced by a symlink outside the upload root', async () => {
    const uploadRoot = await root()
    const outside = join(uploadRoot, '..', 'outside')
    await mkdir(outside)
    const target = await resolveDocTarget(uploadRoot, 'escaped.txt', new Date())
    await rename(dirname(target.path), join(uploadRoot, 'original-date'))
    await symlink(outside, dirname(target.path), process.platform === 'win32' ? 'junction' : 'dir')

    await expect(saveDocFile(uploadRoot, target, body('secret'), LIMITS)).rejects.toMatchObject({
      code: INVALID_DOCUMENT_REF_CODE,
    })
    await expect(readFile(join(outside, 'escaped.txt'))).rejects.toThrow()
  })

  it('preserves cancellation instead of reporting a storage failure', async () => {
    const uploadRoot = await root()
    const target = await resolveDocTarget(uploadRoot, 'aborted.txt', new Date())
    const abort = new AbortController()
    abort.abort()

    await expect(saveDocFile(uploadRoot, target, body('x'), LIMITS, abort.signal)).rejects.toThrow(
      abort.signal.reason as Error,
    )
  })

  it('cancels a pending stream read and removes its partial file', async () => {
    const uploadRoot = await root()
    const target = await resolveDocTarget(uploadRoot, 'pending.txt', new Date())
    const entered = Promise.withResolvers<undefined>()
    const cancelled = Promise.withResolvers<unknown>()
    const abort = new AbortController()
    let producer: ReadableStreamDefaultController<Uint8Array> | undefined
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { producer = controller },
      pull() { entered.resolve(undefined) },
      cancel(reason: unknown) { cancelled.resolve(reason) },
    }, { highWaterMark: 0 })
    const pending = saveDocFile(uploadRoot, target, stream, LIMITS, abort.signal)
    const observed = pending.catch((error: unknown) => error)
    onTestFinished(async () => {
      producer?.error(new Error('test cleanup'))
      await observed
    })
    try {
      await entered.promise
      abort.abort(new Error('upload withdrawn'))
      await expect(cancelled.promise).resolves.toBe(abort.signal.reason)
      await expect(observed).resolves.toBe(abort.signal.reason)
      expect(await readdir(dirname(target.path))).toEqual([])
    } finally {
      producer?.error(new Error('test cleanup'))
      await pending.catch(() => {})
    }
  })

  it('removes the partial file when cancelled mid-stream', async () => {
    const uploadRoot = await root()
    const target = await resolveDocTarget(uploadRoot, 'aborted.txt', new Date())
    const abort = new AbortController()
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode('x'))
        abort.abort()
      },
    })

    await expect(saveDocFile(uploadRoot, target, stream, LIMITS, abort.signal)).rejects.toThrow()
    expect(await readdir(join(uploadRoot, dayDirectory(new Date())))).toEqual([])
  })
})

describe('listDocFiles', () => {
  it('reports an empty list before the first upload', async () => {
    expect(await listDocFiles(await root())).toEqual([])
  })

  it('lists documents across day directories, newest modification first', async () => {
    const uploadRoot = await root()
    const older = await resolveDocTarget(uploadRoot, 'older.txt', new Date('2026-08-01T00:00:00Z'))
    await saveDocFile(uploadRoot, older, body('old'), LIMITS)
    const newer = await save(uploadRoot, 'newer.txt', 'new')

    const refs = await listDocFiles(uploadRoot)
    expect(refs.map(ref => ref.name)).toEqual(['newer.txt', 'older.txt'])
    expect(refs[0]?.docId).toBe(newer.docId)
  })

  it('skips a symlink planted inside the root rather than publishing what it points at', async () => {
    const uploadRoot = await root()
    await save(uploadRoot, 'real.txt', 'real')
    const outside = join(uploadRoot, '..', 'outside.txt')
    await writeFile(outside, 'secret')
    await symlink(outside, join(uploadRoot, dayDirectory(new Date()), 'link.txt'))

    const refs = await listDocFiles(uploadRoot)
    expect(refs.map(ref => ref.name)).toEqual(['real.txt'])
  })

  it('hides an in-progress partial file from the listing', async () => {
    const uploadRoot = await root()
    await save(uploadRoot, 'real.txt', 'real')
    await writeFile(join(uploadRoot, dayDirectory(new Date()), `.userdoc-${'a'.repeat(24)}.part`), 'partial')

    expect((await listDocFiles(uploadRoot)).map(ref => ref.name)).toEqual(['real.txt'])
  })

  it('lists a completed document whose ordinary filename ends in .part', async () => {
    const uploadRoot = await root()
    const saved = await save(uploadRoot, 'archive.part', 'finished bytes')
    expect((await listDocFiles(uploadRoot)).map(ref => ref.docId)).toEqual([saved.docId])
    const directory = UserDocDirectoryId(saved.docId.split('/').slice(0, -1).join('/'))
    expect((await listDocDirectory(uploadRoot, directory)).documents.map(ref => ref.docId)).toEqual([saved.docId])
    expect(new TextDecoder().decode((await readDocFile(uploadRoot, saved.docId)).data)).toBe('finished bytes')
  })

  it.each(['.UPLOAD-SESSIONS', '.DSH-TRASH'])('rejects a case alias of a private root directory: %s', async (alias) => {
    const uploadRoot = await root()
    await mkdir(join(uploadRoot, alias.toLowerCase()), { recursive: true })
    await writeFile(join(uploadRoot, alias.toLowerCase(), 'private.txt'), 'private bytes')
    await expect(readDocFile(uploadRoot, UserDocId(`${alias}/private.txt`))).rejects.toMatchObject({ code: INVALID_DOCUMENT_REF_CODE })
    await expect(listDocDirectory(uploadRoot, UserDocDirectoryId(alias))).rejects.toMatchObject({ code: 'INVALID_DOCUMENT_DIRECTORY' })
    expect(await readFile(join(uploadRoot, alias.toLowerCase(), 'private.txt'), 'utf8')).toBe('private bytes')
  })

  it('refuses reading through a document root replaced by a directory link', async () => {
    const uploadRoot = await root(), outside = join(uploadRoot, '..', 'outside')
    await mkdir(outside)
    await writeFile(join(outside, 'private.txt'), 'outside bytes')
    await symlink(outside, uploadRoot, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(readDocFile(uploadRoot, UserDocId('private.txt'))).rejects.toMatchObject({ code: INVALID_DOCUMENT_REF_CODE })
    await expect(listDocFiles(uploadRoot)).rejects.toMatchObject({ code: 'INVALID_DOCUMENT_DIRECTORY' })
    expect(await readFile(join(outside, 'private.txt'), 'utf8')).toBe('outside bytes')
  })

  it('omits reserved root leaves consistently from recursive and immediate listings', async () => {
    const uploadRoot = await root()
    await mkdir(uploadRoot)
    await writeFile(join(uploadRoot, '.DSH-TRASH'), 'reserved bytes')
    await save(uploadRoot, 'normal.txt', 'public bytes')
    expect((await listDocFiles(uploadRoot)).map(ref => ref.name)).toEqual(['normal.txt'])
    expect((await listDocDirectory(uploadRoot, UserDocDirectoryId(''))).documents).toEqual([])
  })

  it('does not recreate target directories outside a root replaced after resolution', async () => {
    const uploadRoot = await root(), date = new Date('2026-01-02T12:00:00Z')
    const target = await resolveDocTarget(uploadRoot, 'document.txt', date)
    await rename(uploadRoot, join(uploadRoot, '..', 'retained-root'))
    const outside = join(uploadRoot, '..', 'outside')
    await mkdir(outside)
    await symlink(outside, uploadRoot, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(saveDocFile(uploadRoot, target, body('private bytes'), LIMITS)).rejects.toMatchObject({ code: INVALID_DOCUMENT_REF_CODE })
    await expect(resolveDocTarget(uploadRoot, 'another.txt', date)).rejects.toMatchObject({ code: INVALID_DOCUMENT_REF_CODE })
    expect(await readdir(outside)).toEqual([])
  })

  it('observes cancellation', async () => {
    const uploadRoot = await root()
    const abort = new AbortController()
    abort.abort()

    await expect(listDocFiles(uploadRoot, abort.signal)).rejects.toThrow(abort.signal.reason as Error)
  })
})

describe('statDocFile', () => {
  it('resolves a stored identifier to its current reference', async () => {
    const uploadRoot = await root()
    const saved = await save(uploadRoot, 'notes.md', 'hello')

    const ref = await statDocFile(uploadRoot, saved.docId)
    expect(ref.path).toBe(saved.path)
    expect(ref.mediaType).toBe('text/markdown')
  })

  it('rejects a traversal identifier', async () => {
    const uploadRoot = await root()

    await expect(statDocFile(uploadRoot, UserDocId('../outside.txt'))).rejects.toThrow(
      expect.objectContaining({ code: INVALID_DOCUMENT_REF_CODE }) as Error,
    )
  })

  it('reports a missing document', async () => {
    const uploadRoot = await root()

    await expect(statDocFile(uploadRoot, UserDocId('2026-08-14/absent.txt'))).rejects.toThrow(
      expect.objectContaining({ code: DOCUMENT_NOT_FOUND_CODE }) as Error,
    )
  })

  it('refuses a directory named as a document', async () => {
    const uploadRoot = await root()
    await save(uploadRoot, 'real.txt', 'real')

    await expect(statDocFile(uploadRoot, UserDocId(dayDirectory(new Date())))).rejects.toThrow(
      expect.objectContaining({ code: DOCUMENT_NOT_FOUND_CODE }) as Error,
    )
  })

  it('observes cancellation', async () => {
    const uploadRoot = await root()
    const abort = new AbortController()
    abort.abort()

    await expect(statDocFile(uploadRoot, UserDocId('x.txt'), abort.signal)).rejects.toThrow(abort.signal.reason as Error)
  })
})


it('refuses a document leaf replaced by a symlink', async () => {
  const uploadRoot = await root()
  const saved = await save(uploadRoot, 'linked.txt', 'inside')
  const outside = join(uploadRoot, '..', 'outside.txt')
  await writeFile(outside, 'outside')
  await rm(saved.path)
  await symlink(outside, saved.path)

  await expect(statDocFile(uploadRoot, saved.docId)).rejects.toMatchObject({
    code: DOCUMENT_NOT_FOUND_CODE,
  })
  await expect(readDocFile(uploadRoot, saved.docId)).rejects.toMatchObject({
    code: DOCUMENT_NOT_FOUND_CODE,
  })
  await expect(openDocFile(uploadRoot, saved.docId)).rejects.toMatchObject({
    code: DOCUMENT_NOT_FOUND_CODE,
  })
})

describe('readDocFile', () => {
  it('returns the stored bytes with the reference they were read through', async () => {
    const uploadRoot = await root()
    const saved = await save(uploadRoot, 'notes.txt', 'hello')

    const stored = await readDocFile(uploadRoot, saved.docId)
    expect(new TextDecoder().decode(stored.data)).toBe('hello')
    expect(stored.ref.docId).toBe(saved.docId)
  })

  it('preserves cancellation', async () => {
    const uploadRoot = await root()
    const saved = await save(uploadRoot, 'notes.txt', 'hello')
    const abort = new AbortController()
    abort.abort()

    await expect(readDocFile(uploadRoot, saved.docId, abort.signal)).rejects.toThrow(
      abort.signal.reason as Error,
    )
  })
})

describe('openDocFile', () => {
  it('streams the stored bytes', async () => {
    const uploadRoot = await root()
    const saved = await save(uploadRoot, 'notes.txt', 'hello')

    const { ref, body: stream } = await openDocFile(uploadRoot, saved.docId)
    const chunks: Uint8Array[] = []
    for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) chunks.push(chunk)
    expect(Buffer.concat(chunks).toString('utf8')).toBe('hello')
    expect(ref.bytes).toBe(5)
  })

  it('rejects an identifier that escapes the upload root', async () => {
    const uploadRoot = await root()

    await expect(openDocFile(uploadRoot, UserDocId('../outside.txt'))).rejects.toThrow(
      expect.objectContaining({ code: INVALID_DOCUMENT_REF_CODE }) as Error,
    )
  })
})

describe('removeDocFile', () => {
  it('deletes the stored file', async () => {
    const uploadRoot = await root()
    const saved = await save(uploadRoot, 'notes.txt', 'hello')

    await removeDocFile(uploadRoot, saved.docId)
    await expect(lstat(saved.path)).rejects.toThrow()
  })

  it('succeeds when the document is already gone', async () => {
    const uploadRoot = await root()
    const saved = await save(uploadRoot, 'notes.txt', 'hello')
    await removeDocFile(uploadRoot, saved.docId)

    await expect(removeDocFile(uploadRoot, saved.docId)).resolves.toBeUndefined()
  })

  it('rejects a traversal identifier before touching the filesystem', async () => {
    const uploadRoot = await root()
    const outside = join(uploadRoot, '..', 'outside.txt')
    await writeFile(outside, 'keep')

    await expect(removeDocFile(uploadRoot, UserDocId('../outside.txt'))).rejects.toThrow(UserDocError)
    expect(await readFile(outside, 'utf8')).toBe('keep')
  })

  it('observes cancellation', async () => {
    const uploadRoot = await root()
    const abort = new AbortController()
    abort.abort()

    await expect(removeDocFile(uploadRoot, UserDocId('x.txt'), abort.signal)).rejects.toThrow(abort.signal.reason as Error)
  })
})

describe('document directories', () => {
  it('creates nested folders, uploads into one, and lists immediate and recursive entries', async () => {
    const documentRoot = await root()
    await mkdir(documentRoot)
    const reports = await createDocDirectory(documentRoot, UserDocDirectoryId(''), 'reports')
    const annual = await createDocDirectory(documentRoot, reports.directoryId, 'annual')
    const target = await resolveDocTarget(documentRoot, annual.directoryId, 'summary.txt')
    await saveDocFile(documentRoot, target, body('hello'), LIMITS)

    await expect(listDocDirectory(documentRoot, UserDocDirectoryId(''))).resolves.toMatchObject({
      directoryId: '',
      directories: [{ directoryId: 'reports', name: 'reports' }],
      documents: [],
    })
    await expect(listDocDirectory(documentRoot, annual.directoryId)).resolves.toMatchObject({
      directoryId: 'reports/annual',
      parentDirectoryId: 'reports',
      documents: [{ docId: 'reports/annual/summary.txt', name: 'summary.txt' }],
    })
    expect((await listDocDirectories(documentRoot)).map(directory => directory.directoryId)).toEqual([
      'reports',
      'reports/annual',
    ])
  })

  it('rejects traversal and a directory symlink that escapes the document root', async () => {
    const documentRoot = await root()
    const outside = join(documentRoot, '..', 'outside')
    await mkdir(documentRoot)
    await mkdir(outside)
    await symlink(outside, join(documentRoot, 'linked'))

    await expect(listDocDirectory(documentRoot, UserDocDirectoryId('../outside'))).rejects.toMatchObject({
      code: 'INVALID_DOCUMENT_DIRECTORY',
    })
    await expect(listDocDirectory(documentRoot, UserDocDirectoryId('linked'))).rejects.toMatchObject({
      code: INVALID_DOCUMENT_REF_CODE,
    })
  })

  it('moves without replacing, renames folders, and only deletes empty folders', async () => {
    const documentRoot = await root()
    await mkdir(documentRoot)
    const source = await createDocDirectory(documentRoot, UserDocDirectoryId(''), 'source')
    const destination = await createDocDirectory(documentRoot, UserDocDirectoryId(''), 'destination')
    const firstTarget = await resolveDocTarget(documentRoot, source.directoryId, 'report.txt')
    const first = await saveDocFile(documentRoot, firstTarget, body('first'), LIMITS)

    await expect(removeDocDirectory(documentRoot, source.directoryId)).rejects.toMatchObject({
      code: DOCUMENT_DIRECTORY_NOT_EMPTY_CODE,
    })
    const moved = await moveDocFile(documentRoot, first.docId, destination.directoryId)
    expect(moved.docId).toBe('destination/report.txt')

    const secondTarget = await resolveDocTarget(documentRoot, source.directoryId, 'report.txt')
    const second = await saveDocFile(documentRoot, secondTarget, body('second'), LIMITS)
    await expect(moveDocFile(documentRoot, second.docId, destination.directoryId)).rejects.toMatchObject({
      code: DOCUMENT_DIRECTORY_CONFLICT_CODE,
    })

    const renamed = await renameDocDirectory(documentRoot, destination.directoryId, 'archive')
    expect(renamed.directoryId).toBe('archive')
    await removeDocFile(documentRoot, second.docId)
    await removeDocDirectory(documentRoot, source.directoryId)
    await removeDocFile(documentRoot, UserDocId('archive/report.txt'))
    await expect(removeDocDirectory(documentRoot, renamed.directoryId)).resolves.toBeUndefined()
  })
})
