import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AttachmentId, ImageVariantId } from '@deepseek-ai/dsh-attachment/types'
import { DeepSeekFileScope, type DeepSeekFileId } from '../src/file-id.ts'
import { deepSeekFileScope, DeepSeekUploadIndex } from '../src/upload-index.ts'

const ATTACHMENT = brandString<AttachmentId>(`sha256:${'a'.repeat(64)}`)
const VARIANT = brandString<ImageVariantId>(`sha256:${'b'.repeat(64)}`)

/** Every temp index root created by this file, removed after each test. */
const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('DeepSeekUploadIndex', () => {
  it('normalizes trailing endpoint slashes in the credential scope', () => {
    expect(deepSeekFileScope('https://api.deepseek.com///', 'key'))
      .toBe(deepSeekFileScope('https://api.deepseek.com', 'key'))
  })

  it('isolates API-key namespaces and reuses only records above the refresh margin', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-upload-index-'))
    roots.push(dir)
    const index = new DeepSeekUploadIndex(join(dir, 'index.json'))
    const first = deepSeekFileScope('https://api.deepseek.com', 'first-key')
    const second = deepSeekFileScope('https://api.deepseek.com', 'second-key')
    const record = {
      scope: first,
      attachmentId: ATTACHMENT,
      variantId: VARIANT,
      fileId: brandString<DeepSeekFileId>('file-api-one'),
      bytes: 3,
      createdAt: 1_000,
      expiresAt: 10_000,
    }

    await expect(index.commit(record, 1_000, 1_000)).resolves.toMatchObject({ accepted: true })
    const restored = DeepSeekFileScope(String(first))
    await expect(new DeepSeekUploadIndex(join(dir, 'index.json')).get(restored, VARIANT, 1_000, 1_000)).resolves.toEqual(record)
    await expect(index.get(second, VARIANT, 1_000, 1_000)).resolves.toBeUndefined()
    await expect(index.get(first, VARIANT, 9_000, 1_000)).resolves.toBeUndefined()
  })

  it('keeps a reusable cross-process winner and removes only an exact generation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-upload-index-'))
    roots.push(dir)
    const index = new DeepSeekUploadIndex(join(dir, 'index.json'))
    const scope = deepSeekFileScope('https://api.deepseek.com', 'key')
    const first = {
      scope, attachmentId: ATTACHMENT, variantId: VARIANT,
      fileId: brandString<DeepSeekFileId>('file-api-first'), bytes: 3, createdAt: 1, expiresAt: 10_000,
    }
    const duplicate = { ...first, fileId: brandString<DeepSeekFileId>('file-api-duplicate') }
    await index.commit(first, 1, 1)

    await expect(index.commit(duplicate, 2, 1)).resolves.toEqual({ record: first, accepted: false })
    await index.remove(scope, [{ variantId: VARIANT, fileId: duplicate.fileId }])
    await expect(index.get(scope, VARIANT, 2, 1)).resolves.toEqual(first)
    await index.remove(scope, [{ variantId: VARIANT, fileId: first.fileId }])
    await expect(index.get(scope, VARIANT, 2, 1)).resolves.toBeUndefined()
  })

  it('removes several exact generations in one update and keeps unlisted mappings', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-upload-index-'))
    roots.push(dir)
    const index = new DeepSeekUploadIndex(join(dir, 'index.json'))
    const scope = deepSeekFileScope('https://api.deepseek.com', 'key')
    const record = (digest: string) => ({
      scope, attachmentId: ATTACHMENT, variantId: brandString<ImageVariantId>(`sha256:${digest.repeat(64)}`),
      fileId: brandString<DeepSeekFileId>(`file-api-${digest}`), bytes: 3, createdAt: 1, expiresAt: 10_000,
    })
    const first = record('b')
    const second = record('c')
    const third = record('d')
    for (const entry of [first, second, third]) await index.commit(entry, 1, 1)

    await index.remove(scope, [
      { variantId: first.variantId, fileId: first.fileId },
      { variantId: second.variantId, fileId: second.fileId },
      { variantId: third.variantId, fileId: brandString<DeepSeekFileId>('file-api-superseded') },
    ])
    await expect(index.get(scope, first.variantId, 2, 1)).resolves.toBeUndefined()
    await expect(index.get(scope, second.variantId, 2, 1)).resolves.toBeUndefined()
    await expect(index.get(scope, third.variantId, 2, 1)).resolves.toEqual(third)
  })

  it('treats a corrupt upload cache as empty and repairs it on the next commit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-upload-index-'))
    roots.push(dir)
    const path = join(dir, 'index.json')
    await writeFile(path, '{bad', 'utf8')
    const index = new DeepSeekUploadIndex(path)
    const scope = deepSeekFileScope('https://api.deepseek.com', 'key')
    const record = {
      scope,
      attachmentId: ATTACHMENT,
      variantId: VARIANT,
      fileId: brandString<DeepSeekFileId>('file-api-repaired'),
      bytes: 3,
      createdAt: 1,
      expiresAt: 10_000,
    }

    await expect(index.get(scope, VARIANT, 1, 1)).resolves.toBeUndefined()
    await expect(index.commit(record, 1, 1)).resolves.toEqual({ record, accepted: true })
    await expect(index.get(scope, VARIANT, 1, 1)).resolves.toEqual(record)
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ formatVersion: 3 })
  })

  const sentinel = {
    scope: deepSeekFileScope('https://api.deepseek.com', 'key'), attachmentId: ATTACHMENT, variantId: VARIANT,
    fileId: brandString<DeepSeekFileId>('file-api-one'), bytes: 3, createdAt: 1, expiresAt: 10_000,
  }
  const sibling = {
    ...sentinel, scope: deepSeekFileScope('https://api.deepseek.com', 'other'), fileId: brandString<DeepSeekFileId>('file-api-two'),
  }

  it.each([
    { name: 'null', value: null },
    { name: 'array', value: [] },
    { name: 'missing fields', value: {} },
    { name: 'version 1', value: { formatVersion: 1, records: [sentinel] } },
    { name: 'version 2', value: { formatVersion: 2, records: [sentinel] } },
    { name: 'missing records', value: { formatVersion: 3, records: null } },
  ])('treats an invalid persisted index as empty for $name', async ({ value }) => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-upload-index-'))
    roots.push(dir)
    const path = join(dir, 'index.json')
    const index = new DeepSeekUploadIndex(path)
    await index.commit(sentinel, 1, 1)
    await expect(index.get(sentinel.scope, VARIANT, 1, 1)).resolves.toEqual(sentinel)
    await writeFile(path, JSON.stringify(value), 'utf8')
    await expect(new DeepSeekUploadIndex(path).get(sentinel.scope, VARIANT, 1, 1)).resolves.toBeUndefined()
  })

  it.each([
    { name: 'null', invalid: null },
    { name: 'array', invalid: [] },
    { name: 'missing fields', invalid: {} },
    { name: 'scope', invalid: { ...sibling, scope: 'x'.repeat(64) } },
    { name: 'attachment', invalid: { ...sibling, attachmentId: 'wrong' } },
    { name: 'variant', invalid: { ...sibling, variantId: 'wrong' } },
    { name: 'empty file id', invalid: { ...sibling, fileId: '' } },
    { name: 'negative bytes', invalid: { ...sibling, bytes: -1 } },
    { name: 'fractional bytes', invalid: { ...sibling, bytes: 1.5 } },
    { name: 'negative creation time', invalid: { ...sibling, createdAt: -1 } },
    { name: 'fractional creation time', invalid: { ...sibling, createdAt: 1.5 } },
    { name: 'negative expiry', invalid: { ...sibling, expiresAt: -1 } },
    { name: 'fractional expiry', invalid: { ...sibling, expiresAt: 1.5 } },
  ])('invalidates a matching record when its sibling has $name', async ({ invalid }) => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-upload-index-'))
    roots.push(dir)
    const path = join(dir, 'index.json')
    const persist = (other: unknown) => writeFile(path, JSON.stringify({ formatVersion: 3, records: [sentinel, other] }), 'utf8')
    await persist(sibling)
    const index = new DeepSeekUploadIndex(path)
    await expect(index.get(sentinel.scope, VARIANT, 1, 1)).resolves.toEqual(sentinel)
    await expect(index.get(sibling.scope, VARIANT, 1, 1)).resolves.toEqual(sibling)
    await persist(invalid)
    await expect(new DeepSeekUploadIndex(path).get(sentinel.scope, VARIANT, 1, 1)).resolves.toBeUndefined()
  })

  it('rejects duplicate persisted mappings as a corrupt cache', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-upload-index-'))
    roots.push(dir)
    const path = join(dir, 'index.json')
    const scope = deepSeekFileScope('https://api.deepseek.com', 'key')
    const record = {
      scope, attachmentId: ATTACHMENT, variantId: VARIANT,
      fileId: brandString<DeepSeekFileId>('file-api-one'), bytes: 3, createdAt: 1, expiresAt: 10_000,
    }
    await writeFile(path, JSON.stringify({ formatVersion: 3, records: [record, record] }), 'utf8')
    const index = new DeepSeekUploadIndex(path)
    await expect(index.get(scope, VARIANT, 1, 1)).resolves.toBeUndefined()
  })

  it('drops expired records on commit and clears only the selected namespace', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-upload-index-'))
    roots.push(dir)
    const index = new DeepSeekUploadIndex(join(dir, 'index.json'))
    const first = deepSeekFileScope('https://api.deepseek.com', 'first')
    const second = deepSeekFileScope('https://api.deepseek.com', 'second')
    const expired = {
      scope: first, attachmentId: ATTACHMENT, variantId: VARIANT,
      fileId: brandString<DeepSeekFileId>('file-api-expired'), bytes: 3, createdAt: 1, expiresAt: 2,
    }
    const live = {
      ...expired, scope: second, fileId: brandString<DeepSeekFileId>('file-api-live'), expiresAt: 10_000,
    }
    await index.commit(expired, 0, 0)
    await expect(index.get(first, VARIANT, 1, 0)).resolves.toEqual(expired)
    await index.commit(live, 3, 1)
    expect(JSON.parse(await readFile(index.path, 'utf8'))).toEqual({ formatVersion: 3, records: [live] })

    const other = { ...live, scope: first, fileId: brandString<DeepSeekFileId>('file-api-other') }
    await index.commit(other, 3, 1)
    const read = (scope: typeof first) => new DeepSeekUploadIndex(index.path).get(scope, VARIANT, 3, 1)
    await expect(read(first)).resolves.toEqual(other)
    await expect(read(second)).resolves.toEqual(live)
    await index.clear(first)
    await expect(read(first)).resolves.toBeUndefined()
    await expect(read(second)).resolves.toEqual(live)
    await index.clear(first)
    await expect(read(second)).resolves.toEqual(live)
    await index.clear(second)
    await expect(read(second)).resolves.toBeUndefined()
    await index.clear(second)
    expect(JSON.parse(await readFile(index.path, 'utf8'))).toEqual({ formatVersion: 3, records: [] })
  })

  it('propagates non-cache filesystem read failures', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-upload-index-'))
    roots.push(dir)
    const path = join(dir, 'directory')
    await mkdir(path)
    const index = new DeepSeekUploadIndex(path)
    await expect(index.get(
      deepSeekFileScope('https://api.deepseek.com', 'key'), VARIANT, 1, 1,
    )).rejects.toBeInstanceOf(Error)
  })
})
